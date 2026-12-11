<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, getExcelColName, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import GiftLineChart from './giftCharts/GiftLineChart.vue'
import Tab6RetentionUsersDialog from './Tab6RetentionUsersDialog.vue'
import { SERIES_COLORS } from './giftCharts/chartUtils'

/**
 * 运营数据分析 · 充值分层与留存：每日充值金额分层人数（含 / 扣除当天首充）、每日活跃会员数对比（4 组，带 7 日均线）、
 * 四种留存（D+1 ~ D+15）
 */

type RetentionKind = 'base' | 'newId' | 'lostBack' | 'firstDeposit'
interface RetentionRow {
  date: string
  base: number
  days: (number | null)[]
}
interface ActiveGroup {
  key: string
  label: string
  desc: string
  values: number[]
  ma7: number[]
}
interface TierReport {
  /** 数据端旧版本没有 */
  activeGroups?: ActiveGroup[]
  tiers: { key: string; label: string }[]
  days: string[]
  tierCounts: number[][]
  tierCountsExFirst: number[][]
  dayTotals: { users: number; amount: number; firstUsers: number }[]
  retention: Record<RetentionKind, RetentionRow[]>
  today: string
}

const props = defineProps<{
  data: TierReport | null
  loading: boolean
  siteId: string
  startDate: string
  endDate: string
}>()

const report = computed(() => (props.data && Array.isArray(props.data.days) ? props.data : null))

// ===== 分层勾选（存本机）；颜色按分层固定，不随勾选变 =====
const TIER_KEY = 'tab6RechargeTiersV2'
function loadTiers(): string[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(TIER_KEY) || 'null')
    return Array.isArray(v) ? v : null
  } catch {
    return null
  }
}
/**
 * 各站展示哪些档（数据端分档的 key，多个 key 合成一档）：201 从 1万起、100万以上合并；106 从 5万起、细到 500万。
 * 数据端旧版本没有的 key 自动跳过，单 key 的名字用数据端返回的
 */
type TierGroup = { keys: string[]; label?: string }
const DEFAULT_TIER_GROUPS: TierGroup[] = [
  { keys: ['1w'] },
  { keys: ['3w'] },
  { keys: ['5w'] },
  { keys: ['10w'] },
  { keys: ['30w'] },
  { keys: ['50w'] },
  { keys: ['100w', '300w', '500w'], label: '100万以上' },
]
const SITE_TIER_GROUPS: Record<string, TierGroup[]> = {
  '201': DEFAULT_TIER_GROUPS,
  '106': [{ keys: ['5w'] }, { keys: ['10w'] }, { keys: ['30w'] }, { keys: ['50w'] }, { keys: ['100w'] }, { keys: ['300w'] }, { keys: ['500w'] }],
}
const selectedTiers = ref<string[] | null>(loadTiers())
const activeTiers = computed(() => {
  const all = report.value?.tiers ?? []
  const shown = (SITE_TIER_GROUPS[props.siteId] ?? DEFAULT_TIER_GROUPS)
    .map((g) => {
      const idx = g.keys.map((k) => all.findIndex((t) => t.key === k)).filter((i) => i >= 0)
      if (!idx.length) return null
      return { key: g.keys.join('+'), label: g.label ?? all[idx[0]].label, idx }
    })
    .filter((t): t is { key: string; label: string; idx: number[] } => !!t)
    .map((t, k) => ({ ...t, color: SERIES_COLORS[k % SERIES_COLORS.length] }))
  const sel = selectedTiers.value ?? shown.map((t) => t.key)
  return shown.map((t) => ({ ...t, on: sel.includes(t.key) }))
})
const tierValue = (row: number[] | undefined, idx: number[]) => idx.reduce((a, i) => a + (row?.[i] ?? 0), 0)
function toggleTier(key: string) {
  const cur = activeTiers.value.filter((t) => t.on).map((t) => t.key)
  selectedTiers.value = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]
}
watch(selectedTiers, (v) => {
  try {
    localStorage.setItem(TIER_KEY, JSON.stringify(v))
  } catch {}
})

const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const categories = computed(() => (report.value?.days ?? []).map(shortDate))
const seriesOf = (counts: number[][] | undefined) =>
  activeTiers.value
    .filter((t) => t.on)
    .map((t) => ({ name: t.label, color: t.color, values: (counts ?? []).map((row) => tierValue(row, t.idx)) }))
