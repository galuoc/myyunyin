<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, getExcelColName, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'

/**
 * 运营数据分析 · 投注充值比：日期范围内有充值的会员，有效投注占充值的比例。
 * 充值、有效投注都来自后台会员综合报表（同一时间范围），测试会员已排除。
 * 数据端拉报表要一会儿，没拉完先回进度（pending），这里隔几秒自己再查，直到拉完
 */

interface BetRatioMember {
  userId: string
  account: string
  vipLevel: string
  tiers: string
  channelName: string
  registerChannel: string
  registerTime: string
  firstRechargeTime: string
  recharge: number
  rechargeTimes: number
  withdraw: number
  validBet: number
  bet: number
  winLose: number
  reward: number
}
type BetRatioData =
  | { pending: true; fetched: number; total: number }
  | { pending: false; members: BetRatioMember[]; testExcluded: number; reportRows: number; granularity: 'time' | 'day'; fetchedAt: number }

const props = defineProps<{
  data: any
  loading: boolean
  siteId: string
  startDate: string
  endDate: string
}>()

// ===== 没拉完就轮询 =====
const POLL_MS = 3000
const polled = ref<any>(null)
const pollError = ref('')
let pollTimer: ReturnType<typeof setTimeout> | null = null
const stopPoll = () => {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
}
/** 用发起查询时的日期轮询，页面上改了日期但没重查也不会串 */
function schedulePoll(startDate: string, endDate: string) {
  stopPoll()
  pollTimer = setTimeout(async () => {
    const res = await window.browserAPI.tab6.queryAnalytics({ menu: 'betRatio', startDate, endDate })
    if (!res.ok) {
      pollError.value = res.error
      return
    }
    polled.value = res.data
    if (res.data?.pending) schedulePoll(startDate, endDate)
  }, POLL_MS)
}
watch(
  () => props.data,
  (d) => {
    polled.value = null
    pollError.value = ''
    if (d?.pending) schedulePoll(props.startDate, props.endDate)
    else stopPoll()
  },
  { immediate: true }
)
onBeforeUnmount(stopPoll)

const current = computed<BetRatioData | null>(() => {
  const d = polled.value ?? props.data
  return d && (d.pending === true || Array.isArray(d.members)) ? d : null
})
const report = computed(() => (current.value && !current.value.pending ? current.value : null))
const progress = computed(() => (current.value?.pending ? current.value : null))

// ===== 比例 =====
const ratioOf = (m: BetRatioMember) => (m.recharge > 0 ? m.validBet / m.recharge : 0)
const ratio = (a: number, b: number) => (b > 0 ? a / b : null)
const pctText = (r: number | null) => (r === null ? '-' : `${(r * 100).toFixed(1)}%`)
const money = (v: number) => formatNumberWithCommas(Math.round(v * 100) / 100)

/** 比例分档（上限不含），单位 % */
const BUCKETS = [
  { label: '0（没投注）', min: 0, max: 0 },
  { label: '0 ~ 50%', min: 0, max: 50 },
  { label: '50% ~ 100%', min: 50, max: 100 },
  { label: '100% ~ 300%', min: 100, max: 300 },
  { label: '300% ~ 500%', min: 300, max: 500 },
  { label: '500% ~ 1000%', min: 500, max: 1000 },
  { label: '1000% 以上', min: 1000, max: Infinity },
]
function bucketIndex(m: BetRatioMember) {
  if (m.validBet <= 0) return 0
  const p = ratioOf(m) * 100
  const i = BUCKETS.findIndex((b, k) => k > 0 && p >= b.min && p < b.max)
  return i < 0 ? BUCKETS.length - 1 : i
}

const allMembers = computed(() => report.value?.members ?? [])

