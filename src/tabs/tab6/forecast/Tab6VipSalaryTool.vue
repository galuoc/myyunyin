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
  salaryRefAmount,
  upgradeCumNeeds,
  upgradeLevelByTotal,
  upgradeNeedAt,
  useForecastConfig,
  weekOf,
  type VipActivityId,
  type VipRule,
} from './forecastStore'

/**
 * VIP 周 / 月俸禄测算：拿一段时间（周一~周日 / 自然月）每个会员的打码量和充值，按每个 VIP 等级的规则
 * （打码 ≥ 门槛、充值 ≥ 充值要求后，固定金额模式发固定值；比例模式 打码 × 比例 + 固定值，不超过封顶）算俸禄，看总派发和预算；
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
  /** 后台实际等级（按现在的升级规则重新定级前） */
  oldLevel?: number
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
  /** 这段时间开始前每人的历史总打码（按 VIP升级规则重新定级用） */
  lifetime?: { asOf: string; usable: boolean; gapDays: number; before: Record<string, number> } | null
  /** 这段时间开始前每人的累计存款（升级规则有存款要求时用；旧版数据端没有） */
  rechargeBefore?: Record<string, number>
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
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { sync, vipUpgrade: { betField: cfg.value.activities.vipUpgrade.betField, lifetimeOnly: true } } })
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
// 历史总打码按 VIP升级的口径取，换口径要重新查
watch(() => cfg.value.activities.vipUpgrade.betField, () => void load())
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
})

// ===== 按规则测算 =====
const rules = computed(() => act.value.rules)
/**
 * 规则表里改的先放草稿，不马上算（会员多时每改一格都重算会卡），点「计算」才套用到规则并重算、保存；
 * 规则被别处改了（恢复后台规则、套用建议）草稿跟着刷新
 */
const cloneRules = (list: VipRule[]) => list.map((r) => ({ ...r }))
const draft = ref<VipRule[]>(cloneRules(act.value.rules))
watch(() => act.value.rules, (list) => (draft.value = cloneRules(list)), { deep: true })
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(act.value.rules))
function applyDraft() {
  act.value.rules = cloneRules(draft.value)
}
function discardDraft() {
  draft.value = cloneRules(act.value.rules)
}
/**
 * 等级按现在的 VIP升级规则重新定：历史总打码（开始前 + 这段时间）够到的等级比后台实际等级高时用高的
 * （升级标准降了以后，后台等级是按旧标准升的，会偏低）；没拉历史总打码时只能用后台等级
 */
const lifetime = computed(() => (data.value?.lifetime?.usable ? data.value.lifetime : null))
const users = computed<ForecastUser[]>(() => {
  const list = data.value?.users ?? []
  const lt = lifetime.value
  if (!lt) return list
  const up = cfg.value.activities.vipUpgrade
  const cum = upgradeCumNeeds(up)
  // 升级规则有存款要求时累计存款也要够（开始前的 + 这段时间的）
  const rb = data.value?.rechargeBefore
  const cumR = rb && up.levels.some((l) => (Number(l.recharge) || 0) > 0) ? upgradeCumNeeds(up, 'recharge') : undefined
  return list.map((u) => {
    const total = (lt.before[u.userId] ?? 0) + (up.betField === 'validBet' ? u.validBet : u.bet)
    const rechargeTotal = cumR ? (rb?.[u.userId] ?? 0) + u.recharge : undefined
    const lv = Math.max(u.vipLevel, upgradeLevelByTotal(cum, up.levels, total, cumR, rechargeTotal))
    return lv > u.vipLevel ? { ...u, vipLevel: lv, oldLevel: u.vipLevel } : u
  })
})
/** 按现在的升级规则等级变高的会员 */
const levelRaised = computed(() => {
  let n = 0
  let lv = 0
  for (const u of users.value) {
    if (u.oldLevel !== undefined) {
      n++
      lv += u.vipLevel - u.oldLevel
    }
  }
  return { users: n, levels: lv }
})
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
  for (const u of users.value) sum += salaryOf(list[u.vipLevel], betOf(u), u.recharge).amount
  return sum
}

