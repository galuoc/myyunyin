<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'

interface RetentionBucketMeta {
  key: string
  label: string
  shortLabel: string
  offsetDays: number
}

interface RetentionBucketCell {
  eligible: number
  exactCount: number
  exactRate: number | null
  cumCount: number
  cumRate: number | null
}

interface ChannelRetentionRow {
  channelName: string
  isTotal?: boolean
  registerCount: number
  firstDepositCount: number
  conversionRate: number
  buckets: Record<string, RetentionBucketCell>
}

interface ChannelRetentionPayload {
  startDate: string
  endDate: string
  todayDate: string
  buckets: RetentionBucketMeta[]
  summary: ChannelRetentionRow
  channels: ChannelRetentionRow[]
}

const props = defineProps<{
  retention: ChannelRetentionPayload | null
}>()

const PALETTE = [
  '#94a3b8', // 汇总基准线
  '#60a5fa',
  '#34d399',
  '#f59e0b',
  '#f472b6',
  '#a78bfa',
  '#22d3ee',
  '#fb7185',
  '#facc15',
  '#4ade80',
  '#fb923c',
  '#38bdf8',
]

const mode = ref<'exact' | 'cum'>('exact')
const searchKeyword = ref('')
const selectedChannels = ref<string[]>([])
const hoveredBucketIdx = ref<number | null>(null)
const sortKey = ref<string>('firstDepositCount')
const sortAsc = ref(false)
const hasInitializedSelection = ref(false)

const buckets = computed<RetentionBucketMeta[]>(() => props.retention?.buckets || [])
const allChannels = computed<ChannelRetentionRow[]>(() => props.retention?.channels || [])
const summaryRow = computed<ChannelRetentionRow | null>(() => props.retention?.summary || null)

const TOTAL_KEY = '__ALL_SUMMARY__'

watch(
  () => props.retention,
  (val) => {
    if (!val) return
    const validSet = new Set<string>([TOTAL_KEY, ...val.channels.map((c) => c.channelName)])
    // 保留仍存在的已选项；首次加载或全部失效时默认选中「全部渠道汇总」+ 前 4 个有首充的渠道
    const kept = selectedChannels.value.filter((k) => validSet.has(k))
    if (!hasInitializedSelection.value || kept.length === 0) {
      const top4 = val.channels
        .filter((c) => c.firstDepositCount > 0)
        .slice(0, 4)
        .map((c) => c.channelName)
      selectedChannels.value = [TOTAL_KEY, ...top4]
      hasInitializedSelection.value = true
    } else {
      selectedChannels.value = kept
    }
  },
  { immediate: true }
)

function getRate(row: ChannelRetentionRow, bucketKey: string): number | null {
  const cell = row.buckets?.[bucketKey]
  if (!cell) return null
  return mode.value === 'exact' ? cell.exactRate : cell.cumRate
}

function getCount(row: ChannelRetentionRow, bucketKey: string): number {
  const cell = row.buckets?.[bucketKey]
  if (!cell) return 0
  return mode.value === 'exact' ? cell.exactCount : cell.cumCount
}

function getEligible(row: ChannelRetentionRow, bucketKey: string): number {
  return row.buckets?.[bucketKey]?.eligible ?? 0
}

function toggleChannel(key: string) {
  const idx = selectedChannels.value.indexOf(key)
  if (idx >= 0) {
    selectedChannels.value = selectedChannels.value.filter((k) => k !== key)
  } else {
    selectedChannels.value = [...selectedChannels.value, key]
  }
}

function selectTopN(n: number) {
  const top = allChannels.value
    .filter((c) => c.firstDepositCount > 0)
    .slice(0, n)
    .map((c) => c.channelName)
  selectedChannels.value = [TOTAL_KEY, ...top]
}

function selectOnlySummary() {
  selectedChannels.value = [TOTAL_KEY]
}

function clearSelection() {
  selectedChannels.value = []
}

function getColorForKey(key: string): string {
  if (key === TOTAL_KEY) return PALETTE[0]
  const idx = selectedChannels.value.filter((k) => k !== TOTAL_KEY).indexOf(key)
  if (idx < 0) return '#64748b'
  return PALETTE[(idx % (PALETTE.length - 1)) + 1]
}