function sumUp(list: BetRatioMember[]) {
  return {
    count: list.length,
    recharge: list.reduce((s, m) => s + m.recharge, 0),
    validBet: list.reduce((s, m) => s + m.validBet, 0),
    rechargeTimes: list.reduce((s, m) => s + m.rechargeTimes, 0),
  }
}
const total = computed(() => sumUp(allMembers.value))
const median = computed(() => {
  const arr = allMembers.value.map(ratioOf).sort((a, b) => a - b)
  if (!arr.length) return null
  const mid = Math.floor(arr.length / 2)
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2
})
const bucketRows = computed(() => {
  const groups: BetRatioMember[][] = BUCKETS.map(() => [])
  for (const m of allMembers.value) groups[bucketIndex(m)].push(m)
  return BUCKETS.map((b, i) => ({ ...b, index: i, ...sumUp(groups[i]) }))
})

// ===== 筛选 / 排序（即时，不用重新查询） =====
const keyword = ref('')
const pickedBucket = ref<number | null>(null)
const ratioMin = ref<number | ''>('')
const ratioMax = ref<number | ''>('')
type SortKey = 'ratioAsc' | 'ratioDesc' | 'rechargeDesc' | 'validBetDesc'
const sortKey = ref<SortKey>('ratioAsc')
const SORTS: { id: SortKey; label: string }[] = [
  { id: 'ratioAsc', label: '比例 低→高' },
  { id: 'ratioDesc', label: '比例 高→低' },
  { id: 'rechargeDesc', label: '充值 多→少' },
  { id: 'validBetDesc', label: '有效投注 多→少' },
]
function pickBucket(i: number) {
  pickedBucket.value = pickedBucket.value === i ? null : i
}
const filterOn = computed(() => !!keyword.value.trim() || pickedBucket.value !== null || ratioMin.value !== '' || ratioMax.value !== '')
function clearFilters() {
  keyword.value = ''
  pickedBucket.value = null
  ratioMin.value = ''
  ratioMax.value = ''
}

const members = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const list = allMembers.value.filter((m) => {
    if (kw && !m.userId.includes(kw) && !m.account.toLowerCase().includes(kw)) return false
    if (pickedBucket.value !== null && bucketIndex(m) !== pickedBucket.value) return false
    const p = ratioOf(m) * 100
    if (ratioMin.value !== '' && p < ratioMin.value) return false
    if (ratioMax.value !== '' && p > ratioMax.value) return false
    return true
  })
  const by: Record<SortKey, (a: BetRatioMember, b: BetRatioMember) => number> = {
    ratioAsc: (a, b) => ratioOf(a) - ratioOf(b) || b.recharge - a.recharge,
    ratioDesc: (a, b) => ratioOf(b) - ratioOf(a) || b.recharge - a.recharge,
    rechargeDesc: (a, b) => b.recharge - a.recharge,
    validBetDesc: (a, b) => b.validBet - a.validBet,
  }
  return list.sort(by[sortKey.value])
})
const shown = computed(() => sumUp(members.value))

const ROW_HEIGHT = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom, scrollToTop } = useVirtualRows(members, ROW_HEIGHT)
watch([keyword, pickedBucket, ratioMin, ratioMax, sortKey, report], () => scrollToTop())

