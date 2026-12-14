<script setup lang="ts">
/**
 * 优惠彩金结构 · 时段对比：两段时间（调整前 / 调整后）各查一次优惠彩金结构，按优惠类型并排看变化，
 * 主要看活动调整后的效果。两段天数不同时默认按日均比金额（人数、比例不受天数影响，照原值比）。
 */
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'

type RewardsQuery = (input: { menu: 'rewards'; startDate: string; endDate: string }) => Promise<any>

const props = defineProps<{
  startDate: string
  endDate: string
  query: RewardsQuery
}>()

const DAY_MS = 86_400_000
const toMs = (d: string) => Date.parse(`${d}T00:00:00Z`)
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const daysOf = (s: string, e: string) => (s && e && s <= e ? Math.round((toMs(e) - toMs(s)) / DAY_MS) + 1 : 0)

/** 调整后 = 页面上选的日期；调整前 = 紧挨着它之前的同样天数 */
const bStart = ref(props.startDate)
const bEnd = ref(props.endDate)
const aStart = ref('')
const aEnd = ref('')
function setPrevSameLength() {
  const n = daysOf(bStart.value, bEnd.value)
  if (!n) return
  aEnd.value = fromMs(toMs(bStart.value) - DAY_MS)
  aStart.value = fromMs(toMs(bStart.value) - n * DAY_MS)
}
function followPage() {
  bStart.value = props.startDate
  bEnd.value = props.endDate
  setPrevSameLength()
}
followPage()

const aDays = computed(() => daysOf(aStart.value, aEnd.value))
const bDays = computed(() => daysOf(bStart.value, bEnd.value))
const invalid = computed(() => !aDays.value || !bDays.value)

/** 天数不一样时默认按日均比；手动切过就不再自动改 */
const perDay = ref(false)
const perDayTouched = ref(false)
watch([aDays, bDays], ([a, b]) => {
  if (!perDayTouched.value) perDay.value = a !== b
}, { immediate: true })

interface Side {
  rows: any[]
  totalRecharge: number | null
  startDate: string
  endDate: string
  days: number
}
const sideA = ref<Side | null>(null)
const sideB = ref<Side | null>(null)
const loading = ref(false)
const error = ref('')
const elapsedMs = ref(0)

async function querySide(startDate: string, endDate: string): Promise<Side> {
  const res = await props.query({ menu: 'rewards', startDate, endDate })
  if (!res?.ok) throw new Error(res?.error || '查询失败')
  const d = res.data
  const rows = Array.isArray(d) ? d : d?.rows || []
  const totalRecharge = Array.isArray(d) || d?.totalRecharge === undefined ? null : Number(d.totalRecharge)
  return { rows, totalRecharge, startDate, endDate, days: daysOf(startDate, endDate) }
}

async function runCompare() {
  if (invalid.value || loading.value) return
  loading.value = true
  error.value = ''
  const t = performance.now()
  try {
    // 主进程查库是串行的，一段一段查
    const a = await querySide(aStart.value, aEnd.value)
    const b = await querySide(bStart.value, bEnd.value)
    sideA.value = a
    sideB.value = b
    elapsedMs.value = Math.round(performance.now() - t)
  } catch (e: any) {
    error.value = e?.message || String(e)
  } finally {
    loading.value = false
  }
}
runCompare()

/** 旧版本主机返回的行没有 key：用 taskType-taskSonType（VIP 按名字）拼一个 */
const keyOf = (r: any) =>
  r.key ?? (r.isPatron ? 'patron' : r.isRechargeGift ? 'rechargeGift' : r.taskType === 2 ? `2|${r.label}` : `${r.taskType}-${r.taskSonType}`)

const scale = (v: number, side: Side | null) => (perDay.value && side?.days ? v / side.days : v)

interface Metric {
  a: number | null
  b: number | null
}
interface CompareRow {
  key: string
  label: string
  isPatron: boolean
  isRechargeGift: boolean
  total: Metric
  claimed: Metric
  claimedUsers: Metric
  claimRate: Metric
  share: Metric
}