interface UserRow extends ForecastUser {
  betUsed: number
  salary: number
  capped: boolean
  /** 打码够了但充值不够 */
  rechargeShort: boolean
}
const userRows = computed<UserRow[]>(() =>
  users.value.map((u) => {
    const rule = rules.value[u.vipLevel]
    const s = salaryOf(rule, betOf(u), u.recharge)
    const betOk = !!rule && betOf(u) > 0 && betOf(u) >= rule.threshold
    return { ...u, betUsed: betOf(u), salary: s.amount, capped: s.capped, rechargeShort: betOk && rule!.recharge > 0 && u.recharge < rule!.recharge }
  })
)

const levelStats = computed(() => {
  const n = Math.max(rules.value.length, draft.value.length, ...users.value.map((u) => u.vipLevel + 1), 0)
  const out = Array.from({ length: n }, () => ({ users: 0, reached: 0, rechargeShort: 0, eligible: 0, capped: 0, payout: 0, bet: 0 }))
  for (const r of userRows.value) {
    const s = out[r.vipLevel]
    s.users++
    s.bet += r.betUsed
    // 打码够门槛（不管比例 / 固定值有没有填）
    const rule = rules.value[r.vipLevel]
    if (rule && r.betUsed > 0 && r.betUsed >= rule.threshold) s.reached++
    if (r.rechargeShort) s.rechargeShort++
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
const totalRechargeShort = computed(() => levelStats.value.reduce((s, x) => s + x.rechargeShort, 0))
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
  const last = draft.value[draft.value.length - 1]
  draft.value.push(last ? { ...last } : { threshold: 0, recharge: 0, pct: 0, fixed: 0, cap: 0 })
}
/** 固定金额：不用比例和封顶（都填 0），达标就发固定值 */
const isFixed = computed(() => act.value.payMode === 'fixed')
/** 规则表里规则那几列的列数（没规则的行 / 合计行用） */
const ruleCols = computed(() => (isFixed.value ? 3 : 6))

// ===== 参考：VIP升级 本级对应的再打码，俸禄（固定金额 / 封顶）÷ 这个打码 =====
const upgrade = computed(() => cfg.value.activities.vipUpgrade)
const upgradeNeed = (lv: number) => upgradeNeedAt(upgrade.value, lv)
/** 参考比例用哪个金额：固定金额模式用固定金额，比例模式用封顶 */
const refAmount = (r: VipRule) => salaryRefAmount(act.value, r)
function setPayMode(m: 'fixed' | 'pct') {
  if (act.value.payMode === m) return
  if (m === 'fixed') {
    if (!confirm('改成固定金额：所有等级的比例、封顶都清成 0，只按「固定金额」发（打码、充值都达标才发）。继续？')) return
    for (const r of draft.value) {
      r.pct = 0
      r.cap = 0
    }
    showCapGen.value = false
  }
  act.value.payMode = m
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
  const paid = draft.value.map((r, i) => ({ r, i })).filter((x) => x.i > 0 && x.r.threshold > 0 && (x.r.pct > 0 || x.r.fixed > 0))
  const a = capStartLv.value ?? paid[0]?.i ?? 1
  const b = capEndLv.value ?? paid[paid.length - 1]?.i ?? draft.value.length - 1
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
  return draft.value.map((r, i) => {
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
    if (c !== null) draft.value[i].cap = c
  })
  showCapGen.value = false
}

// ===== 月俸禄：封顶 = 周俸禄同等级封顶 × 倍数 =====
const fromWeeklyK = ref(2.5)
const weeklyRules = computed(() => cfg.value.activities.vipWeekly.rules)
function capFromWeekly() {
  const k = Number(fromWeeklyK.value) || 0
  if (k <= 0) return
  // 固定金额模式按周俸禄的固定金额算，否则按封顶算
  const f = isFixed.value ? 'fixed' : 'cap'
  const name = isFixed.value ? '固定金额' : '封顶'
  const n = weeklyRules.value.filter((r, i) => i < draft.value.length && r[f] > 0).length
  if (!confirm(`把月俸禄 ${n} 个等级的${name}改成 周俸禄同等级${name} × ${k}？（周俸禄${name}是 0 的等级不动）`)) return
  weeklyRules.value.forEach((w, i) => {
    if (draft.value[i] && w[f] > 0) draft.value[i][f] = Math.round(w[f] * k)
  })
}

function removeLevel() {
  if (draft.value.length > 1) draft.value.pop()
}
const FIELD_NAME = { pct: '比例', cap: '封顶', fixed: '固定金额' } as const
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
  recharge: number
  pct: number
  fixed: number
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
    recharge: a ? roundMoney(a.recharge * ratio(a.recharge, b?.recharge)) : 0,
    pct: a?.pct ?? 0,
    fixed: a ? roundMoney(a.fixed * ratio(a.fixed, b?.fixed)) : 0,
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
    if (!f?.on) return r
    return isFixed.value
      ? { threshold: Number(f.threshold) || 0, recharge: Number(f.recharge) || 0, pct: 0, fixed: Number(f.fixed) || 0, cap: 0 }
      : { threshold: Number(f.threshold) || 0, recharge: Number(f.recharge) || 0, pct: Number(f.pct) || 0, fixed: r.fixed, cap: Number(f.cap) || 0 }
  })
)
const filledCount = computed(() => Object.values(fills.value).filter((f) => f.on).length)