// ===== 导出 =====
const COLUMNS: { label: string; width: number; value: (m: BetRatioMember) => string | number }[] = [
  { label: '会员ID', width: 14, value: (m) => m.userId },
  { label: '账号', width: 22, value: (m) => m.account },
  { label: 'VIP', width: 8, value: (m) => m.vipLevel },
  { label: '分层', width: 12, value: (m) => m.tiers },
  { label: '注册渠道', width: 16, value: (m) => m.registerChannel },
  { label: '注册时间', width: 20, value: (m) => m.registerTime },
  { label: '首充时间', width: 20, value: (m) => m.firstRechargeTime },
  { label: '充值', width: 14, value: (m) => m.recharge },
  { label: '充值次数', width: 10, value: (m) => m.rechargeTimes },
  { label: '有效投注', width: 16, value: (m) => m.validBet },
  { label: '有效投注 / 充值', width: 14, value: (m) => pctText(ratioOf(m)) },
  { label: '输赢', width: 14, value: (m) => m.winLose },
  { label: '提现', width: 14, value: (m) => m.withdraw },
  { label: '优惠', width: 12, value: (m) => m.reward },
]
function exportExcel() {
  if (!report.value) return
  const range = `${props.startDate} ~ ${props.endDate}`
  const site = props.siteId ? `（${props.siteId}）` : ''
  const sumHead = ['比例分档', '人数', '占人数', '充值', '占充值', '有效投注', '组内比例'].map((v) => ({ value: v, isHeader: true }))
  const t = total.value
  const sumRows = [
    ...bucketRows.value.map((b) => [b.label, b.count, pctText(ratio(b.count, t.count)), b.recharge, pctText(ratio(b.recharge, t.recharge)), b.validBet, pctText(ratio(b.validBet, b.recharge))]),
    [{ value: '合计', isHeader: true }, t.count, '100%', t.recharge, '100%', t.validBet, pctText(ratio(t.validBet, t.recharge))],
  ]
  const sumTitle = `投注充值比分档${site}　｜　${range}　｜　整体 ${pctText(ratio(t.validBet, t.recharge))}　中位数 ${pctText(median.value)}`
  const head: ExcelCellItem[] = COLUMNS.map((c) => ({ value: c.label, isHeader: true }))
  const rows = members.value.map((m) => COLUMNS.map((c) => c.value(m)))
  const widths = COLUMNS.map((c) => c.width)
  const title = `投注充值比会员明细${site}　｜　${range}${filterOn.value ? '　｜　已筛选' : ''}`
  const now = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  triggerMultiSheetXlsxDownload(
    [
      { name: '分档汇总', xml: buildWorksheetXml([[{ value: sumTitle, isHeader: true }], sumHead, ...sumRows], [16, 10, 10, 16, 10, 18, 12], 1, ['A1:G1'], 22, 2) },
      { name: '会员明细', xml: buildWorksheetXml([[{ value: title, isHeader: true }], head, ...rows], widths, 1, [`A1:${getExcelColName(widths.length - 1)}1`], 22, 2) },
    ],
    `投注充值比_${props.siteId || ''}_${now}.xlsx`
  )
}

const fetchedAtText = computed(() =>
  report.value ? new Date(report.value.fetchedAt + 7 * 3600_000).toISOString().slice(11, 16) : ''
)
</script>