const tierSeries = computed(() => seriesOf(report.value?.tierCounts))
const tierSeriesExFirst = computed(() => seriesOf(report.value?.tierCountsExFirst))
const fmtCount = (v: number) => `${formatNumberWithCommas(v)} 人`

// ===== 每日活跃会员数对比 =====
const activeGroups = computed(() => report.value?.activeGroups ?? [])
/** 四组放一张图对比（同一组颜色和下面各自的图一致）；线尾标签位置窄，用短名 */
const ACTIVE_SHORT: Record<string, string> = { pay: '① 充值', payExFirst: '② 充值-首充', any: '③ 任一', anyExFirst: '④ 任一-首充' }
const activeCompareSeries = computed(() =>
  activeGroups.value.map((g, i) => ({ name: ACTIVE_SHORT[g.key] ?? g.label, values: g.values, color: SERIES_COLORS[i % SERIES_COLORS.length] }))
)
const activeSeriesOf = (g: ActiveGroup, i: number) => [
  { name: '活跃会员数', values: g.values, color: SERIES_COLORS[i % SERIES_COLORS.length] },
  { name: '7日均线', values: g.ma7, color: '#64748b', dashed: true },
]
const fmtActive = (v: number) => `${formatNumberWithCommas(Math.round(v * 10) / 10)} 人`

// ===== 留存 =====
const RETENTION_TABS: { id: RetentionKind; label: string; baseLabel: string; desc: string }[] = [
  {
    id: 'base',
    label: '🔵 基准留存',
    baseLabel: '充值ID',
    desc: '基准 = 当天有充值（金额 > 0）的所有会员；D+N = 这批人在第 N 天有没有再充值。占比 = 再充值人数 ÷ 基准人数。',
  },
  {
    id: 'newId',
    label: '🟢 新增ID留存',
    baseLabel: '新增ID',
    desc: '基准 = 当天有充值、但前一天没充值的会员（相比昨天新出现的充值ID，不等于首充，可能是沉寂后回来的老会员）；D+N 同上。',
  },
  {
    id: 'lostBack',
    label: '🟠 隔天流失回流',
    baseLabel: '隔天流失',
    desc: '基准 = 当天有充值、次日（D+1）没充值的会员（隔天流失）；D+2 ~ D+15 = 这批人哪天回来充值了。D+1 按定义固定为 0。占比 = 回流人数 ÷ 隔天流失人数。',
  },
  {
    id: 'firstDeposit',
    label: '🟣 首充留存',
    baseLabel: '首充ID',
    desc: '基准 = 当天首充的会员（会员列表里的首充时间）；D+N = 这批人在第 N 天有没有再充值。比基准留存更能看出新会员的留存质量。',
  },
]
const retentionTab = ref<RetentionKind>('base')
// 留存的折线图 / 表格全屏查看（铺满窗口，Esc 退出）
const retFullscreen = ref<'chart' | 'table' | null>(null)
const winHeight = ref(window.innerHeight)
const retChartHeight = computed(() => (retFullscreen.value === 'chart' ? Math.max(300, winHeight.value - 170) : 300))
const onWinResize = () => (winHeight.value = window.innerHeight)
const onRetKeydown = (e: KeyboardEvent) => {
  if (e.key === 'Escape' && retFullscreen.value) retFullscreen.value = null
}
onMounted(() => {
  window.addEventListener('resize', onWinResize)
  window.addEventListener('keydown', onRetKeydown)
})
onUnmounted(() => {
  window.removeEventListener('resize', onWinResize)
  window.removeEventListener('keydown', onRetKeydown)
})
const retentionMeta = computed(() => RETENTION_TABS.find((t) => t.id === retentionTab.value) ?? RETENTION_TABS[0])
const retentionRows = computed(() => report.value?.retention?.[retentionTab.value] ?? [])
const showPct = ref(true)
/** 留存看几天（数据端旧版本是 7 天） */
const retDays = computed(() => Math.max(0, ...(report.value?.retention?.base ?? []).map((r) => r.days.length)) || 15)

const ratio = (n: number | null, base: number) => (n === null || base <= 0 ? null : n / base)
/** 平均行：每个 D+N 只算已经到了的日期，按人数加权 */
const retentionAvg = computed(() => {
  const rows = retentionRows.value
  return Array.from({ length: retDays.value }, (_, k) => {
    let n = 0
    let base = 0
    for (const r of rows) {
      const v = r.days[k]
      if (v === null || v === undefined) continue
      n += v
      base += r.base
    }
    return base > 0 ? n / base : null
  })
})