/** 按某一级：哪一级、调比例还是封顶、设成多少 */
const firstPaidLevel = computed(() => Math.max(0, baseRules.value.findIndex((r) => isPaid(r))))
const sugLevel = ref<number | null>(null)
const sugLevelValue = computed(() => sugLevel.value ?? firstPaidLevel.value)
const sugField = ref<'pct' | 'cap' | 'fixed'>('pct')
watch(isFixed, (v) => (sugField.value = v ? 'fixed' : 'pct'), { immediate: true })
const sugValue = ref<number | null>(null)
/** 一起按同样倍数调整的项 */
const scalePct = ref(true)
const scaleCap = ref(true)
const scaleFixed = ref(false)
/** 固定金额模式只调固定金额 */
const doPct = computed(() => !isFixed.value && scalePct.value)
const doCap = computed(() => !isFixed.value && scaleCap.value)
const doFixed = computed(() => isFixed.value || scaleFixed.value)

function scaled(k: number): VipRule[] {
  return baseRules.value.map((r) => ({
    threshold: r.threshold,
    recharge: r.recharge,
    pct: doPct.value ? roundPct(r.pct * k) : r.pct,
    fixed: doFixed.value ? roundMoney(r.fixed * k) : r.fixed,
    cap: doCap.value ? roundMoney(r.cap * k) : r.cap,
  }))
}
/** 不取整的派发（二分用，单调） */
function payoutAt(k: number): number {
  let sum = 0
  for (const u of users.value) {
    const r = baseRules.value[u.vipLevel]
    if (!r) continue
    sum += salaryOf(
      {
        threshold: r.threshold,
        recharge: r.recharge,
        pct: doPct.value ? r.pct * k : r.pct,
        fixed: doFixed.value ? r.fixed * k : r.fixed,
        cap: doCap.value ? r.cap * k : r.cap,
      },
      betOf(u),
      u.recharge
    ).amount
  }
  return sum
}