<template>
  <div class="br-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🎲 投注充值比 · 日期范围内有充值的会员，有效投注占充值多少</span>
        <button class="btn-mini" :disabled="!report" @click="exportExcel">📥 导出</button>
      </div>

      <div v-if="pollError" class="empty-box br-bad">{{ pollError }}</div>
      <div v-else-if="progress" class="empty-box">
        正在从后台拉会员综合报表… 已拉 {{ formatNumberWithCommas(progress.fetched) }}{{ progress.total ? ` / ${formatNumberWithCommas(progress.total)}` : '' }} 行，拉完自动显示
        <div v-if="progress.total" class="br-bar"><i :style="{ width: `${Math.min(100, (progress.fetched / progress.total) * 100)}%` }"></i></div>
      </div>
      <div v-else-if="!report" class="empty-box">{{ loading ? '查询中...' : '选择日期区间后点击「刷新分析」（如提示无数据，需先升级数据端）' }}</div>
      <template v-else>
        <div class="br-kpis">
          <div class="br-kpi"><span>充值人数</span><b>{{ formatNumberWithCommas(total.count) }}</b><small>已排除测试会员 {{ formatNumberWithCommas(report.testExcluded) }} 个</small></div>
          <div class="br-kpi"><span>充值</span><b>{{ money(total.recharge) }}</b><small>{{ formatNumberWithCommas(total.rechargeTimes) }} 笔</small></div>
          <div class="br-kpi"><span>有效投注</span><b>{{ money(total.validBet) }}</b><small>人均 {{ money(total.count ? total.validBet / total.count : 0) }}</small></div>
          <div class="br-kpi accent"><span>有效投注 / 充值 · 整体</span><b>{{ pctText(ratio(total.validBet, total.recharge)) }}</b><small>总有效投注 ÷ 总充值</small></div>
          <div class="br-kpi"><span>有效投注 / 充值 · 中位数</span><b>{{ pctText(median) }}</b><small>一半会员低于这个比例</small></div>
          <div class="br-kpi"><span>充了没投注</span><b>{{ formatNumberWithCommas(bucketRows[0].count) }}</b><small>占 {{ pctText(ratio(bucketRows[0].count, total.count)) }} · 充值 {{ money(bucketRows[0].recharge) }}</small></div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>有效投注 / 充值</th>
                <th class="text-right">人数</th>
                <th class="text-right">占人数</th>
                <th class="text-right">充值</th>
                <th class="text-right">占充值</th>
                <th class="text-right">有效投注</th>
                <th class="text-right">组内比例</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="b in bucketRows" :key="b.label" class="br-click" :class="{ picked: pickedBucket === b.index }" title="点击只看这一档的会员" @click="pickBucket(b.index)">
                <td>{{ b.label }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(b.count) }}</td>
                <td class="text-right mono">{{ pctText(ratio(b.count, total.count)) }}</td>
                <td class="text-right mono highlight-blue">{{ money(b.recharge) }}</td>
                <td class="text-right mono">{{ pctText(ratio(b.recharge, total.recharge)) }}</td>
                <td class="text-right mono">{{ money(b.validBet) }}</td>
                <td class="text-right mono font-bold">{{ pctText(ratio(b.validBet, b.recharge)) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr class="br-total">
                <td>合计</td>
                <td class="text-right mono">{{ formatNumberWithCommas(total.count) }}</td>
                <td class="text-right mono">100%</td>
                <td class="text-right mono">{{ money(total.recharge) }}</td>
                <td class="text-right mono">100%</td>
                <td class="text-right mono">{{ money(total.validBet) }}</td>
                <td class="text-right mono">{{ pctText(ratio(total.validBet, total.recharge)) }}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </template>
    </div>

    <div v-if="report" class="panel-card">
      <div class="panel-header">
        <span>👤 会员明细 · 点上面的分档可以只看那一档</span>
      </div>
      <div class="br-filters">
        <input v-model="keyword" class="br-input" placeholder="搜会员ID / 账号" />
        <span class="br-label">比例</span>
        <input v-model.number="ratioMin" type="number" class="br-input br-num" placeholder="不限" />
        <span class="br-hint">% ~</span>
        <input v-model.number="ratioMax" type="number" class="br-input br-num" placeholder="不限" />
        <span class="br-hint">%</span>
        <span v-if="pickedBucket !== null" class="br-tag">分档：{{ BUCKETS[pickedBucket].label }}</span>
        <button v-if="filterOn" class="btn-mini" @click="clearFilters">清空筛选</button>
        <span class="br-label">排序</span>
        <select v-model="sortKey" class="select-input">
          <option v-for="s in SORTS" :key="s.id" :value="s.id">{{ s.label }}</option>
        </select>
        <span class="br-hint br-right">
          {{ formatNumberWithCommas(shown.count) }} 人 · 充值 {{ money(shown.recharge) }} · 有效投注 {{ money(shown.validBet) }} · 比例 {{ pctText(ratio(shown.validBet, shown.recharge)) }}
        </span>
      </div>
      <div ref="containerRef" class="table-wrap br-list" @scroll="onScroll">
        <table class="data-table br-table">
          <thead>
            <tr>
              <th>#</th>
              <th>会员ID</th>
              <th>账号</th>
              <th>VIP</th>
              <th>分层</th>
              <th>注册渠道</th>
              <th>首充时间</th>
              <th class="text-right">充值</th>
              <th class="text-right">充值次数</th>
              <th class="text-right">有效投注</th>
              <th class="text-right">有效投注 / 充值</th>
              <th class="text-right">输赢</th>
              <th class="text-right">提现</th>
              <th class="text-right">优惠</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!members.length">
              <td colspan="14" class="empty-cell">没有符合条件的会员</td>
            </tr>
            <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="14"></td></tr>
            <tr v-for="{ row: m, index: i } in visibleRows" :key="m.userId" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="text-muted mono">{{ i + 1 }}</td>
              <td class="mono font-bold">{{ m.userId }}</td>
              <td>{{ m.account }}</td>
              <td>{{ m.vipLevel || '-' }}</td>
              <td>{{ m.tiers || '-' }}</td>
              <td>{{ m.registerChannel || '-' }}</td>
              <td class="mono">{{ m.firstRechargeTime || '-' }}</td>
              <td class="text-right mono highlight-blue">{{ money(m.recharge) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(m.rechargeTimes) }}</td>
              <td class="text-right mono">{{ money(m.validBet) }}</td>
              <td class="text-right mono font-bold" :class="{ 'text-red': m.validBet <= 0 }">{{ pctText(ratioOf(m)) }}</td>
              <td class="text-right mono" :class="m.winLose >= 0 ? 'text-emerald' : 'text-red'">{{ money(m.winLose) }}</td>
              <td class="text-right mono highlight-amber">{{ money(m.withdraw) }}</td>
              <td class="text-right mono">{{ money(m.reward) }}</td>
            </tr>
            <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td colspan="14"></td></tr>
          </tbody>
        </table>
      </div>
      <div class="panel-note">
        数据来自后台「会员综合报表」，充值、有效投注、输赢、提现、优惠都是所选日期范围内的数（{{ report.granularity === 'day' ? '按日期' : '按 00:00:00 ~ 23:59:59' }}查），只列这段时间有充值的会员，测试会员已排除；
        有效投注 / 充值 = 有效投注 ÷ 充值，整体比例 = 总有效投注 ÷ 总充值。数据端拉一次报表缓存 10 分钟（本次 {{ fetchedAtText }} 拉的），同一日期范围 10 分钟内重查不会更新。
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>
<style scoped>
.br-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.empty-box {
  padding: 40px 16px;
  text-align: center;
  color: #64748b;
  font-size: 13px;
}
.br-bad {
  color: #dc2626;
}
.br-bar {
  width: 280px;
  height: 6px;
  margin: 12px auto 0;
  border-radius: 999px;
  background: #e2e8f0;
  overflow: hidden;
}
.br-bar i {
  display: block;
  height: 100%;
  background: #3b82f6;
  transition: width 0.3s;
}
.br-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 10px;
  padding: 12px 16px;
}
.br-kpi {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
}
.br-kpi.accent {
  border-color: #93c5fd;
  background: #eff6ff;
}
.br-kpi span {
  font-size: 12px;
  color: #64748b;
}
.br-kpi b {
  font-size: 20px;
  color: #0f172a;
}
.br-kpi small {
  font-size: 11.5px;
  color: #64748b;
}
.br-click {
  cursor: pointer;
}
.br-click.picked {
  background: #eff6ff;
}
.br-total td {
  font-weight: 700;
  background: #f0fdf4;
}
.br-filters {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 14px;
  border-bottom: 1px solid #e2e8f0;
}
.br-label {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
  margin-left: 8px;
}
.br-hint {
  font-size: 11.5px;
  color: #64748b;
}
.br-right {
  margin-left: auto;
}
.br-input {
  height: 28px;
  padding: 0 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #0f172a;
  font-size: 12px;
}
.br-num {
  width: 72px;
}
.br-tag {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}
.br-list {
  max-height: 520px;
  overflow: auto;
}
.br-table td,
.br-table th {
  white-space: nowrap;
}
</style>