const filteredChannels = computed<ChannelRetentionRow[]>(() => {
  const kw = searchKeyword.value.trim().toLowerCase()
  const base = kw
    ? allChannels.value.filter((c) => c.channelName.toLowerCase().includes(kw))
    : allChannels.value.slice()

  return base.sort((a, b) => {
    let va = 0
    let vb = 0
    if (sortKey.value === 'registerCount') {
      va = a.registerCount
      vb = b.registerCount
    } else if (sortKey.value === 'firstDepositCount') {
      va = a.firstDepositCount
      vb = b.firstDepositCount
    } else if (sortKey.value === 'conversionRate') {
      va = a.conversionRate
      vb = b.conversionRate
    } else {
      va = getRate(a, sortKey.value) ?? -1
      vb = getRate(b, sortKey.value) ?? -1
    }
    return sortAsc.value ? va - vb : vb - va
  })
})

function handleSort(key: string) {
  if (sortKey.value === key) {
    sortAsc.value = !sortAsc.value
  } else {
    sortKey.value = key
    sortAsc.value = false
  }
}

function sortIndicator(key: string): string {
  if (sortKey.value !== key) return ''
  return sortAsc.value ? ' ↑' : ' ↓'
}

// ==================== SVG 折线图计算 ====================
const CHART_W = 860
const CHART_H = 290
const PAD = { top: 20, right: 26, bottom: 38, left: 50 }
const PLOT_W = CHART_W - PAD.left - PAD.right
const PLOT_H = CHART_H - PAD.top - PAD.bottom

interface ChartSeries {
  key: string
  label: string
  color: string
  isTotal: boolean
  row: ChannelRetentionRow
  points: {
    x: number
    y: number | null
    rate: number | null
    count: number
    eligible: number
    bucketKey: string
  }[]
  pathSegments: string[]
}

const selectedRows = computed<{ key: string; row: ChannelRetentionRow }[]>(() => {
  const out: { key: string; row: ChannelRetentionRow }[] = []
  const byName = new Map<string, ChannelRetentionRow>()
  for (const c of allChannels.value) byName.set(c.channelName, c)

  for (const key of selectedChannels.value) {
    if (key === TOTAL_KEY && summaryRow.value) {
      out.push({ key, row: summaryRow.value })
    } else {
      const r = byName.get(key)
      if (r) out.push({ key, row: r })
    }
  }
  return out
})

const maxYRate = computed(() => {
  let maxVal = 0
  for (const item of selectedRows.value) {
    for (const b of buckets.value) {
      const rate = getRate(item.row, b.key)
      if (rate !== null && rate > maxVal) maxVal = rate
    }
  }
  if (maxVal <= 0) return 0.5
  const pct = Math.ceil((maxVal * 100) / 10) * 10
  return Math.min(1, Math.max(0.2, pct / 100))
})

const yTicks = computed(() => {
  const steps = 4
  const max = maxYRate.value
  const list: { val: number; y: number; label: string }[] = []
  for (let i = 0; i <= steps; i++) {
    const val = (max * i) / steps
    const y = PAD.top + PLOT_H - (val / max) * PLOT_H
    list.push({ val, y, label: `${Math.round(val * 100)}%` })
  }
  return list
})

function xForIndex(idx: number): number {
  const n = buckets.value.length
  if (n <= 1) return PAD.left + PLOT_W / 2
  return PAD.left + (PLOT_W * idx) / (n - 1)
}

function yForRate(rate: number): number {
  const clamped = Math.max(0, Math.min(maxYRate.value, rate))
  return PAD.top + PLOT_H - (clamped / maxYRate.value) * PLOT_H
}

const chartSeries = computed<ChartSeries[]>(() => {
  return selectedRows.value.map(({ key, row }) => {
    const color = getColorForKey(key)
    const points = buckets.value.map((b, idx) => {
      const rate = getRate(row, b.key)
      return {
        x: xForIndex(idx),
        y: rate !== null ? yForRate(rate) : null,
        rate,
        count: getCount(row, b.key),
        eligible: getEligible(row, b.key),
        bucketKey: b.key,
      }
    })

    // 遇到未到期 (null) 自动断开折线
    const pathSegments: string[] = []
    let cur = ''
    for (const p of points) {
      if (p.y === null) {
        if (cur) {
          pathSegments.push(cur)
          cur = ''
        }
      } else {
        cur += cur ? ` L ${p.x.toFixed(1)} ${p.y.toFixed(1)}` : `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}`
      }
    }
    if (cur) pathSegments.push(cur)

    return {
      key,
      label: row.channelName,
      color,
      isTotal: key === TOTAL_KEY,
      row,
      points,
      pathSegments,
    }
  })
})

