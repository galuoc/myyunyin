<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { useVirtualRows } from '../../../composables/useVirtualRows'
import {
  ACTIVITY_DEFS,
  activityDailyBudget,
  budgetFromAvg,
  addDays,
  daysBetween,
  defaultRules,
  monthOf,
  salaryOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type VipActivityId,
  type VipRule,
} from './forecastStore'

/**
 * VIP 周 / 月俸禄测算：拿一段时间（周一~周日 / 自然月）每个会员的打码量，按每个 VIP 等级的规则
 * （打码 ≥ 门槛后 打码 × 比例 + 固定值，不超过封顶）算俸禄，看总派发和预算；
 * 规则可以直接改着试，也可以按「目标总额」或「某一级的比例 / 封顶」让程序建议整套规则
 */

const props = defineProps<{ siteId: string; activityId: VipActivityId ; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities[props.activityId])
const def = computed(() => ACTIVITY_DEFS.find((d) => d.id === props.activityId)!)
const isWeek = computed(() => def.value.period === 'week')
const unitLabel = computed(() => (isWeek.value ? '周' : '月'))

interface ForecastUser {
  userId: string
  account: string
  /** 这段时间最后一天结束时的等级（现在的等级 − 之后升的级数） */
  vipLevel: number
  /** 之后又升了几级 */
  upAfter?: number
  bet: number
  validBet: number
  recharge: number
  vipReward: number
  days: number
}
interface ForecastData {
  users: ForecastUser[]
  syncedDays: number
  missingDays: string[]
  syncing: boolean
  syncText: string
  maxDays: number
  daily: { date: string; recharge: number }[]
  /** 这段时间结束后几天里实际发的俸禄（优惠明细），按会员 */
  actualSalary?: { startDate: string; endDate: string; byUser: Record<string, number> }
}

// ===== 测算周期：默认上一个完整的周 / 月 =====
const periodOf = (d: string): [string, string] => (isWeek.value ? weekOf(d) : monthOf(d))
const lastPeriod = (): [string, string] => (isWeek.value ? weekOf(addDays(todayUtc7(), -7)) : monthOf(addDays(monthOf(todayUtc7())[0], -1)))
const period = ref<[string, string]>(lastPeriod())
const periodDays = computed(() => daysBetween(period.value[0], period.value[1]))
const isCurrentPeriod = computed(() => period.value[1] >= todayUtc7())
function shiftPeriod(dir: -1 | 1) {
  period.value = periodOf(dir < 0 ? addDays(period.value[0], -1) : addDays(period.value[1], 1))
}

const data = ref<ForecastData | null>(null)
const loading = ref(false)
const error = ref('')
let pollTimer: ReturnType<typeof setTimeout> | null = null

async function load(sync = false) {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  loading.value = true
  error.value = ''
  const [startDate, endDate] = period.value
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { sync, salaryActual: isWeek.value ? 'week' : 'month' } })
    // 查询期间换了周期，结果作废
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.users)) throw new Error('查数据的程序还是旧版本，不支持活动预测，请先更新')
    data.value = res.data
    // 正在补拉会员投注：隔几秒再查，拉完自动刷新
    if (res.data.syncing) pollTimer = setTimeout(() => void load(), 4000)
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}
watch(period, () => void load(), { immediate: true })
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
})

// ===== 按规则测算 =====
const rules = computed(() => act.value.rules)
const users = computed(() => data.value?.users ?? [])
/** 这段时间之后又升过级的会员（等级已按当时的算） */
const levelShifted = computed(() => {
  let n = 0
  let lv = 0
  for (const u of users.value) {
    if (u.upAfter) {
      n++
      lv += u.upAfter
    }
  }
  return { users: n, levels: lv }
})
const betOf = (u: ForecastUser) => (act.value.betField === 'validBet' ? u.validBet : u.bet)

function payoutWith(list: VipRule[]): number {
  let sum = 0
  for (const u of users.value) sum += salaryOf(list[u.vipLevel], betOf(u)).amount
  return sum
}

interface UserRow extends ForecastUser {
  betUsed: number
  salary: number
  capped: boolean
}
const userRows = computed<UserRow[]>(() =>
  users.value.map((u) => {
    const s = salaryOf(rules.value[u.vipLevel], betOf(u))
    return { ...u, betUsed: betOf(u), salary: s.amount, capped: s.capped }
  })
)

const levelStats = computed(() => {
  const n = Math.max(rules.value.length, ...users.value.map((u) => u.vipLevel + 1), 0)
  const out = Array.from({ length: n }, () => ({ users: 0, reached: 0, eligible: 0, capped: 0, payout: 0, bet: 0 }))
  for (const r of userRows.value) {
    const s = out[r.vipLevel]
    s.users++
    s.bet += r.betUsed
    // 打码够门槛（不管比例 / 固定值有没有填）
    const rule = rules.value[r.vipLevel]
    if (rule && r.betUsed > 0 && r.betUsed >= rule.threshold) s.reached++
    if (r.salary > 0) {
      s.eligible++
      s.payout += r.salary
      if (r.capped) s.capped++
    }
  }
  return out
})
const totalPayout = computed(() => levelStats.value.reduce((s, x) => s + x.payout, 0))
const totalEligible = computed(() => levelStats.value.reduce((s, x) => s + x.eligible, 0))
const totalCapped = computed(() => levelStats.value.reduce((s, x) => s + x.capped, 0))
/** 这段时间的总充值（日运营报表） */
const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const rechargeDays = computed(() => (data.value?.daily ?? []).length)
/** 本期预算 = 这个活动每天的预算 × 周期天数 */
/** 这段时间的平均日充值（日运营报表）；没有日报表时用上面填的平均日总充值 */
const periodAvgRecharge = computed(() => (rechargeDays.value > 0 && periodRecharge.value > 0 ? periodRecharge.value / rechargeDays.value : null))
/** 每天预算：周 / 月俸禄按这段时间（上周 / 上月）的平均日充值算 */
const dailyBudget = computed(() =>
  periodAvgRecharge.value !== null ? budgetFromAvg(cfg.value, props.activityId, periodAvgRecharge.value) : activityDailyBudget(cfg.value, props.activityId)
)
const periodBudget = computed(() => dailyBudget.value * periodDays.value)
const budgetUse = computed(() => (periodBudget.value > 0 ? totalPayout.value / periodBudget.value : null))
/** 会员实际领到的 VIP 奖励（后台会员综合报表的 vipRewardAmount，含升级 / 周 / 月俸禄，仅参考） */
const actualVipReward = computed(() => users.value.reduce((s, u) => s + u.vipReward, 0))