const rows = computed<CompareRow[]>(() => {
  const A = sideA.value
  const B = sideB.value
  if (!A || !B) return []
  const map = new Map<string, { a?: any; b?: any }>()
  for (const r of A.rows) map.set(keyOf(r), { ...(map.get(keyOf(r)) || {}), a: r })
  for (const r of B.rows) map.set(keyOf(r), { ...(map.get(keyOf(r)) || {}), b: r })
  const noRate = (r: any) => r?.isPatron || r?.isRechargeGift
  const list: CompareRow[] = []
  for (const [key, { a, b }] of map) {
    const any = b || a
    list.push({
      key,
      label: String(b?.label ?? a?.label ?? key),
      isPatron: !!any.isPatron,
      isRechargeGift: !!any.isRechargeGift,
      total: { a: scale(Number(a?.totalAmount ?? 0), A), b: scale(Number(b?.totalAmount ?? 0), B) },
      claimed: { a: scale(Number(a?.claimedAmount ?? 0), A), b: scale(Number(b?.claimedAmount ?? 0), B) },
      claimedUsers: { a: Number(a?.claimedUsers ?? 0), b: Number(b?.claimedUsers ?? 0) },
      claimRate: noRate(any)
        ? { a: null, b: null }
        : { a: a && a.totalCount > 0 ? Number(a.claimRate) : null, b: b && b.totalCount > 0 ? Number(b.claimRate) : null },
      share: { a: Number(a?.share ?? 0), b: Number(b?.share ?? 0) },
    })
  }
  return list
})

type SortKey = 'totalB' | 'totalDiff' | 'claimedDiff' | 'claimedUsersDiff'
const sortBy = ref<SortKey>('totalB')
const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'totalB', label: '按调整后赠送' },
  { value: 'totalDiff', label: '按赠送变化（绝对值）' },
  { value: 'claimedDiff', label: '按领取变化（绝对值）' },
  { value: 'claimedUsersDiff', label: '按领取人数变化（绝对值）' },
]
const diffAbs = (m: Metric) => Math.abs((m.b ?? 0) - (m.a ?? 0))
const sortedRows = computed(() => {
  const f: Record<SortKey, (r: CompareRow) => number> = {
    totalB: (r) => r.total.b ?? 0,
    totalDiff: (r) => diffAbs(r.total),
    claimedDiff: (r) => diffAbs(r.claimed),
    claimedUsersDiff: (r) => diffAbs(r.claimedUsers),
  }
  const key = f[sortBy.value]
  // 同分（如调整后都是 0）再按调整前赠送排
  return [...rows.value].sort((x, y) => key(y) - key(x) || (y.total.a ?? 0) - (x.total.a ?? 0))
})

/** 顶部汇总：总赠送 / 总领取 / 总充值 / 两个占比 */
const summary = computed(() => {
  const A = sideA.value
  const B = sideB.value
  if (!A || !B) return []
  const sum = (s: Side, f: string) => s.rows.reduce((t, r) => t + Number(r[f] ?? 0), 0)
  const ratio = (x: number, y: number | null) => (y && y > 0 ? x / y : null)
  const bonusA = sum(A, 'totalAmount')
  const bonusB = sum(B, 'totalAmount')
  const claimedA = sum(A, 'claimedAmount')
  const claimedB = sum(B, 'claimedAmount')
  return [
    { label: perDay.value ? '日均总赠送' : '总赠送', kind: 'money', m: { a: scale(bonusA, A), b: scale(bonusB, B) } },
    { label: perDay.value ? '日均总领取' : '总领取', kind: 'money', m: { a: scale(claimedA, A), b: scale(claimedB, B) } },
    {
      label: perDay.value ? '日均总充值' : '总充值',
      kind: 'money',
      m: {
        a: A.totalRecharge === null ? null : scale(A.totalRecharge, A),
        b: B.totalRecharge === null ? null : scale(B.totalRecharge, B),
      },
    },
    { label: '赠送占总充值', kind: 'ratio', m: { a: ratio(bonusA, A.totalRecharge), b: ratio(bonusB, B.totalRecharge) } },
    { label: '领取占总充值', kind: 'ratio', m: { a: ratio(claimedA, A.totalRecharge), b: ratio(claimedB, B.totalRecharge) } },
  ] as { label: string; kind: 'money' | 'ratio'; m: Metric }[]
})

const fmtMoney = (v: number | null) => (v === null ? '-' : formatNumberWithCommas(Number(v.toFixed(2))))
const fmtRatio = (v: number | null) => (v === null ? '-' : formatRatioValue(v))

/** 金额 / 人数的变化：差值 + 百分比 */
function diffText(m: Metric, kind: 'money' | 'count'): string {
  if (m.a === null || m.b === null) return '-'
  const d = m.b - m.a
  if (Math.abs(d) < 0.005) return '0'
  const sign = d > 0 ? '+' : '-'
  const val = kind === 'count' ? formatNumberWithCommas(Math.round(Math.abs(d))) : fmtMoney(Math.abs(d))
  if (m.a === 0) return `${sign}${val}（新增）`
  return `${sign}${val}（${sign}${(Math.abs(d / m.a) * 100).toFixed(1)}%）`
}
/** 比例的变化：百分点 */
function ppText(m: Metric): string {
  if (m.a === null || m.b === null) return '-'
  const d = (m.b - m.a) * 100
  if (Math.abs(d) < 0.005) return '0'
  return `${d > 0 ? '+' : '-'}${Math.abs(d).toFixed(2)}pp`
}
const diffClass = (m: Metric) => {
  if (m.a === null || m.b === null) return ''
  const d = m.b - m.a
  return Math.abs(d) < 0.005 ? '' : d > 0 ? 'up' : 'down'
}