const hoverTooltipItems = computed(() => {
  const idx = hoveredBucketIdx.value
  if (idx === null || idx < 0 || idx >= buckets.value.length) return []
  return chartSeries.value
    .map((s) => {
      const pt = s.points[idx]
      return {
        key: s.key,
        label: s.label,
        color: s.color,
        isTotal: s.isTotal,
        rate: pt?.rate ?? null,
        count: pt?.count ?? 0,
        eligible: pt?.eligible ?? 0,
      }
    })
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1))
})

function rateCellClass(rate: number | null): string {
  if (rate === null) return 'text-muted'
  if (rate >= 0.35) return 'text-emerald font-bold'
  if (rate >= 0.2) return 'highlight-blue font-bold'
  if (rate >= 0.1) return 'highlight-amber'
  return ''
}
</script>

<template>
  <!-- 顶部控制与渠道多选区 -->
  <div class="panel-card">
    <div class="panel-header filter-header">
      <div class="header-left-group">
        <span>📈 渠道充值留存对比 (按 registerChannelName)</span>
        <span class="panel-note" v-if="retention">
          首充区间 {{ retention.startDate }} ~ {{ retention.endDate }} · 截至 {{ retention.todayDate }}（未到期样本自动剔除分母）
        </span>
      </div>
      <div class="inline-filters">
        <button
          class="tab-pill"
          :class="{ active: mode === 'exact' }"
          title="首充后第 N 天当天有成功充值（今日=首充当日复充 ≥2 笔，昨日=次日 D+1，3日=D+2...）"
          @click="mode = 'exact'"
        >
          单日留存
        </button>
        <button
          class="tab-pill"
          :class="{ active: mode === 'cum' }"
          title="首充后 1~N 天内至少有一次成功复充（累计复充率）"
          @click="mode = 'cum'"
        >
          N日内累计复充
        </button>
      </div>
    </div>

    <div class="selector-body">
      <div class="selector-toolbar">
        <input
          v-model="searchKeyword"
          type="text"
          class="search-input channel-search"
          placeholder="搜索 registerChannelName..."
        />
        <button class="btn-mini" @click="selectTopN(5)">对比 Top 5</button>
        <button class="btn-mini" @click="selectTopN(8)">对比 Top 8</button>
        <button class="btn-mini" @click="selectOnlySummary">仅看汇总</button>
        <button class="btn-mini" @click="clearSelection">清空</button>
        <span class="panel-note">
          已选 <b class="highlight-blue">{{ selectedChannels.length }}</b> 条曲线（共 {{ allChannels.length }} 个渠道）
        </span>
      </div>

      <div class="chip-list">
        <button
          v-if="summaryRow"
          class="channel-chip"
          :class="{ active: selectedChannels.includes(TOTAL_KEY) }"
          @click="toggleChannel(TOTAL_KEY)"
        >
          <span
            class="chip-dot"
            :style="{
              background: selectedChannels.includes(TOTAL_KEY) ? getColorForKey(TOTAL_KEY) : '#475569',
            }"
          ></span>
          <span>全部渠道汇总</span>
          <span class="chip-count mono">{{ formatNumberWithCommas(summaryRow.firstDepositCount) }}</span>
        </button>

        <button
          v-for="ch in filteredChannels.slice(0, 40)"
          :key="ch.channelName"
          class="channel-chip"
          :class="{ active: selectedChannels.includes(ch.channelName) }"
          @click="toggleChannel(ch.channelName)"
        >
          <span
            class="chip-dot"
            :style="{
              background: selectedChannels.includes(ch.channelName)
                ? getColorForKey(ch.channelName)
                : '#475569',
            }"
          ></span>
          <span>{{ ch.channelName }}</span>
          <span class="chip-count mono">{{ formatNumberWithCommas(ch.firstDepositCount) }}</span>
        </button>
      </div>
    </div>
  </div>

  <!-- 折线图对比卡片 -->
  <div class="panel-card">
    <div class="panel-header">
      <span>
        📉 选中渠道留存曲线对比（{{ mode === 'exact' ? '单日留存率' : 'N日内累计复充率' }}）
      </span>
      <span class="panel-note">鼠标悬停在各时间节点上可查看各渠道详细留存人数 / 到期基数</span>
    </div>

    <div v-if="chartSeries.length === 0" class="empty-box">
      请在上方或下方表格勾选至少 1 个注册渠道以绘制留存对比折线图
    </div>

    <div v-else class="chart-wrap">
      <div class="chart-stage">
        <svg
          :viewBox="`0 0 ${CHART_W} ${CHART_H}`"
          class="retention-svg"
          @mouseleave="hoveredBucketIdx = null"
        >
          <!-- 水平网格线 & Y 轴刻度 -->
          <g v-for="t in yTicks" :key="t.label">
            <line
              :x1="PAD.left"
              :y1="t.y"
              :x2="CHART_W - PAD.right"
              :y2="t.y"
              stroke="#1e293b"
              stroke-dasharray="3 3"
            />
            <text
              :x="PAD.left - 8"
              :y="t.y + 4"
              text-anchor="end"
              fill="#64748b"
              font-size="11"
              class="mono"
            >
              {{ t.label }}
            </text>
          </g>

          <!-- X 轴刻度标签与悬停辅助竖线 -->
          <g v-for="(b, idx) in buckets" :key="b.key">
            <line
              v-if="hoveredBucketIdx === idx"
              :x1="xForIndex(idx)"
              :y1="PAD.top"
              :x2="xForIndex(idx)"
              :y2="PAD.top + PLOT_H"
              stroke="#475569"
              stroke-width="1"
              stroke-dasharray="4 3"
            />
            <text
              :x="xForIndex(idx)"
              :y="CHART_H - 12"
              text-anchor="middle"
              :fill="hoveredBucketIdx === idx ? '#f8fafc' : '#94a3b8'"
              :font-weight="hoveredBucketIdx === idx ? '700' : '500'"
              font-size="11.5"
            >
              {{ b.shortLabel }}
            </text>
          </g>

          <!-- 各渠道折线 -->
          <g v-for="s in chartSeries" :key="s.key">
            <path
              v-for="(seg, sIdx) in s.pathSegments"
              :key="sIdx"
              :d="seg"
              fill="none"
              :stroke="s.color"
              :stroke-width="s.isTotal ? 2.2 : 2.5"
              :stroke-dasharray="s.isTotal ? '6 4' : undefined"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <template v-for="(pt, pIdx) in s.points" :key="pt.bucketKey">
              <circle
                v-if="pt.y !== null"
                :cx="pt.x"
                :cy="pt.y"
                :r="hoveredBucketIdx === pIdx ? 5.2 : 3.4"
                :fill="s.color"
                stroke="#0f172a"
                stroke-width="1.5"
              />
            </template>
          </g>

          <!-- 透明交互热区 -->
          <rect
            v-for="(b, idx) in buckets"
            :key="`hit-${b.key}`"
            :x="xForIndex(idx) - PLOT_W / Math.max(1, buckets.length - 1) / 2"
            :y="PAD.top"
            :width="PLOT_W / Math.max(1, buckets.length - 1)"
            :height="PLOT_H + 24"
            fill="transparent"
            style="cursor: crosshair"
            @mouseenter="hoveredBucketIdx = idx"
          />
        </svg>

        <!-- 悬停浮窗 -->
        <div
          v-if="hoveredBucketIdx !== null && buckets[hoveredBucketIdx]"
          class="chart-tooltip"
          :class="{ 'tooltip-left': hoveredBucketIdx >= buckets.length - 3 }"
        >
          <div class="tooltip-title">
            {{ buckets[hoveredBucketIdx].label }}
            <span class="tooltip-sub">({{ mode === 'exact' ? '单日' : '累计' }})</span>
          </div>
          <div
            v-for="item in hoverTooltipItems"
            :key="item.key"
            class="tooltip-row"
          >
            <span class="tooltip-name">
              <span class="chip-dot" :style="{ background: item.color }"></span>
              {{ item.label }}
            </span>
            <span class="tooltip-val mono">
              <template v-if="item.rate !== null">
                <b>{{ formatRatioValue(item.rate) }}</b>
                <span class="text-muted">({{ item.count }}/{{ item.eligible }})</span>
              </template>
              <template v-else>
                <span class="text-muted">未到期</span>
              </template>
            </span>
          </div>
        </div>
      </div>

      <!-- 图例 -->
      <div class="chart-legend">
        <span v-for="s in chartSeries" :key="`leg-${s.key}`" class="legend-item">
          <span
            class="legend-line"
            :style="{
              borderTopColor: s.color,
              borderTopStyle: s.isTotal ? 'dashed' : 'solid',
            }"
          ></span>
          <span>{{ s.label }}</span>
          <button class="legend-remove" title="移出对比" @click="toggleChannel(s.key)">×</button>
        </span>
      </div>
    </div>
  </div>

  <!-- 各渠道留存明细表 -->
  <div class="panel-card">
    <div class="panel-header">
      <span>📋 各注册渠道充值留存明细表</span>
      <span class="panel-note">点击表头可排序 · 点击行可快速勾选/取消对比曲线</span>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th style="width: 42px; text-align: center">对比</th>
            <th>注册渠道 (registerChannelName)</th>
            <th class="text-right sortable-th" @click="handleSort('registerCount')">
              注册人数{{ sortIndicator('registerCount') }}
            </th>
            <th class="text-right sortable-th" @click="handleSort('firstDepositCount')">
              首充人数{{ sortIndicator('firstDepositCount') }}
            </th>
            <th class="text-right sortable-th" @click="handleSort('conversionRate')">
              首充率{{ sortIndicator('conversionRate') }}
            </th>
            <th
              v-for="b in buckets"
              :key="`th-${b.key}`"
              class="text-right sortable-th"
              :title="b.label"
              @click="handleSort(b.key)"
            >
              {{ b.shortLabel }}{{ sortIndicator(b.key) }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!retention || (allChannels.length === 0 && !summaryRow)">
            <td :colspan="5 + buckets.length" class="empty-cell">暂无渠道留存数据</td>
          </tr>

          <!-- 汇总基准行 -->
          <tr
            v-if="summaryRow"
            class="summary-row"
            @click="toggleChannel(TOTAL_KEY)"
          >
            <td style="text-align: center">
              <input
                type="checkbox"
                :checked="selectedChannels.includes(TOTAL_KEY)"
                @click.stop="toggleChannel(TOTAL_KEY)"
              />
            </td>
            <td class="font-bold">
              <span
                class="chip-dot inline-dot"
                :style="{
                  background: selectedChannels.includes(TOTAL_KEY)
                    ? getColorForKey(TOTAL_KEY)
                    : '#475569',
                }"
              ></span>
              {{ summaryRow.channelName }}
            </td>
            <td class="text-right mono font-bold">{{ formatNumberWithCommas(summaryRow.registerCount) }}</td>
            <td class="text-right mono font-bold highlight-blue">
              {{ formatNumberWithCommas(summaryRow.firstDepositCount) }}
            </td>
            <td class="text-right mono text-emerald">
              {{ formatRatioValue(summaryRow.conversionRate) }}
            </td>
            <td
              v-for="b in buckets"
              :key="`sum-${b.key}`"
              class="text-right mono"
            >
              <template v-if="getRate(summaryRow, b.key) !== null">
                <div :class="rateCellClass(getRate(summaryRow, b.key))">
                  {{ formatRatioValue(getRate(summaryRow, b.key) || 0) }}
                </div>
                <div class="cell-sub">
                  {{ getCount(summaryRow, b.key) }}/{{ getEligible(summaryRow, b.key) }}
                </div>
              </template>
              <span v-else class="text-muted">-</span>
            </td>
          </tr>

          <!-- 各渠道明细行 -->
          <tr
            v-for="ch in filteredChannels"
            :key="ch.channelName"
            class="clickable-row"
            :class="{ 'row-selected': selectedChannels.includes(ch.channelName) }"
            @click="toggleChannel(ch.channelName)"
          >
            <td style="text-align: center">
              <input
                type="checkbox"
                :checked="selectedChannels.includes(ch.channelName)"
                @click.stop="toggleChannel(ch.channelName)"
              />
            </td>
            <td class="font-bold">
              <span
                class="chip-dot inline-dot"
                :style="{
                  background: selectedChannels.includes(ch.channelName)
                    ? getColorForKey(ch.channelName)
                    : '#334155',
                }"
              ></span>
              {{ ch.channelName }}
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(ch.registerCount) }}</td>
            <td class="text-right mono highlight-blue">
              {{ formatNumberWithCommas(ch.firstDepositCount) }}
            </td>
            <td class="text-right mono text-emerald">{{ formatRatioValue(ch.conversionRate) }}</td>
            <td
              v-for="b in buckets"
              :key="`${ch.channelName}-${b.key}`"
              class="text-right mono"
            >
              <template v-if="getRate(ch, b.key) !== null">
                <div :class="rateCellClass(getRate(ch, b.key))">
                  {{ formatRatioValue(getRate(ch, b.key) || 0) }}
                </div>
                <div class="cell-sub">
                  {{ getCount(ch, b.key) }}/{{ getEligible(ch, b.key) }}
                </div>
              </template>
              <span v-else class="text-muted">-</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.header-left-group {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.selector-body {
  padding: 10px 14px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.selector-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.channel-search {
  width: 220px;
}
.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 112px;
  overflow-y: auto;
}
.channel-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #334155;
  font-size: 11.5px;
  cursor: pointer;
}
.channel-chip:hover {
  border-color: #64748b;
  color: #0f172a;
}
.channel-chip.active {
  background: rgba(37, 99, 235, 0.22);
  border-color: #3b82f6;
  color: #0f172a;
  font-weight: 600;
}
.chip-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  display: inline-block;
}
.inline-dot {
  margin-right: 6px;
  vertical-align: middle;
}
.chip-count {
  font-size: 10.5px;
  color: #64748b;
}
.channel-chip.active .chip-count {
  color: #1d4ed8;
}