// 测算结果存起来，预测统计里汇总
watch(
  [totalPayout, totalEligible, () => data.value],
  () => {
    if (!data.value) return
    act.value[props.std ? 'stdResult' : 'lastResult'] = {
      startDate: period.value[0],
      endDate: period.value[1],
      days: periodDays.value,
      payout: Number(totalPayout.value.toFixed(2)),
      users: totalEligible.value,
      recharge: periodRecharge.value,
      rechargeDays: rechargeDays.value,
      computedAt: Date.now(),
      breakdown: levelStats.value.map((s, lv) => ({ label: `VIP${lv}`, count: s.eligible, payout: Number(s.payout.toFixed(2)) })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm(`把${def.value.label}规则恢复成后台现在的规则？`)) return
  act.value.rules = defaultRules(props.activityId)
}
function addLevel() {
  const last = rules.value[rules.value.length - 1]
  act.value.rules.push(last ? { ...last } : { threshold: 0, pct: 0, fixed: 0, cap: 0 })
}
// ===== 封顶按比例生成：封顶 ÷ 打码门槛从起始比例均匀降到结束比例，取 3 位有效数字的整数 =====
const showCapGen = ref(false)
const capFrom = ref(16.6)
const capTo = ref(11)
const capStartLv = ref<number | null>(null)
const capEndLv = ref<number | null>(null)
/** 3 位有效数字的整数：1,660 / 4,910 / 12,700 / 1,110,000 */
function niceInt(v: number): number {
  if (!(v > 0)) return 0
  const unit = Math.pow(10, Math.max(0, Math.floor(Math.log10(v)) - 2))
  return Math.round(v / unit) * unit
}
const capGenRange = computed(() => {
  const paid = rules.value.map((r, i) => ({ r, i })).filter((x) => x.i > 0 && x.r.threshold > 0 && (x.r.pct > 0 || x.r.fixed > 0))
  const a = capStartLv.value ?? paid[0]?.i ?? 1
  const b = capEndLv.value ?? paid[paid.length - 1]?.i ?? rules.value.length - 1
  return [Math.min(a, b), Math.max(a, b)] as const
})
/** smooth：每级均匀递减；group：每 4 级一组、组内同一个比例（门槛 1/3/5/8 倍时封顶也是同样的规律） */
const capMode = ref<'smooth' | 'group'>('group')
const GROUP_SIZE = 4
/** 分组：从起始等级开始每 4 级一组 */
const capGroups = computed(() => {
  const [a, b] = capGenRange.value
  const out: [number, number][] = []
  for (let s = a; s <= b; s += GROUP_SIZE) out.push([s, Math.min(b, s + GROUP_SIZE - 1)])
  return out
})
/** 每组的比例（%）：默认从起始比例均匀降到结束比例，取 1 位小数，可以逐组改 */
const groupRatios = ref<number[]>([])
function resetGroupRatios() {
  const n = capGroups.value.length
  groupRatios.value = Array.from({ length: n }, (_, g) =>
    Number((n > 1 ? capFrom.value + ((capTo.value - capFrom.value) * g) / (n - 1) : capFrom.value).toFixed(1))
  )
}
watch([() => capGroups.value.length, capFrom, capTo], resetGroupRatios, { immediate: true })
/** 生成后的封顶（只改范围内、打码门槛 > 0 的等级） */
const capPreview = computed(() => {
  const [a, b] = capGenRange.value
  return rules.value.map((r, i) => {
    if (i < a || i > b || !(r.threshold > 0)) return null
    let ratio: number
    if (capMode.value === 'group') ratio = Number(groupRatios.value[Math.floor((i - a) / GROUP_SIZE)]) || 0
    else ratio = b > a ? capFrom.value + ((capTo.value - capFrom.value) * (i - a)) / (b - a) : capFrom.value
    // 分组时门槛 × 组内比例本身就是整齐的数，只取整，不再按有效数字截，免得组内规律被打乱
    return capMode.value === 'group' ? Math.round((r.threshold * ratio) / 100) : niceInt((r.threshold * ratio) / 100)
  })
})
function applyCapGen() {
  const [a, b] = capGenRange.value
  const how =
    capMode.value === 'group'
      ? capGroups.value.map(([x, y], g) => `VIP${x}-${y} ${groupRatios.value[g]}%`).join('，')
      : `${capFrom.value}% → ${capTo.value}%（每级均匀递减）`
  if (!confirm(`把 VIP${a} ~ VIP${b} 的封顶改成 打码门槛 × 比例：${how}？`)) return
  capPreview.value.forEach((c, i) => {
    if (c !== null) act.value.rules[i].cap = c
  })
  showCapGen.value = false
}

// ===== 月俸禄：封顶 = 周俸禄同等级封顶 × 倍数 =====
const fromWeeklyK = ref(2.5)
const weeklyRules = computed(() => cfg.value.activities.vipWeekly.rules)
function capFromWeekly() {
  const k = Number(fromWeeklyK.value) || 0
  if (k <= 0) return
  const n = weeklyRules.value.filter((r, i) => i < rules.value.length && r.cap > 0).length
  if (!confirm(`把月俸禄 ${n} 个等级的封顶改成 周俸禄同等级封顶 × ${k}？（周俸禄封顶是 0 的等级不动）`)) return
  weeklyRules.value.forEach((w, i) => {
    if (act.value.rules[i] && w.cap > 0) act.value.rules[i].cap = Math.round(w.cap * k)
  })
}

function removeLevel() {
  if (rules.value.length > 1) act.value.rules.pop()
}
const pctLabel = (p: number) => `${Number((p * 100).toFixed(4))}%`

// ===== 建议 =====
type SugMode = 'total' | 'level'
const sugMode = ref<SugMode>('total')
/** 按总额：目标派发；空 = 用本期预算 */
const sugTarget = ref<number | null>(null)
const sugTargetValue = computed(() => (sugTarget.value && sugTarget.value > 0 ? sugTarget.value : periodBudget.value))
const roundPct = (p: number) => Number(p.toFixed(6))
const roundMoney = (v: number) => (v >= 10_000 ? Math.round(v / 100) * 100 : Math.round(v))
// 没配置的等级（比例和固定值都是 0，如周俸禄的 VIP1）按倍数怎么调都还是 0：可以先在建议里补上，再一起算
const isPaid = (r: VipRule | undefined) => !!r && (r.pct > 0 || r.fixed > 0)
/** 比最高的有俸禄等级低、自己没配置的等级（VIP0 不算） */
const unpaidLevels = computed(() => {
  const top = rules.value.reduce((m, r, i) => (isPaid(r) ? i : m), -1)
  return rules.value.map((_, i) => i).filter((i) => i >= 1 && i < top && !isPaid(rules.value[i]))
})
interface FillLevel {
  on: boolean
  threshold: number
  pct: number
  cap: number
}
/** 补上的等级：默认参照上面最近的两级（门槛、封顶按它们之间的倍数往下推，比例同上一级），可以改 */
const fills = ref<Record<number, FillLevel>>({})
function defaultFill(lv: number): FillLevel {
  const above = rules.value.map((r, i) => ({ r, i })).filter((x) => x.i > lv && isPaid(x.r))
  const a = above[0]?.r
  const b = above[1]?.r
  const ratio = (x?: number, y?: number) => (x && y && y > x ? x / y : 0.6)
  return {
    on: false,
    threshold: a ? roundMoney(a.threshold * ratio(a.threshold, b?.threshold)) : 0,
    pct: a?.pct ?? 0,
    cap: a ? roundMoney(a.cap * ratio(a.cap, b?.cap)) : 0,
  }
}
watch(
  unpaidLevels,
  (list) => {
    const next: Record<number, FillLevel> = {}
    for (const lv of list) next[lv] = fills.value[lv] ?? defaultFill(lv)
    fills.value = next
  },
  { immediate: true }
)
/** 建议从这套规则出发：现在的规则 + 勾选补上的等级 */
const baseRules = computed<VipRule[]>(() =>
  rules.value.map((r, i) => {
    const f = fills.value[i]
    return f?.on ? { threshold: Number(f.threshold) || 0, pct: Number(f.pct) || 0, fixed: r.fixed, cap: Number(f.cap) || 0 } : r
  })
)
const filledCount = computed(() => Object.values(fills.value).filter((f) => f.on).length)

/** 按某一级：哪一级、调比例还是封顶、设成多少 */
const firstPaidLevel = computed(() => Math.max(0, baseRules.value.findIndex((r) => isPaid(r))))
const sugLevel = ref<number | null>(null)
const sugLevelValue = computed(() => sugLevel.value ?? firstPaidLevel.value)
const sugField = ref<'pct' | 'cap'>('pct')
const sugValue = ref<number | null>(null)
/** 一起按同样倍数调整的项 */
const scalePct = ref(true)
const scaleCap = ref(true)
const scaleFixed = ref(false)

function scaled(k: number): VipRule[] {
  return baseRules.value.map((r) => ({
    threshold: r.threshold,
    pct: scalePct.value ? roundPct(r.pct * k) : r.pct,
    fixed: scaleFixed.value ? roundMoney(r.fixed * k) : r.fixed,
    cap: scaleCap.value ? roundMoney(r.cap * k) : r.cap,
  }))
}
/** 不取整的派发（二分用，单调） */
function payoutAt(k: number): number {
  let sum = 0
  for (const u of users.value) {
    const r = baseRules.value[u.vipLevel]
    if (!r) continue
    sum += salaryOf(
      { threshold: r.threshold, pct: scalePct.value ? r.pct * k : r.pct, fixed: scaleFixed.value ? r.fixed * k : r.fixed, cap: scaleCap.value ? r.cap * k : r.cap },
      betOf(u)
    ).amount
  }
  return sum
}

/** 算不出建议的原因（显示给用户） */
const sugReason = computed(() => {
  if (!data.value || users.value.length === 0) return '这段时间还没有会员打码数据，先点右上角「同步本期投注」'
  if (!scalePct.value && !scaleCap.value && !scaleFixed.value) return '「一起调整」至少勾一项'
  if (sugMode.value === 'total') return sugTargetValue.value > 0 ? '' : '先填目标派发（或填上面的平均日总充值得到预算）'
  const base = baseRules.value[sugLevelValue.value]?.[sugField.value] ?? 0
  if (base <= 0) return `VIP${sugLevelValue.value} 现在的${sugField.value === 'pct' ? '比例' : '封顶'}是 0（没配置），没法按倍数算：先在下面「补上没配置的等级」勾上它`
  return sugValue.value && sugValue.value > 0 ? '' : '填这一级要设成多少'
})
const suggestion = computed<{ k: number; rules: VipRule[]; payout: number; note: string } | null>(() => {
  if (sugReason.value) return null
  let k: number
  let note = ''
  if (sugMode.value === 'total') {
    const target = sugTargetValue.value
    if (!(target > 0)) return null
    let hi = 1
    while (payoutAt(hi) < target && hi < 1e4) hi *= 2
    if (payoutAt(hi) < target) note = '调到很大也到不了目标（达标的人太少，或者没勾选会被封顶卡住的项），下面是能调到的最大值'
    let lo = 0
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2
      if (payoutAt(mid) < target) lo = mid
      else hi = mid
    }
    k = hi
  } else {
    const base = baseRules.value[sugLevelValue.value]?.[sugField.value] ?? 0
    k = (sugValue.value as number) / base
  }
  const list = scaled(k)
  return { k, rules: list, payout: payoutWith(list), note }
})
function applySuggestion() {
  if (!suggestion.value) return
  const added = filledCount.value > 0 ? `，并补上 ${Object.keys(fills.value).filter((k) => fills.value[Number(k)].on).map((k) => `VIP${k}`).join('、')}` : ''
  if (!confirm(`按建议把规则整体 × ${suggestion.value.k.toFixed(4)}${added}？（改了还可以「恢复后台规则」）`)) return
  act.value.rules = suggestion.value.rules.map((r) => ({ ...r }))
}

// ===== 会员明细 =====
const onlyPaid = ref(true)
const keyword = ref('')
const listRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return userRows.value
    .filter((r) => (!onlyPaid.value || r.salary > 0) && (!kw || r.userId.includes(kw) || r.account.toLowerCase().includes(kw)))
    .sort((a, b) => b.salary - a.salary || b.betUsed - a.betUsed)
})
const ROW_H = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(listRows, ROW_H)