/** 算不出建议的原因（显示给用户） */
const sugReason = computed(() => {
  if (!data.value || users.value.length === 0) return '这段时间还没有会员打码数据，先点右上角「同步本期投注」'
  if (!doPct.value && !doCap.value && !doFixed.value) return '「一起调整」至少勾一项'
  if (sugMode.value === 'total') return sugTargetValue.value > 0 ? '' : '先填目标派发（或填上面的平均日总充值得到预算）'
  const base = baseRules.value[sugLevelValue.value]?.[sugField.value] ?? 0
  if (base <= 0) return `VIP${sugLevelValue.value} 现在的${FIELD_NAME[sugField.value]}是 0（没配置），没法按倍数算：先在下面「补上没配置的等级」勾上它`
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
    <div v-if="data && lifetime" class="fc-note">
      等级按现在的 VIP升级规则重新定：历史总打码（开始前 + 这段时间）<template v-if="cfg.activities.vipUpgrade.levels.some((l) => l.recharge > 0)">和累计存款都</template>够到的等级比后台等级高时用高的。
      <template v-if="levelRaised.users > 0">有 <b>{{ formatNumberWithCommas(levelRaised.users) }}</b> 个会员按新规则升了（共 {{ formatNumberWithCommas(levelRaised.levels) }} 级），已经按新等级算俸禄。</template>
      <template v-else>没有会员按新规则变高。</template>
      <b v-if="lifetime.gapDays > 0" class="fc-bad">历史总打码中间缺 {{ lifetime.gapDays }} 天每日投注，会偏少。</b>
    </div>
    <div v-else-if="data" class="fc-warn">
      还没有能用的历史总打码，等级只能按后台实际等级算（升级标准改了不会反映）。去「VIP升级」页点「⬇️ 拉历史总打码」后再回来刷新。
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
          <small>
            {{ formatNumberWithCommas(totalEligible) }} 人达标<template v-if="!isFixed">，{{ formatNumberWithCommas(totalCapped) }} 人封顶</template
            ><template v-if="totalRechargeShort">，{{ formatNumberWithCommas(totalRechargeShort) }} 人打码够但充值不够</template>
          </small>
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

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 {{ def.label }}规则（下标 = VIP 等级，改完点「计算」才重算并保存）</span>
        <div class="header-tools">
          <div class="fc-seg">
            <button :class="{ active: isFixed }" @click="setPayMode('fixed')">固定金额</button>
            <button :class="{ active: !isFixed }" @click="setPayMode('pct')">打码 × 比例</button>
          </div>
          <button class="btn-mini" @click="addLevel">＋ 加一级</button>
          <button class="btn-mini" :disabled="draft.length <= 1" @click="removeLevel">删最后一级</button>
          <template v-if="activityId === 'vipMonthly'">
            <span class="fc-hint">周俸禄{{ isFixed ? '固定金额' : '封顶' }} ×</span>
            <input v-model.lazy.number="fromWeeklyK" type="number" min="0" step="0.1" class="fc-input fc-num" style="width: 60px" />
            <button
              class="btn-mini"
              :title="`每个等级的${isFixed ? '固定金额' : '封顶'} = 周俸禄同一等级的${isFixed ? '固定金额' : '封顶'} × 倍数（周俸禄是 0 的等级不动）`"
              @click="capFromWeekly"
            >
              按周俸禄算{{ isFixed ? '固定金额' : '封顶' }}
            </button>
          </template>
          <button v-if="!isFixed" class="btn-mini" @click="showCapGen = !showCapGen">📈 封顶按比例生成</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="fc-bar" :class="{ 'fc-dirty': dirty }">
        <button class="btn-mini btn-primary" :disabled="!dirty" @click="applyDraft">▶ 计算</button>
        <button class="btn-mini" :disabled="!dirty" @click="discardDraft">撤销改动</button>
        <span v-if="dirty" class="fc-hint">规则改了还没算，下面的人数和派发还是改之前的</span>
        <span v-else class="fc-hint">改表格里的数字不会马上算，改完点「计算」</span>
      </div>
      <div v-if="showCapGen && !isFixed" class="fc-bar">
        <div class="fc-seg">
          <button :class="{ active: capMode === 'group' }" @click="capMode = 'group'">每 4 级一组</button>
          <button :class="{ active: capMode === 'smooth' }" @click="capMode = 'smooth'">每级均匀递减</button>
        </div>
        <span class="fc-label">封顶 / 打码</span>
        <span class="fc-hint">从</span>
        <select v-model.number="capStartLv" class="fc-input">
          <option :value="null">VIP{{ capGenRange[0] }}（最低有俸禄）</option>
          <option v-for="(_, lv) in draft" :key="lv" :value="lv">VIP{{ lv }}</option>
        </select>
        <input v-model.lazy.number="capFrom" type="number" step="0.1" class="fc-input fc-num" />
        <span class="fc-hint">% 均匀降到</span>
        <select v-model.number="capEndLv" class="fc-input">
          <option :value="null">VIP{{ capGenRange[1] }}（最高）</option>
          <option v-for="(_, lv) in draft" :key="lv" :value="lv">VIP{{ lv }}</option>
        </select>
        <input v-model.lazy.number="capTo" type="number" step="0.1" class="fc-input fc-num" />
        <span class="fc-hint">%（比例、门槛不动；新封顶在下面表格「封顶」下面预览）</span>
        <button class="btn-mini btn-primary fc-right" @click="applyCapGen">套用</button>
      </div>
      <div v-if="showCapGen && !isFixed && capMode === 'group'" class="fc-bar">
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
              <th class="text-right" :title="`这一${unitLabel}的充值合计要达到多少（0 = 不要求）`">当{{ unitLabel }}充值 ≥</th>
              <template v-if="isFixed">
                <th class="text-right">固定金额</th>
              </template>
              <template v-else>
                <th class="text-right">比例</th>
                <th class="text-right">固定值</th>
                <th class="text-right">封顶（0 = 不封顶）</th>
                <th class="text-right" title="封顶 ÷ 打码门槛：刚好达标的会员最多能拿打码的百分之几">封顶 / 打码</th>
              </template>
              <th class="text-right fc-ref-col" :title="`参考：VIP升级规则里本级对应的再打码`">升级再打码</th>
              <th class="text-right fc-ref-col" :title="`参考：${isFixed ? '固定金额' : '封顶'} ÷ 升级再打码`">{{ isFixed ? '固定金额' : '封顶' }} / 升级打码</th>
              <th class="text-right">会员数</th>
              <th class="text-right" title="这一级打码 ≥ 门槛的人数">打码达标</th>
              <th class="text-right" title="打码够门槛、但充值没到充值要求的人数">充值不够</th>
              <th v-if="!isFixed" class="text-right">封顶人数</th>
              <th class="text-right">派发</th>
              <th class="text-right">人均</th>
              <th class="text-right">占派发</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(s, lv) in levelStats" :key="lv" :class="{ 'fc-dim': !draft[lv] || (draft[lv].pct <= 0 && draft[lv].fixed <= 0) }">
              <td class="mono font-bold">VIP{{ lv }}</td>
              <template v-if="draft[lv]">
                <td><input v-model.lazy.number="draft[lv].threshold" type="number" min="0" class="fc-cell-input" /></td>
                <td><input v-model.lazy.number="draft[lv].recharge" type="number" min="0" class="fc-cell-input" /></td>
                <td v-if="isFixed"><input v-model.lazy.number="draft[lv].fixed" type="number" min="0" class="fc-cell-input" /></td>
                <template v-else>
                  <td :title="pctLabel(draft[lv].pct)">
                    <input v-model.lazy.number="draft[lv].pct" type="number" min="0" step="0.0001" class="fc-cell-input" />
                  </td>
                  <td><input v-model.lazy.number="draft[lv].fixed" type="number" min="0" class="fc-cell-input" /></td>
                  <td>
                    <input v-model.lazy.number="draft[lv].cap" type="number" min="0" class="fc-cell-input" />
                    <div v-if="showCapGen && capPreview[lv] !== null" class="fc-hint mono text-right">
                      → {{ formatNumberWithCommas(capPreview[lv]!) }}（{{ pctText(capPreview[lv]! / draft[lv].threshold) }}）
                    </div>
                  </td>
                  <td class="text-right mono">{{ draft[lv].threshold > 0 && draft[lv].cap > 0 ? pctText(draft[lv].cap / draft[lv].threshold) : '-' }}</td>
                </template>
              </template>
              <td v-else :colspan="ruleCols" class="text-muted">没有规则（会员等级比规则多，点「加一级」）</td>
              <td class="text-right mono fc-ref-col">{{ upgradeNeed(lv) > 0 ? formatNumberWithCommas(upgradeNeed(lv)) : '-' }}</td>
              <td class="text-right mono fc-ref-col">{{ draft[lv] && upgradeNeed(lv) > 0 && refAmount(draft[lv]) > 0 ? pctText(refAmount(draft[lv]) / upgradeNeed(lv)) : '-' }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(s.users) }}</td>
              <td class="text-right mono" :title="`打码够门槛 ${s.reached} 人，有俸禄 ${s.eligible} 人`">
                {{ formatNumberWithCommas(s.reached) }}
                <span v-if="draft[lv] && lv > 0 && draft[lv].pct <= 0 && draft[lv].fixed <= 0 && (draft[lv].cap > 0 || draft[lv].threshold > 0)" class="fc-tag warn-tag">
                  {{ isFixed ? '固定金额是 0，不发' : '比例和固定值都是 0，不发' }}
                </span>
              </td>
              <td class="text-right mono">{{ s.rechargeShort ? formatNumberWithCommas(s.rechargeShort) : '-' }}</td>
              <td v-if="!isFixed" class="text-right mono">{{ formatNumberWithCommas(s.capped) }}</td>
              <td class="text-right mono font-bold">{{ money(s.payout) }}</td>
              <td class="text-right mono">{{ s.eligible ? money(s.payout / s.eligible) : '-' }}</td>
              <td class="text-right mono">{{ pctText(totalPayout > 0 ? s.payout / totalPayout : null) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td :colspan="ruleCols + 2"></td>
              <td class="text-right mono">{{ formatNumberWithCommas(users.length) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalEligible) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalRechargeShort) }}</td>
              <td v-if="!isFixed" class="text-right mono">{{ formatNumberWithCommas(totalCapped) }}</td>
              <td class="text-right mono">{{ money(totalPayout) }}</td>
              <td class="text-right mono">{{ totalEligible ? money(totalPayout / totalEligible) : '-' }}</td>
              <td class="text-right mono">100%</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="fc-note">
        <template v-if="isFixed">
          规则：会员这{{ unitLabel }}的打码 ≥ 自己 VIP 等级的打码要求，并且这{{ unitLabel }}充值合计 ≥ 充值要求（0 = 不要求），发这一级的固定金额（比例、封顶都是 0）。
        </template>
        <template v-else>
          规则：会员这{{ unitLabel }}的打码 ≥ 自己 VIP 等级的门槛、充值 ≥ 充值要求（0 = 不要求），俸禄 = 打码 × 比例 + 固定值，超过封顶按封顶；比例填小数，0.002 = 0.2%。
        </template>
        VIP 等级取这段时间最后一天的；VIP0 / 金额是 0 的等级不发。充值是会员综合报表里这段时间每天充值加起来。
        灰色两列是参考：「升级再打码」= VIP升级页规则里本级对应的再打码，后一列 = {{ isFixed ? '固定金额' : '封顶' }} ÷ 升级再打码。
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
            <template v-if="isFixed"><option value="fixed">固定金额</option></template>
            <template v-else>
              <option value="pct">比例</option>
              <option value="cap">封顶</option>
              <option value="fixed">固定值</option>
            </template>
          </select>
          <span class="fc-label">设成</span>
          <input v-model.lazy.number="sugValue" type="number" min="0" class="fc-input fc-wide" :placeholder="String(baseRules[sugLevelValue]?.[sugField] ?? '')" />
          <span class="fc-hint">其他等级按同样倍数跟着调，保持原来的梯度</span>
        </template>
      </div>
      <div v-if="!isFixed" class="fc-bar">
        <span class="fc-label">一起调整</span>
        <label class="fc-hint"><input v-model="scalePct" type="checkbox" /> 比例</label>
        <label class="fc-hint"><input v-model="scaleCap" type="checkbox" /> 封顶</label>
        <label class="fc-hint"><input v-model="scaleFixed" type="checkbox" /> 固定值</label>
        <span class="fc-hint">（打码、充值要求不变）</span>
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
              <th class="text-right">当{{ unitLabel }}充值 ≥</th>
              <th v-if="isFixed" class="text-right">固定金额</th>
              <template v-else>
                <th class="text-right">比例</th>
                <th class="text-right">封顶</th>
              </template>
            </tr>
          </thead>
          <tbody>
            <tr v-for="lv in unpaidLevels" :key="lv">
              <td><input v-model="fills[lv].on" type="checkbox" /></td>
              <td class="mono font-bold">VIP{{ lv }}</td>
              <td><input v-model.lazy.number="fills[lv].threshold" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="fills[lv].recharge" type="number" min="0" class="fc-cell-input" /></td>
              <td v-if="isFixed"><input v-model.lazy.number="fills[lv].fixed" type="number" min="0" class="fc-cell-input" /></td>
              <template v-else>
                <td><input v-model.lazy.number="fills[lv].pct" type="number" min="0" step="0.0001" class="fc-cell-input" /></td>
                <td><input v-model.lazy.number="fills[lv].cap" type="number" min="0" class="fc-cell-input" /></td>
              </template>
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
                <th class="text-right">充值 ≥</th>
                <th v-if="!isFixed" class="text-right">比例：现在 → 建议</th>
                <th class="text-right">{{ isFixed ? '固定金额' : '固定值' }}：现在 → 建议</th>
                <th v-if="!isFixed" class="text-right">封顶：现在 → 建议</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(r, lv) in suggestion.rules" :key="lv" :class="{ 'fc-dim': r.pct <= 0 && r.fixed <= 0, 'fc-new': fills[lv]?.on }">
                <td class="mono font-bold">VIP{{ lv }}</td>
                <td class="text-right mono">
                  <template v-if="rules[lv].threshold !== r.threshold">{{ formatNumberWithCommas(rules[lv].threshold) }} → <b>{{ formatNumberWithCommas(r.threshold) }}</b></template>
                  <template v-else>{{ formatNumberWithCommas(r.threshold) }}</template>
                </td>
                <td class="text-right mono">{{ r.recharge ? formatNumberWithCommas(r.recharge) : '-' }}</td>
                <td v-if="!isFixed" class="text-right mono">{{ rules[lv].pct }} → <b>{{ r.pct }}</b></td>
                <td class="text-right mono">{{ formatNumberWithCommas(rules[lv].fixed) }} → <b>{{ formatNumberWithCommas(r.fixed) }}</b></td>
                <td v-if="!isFixed" class="text-right mono">{{ formatNumberWithCommas(rules[lv].cap) }} → <b>{{ formatNumberWithCommas(r.cap) }}</b></td>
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
                  {{ r.vipLevel }}<small v-if="r.oldLevel !== undefined" class="fc-hint" :title="`后台实际是 VIP${r.oldLevel}，按现在的升级规则历史总打码够到 VIP${r.vipLevel}`">（原 {{ r.oldLevel }}）</small><small v-if="r.upAfter" class="fc-hint" :title="`${period[1]} 之后又升了 ${r.upAfter} 级，现在是 VIP${r.vipLevel + r.upAfter}`">（现 {{ r.vipLevel + r.upAfter }}）</small>
                </td>
                <td class="text-right mono">{{ money(r.bet) }}</td>
                <td class="text-right mono">{{ money(r.validBet) }}</td>
                <td class="text-right mono">{{ money(r.recharge) }}</td>
                <td class="text-right mono">{{ r.days }}</td>
                <td class="text-right mono font-bold">
                  {{ r.salary > 0 ? money(r.salary) : '-' }}<span v-if="r.capped" class="fc-tag gray">封顶</span
                  ><span v-if="r.rechargeShort" class="fc-tag warn-tag">充值不够</span>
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
<style scoped>
.fc-dirty {
  background: #fff7e6;
}
.fc-ref-col {
  background: #f6f8fb;
  color: #667085;
}
</style>