/** 占比热力：单色蓝阶（浅 → 深），深色底配白字 */
const HEAT = ['#eef5fd', '#cde2fb', '#9ec5f4', '#6da7ec', '#3987e5', '#256abf']
function heatStyle(p: number | null) {
  if (p === null) return {}
  const idx = Math.min(HEAT.length - 1, Math.floor(p / 0.1))
  return { background: HEAT[idx], color: idx >= 4 ? '#ffffff' : '#0f172a' }
}
const pctText = (p: number | null) => (p === null ? '' : `${(p * 100).toFixed(2)}%`)
/** 留存折线：横轴日期，D+1 ~ D+15 各一条线，跟着上面的分类和占比 / 人数切换；还没到的天断开。
 *  隔天流失回流的 D+1 按定义都是 0，不画。线太多，默认只显示几条关键的，点图例可开；
 *  颜色只有 8 个，D+9 起用虚线区分 */
const RET_KEY_DAYS = [1, 3, 7, 15]
const retHiddenNames = computed(() => Array.from({ length: retDays.value }, (_, k) => k + 1).filter((d) => !RET_KEY_DAYS.includes(d)).map((d) => `D+${d}`))
const retentionCategories = computed(() => retentionRows.value.map((r) => shortDate(r.date)))
const retentionSeries = computed(() =>
  Array.from({ length: retDays.value }, (_, k) => ({
    name: `D+${k + 1}`,
    color: SERIES_COLORS[(k < SERIES_COLORS.length ? k : k - SERIES_COLORS.length + 1) % SERIES_COLORS.length],
    dashed: k >= SERIES_COLORS.length,
    values: retentionRows.value.map((r) => {
      const n = r.days[k]
      if (n === null || n === undefined) return null
      return showPct.value ? ratio(n, r.base) : n
    }),
  })).filter((_, k) => !(retentionTab.value === 'lostBack' && k === 0))
)
const fmtRetention = (v: number) => (showPct.value ? pctText(v) : `${formatNumberWithCommas(v)} 人`)
const axisRetention = (v: number) => (showPct.value ? `${Number((v * 100).toFixed(2))}%` : formatNumberWithCommas(v))
function cellText(n: number | null, base: number) {
  if (n === null) return '-'
  return showPct.value ? pctText(ratio(n, base)) : formatNumberWithCommas(n)
}
function cellTitle(n: number | null, base: number, k: number) {
  if (n === null) return `D+${k + 1} 还没到`
  return `D+${k + 1}：${formatNumberWithCommas(n)} / ${formatNumberWithCommas(base)} 人（${pctText(ratio(n, base))}），点击看会员`
}

// 点格子看会员：k = 0 是基准人数，k ≥ 1 是 D+k
const retUsersDialog = ref<{ date: string; k: number } | null>(null)
function openRetUsers(date: string, k: number, n: number | null, base: number) {
  if (base <= 0 || (k > 0 && n === null)) return
  retUsersDialog.value = { date, k }
}