// ===== 测算 vs 实际：用后台规则（不是上面改过的规则）算，和结束后实际发的俸禄逐人比，看等级 / 打码 / 口径哪里对不上 =====
type CmpKind = 'level' | 'bet' | 'simOnly' | 'actOnly'
const CMP_LABEL: Record<CmpKind, string> = { level: '等级不同', bet: '打码不同', simOnly: '测算有、实际没发', actOnly: '实际发了、测算没有' }
interface CmpRow {
  userId: string
  account: string
  kind: CmpKind
  level: number | null
  upAfter: number
  bet: number | null
  validBet: number | null
  sim: number
  act: number
  /** 实际金额正好是某一级的封顶 → 那一级 */
  actLevel: number | null
  /** 没封顶时按比例倒推的打码 */
  impliedBet: number | null
}
const backendRules = computed(() => defaultRules(props.activityId))
/** 封顶金额 → 等级（只要唯一的） */
const capLevel = computed(() => {
  const m = new Map<number, number>()
  const dup = new Set<number>()
  backendRules.value.forEach((r, i) => {
    if (r.cap <= 0) return
    if (m.has(r.cap)) dup.add(r.cap)
    else m.set(r.cap, i)
  })
  for (const c of dup) m.delete(c)
  return m
})
const compare = computed(() => {
  const actual = data.value?.actualSalary
  if (!data.value || !actual) return null
  const by = actual.byUser
  const list = backendRules.value
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.001)
  let actTotal = 0
  for (const v of Object.values(by)) actTotal += v
  // 两种口径各算一遍，看哪个和实际对得上的人多
  const field = { bet: { total: 0, users: 0, match: 0 }, validBet: { total: 0, users: 0, match: 0 } }
  const rows: CmpRow[] = []
  const sum: Record<CmpKind, { users: number; diff: number }> = { level: { users: 0, diff: 0 }, bet: { users: 0, diff: 0 }, simOnly: { users: 0, diff: 0 }, actOnly: { users: 0, diff: 0 } }
  let matched = 0
  const seen = new Set<string>()
  for (const u of users.value) {
    seen.add(u.userId)
    const a = by[u.userId] ?? 0
    for (const f of ['bet', 'validBet'] as const) {
      const v = salaryOf(list[u.vipLevel], u[f]).amount
      field[f].total += v
      if (v > 0) field[f].users++
      if (v > 0 && a > 0 && near(v, a)) field[f].match++
    }
    const sim = salaryOf(list[u.vipLevel], betOf(u)).amount
    if ((sim === 0 && a === 0) || (sim > 0 && a > 0 && near(sim, a))) {
      if (a > 0) matched++
      continue
    }
    const actLevel = a > 0 ? (capLevel.value.get(a) ?? null) : null
    const pct = list[u.vipLevel]?.pct ?? 0
    const kind: CmpKind = a === 0 ? 'simOnly' : sim === 0 ? 'actOnly' : actLevel !== null && actLevel !== u.vipLevel ? 'level' : 'bet'
    sum[kind].users++
    sum[kind].diff += sim - a
    rows.push({
      userId: u.userId,
      account: u.account,
      kind,
      level: u.vipLevel,
      upAfter: u.upAfter ?? 0,
      bet: u.bet,
      validBet: u.validBet,
      sim,
      act: a,
      actLevel,
      impliedBet: a > 0 && actLevel === null && pct > 0 ? a / pct : null,
    })
  }
  // 实际发了、但这段时间没有打码记录的会员
  for (const [id, a] of Object.entries(by)) {
    if (seen.has(id)) continue
    sum.actOnly.users++
    sum.actOnly.diff -= a
    rows.push({ userId: id, account: '', kind: 'actOnly', level: null, upAfter: 0, bet: null, validBet: null, sim: 0, act: a, actLevel: capLevel.value.get(a) ?? null, impliedBet: null })
  }
  const better: 'bet' | 'validBet' = field.validBet.match > field.bet.match ? 'validBet' : 'bet'
  return { actual, actTotal, actUsers: Object.keys(by).length, field, better, rows, sum, matched }
})
/** 上面的规则和后台规则不一样 */
const rulesChanged = computed(() => JSON.stringify(rules.value) !== JSON.stringify(backendRules.value))
const cmpKind = ref<CmpKind>('level')
const cmpRows = computed(() => (compare.value?.rows ?? []).filter((r) => r.kind === cmpKind.value).sort((a, b) => Math.abs(b.sim - b.act) - Math.abs(a.sim - a.act)))
const CMP_ROW_H = 32
const cmpVirtual = useVirtualRows(cmpRows, CMP_ROW_H)
const cmpRef = cmpVirtual.containerRef

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null ? '-' : `${(v * 100).toFixed(2)}%`)
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>{{ def.icon }} {{ def.label }} · 按历史打码测算</span>
        <div class="header-tools">
          <button
            class="btn-mini"
            :disabled="loading || data?.syncing"
            title="让数据端马上从后台拉这段时间每天的会员投注（没拉过的天 + 最近 3 天），拉完自动刷新"
            @click="load(true)"
          >
            {{ data?.syncing ? '⏳ 同步中...' : '⬇️ 同步本期投注' }}
          </button>
          <button class="btn-mini" :disabled="loading" @click="load()">{{ loading ? '查询中...' : '🔄 刷新' }}</button>
        </div>
      </div>
      <div class="fc-bar">
        <span class="fc-label">测算周期</span>
        <button class="btn-mini" @click="shiftPeriod(-1)">◀</button>
        <span class="mono font-bold">{{ period[0] }} ~ {{ period[1] }}</span>
        <button class="btn-mini" @click="shiftPeriod(1)">▶</button>
        <button class="btn-mini" @click="period = lastPeriod()">上{{ unitLabel }}</button>
        <button class="btn-mini" @click="period = periodOf(todayUtc7())">本{{ unitLabel }}</button>
        <span v-if="isCurrentPeriod" class="fc-tag gray">本{{ unitLabel }}还没过完，只算到今天</span>
        <span class="fc-label fc-right">打码口径</span>
        <div class="fc-seg">
          <button :class="{ active: act.betField === 'bet' }" @click="act.betField = 'bet'">打码量 (bet)</button>
          <button :class="{ active: act.betField === 'validBet' }" @click="act.betField = 'validBet'">有效投注</button>
        </div>
      </div>
      <div class="fc-bar">
        <span class="fc-label">占活动彩金</span>
        <input v-model.lazy.number="act.sharePct" type="number" min="0" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">%</span>
        <span class="fc-hint">
          → 按这段时间平均日充值
          <b class="mono">{{ periodAvgRecharge !== null ? money(periodAvgRecharge) : '（没有日报表，用上面填的）' }}</b>
          × {{ cfg.bonusPct }}% × {{ act.sharePct }}% = 每天预算 <b class="mono">{{ money(dailyBudget) }}</b>，本期 {{ periodDays }} 天预算
          <b class="mono highlight-blue">{{ money(periodBudget) }}</b>
          <template v-if="periodAvgRecharge === null && !cfg.avgDailyRecharge">（还没填平均日总充值，在上面填）</template>
        </span>
      </div>
    </div>

    <div v-if="error" class="fc-warn fc-bad">⚠️ {{ error }}</div>
    <div v-if="data && levelShifted.users > 0" class="fc-note">
      等级按 {{ period[1] }} 结束时算：现在的等级 − 之后领到的 VIP升级 条数。有 {{ formatNumberWithCommas(levelShifted.users) }} 个会员之后又升了级（共 {{ formatNumberWithCommas(levelShifted.levels) }} 级），已经按当时的等级算
    </div>
    <div v-if="data && (data.missingDays.length > 0 || data.syncing)" class="fc-warn">
      <template v-if="data.syncing">⏳ {{ data.syncText || '正在拉会员当日投注' }}，拉完自动刷新</template>
      <template v-else>
        这段时间有 {{ data.missingDays.length }} 天还没拉会员当日投注（{{ data.missingDays[0] }}{{ data.missingDays.length > 1 ? ` ~ ${data.missingDays[data.missingDays.length - 1]}` : '' }}），算出来会偏少。
        日运营报表同步时会自动拉；也可以现在补拉（最多往回 {{ data.maxDays }} 天）
        <button class="btn-mini" @click="load(true)">⬇️ 补拉</button>
      </template>
    </div>

    <div v-if="data" class="panel-card">
      <div class="fc-kpis">
        <div class="fc-kpi accent">
          <span>测算派发合计</span><b class="mono">{{ money(totalPayout) }}</b>
          <small>{{ formatNumberWithCommas(totalEligible) }} 人达标，{{ formatNumberWithCommas(totalCapped) }} 人封顶</small>
        </div>
        <div class="fc-kpi" :class="{ warn: budgetUse !== null && budgetUse > 1 }">
          <span>占本期预算</span><b class="mono">{{ pctText(budgetUse) }}</b>
          <small>预算 {{ money(periodBudget) }}<template v-if="budgetUse !== null">，{{ budgetUse > 1 ? '超出' : '剩余' }} {{ money(Math.abs(periodBudget - totalPayout)) }}</template></small>
        </div>
        <div class="fc-kpi">
          <span>占本期总充值</span><b class="mono">{{ pctText(periodRecharge > 0 ? totalPayout / periodRecharge : null) }}</b>
          <small>总充值 {{ money(periodRecharge) }}（{{ rechargeDays }} 天日报表）</small>
        </div>
        <div class="fc-kpi">
          <span>有打码的会员</span><b class="mono">{{ formatNumberWithCommas(users.length) }}</b>
          <small>已拉 {{ data.syncedDays }} / {{ periodDays }} 天，测试会员不算</small>
        </div>
        <div class="fc-kpi">
          <span>后台实际 VIP 奖励</span><b class="mono">{{ money(actualVipReward) }}</b>
          <small>含升级 / 周 / 月俸禄，仅参考</small>
        </div>
      </div>
    </div>

    <div v-if="compare" class="panel-card">
      <div class="panel-header">
        <span>🔍 测算 vs 实际（按后台规则算，和 {{ compare.actual.startDate }} ~ {{ compare.actual.endDate }} 实际发的{{ unitLabel }}俸禄比）</span>
      </div>
      <div v-if="compare.actUsers === 0" class="fc-note">这几天还没有实际发的{{ unitLabel }}俸禄（还没到发放日，或优惠明细没同步）</div>
      <template v-else>
        <div class="fc-kpis">
          <div class="fc-kpi">
            <span>实际发放</span><b class="mono">{{ money(compare.actTotal) }}</b>
            <small>{{ formatNumberWithCommas(compare.actUsers) }} 人（优惠明细 VIP每{{ unitLabel }}）</small>
          </div>
          <div v-for="f in (['bet', 'validBet'] as const)" :key="f" class="fc-kpi" :class="{ accent: compare.better === f }">
            <span>后台规则 · {{ f === 'bet' ? '打码量 (bet)' : '有效投注' }}{{ act.betField === f ? '（现在用的）' : '' }}</span>
            <b class="mono">{{ money(compare.field[f].total) }}</b>
            <small>
              {{ formatNumberWithCommas(compare.field[f].users) }} 人，金额对上 {{ formatNumberWithCommas(compare.field[f].match) }} 人，差
              {{ compare.field[f].total - compare.actTotal > 0 ? '+' : '' }}{{ money(compare.field[f].total - compare.actTotal) }}
            </small>
          </div>
        </div>
        <div v-if="compare.better !== act.betField" class="fc-warn">
          用「{{ compare.better === 'bet' ? '打码量 (bet)' : '有效投注' }}」算对上的人更多，后台应该是按这个口径发的
          <button class="btn-mini btn-primary" @click="act.betField = compare.better">切换口径</button>
        </div>
        <div v-if="rulesChanged" class="fc-note">上面的规则已经改过，和后台不一样，所以这里单独按后台规则算来对数；测算派发（上面的卡片）用的是改过的规则</div>
        <div class="fc-bar">
          <div class="fc-seg">
            <button v-for="k in (Object.keys(CMP_LABEL) as CmpKind[])" :key="k" :class="{ active: cmpKind === k }" @click="cmpKind = k">
              {{ CMP_LABEL[k] }} {{ formatNumberWithCommas(compare.sum[k].users) }} 人 · {{ compare.sum[k].diff > 0 ? '+' : '' }}{{ money(compare.sum[k].diff) }}
            </button>
          </div>
          <span class="fc-hint">金额对上 {{ formatNumberWithCommas(compare.matched) }} 人（现在的口径）</span>
        </div>
        <div ref="cmpRef" class="table-wrap fc-list" @scroll="cmpVirtual.onScroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>会员ID</th>
                <th>账号</th>
                <th class="text-right">测算等级</th>
                <th class="text-right" title="实际金额正好是某一级的封顶 → 实际是那一级">实际封顶等级</th>
                <th class="text-right">打码量</th>
                <th class="text-right">有效投注</th>
                <th class="text-right" title="实际没封顶时：实际金额 ÷ 比例，后台用的打码">倒推打码</th>
                <th class="text-right">测算</th>
                <th class="text-right">实际</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="cmpRows.length === 0">
                <td colspan="9" class="empty-cell">没有</td>
              </tr>
              <template v-else>
                <tr v-if="cmpVirtual.padTop.value > 0" :style="{ height: `${cmpVirtual.padTop.value}px` }"><td colspan="9"></td></tr>
                <tr v-for="{ row: r } in cmpVirtual.visibleRows.value" :key="r.userId" :style="{ height: `${CMP_ROW_H}px` }">
                  <td class="mono">{{ r.userId }}</td>
                  <td>{{ r.account }}</td>
                  <td class="text-right mono">{{ r.level === null ? '-' : `VIP${r.level}` }}<small v-if="r.upAfter" class="fc-hint">（现 {{ r.level! + r.upAfter }}）</small></td>
                  <td class="text-right mono">{{ r.actLevel === null ? '-' : `VIP${r.actLevel}` }}</td>
                  <td class="text-right mono">{{ r.bet === null ? '-' : money(r.bet) }}</td>
                  <td class="text-right mono">{{ r.validBet === null ? '-' : money(r.validBet) }}</td>
                  <td class="text-right mono">{{ r.impliedBet === null ? '-' : money(r.impliedBet) }}</td>
                  <td class="text-right mono">{{ money(r.sim) }}</td>
                  <td class="text-right mono font-bold">{{ money(r.act) }}</td>
                </tr>
                <tr v-if="cmpVirtual.padBottom.value > 0" :style="{ height: `${cmpVirtual.padBottom.value}px` }"><td colspan="9"></td></tr>
              </template>
            </tbody>
          </table>
        </div>
      </template>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 {{ def.label }}规则（下标 = VIP 等级，改了马上重算并自动保存）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="addLevel">＋ 加一级</button>
          <button class="btn-mini" :disabled="rules.length <= 1" @click="removeLevel">删最后一级</button>
          <template v-if="activityId === 'vipMonthly'">
            <span class="fc-hint">周俸禄封顶 ×</span>
            <input v-model.lazy.number="fromWeeklyK" type="number" min="0" step="0.1" class="fc-input fc-num" style="width: 60px" />
            <button class="btn-mini" title="每个等级的封顶 = 周俸禄同一等级的封顶 × 倍数（周俸禄封顶是 0 的等级不动）" @click="capFromWeekly">按周俸禄算封顶</button>
          </template>
          <button class="btn-mini" @click="showCapGen = !showCapGen">📈 封顶按比例生成</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div v-if="showCapGen" class="fc-bar">
        <div class="fc-seg">
          <button :class="{ active: capMode === 'group' }" @click="capMode = 'group'">每 4 级一组</button>
          <button :class="{ active: capMode === 'smooth' }" @click="capMode = 'smooth'">每级均匀递减</button>
        </div>
        <span class="fc-label">封顶 / 打码</span>
        <span class="fc-hint">从</span>
        <select v-model.number="capStartLv" class="fc-input">
          <option :value="null">VIP{{ capGenRange[0] }}（最低有俸禄）</option>
          <option v-for="(_, lv) in rules" :key="lv" :value="lv">VIP{{ lv }}</option>
        </select>
        <input v-model.lazy.number="capFrom" type="number" step="0.1" class="fc-input fc-num" />
        <span class="fc-hint">% 均匀降到</span>
        <select v-model.number="capEndLv" class="fc-input">
          <option :value="null">VIP{{ capGenRange[1] }}（最高）</option>
          <option v-for="(_, lv) in rules" :key="lv" :value="lv">VIP{{ lv }}</option>
        </select>
        <input v-model.lazy.number="capTo" type="number" step="0.1" class="fc-input fc-num" />
        <span class="fc-hint">%（比例、门槛不动；新封顶在下面表格「封顶」下面预览）</span>
        <button class="btn-mini btn-primary fc-right" @click="applyCapGen">套用</button>
      </div>
      <div v-if="showCapGen && capMode === 'group'" class="fc-bar">
        <span class="fc-label">每组比例</span>
        <template v-for="(g, i) in capGroups" :key="i">
          <span class="fc-hint">VIP{{ g[0] }}{{ g[1] > g[0] ? `-${g[1]}` : '' }}</span>
          <input v-model.lazy.number="groupRatios[i]" type="number" step="0.1" class="fc-input fc-num" />
          <span class="fc-hint">%</span>
        </template>
        <button class="btn-mini" @click="resetGroupRatios">按起止比例重排</button>
      </div>
      <div class="table-wrap fc-rules">
        <table class="data-table">
          <thead>
            <tr>
              <th>VIP</th>
              <th class="text-right">当{{ unitLabel }}打码 ≥</th>
              <th class="text-right">比例</th>
              <th class="text-right">固定值</th>
              <th class="text-right">封顶（0 = 不封顶）</th>
              <th class="text-right" title="封顶 ÷ 打码门槛：刚好达标的会员最多能拿打码的百分之几">封顶 / 打码</th>
              <th class="text-right">会员数</th>
              <th class="text-right" title="这一级打码 ≥ 门槛的人数">打码达标</th>
              <th class="text-right">封顶人数</th>
              <th class="text-right">派发</th>
              <th class="text-right">人均</th>
              <th class="text-right">占派发</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(s, lv) in levelStats" :key="lv" :class="{ 'fc-dim': !rules[lv] || (rules[lv].pct <= 0 && rules[lv].fixed <= 0) }">
              <td class="mono font-bold">VIP{{ lv }}</td>
              <template v-if="rules[lv]">
                <td><input v-model.lazy.number="act.rules[lv].threshold" type="number" min="0" class="fc-cell-input" /></td>
                <td :title="pctLabel(rules[lv].pct)">
                  <input v-model.lazy.number="act.rules[lv].pct" type="number" min="0" step="0.0001" class="fc-cell-input" />
                </td>
                <td><input v-model.lazy.number="act.rules[lv].fixed" type="number" min="0" class="fc-cell-input" /></td>
                <td>
                  <input v-model.lazy.number="act.rules[lv].cap" type="number" min="0" class="fc-cell-input" />
                  <div v-if="showCapGen && capPreview[lv] !== null" class="fc-hint mono text-right">
                    → {{ formatNumberWithCommas(capPreview[lv]!) }}（{{ pctText(capPreview[lv]! / rules[lv].threshold) }}）
                  </div>
                </td>
                <td class="text-right mono">{{ rules[lv].threshold > 0 && rules[lv].cap > 0 ? pctText(rules[lv].cap / rules[lv].threshold) : '-' }}</td>
              </template>
              <td v-else colspan="5" class="text-muted">没有规则（会员等级比规则多，点「加一级」）</td>
              <td class="text-right mono">{{ formatNumberWithCommas(s.users) }}</td>
              <td class="text-right mono" :title="`打码够门槛 ${s.reached} 人，有俸禄 ${s.eligible} 人`">
                {{ formatNumberWithCommas(s.reached) }}
                <span v-if="rules[lv] && lv > 0 && rules[lv].pct <= 0 && rules[lv].fixed <= 0 && (rules[lv].cap > 0 || rules[lv].threshold > 0)" class="fc-tag warn-tag">比例和固定值都是 0，不发</span>
              </td>
              <td class="text-right mono">{{ formatNumberWithCommas(s.capped) }}</td>
              <td class="text-right mono font-bold">{{ money(s.payout) }}</td>
              <td class="text-right mono">{{ s.eligible ? money(s.payout / s.eligible) : '-' }}</td>
              <td class="text-right mono">{{ pctText(totalPayout > 0 ? s.payout / totalPayout : null) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td colspan="5"></td>
              <td class="text-right mono">{{ formatNumberWithCommas(users.length) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalEligible) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalCapped) }}</td>
              <td class="text-right mono">{{ money(totalPayout) }}</td>
              <td class="text-right mono">{{ totalEligible ? money(totalPayout / totalEligible) : '-' }}</td>
              <td class="text-right mono">100%</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="fc-note">
        规则：会员这{{ unitLabel }}的打码 ≥ 自己 VIP 等级的门槛，俸禄 = 打码 × 比例 + 固定值，超过封顶按封顶；比例填小数，0.002 = 0.2%。
        VIP 等级取这段时间最后一天的；VIP0 / 比例和固定值都是 0 的等级不发。
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>💡 建议规则（按 {{ period[0] }} ~ {{ period[1] }} 的打码算）</span>
      </div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button :class="{ active: sugMode === 'total' }" @click="sugMode = 'total'">按派发总额</button>
          <button :class="{ active: sugMode === 'level' }" @click="sugMode = 'level'">按某一级的设置</button>
        </div>
        <template v-if="sugMode === 'total'">
          <span class="fc-label">目标派发</span>
          <input v-model.lazy.number="sugTarget" type="number" min="0" class="fc-input fc-wide" :placeholder="`本期预算 ${money(periodBudget)}`" />
          <span class="fc-hint">空 = 用本期预算；程序把规则整体按同一个倍数放大 / 缩小，让派发刚好到这个数</span>
        </template>
        <template v-else>
          <select v-model.number="sugLevel" class="fc-input">
            <option :value="null">VIP{{ firstPaidLevel }}（最低有俸禄的一级）</option>
            <option v-for="(r, lv) in baseRules" :key="lv" :value="lv">VIP{{ lv }}{{ isPaid(r) ? '' : '（没配置）' }}</option>
          </select>
          <select v-model="sugField" class="fc-input">
            <option value="pct">比例</option>
            <option value="cap">封顶</option>
          </select>
          <span class="fc-label">设成</span>
          <input v-model.lazy.number="sugValue" type="number" min="0" class="fc-input fc-wide" :placeholder="String(baseRules[sugLevelValue]?.[sugField] ?? '')" />
          <span class="fc-hint">其他等级按同样倍数跟着调，保持原来的梯度</span>
        </template>
      </div>
      <div class="fc-bar">
        <span class="fc-label">一起调整</span>
        <label class="fc-hint"><input v-model="scalePct" type="checkbox" /> 比例</label>
        <label class="fc-hint"><input v-model="scaleCap" type="checkbox" /> 封顶</label>
        <label class="fc-hint"><input v-model="scaleFixed" type="checkbox" /> 固定值</label>
        <span class="fc-hint">（打码门槛不变）</span>
      </div>
      <div v-if="unpaidLevels.length > 0" class="fc-bar">
        <span class="fc-label">补上没配置的等级</span>
        <span class="fc-hint">勾上后按下面的设置加进规则一起算（默认参照上面两级往下推，可以改）</span>
      </div>
      <div v-if="unpaidLevels.length > 0" class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>补上</th>
              <th>VIP</th>
              <th class="text-right">当{{ unitLabel }}打码 ≥</th>
              <th class="text-right">比例</th>
              <th class="text-right">封顶</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="lv in unpaidLevels" :key="lv">
              <td><input v-model="fills[lv].on" type="checkbox" /></td>
              <td class="mono font-bold">VIP{{ lv }}</td>
              <td><input v-model.lazy.number="fills[lv].threshold" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="fills[lv].pct" type="number" min="0" step="0.0001" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="fills[lv].cap" type="number" min="0" class="fc-cell-input" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <template v-if="suggestion">
        <div class="fc-bar">
          <span>
            <template v-if="filledCount > 0">补上 {{ filledCount }} 个等级，</template>建议整体 × <b class="mono highlight-blue">{{ suggestion.k.toFixed(4) }}</b>，派发
            <b class="mono">{{ money(suggestion.payout) }}</b>（现在 {{ money(totalPayout) }}，
            <span :class="suggestion.payout > totalPayout ? 'fc-up' : 'fc-down'">{{ suggestion.payout >= totalPayout ? '+' : '' }}{{ money(suggestion.payout - totalPayout) }}</span>），
            占本期预算 {{ pctText(periodBudget > 0 ? suggestion.payout / periodBudget : null) }}，占本期总充值
            {{ pctText(periodRecharge > 0 ? suggestion.payout / periodRecharge : null) }}
          </span>
          <button class="btn-mini btn-primary fc-right" @click="applySuggestion">套用建议</button>
        </div>
        <div v-if="suggestion.note" class="fc-warn">{{ suggestion.note }}</div>
        <div class="table-wrap fc-rules">
          <table class="data-table">
            <thead>
              <tr>
                <th>VIP</th>
                <th class="text-right">打码 ≥</th>
                <th class="text-right">比例：现在 → 建议</th>
                <th class="text-right">固定值：现在 → 建议</th>
                <th class="text-right">封顶：现在 → 建议</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(r, lv) in suggestion.rules" :key="lv" :class="{ 'fc-dim': r.pct <= 0 && r.fixed <= 0, 'fc-new': fills[lv]?.on }">
                <td class="mono font-bold">VIP{{ lv }}</td>
                <td class="text-right mono">
                  <template v-if="rules[lv].threshold !== r.threshold">{{ formatNumberWithCommas(rules[lv].threshold) }} → <b>{{ formatNumberWithCommas(r.threshold) }}</b></template>
                  <template v-else>{{ formatNumberWithCommas(r.threshold) }}</template>
                </td>
                <td class="text-right mono">{{ rules[lv].pct }} → <b>{{ r.pct }}</b></td>
                <td class="text-right mono">{{ formatNumberWithCommas(rules[lv].fixed) }} → <b>{{ formatNumberWithCommas(r.fixed) }}</b></td>
                <td class="text-right mono">{{ formatNumberWithCommas(rules[lv].cap) }} → <b>{{ formatNumberWithCommas(r.cap) }}</b></td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <div v-else class="fc-note">{{ sugReason }}</div>
    </div>

    <div v-if="data" class="panel-card">
      <div class="panel-header">
        <span>👤 会员明细（{{ formatNumberWithCommas(listRows.length) }} 人）</span>
        <div class="header-tools">
          <input v-model.lazy="keyword" class="fc-input" placeholder="搜会员ID / 账号，回车搜" />
          <label class="fc-hint"><input v-model="onlyPaid" type="checkbox" /> 只看有俸禄的</label>
        </div>
      </div>
      <div ref="containerRef" class="table-wrap fc-list" @scroll="onScroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>会员ID</th>
              <th>账号</th>
              <th class="text-right" :title="`${period[1]} 结束时的等级`">VIP（{{ unitLabel }}底）</th>
              <th class="text-right">打码量</th>
              <th class="text-right">有效投注</th>
              <th class="text-right">充值</th>
              <th class="text-right">有投注天数</th>
              <th class="text-right">{{ unitLabel }}俸禄</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="9" class="empty-cell">{{ loading ? '查询中...' : '没有会员' }}</td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="9"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.userId" :style="{ height: `${ROW_H}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td class="text-right mono">
                  {{ r.vipLevel }}<small v-if="r.upAfter" class="fc-hint" :title="`${period[1]} 之后又升了 ${r.upAfter} 级，现在是 VIP${r.vipLevel + r.upAfter}`">（现 {{ r.vipLevel + r.upAfter }}）</small>
                </td>
                <td class="text-right mono">{{ money(r.bet) }}</td>
                <td class="text-right mono">{{ money(r.validBet) }}</td>
                <td class="text-right mono">{{ money(r.recharge) }}</td>
                <td class="text-right mono">{{ r.days }}</td>
                <td class="text-right mono font-bold">
                  {{ r.salary > 0 ? money(r.salary) : '-' }}<span v-if="r.capped" class="fc-tag gray">封顶</span>
                </td>
              </tr>
              <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td colspan="9"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