const rangeText = (s: Side | null) => (s ? `${s.startDate} ~ ${s.endDate}（${s.days} 天）` : '')
/** 结果对应的日期已经不是输入框里的：提示重新对比 */
const stale = computed(
  () =>
    !!sideA.value &&
    !!sideB.value &&
    (sideA.value.startDate !== aStart.value ||
      sideA.value.endDate !== aEnd.value ||
      sideB.value.startDate !== bStart.value ||
      sideB.value.endDate !== bEnd.value)
)
</script>

<template>
  <div class="cmp-wrap">
    <div class="cmp-bar">
      <div class="cmp-range">
        <span class="cmp-tag tag-a">调整前</span>
        <input v-model="aStart" type="date" class="cmp-input" />
        <span class="cmp-hint">~</span>
        <input v-model="aEnd" type="date" class="cmp-input" />
        <span class="cmp-hint">{{ aDays ? `${aDays} 天` : '日期不对' }}</span>
        <button class="btn-mini" title="调整前 = 调整后之前紧挨着的同样天数" @click="setPrevSameLength">前一段同天数</button>
      </div>
      <div class="cmp-range">
        <span class="cmp-tag tag-b">调整后</span>
        <input v-model="bStart" type="date" class="cmp-input" />
        <span class="cmp-hint">~</span>
        <input v-model="bEnd" type="date" class="cmp-input" />
        <span class="cmp-hint">{{ bDays ? `${bDays} 天` : '日期不对' }}</span>
        <button class="btn-mini" title="调整后 = 页面上选的日期，调整前 = 它之前的同样天数" @click="followPage">跟页面日期</button>
      </div>
      <div class="cmp-range">
        <label class="cmp-check" title="两段天数不同时默认打开：金额除以天数再比；人数、领取率、占比照原值比">
          <input v-model="perDay" type="checkbox" @change="perDayTouched = true" />
          金额按日均比
        </label>
        <select v-model="sortBy" class="cmp-input">
          <option v-for="o in SORT_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
        <button class="btn-mini btn-primary" :disabled="invalid || loading" @click="runCompare">
          {{ loading ? '对比中...' : '对比' }}
        </button>
        <span v-if="elapsedMs && !loading" class="cmp-hint mono">{{ elapsedMs }}ms</span>
        <span v-if="stale && !loading" class="cmp-hint cmp-warn">日期改了，点「对比」重新查</span>
        <span v-if="error" class="cmp-hint cmp-warn">{{ error }}</span>
      </div>
    </div>

    <div v-if="sideA && sideB" class="cmp-summary">
      <div v-for="s in summary" :key="s.label" class="cmp-card">
        <div class="cmp-card-title">{{ s.label }}</div>
        <div class="cmp-card-vals mono">
          <span class="val-a">{{ s.kind === 'ratio' ? fmtRatio(s.m.a) : fmtMoney(s.m.a) }}</span>
          <span class="cmp-arrow">→</span>
          <span class="val-b">{{ s.kind === 'ratio' ? fmtRatio(s.m.b) : fmtMoney(s.m.b) }}</span>
        </div>
        <div class="cmp-card-diff mono" :class="diffClass(s.m)">
          {{ s.kind === 'ratio' ? ppText(s.m) : diffText(s.m, 'money') }}
        </div>
      </div>
    </div>
    <div v-if="sideA && sideB" class="cmp-legend">
      <span class="cmp-legend-item"><span class="cmp-tag tag-a">前</span> {{ rangeText(sideA) }}</span>
      <span class="cmp-legend-item"><span class="cmp-tag tag-b">后</span> {{ rangeText(sideB) }}</span>
      <span class="cmp-hint">赠送按发放日、领取按领取时间、养客领取按关闭日，和「类型拆解」同口径，已排除测试会员</span>
    </div>

    <div class="table-wrap">
      <table class="data-table cmp-table">
        <thead>
          <tr>
            <th rowspan="2">优惠类型</th>
            <th colspan="3" class="grp">{{ perDay ? '日均赠送总额' : '赠送总额' }}</th>
            <th colspan="3" class="grp">{{ perDay ? '日均领取金额' : '领取金额' }}</th>
            <th colspan="3" class="grp">领取人数</th>
            <th colspan="3" class="grp">领取率</th>
            <th colspan="3" class="grp">占总赠送比例</th>
          </tr>
          <tr>
            <template v-for="i in 5" :key="i">
              <th class="text-right sub-a">前</th>
              <th class="text-right sub-b">后</th>
              <th class="text-right">变化</th>
            </template>
          </tr>
        </thead>
        <tbody>
          <tr v-if="loading && !sortedRows.length">
            <td colspan="16" class="empty-cell">查询中...</td>
          </tr>
          <tr v-else-if="!sortedRows.length">
            <td colspan="16" class="empty-cell">{{ invalid ? '先选好两段日期' : '暂无数据' }}</td>
          </tr>
          <tr v-for="r in sortedRows" :key="r.key">
            <td class="font-bold">{{ r.label }}</td>
            <td class="text-right mono">{{ fmtMoney(r.total.a) }}</td>
            <td class="text-right mono highlight-purple">{{ fmtMoney(r.total.b) }}</td>
            <td class="text-right mono diff" :class="diffClass(r.total)">{{ diffText(r.total, 'money') }}</td>
            <td class="text-right mono">{{ fmtMoney(r.claimed.a) }}</td>
            <td class="text-right mono highlight-purple">{{ fmtMoney(r.claimed.b) }}</td>
            <td class="text-right mono diff" :class="diffClass(r.claimed)">{{ diffText(r.claimed, 'money') }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.claimedUsers.a ?? 0) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.claimedUsers.b ?? 0) }}</td>
            <td class="text-right mono diff" :class="diffClass(r.claimedUsers)">{{ diffText(r.claimedUsers, 'count') }}</td>
            <td class="text-right mono">{{ fmtRatio(r.claimRate.a) }}</td>
            <td class="text-right mono">{{ fmtRatio(r.claimRate.b) }}</td>
            <td class="text-right mono diff" :class="diffClass(r.claimRate)">{{ ppText(r.claimRate) }}</td>
            <td class="text-right mono">{{ fmtRatio(r.share.a) }}</td>
            <td class="text-right mono">{{ fmtRatio(r.share.b) }}</td>
            <td class="text-right mono diff" :class="diffClass(r.share)">{{ ppText(r.share) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

<style scoped>
.cmp-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  padding: 10px 16px;
  border-bottom: 1px solid #e5e7eb;
  font-size: 12.5px;
}
.cmp-range {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cmp-input {
  height: 26px;
  padding: 0 6px;
  font-size: 12.5px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  background: #fff;
}
.cmp-hint {
  color: #6b7280;
  font-size: 12px;
}
.cmp-warn {
  color: #b45309;
}
.cmp-check {
  display: flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}
.cmp-tag {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11.5px;
  font-weight: 600;
}
.tag-a {
  color: #475569;
  background: #f1f5f9;
}
.tag-b {
  color: #7e22ce;
  background: #f3e8ff;
}
.btn-primary {
  color: #fff;
  background: #7c3aed;
  border-color: #7c3aed;
}
.btn-primary:hover:not(:disabled) {
  background: #6d28d9;
}
.cmp-summary {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 10px;
  padding: 12px 16px 4px;
}
.cmp-card {
  padding: 8px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #fafafa;
}
.cmp-card-title {
  font-size: 12px;
  color: #6b7280;
}
.cmp-card-vals {
  margin-top: 4px;
  font-size: 13px;
  white-space: nowrap;
}
.val-a {
  color: #475569;
}
.val-b {
  color: #7e22ce;
  font-weight: 600;
}
.cmp-arrow {
  margin: 0 6px;
  color: #9ca3af;
}
.cmp-card-diff {
  margin-top: 2px;
  font-size: 12px;
}
.cmp-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 16px 10px;
  font-size: 12px;
  color: #374151;
}
.cmp-legend-item {
  margin-right: 12px;
}
.cmp-table th.grp {
  text-align: center;
  border-left: 1px solid #e5e7eb;
}
.cmp-table th.sub-a {
  border-left: 1px solid #e5e7eb;
}
.cmp-table td,
.cmp-table th {
  white-space: nowrap;
}
.diff.up {
  color: #c2410c;
}
.diff.down,
.cmp-card-diff.down {
  color: #2563eb;
}
.cmp-card-diff.up {
  color: #c2410c;
}
.table-wrap {
  max-height: max(480px, calc(100vh - 330px));
}
</style>