// ===== 导出 =====
function stamp() {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
}
function exportExcel() {
  const r = report.value
  if (!r) return
  const range = `${props.startDate} ~ ${props.endDate}`
  const tierSheet = (title: string, counts: number[][]) => {
    const tiers = activeTiers.value
    const head: ExcelCellItem[] = ['日期', ...tiers.map((t) => t.label), '合计'].map((h) => ({ value: h, isHeader: true }))
    const rows = r.days.map((d, i) => {
      const vals = tiers.map((t) => tierValue(counts[i], t.idx))
      return [d, ...vals, vals.reduce((a, b) => a + b, 0)]
    })
    const widths = [12, ...tiers.map(() => 12), 10]
    const last = getExcelColName(widths.length - 1)
    return buildWorksheetXml([[{ value: `${title}（${props.siteId}）　｜　${range}`, isHeader: true }], head, ...rows], widths, 1, [`A1:${last}1`], 22, 2)
  }
  const retentionSheet = (t: (typeof RETENTION_TABS)[number]) => {
    const n = retDays.value
    const head: ExcelCellItem[] = ['日期', t.baseLabel, ...Array.from({ length: n }, (_, k) => `D+${k + 1}`), ...Array.from({ length: n }, (_, k) => `D+${k + 1} 占比`)].map(
      (h) => ({ value: h, isHeader: true })
    )
    const rows = r.retention[t.id].map((row) => [
      row.date,
      row.base,
      ...row.days.map((n) => (n === null ? '-' : n)),
      ...row.days.map((n) => pctText(ratio(n, row.base)) || '-'),
    ])
    const widths = [12, 10, ...Array.from({ length: n * 2 }, () => 10)]
    const last = getExcelColName(widths.length - 1)
    return buildWorksheetXml(
      [[{ value: `${t.label.slice(2).trim()}（${props.siteId}）　｜　${range}　｜　${t.desc}`, isHeader: true }], head, ...rows],
      widths,
      1,
      [`A1:${last}1`],
      22,
      2
    )
  }
  const activeSheet = (groups: ActiveGroup[]) => {
    const head: ExcelCellItem[] = ['日期', ...groups.flatMap((g) => [g.label, `${g.label.slice(0, 1)} 7日均线`])].map((h) => ({ value: h, isHeader: true }))
    const rows = r.days.map((d, i) => [d, ...groups.flatMap((g) => [g.values[i], g.ma7[i]])])
    const widths = [12, ...groups.flatMap(() => [24, 12])]
    const last = getExcelColName(widths.length - 1)
    const notes = groups.map((g) => [g.label, g.desc])
    return buildWorksheetXml(
      [[{ value: `每日活跃会员数对比（${props.siteId}）　｜　${range}　｜　有投注 = 当天有打码返水记录`, isHeader: true }], head, ...rows, [], ...notes],
      widths,
      1,
      [`A1:${last}1`],
      22,
      2
    )
  }
  triggerMultiSheetXlsxDownload(
    [
      { name: '充值分层', xml: tierSheet('每日充值金额分层人数', r.tierCounts) },
      { name: '充值分层(扣除首充)', xml: tierSheet('每日充值金额分层人数（扣除当日首充）', r.tierCountsExFirst) },
      ...(r.activeGroups?.length ? [{ name: '每日活跃会员数', xml: activeSheet(r.activeGroups) }] : []),
      ...RETENTION_TABS.map((t) => ({ name: t.label.slice(2).trim(), xml: retentionSheet(t) })),
    ],
    `充值分层与留存_${props.siteId}_${stamp()}.xlsx`
  )
}
</script>