.chart-wrap {
  padding: 12px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.chart-stage {
  position: relative;
  width: 100%;
}
.retention-svg {
  width: 100%;
  height: auto;
  max-height: 320px;
  display: block;
}
.chart-tooltip {
  position: absolute;
  top: 12px;
  right: 16px;
  min-width: 230px;
  max-width: 310px;
  background: rgba(255,255,255,0.96);
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 9px 11px;
  box-shadow: 0 10px 26px rgba(15,23,42,0.12);
  pointer-events: none;
  z-index: 5;
}
.chart-tooltip.tooltip-left {
  right: auto;
  left: 60px;
}
.tooltip-title {
  font-size: 12px;
  font-weight: 700;
  color: #0f172a;
  margin-bottom: 6px;
  padding-bottom: 5px;
  border-bottom: 1px solid #e2e8f0;
}
.tooltip-sub {
  font-weight: 400;
  color: #64748b;
  font-size: 11px;
}
.tooltip-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 11.5px;
  padding: 2px 0;
}
.tooltip-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #1e293b;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tooltip-val {
  white-space: nowrap;
  color: #0f172a;
}

.chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 6px;
  border-top: 1px solid #e2e8f0;
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: #334155;
  background: #f8fafc;
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid #e2e8f0;
}
.legend-line {
  width: 16px;
  height: 0;
  border-top-width: 2.5px;
  display: inline-block;
}
.legend-remove {
  border: none;
  background: transparent;
  color: #64748b;
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  padding: 0 2px;
}
.legend-remove:hover {
  color: #dc2626;
}

.sortable-th {
  cursor: pointer;
  user-select: none;
}
.sortable-th:hover {
  color: #0f172a;
}
.summary-row {
  background: rgba(219,234,254,0.7);
  cursor: pointer;
}
.clickable-row {
  cursor: pointer;
}
.row-selected {
  background: rgba(37, 99, 235, 0.12);
}
.cell-sub {
  font-size: 10px;
  color: #64748b;
  margin-top: 1px;
}
</style>