<template>
  <div class="tier-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>💰 每日充值金额分层趋势 · 每个会员当天成功充值合计落在哪一档</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="!report" @click="exportExcel">📥 导出</button>
        </div>
      </div>
      <div class="tier-pick">
        <span class="tool-label">充值分层</span>
        <button
          v-for="t in activeTiers"
          :key="t.key"
          class="tier-chip"
          :class="{ on: t.on }"
          :style="t.on ? { borderColor: t.color } : {}"
          @click="toggleTier(t.key)"
        >
          <i class="tier-dot" :style="{ background: t.on ? t.color : '#cbd5e1' }"></i>{{ t.label }}
        </button>
      </div>
      <div v-if="!report" class="empty-box">{{ loading ? '查询中...' : '选好日期后点「刷新分析」' }}</div>
      <template v-else>
        <div class="chart-block">
          <div class="chart-title">每日充值金额分层 ID 数量</div>
          <GiftLineChart :categories="categories" :series="tierSeries" :format="fmtCount" :height="300" />
        </div>
        <div class="chart-block">
          <div class="chart-title">每日充值金额分层 ID 数量（扣除当日首充ID）</div>
          <div class="chart-sub">口径和上面一样，只是把当天首充的会员（会员列表里的首充时间）从当天的分层里去掉，只看老会员的充值分层变化。</div>
          <GiftLineChart :categories="categories" :series="tierSeriesExFirst" :format="fmtCount" :height="300" />
        </div>
      </template>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>👥 每日活跃会员数对比</span>
      </div>
      <div v-if="!report" class="empty-box">{{ loading ? '查询中...' : '选好日期后点「刷新分析」' }}</div>
      <div v-else-if="activeGroups.length === 0" class="empty-box">查数据的程序还是旧版本，更新后才有每日活跃会员数</div>
      <template v-else>
        <div class="chart-block">
          <div class="chart-title">四组对比</div>
          <div class="chart-sub">① 有充值　② 有充值、排除首充　③ 充值 / 提现 / 投注任一　④ 同 ③、排除首充</div>
          <GiftLineChart :categories="categories" :series="activeCompareSeries" :format="fmtActive" :height="300" />
        </div>
        <div class="active-grid">
          <div v-for="(g, i) in activeGroups" :key="g.key" class="chart-block">
            <div class="chart-title">{{ g.label }}（含7日均线）</div>
            <div class="chart-sub">{{ g.desc }}</div>
            <GiftLineChart :categories="categories" :series="activeSeriesOf(g, i)" :format="fmtActive" :height="240" />
          </div>
        </div>
      </template>
      <div class="panel-note">
        首充 = 会员列表里的首充时间在当天；提现 = 当天发起过提现（不管成没成功）；没有投注明细，「有投注」按当天有「打码返水」记录算（返水跟着投注实时生成，不返水的游戏会漏算）。
        7日均线 = 当天和前 6 天的平均。测试号不算。
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📅 留存统计 · D+1 ~ D+{{ retDays }} 再充值</span>
        <div class="header-tools">
          <div class="seg">
            <button :class="{ active: showPct }" @click="showPct = true">占比</button>
            <button :class="{ active: !showPct }" @click="showPct = false">人数</button>
          </div>
        </div>
      </div>
      <div class="mode-tabs ret-tabs">
        <button v-for="t in RETENTION_TABS" :key="t.id" class="mode-tab" :class="{ active: retentionTab === t.id }" @click="retentionTab = t.id">
          {{ t.label }}
        </button>
      </div>
      <div class="ret-desc">{{ retentionMeta.desc }}</div>
      <div v-if="retentionRows.length > 0" class="chart-block" :class="{ 'ret-fs': retFullscreen === 'chart' }">
        <div class="chart-title ret-fs-head">
          <span>{{ retentionMeta.label.slice(2).trim() }} · D+1 ~ D+{{ retDays }} 每日{{ showPct ? '留存率' : '再充值人数' }}</span>
          <button class="fs-btn" @click="retFullscreen = retFullscreen === 'chart' ? null : 'chart'">
            {{ retFullscreen === 'chart' ? '✕ 退出全屏（Esc）' : '⛶ 全屏' }}
          </button>
        </div>
        <div class="chart-sub">横轴是基准日期，每条线是这批人第 N 天的{{ showPct ? '再充值占比' : '再充值人数' }}；还没到的天不画<template v-if="retentionTab === 'lostBack'">；D+1 按定义都是 0，不画</template>。</div>
        <GiftLineChart
          :categories="retentionCategories"
          :key="retDays"
          :series="retentionSeries"
          :initial-hidden="retHiddenNames"
          :format="fmtRetention"
          :axis-format="axisRetention"
          :height="retChartHeight"
        />
      </div>
      <div class="ret-table-box" :class="{ 'ret-fs': retFullscreen === 'table' }">
      <div class="ret-fs-head ret-table-head">
        <span v-if="retFullscreen === 'table'" class="chart-title">{{ retentionMeta.label.slice(2).trim() }} · D+1 ~ D+{{ retDays }} {{ showPct ? '留存率' : '再充值人数' }}</span>
        <button class="fs-btn" @click="retFullscreen = retFullscreen === 'table' ? null : 'table'">
          {{ retFullscreen === 'table' ? '✕ 退出全屏（Esc）' : '⛶ 全屏查看表格' }}
        </button>
      </div>
      <div class="table-wrap">
        <table class="data-table ret-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">{{ retentionMeta.baseLabel }}</th>
              <th v-for="k in retDays" :key="k" class="text-center">D+{{ k }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="retentionRows.length === 0">
              <td :colspan="retDays + 2" class="empty-cell">{{ loading ? '查询中...' : '没有数据' }}</td>
            </tr>
            <tr v-for="row in retentionRows" :key="row.date">
              <td class="mono">{{ row.date }}</td>
              <td
                class="text-right mono font-bold"
                :class="{ clickable: row.base > 0 }"
                :title="row.base > 0 ? '点击看这批会员' : ''"
                @click="openRetUsers(row.date, 0, row.base, row.base)"
              >
                {{ formatNumberWithCommas(row.base) }}
              </td>
              <td
                v-for="(n, k) in row.days"
                :key="k"
                class="text-center mono heat"
                :class="{ muted: n === null, clickable: n !== null && row.base > 0 }"
                @click="openRetUsers(row.date, k + 1, n, row.base)"
                :style="heatStyle(ratio(n, row.base))"
                :title="cellTitle(n, row.base, k)"
              >
                {{ cellText(n, row.base) }}<small v-if="showPct && n !== null" class="ret-n">({{ formatNumberWithCommas(n) }})</small>
              </td>
            </tr>
          </tbody>
          <tfoot v-if="retentionRows.length > 0">
            <tr>
              <td class="font-bold">加权平均</td>
              <td class="text-right mono">{{ formatNumberWithCommas(retentionRows.reduce((s, r) => s + r.base, 0)) }}</td>
              <td v-for="(p, k) in retentionAvg" :key="k" class="text-center mono font-bold">{{ p === null ? '-' : pctText(p) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      </div>
      <div class="panel-note">
        「-」= 那天还没到。加权平均 = 各天再充值人数合计 ÷ 各天基准人数合计（只算已经到了的日期）。充值按到账日期，测试号不算。点基准人数或 D+N 格子能看这批会员和充值情况。
      </div>
    </div>
    <Tab6RetentionUsersDialog
      v-if="retUsersDialog"
      :key="`${retentionTab}-${retUsersDialog.date}-${retUsersDialog.k}`"
      :kind="retentionTab"
      :kind-label="retentionMeta.label.slice(2).trim()"
      :base-label="retentionMeta.baseLabel"
      :date="retUsersDialog.date"
      :k="retUsersDialog.k"
      @close="retUsersDialog = null"
    />
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.ret-fs-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ret-table-head {
  justify-content: flex-end;
  padding: 6px 12px;
}
.ret-fs .ret-table-head {
  justify-content: space-between;
  padding: 0 0 10px;
}
.ret-table td.clickable {
  cursor: pointer;
}
.ret-table td.clickable:hover {
  outline: 2px solid #2563eb;
  outline-offset: -2px;
}
.fs-btn {
  padding: 3px 10px;
  border-radius: 6px;
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.fs-btn:hover {
  background: #f1f5f9;
}
/* 全屏：铺满窗口，浅色背景 */
.ret-fs {
  position: fixed;
  inset: 0;
  z-index: 3000;
  background: #ffffff;
  padding: 16px 20px;
  overflow: auto;
  display: flex;
  flex-direction: column;
}
.ret-fs .table-wrap {
  flex: 1;
  max-height: none;
}
.tier-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.header-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.tier-pick {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 16px 0;
}

.tool-label {
  font-size: 12.5px;
  font-weight: 600;
  color: #475569;
  margin-right: 4px;
}

.tier-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border: 1px solid #e2e8f0;
  border-radius: 14px;
  background: #ffffff;
  color: #94a3b8;
  font-size: 12px;
  cursor: pointer;
}

.tier-chip.on {
  color: #0f172a;
  font-weight: 600;
}

.tier-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.chart-block {
  padding: 12px 16px 4px;
}

.chart-title {
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
  margin-bottom: 4px;
}

.chart-sub {
  font-size: 12px;
  color: #64748b;
  margin-bottom: 6px;
}

.active-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(520px, 1fr));
}

.empty-box {
  padding: 40px 16px;
  text-align: center;
  color: #94a3b8;
  font-size: 13px;
}

.seg {
  display: inline-flex;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  overflow: hidden;
}

.seg button {
  padding: 3px 10px;
  border: none;
  background: #ffffff;
  color: #475569;
  font-size: 12px;
  cursor: pointer;
}

.seg button.active {
  background: #2563eb;
  color: #ffffff;
}

.mode-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ret-tabs {
  padding: 10px 16px 0;
}

.mode-tab {
  padding: 5px 14px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  background: #ffffff;
  color: #475569;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.mode-tab.active {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.ret-desc {
  padding: 8px 16px;
  font-size: 12px;
  color: #475569;
}

.ret-table td.heat .ret-n {
  margin-left: 2px;
  font-size: 10px;
  opacity: 0.75;
}
.ret-table td.heat {
  min-width: 64px;
  white-space: nowrap;
}

.ret-table td.muted {
  color: #cbd5e1;
}

.ret-table tfoot td {
  background: #f1f5f9;
  border-top: 1px solid #cbd5e1;
}
</style>
