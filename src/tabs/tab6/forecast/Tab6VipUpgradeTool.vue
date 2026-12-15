<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { useVirtualRows } from '../../../composables/useVirtualRows'
import {
  activityDailyBudget,
  addDays,
  daysBetween,
  defaultUpgradeLevels,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type VipUpgradeLevel,
} from './forecastStore'

/**
 * VIP 升级测算（每天发）：拿一段时间每个会员每天的打码，从这段时间开始时的等级一天天往上升（每一级要再打够「晋级需再打码」），
 * 哪天够了哪天升、发这一级的晋级奖金，看每天和合计的派发、预算。
 * 升级看的是会员历史总打码（不是这段时间的）：开始前的历史总打码 = 历史底数（开站 ~ 底数截止日，从后台一次拉好）+ 之后的每日投注，
 * 开始等级取「历史总打码够到的等级」和「会员表等级 − 这段时间开始后领到的升级奖励条数」里大的；
 * 还没拉历史底数时，退回用「起始进度」假设（可以按同期实际发的升级奖励校准）
 */

const props = defineProps<{ siteId: string ; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.vipUpgrade)

interface UpgradeUser {
  userId: string
  account: string
  bet: number
  validBet: number
  curLevel: number
}
interface UpgradeData {
  users: UpgradeUser[]
  /** 每个会员每天的打码：日期:充值:打码,… */
  dailyUsers?: { userId: string; account: string; days: string }[]
  /** 开始前的历史总打码（底数 + 每日投注）；还没拉底数是 null */
  lifetime?: { startDate: string; asOf: string; rows: number; fetchedAt: number; usable: boolean; gapDays: number; before: Record<string, number> } | null
  baselineSyncing?: boolean
  baselineText?: string
  baselineError?: string
  vipUpgrade?: { actualByUser?: Record<string, number[]>; upgradesSince: Record<string, number>; actual: { records: number; users: number; amount: number } }
  syncedDays: number
  missingDays: string[]
  syncing: boolean
  syncText: string
  maxDays: number
  daily: { date: string; recharge: number }[]
}

// ===== 测算周期：默认按天（昨天），也可以按周 / 月看每天发多少 =====
type Unit = 'day' | 'week' | 'month'
const unit = ref<Unit>('day')
const unitLabel = computed(() => ({ day: '天', week: '周', month: '月' })[unit.value])
const periodOf = (d: string): [string, string] => (unit.value === 'day' ? [d, d] : unit.value === 'week' ? weekOf(d) : monthOf(d))
const lastPeriod = (): [string, string] =>
  unit.value === 'day'
    ? periodOf(addDays(todayUtc7(), -1))
    : unit.value === 'week'
      ? weekOf(addDays(todayUtc7(), -7))
      : monthOf(addDays(monthOf(todayUtc7())[0], -1))
const period = ref<[string, string]>(lastPeriod())
function setUnit(u: Unit) {
  unit.value = u
  period.value = lastPeriod()
}
function shiftPeriod(dir: -1 | 1) {
  period.value = periodOf(dir < 0 ? addDays(period.value[0], -1) : addDays(period.value[1], 1))
}
const lastLabel = computed(() => (unit.value === 'day' ? '昨天' : `上${unitLabel.value}`))
const thisLabel = computed(() => (unit.value === 'day' ? '今天' : `本${unitLabel.value}`))
const periodDays = computed(() => daysBetween(period.value[0], period.value[1]))
const isCurrentPeriod = computed(() => period.value[1] >= todayUtc7())

const data = ref<UpgradeData | null>(null)
const loading = ref(false)
const error = ref('')
let pollTimer: ReturnType<typeof setTimeout> | null = null
async function load(sync = false, syncBaseline = false) {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  loading.value = true
  error.value = ''
  const [startDate, endDate] = period.value
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { sync, vipUpgrade: { betField: act.value.betField, syncBaseline } } })
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.users) || !res.data.vipUpgrade || !Array.isArray(res.data.dailyUsers)) throw new Error('查数据的程序还是旧版本，不支持 VIP 升级测算，请先更新')
    data.value = res.data
    if (res.data.syncing || res.data.baselineSyncing) pollTimer = setTimeout(() => void load(), 4000)
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}
watch(period, () => void load(), { immediate: true })
// 每天的打码按口径取，换口径要重新查
watch(() => act.value.betField, () => void load())
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
})

// ===== 模拟升级 =====
const levels = computed(() => act.value.levels)
const users = computed(() => data.value?.users ?? [])
const betOf = (u: UpgradeUser) => (act.value.betField === 'validBet' ? u.validBet : u.bet)
/** 这段时间开始时的等级 */
const startLevelOf = (u: UpgradeUser) => Math.max(0, u.curLevel - (data.value?.vipUpgrade?.upgradesSince[u.userId] ?? 0))

interface SimRow {
  userId: string
  account: string
  bet: number
  from: number
  to: number
  bonus: number
}
/** 每个会员每天的打码（按日期从早到晚） */
const dailyBets = computed(() => {
  const map = new Map<string, { date: string; bet: number }[]>()
  for (const u of data.value?.dailyUsers ?? []) {
    const list: { date: string; bet: number }[] = []
    for (const part of u.days.split(',')) {
      const [d, , b] = part.split(':')
      if (d) list.push({ date: d, bet: Number(b) || 0 })
    }
    map.set(u.userId, list)
  }
  return map
})
/** 有能用的历史总打码 */
const lifetime = computed(() => (data.value?.lifetime?.usable ? data.value.lifetime : null))
/** 每一级要的历史总打码：表里是每级再打码时累加起来 */
function cumNeeds(list: VipUpgradeLevel[]): number[] {
  if (act.value.needMode === 'cumulative') return list.map((l) => Number(l.need) || 0)
  let sum = 0
  return list.map((l, i) => (i === 0 ? 0 : (sum += Number(l.need) || 0)))
}
/** 历史总打码够到哪一级 */
function levelByTotal(cum: number[], list: VipUpgradeLevel[], total: number): number {
  let lv = 0
  for (let i = 1; i < list.length; i++) {
    if ((Number(list[i].need) || 0) <= 0 || total < cum[i]) break
    lv = i
  }
  return lv
}
/** 一天天模拟升级。progress：没有历史总打码时，开始时离下一级已打的比例（0~1）；k：奖金倍数 */
function simulate(list: VipUpgradeLevel[], progress: number, k = 1) {
  const perLevel = list.map(() => ({ count: 0, bonus: 0 }))
  const perDate = new Map<string, { users: number; upgrades: number; bonus: number }>()
  const rows: SimRow[] = []
  let payout = 0
  let upgrades = 0
  const cum = cumNeeds(list)
  const lt = lifetime.value
  for (const u of users.value) {
    let from: number
    // acc = 开始前的历史总打码
    let acc: number
    if (lt) {
      acc = lt.before[u.userId] ?? 0
      from = Math.max(levelByTotal(cum, list, acc), startLevelOf(u))
    } else {
      from = startLevelOf(u)
      const cur = cum[from] ?? 0
      const next = cum[from + 1] ?? cur
      acc = cur + (next - cur) * progress
    }
    let lv = from
    let bonus = 0
    let bet = 0
    for (const day of dailyBets.value.get(u.userId) ?? []) {
      bet += day.bet
      acc += day.bet
      let dayUp = 0
      let dayBonus = 0
      while (list[lv + 1] && (Number(list[lv + 1].need) || 0) > 0 && acc >= cum[lv + 1]) {
        lv++
        const b = list[lv].bonus * k
        dayUp++
        dayBonus += b
        perLevel[lv].count++
        perLevel[lv].bonus += b
      }
      if (dayUp > 0) {
        const pd = perDate.get(day.date) ?? { users: 0, upgrades: 0, bonus: 0 }
        pd.users++
        pd.upgrades += dayUp
        pd.bonus += dayBonus
        perDate.set(day.date, pd)
        bonus += dayBonus
      }
    }
    if (lv > from) {
      rows.push({ userId: u.userId, account: u.account, bet, from, to: lv, bonus })
      payout += bonus
      upgrades += lv - from
    }
  }
  return { perLevel, perDate: [...perDate.entries()].sort((a, b) => a[0].localeCompare(b[0])), rows, payout, upgrades }
}
const progress = computed(() => Math.min(99.99, Math.max(0, Number(act.value.startProgress) || 0)) / 100)
const sim = computed(() => simulate(levels.value, progress.value))

const actual = computed(() => data.value?.vipUpgrade?.actual ?? { records: 0, users: 0, amount: 0 })
/** 按同期实际升级次数校准起始进度：二分找让模拟升级次数 ≈ 实际的进度 */
const calibrateNote = ref('')
function calibrate() {
  const target = actual.value.records
  if (!target) {
    calibrateNote.value = '这段时间没有实际升级奖励，没法校准'
    return
  }
  let lo = 0
  let hi = 0.9999
  if (simulate(levels.value, hi).upgrades < target) {
    act.value.startProgress = 99.99
    calibrateNote.value = '进度调到最大也比实际少（可能有会员投注没拉全，或者口径不同）'
    return
  }
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2
    if (simulate(levels.value, mid).upgrades < target) lo = mid
    else hi = mid
  }
  act.value.startProgress = Number((hi * 100).toFixed(1))
  calibrateNote.value = `已按实际 ${formatNumberWithCommas(target)} 次升级校准`
}

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'vipUpgrade'))
const periodBudget = computed(() => dailyBudget.value * periodDays.value)
const budgetUse = computed(() => (periodBudget.value > 0 ? sim.value.payout / periodBudget.value : null))
/** 到今天为止算了几天（日均用） */
const simDays = computed(() => {
  const end = period.value[1] < todayUtc7() ? period.value[1] : todayUtc7()
  return Math.max(1, daysBetween(period.value[0], end))
})
/** 开始时各等级人数 */
const startCounts = computed(() => {
  const out = levels.value.map(() => 0)
  for (const u of users.value) {
    const l = startLevelOf(u)
    if (l < out.length) out[l]++
  }
  return out
})

watch(
  [() => sim.value.payout, () => data.value],
  () => {
    if (!data.value) return
    act.value[props.std ? 'stdResult' : 'lastResult'] = {
      startDate: period.value[0],
      endDate: period.value[1],
      days: periodDays.value,
      payout: Number(sim.value.payout.toFixed(2)),
      users: sim.value.rows.length,
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perLevel.map((x, lv) => ({ label: `VIP${lv}`, count: x.count, payout: Number(x.bonus.toFixed(2)) })),
    }
  }
)

function resetRules() {
  if (!confirm('把 VIP 晋级规则恢复成后台现在的规则？')) return
  act.value.levels = defaultUpgradeLevels()
}
function addLevel() {
  const last = levels.value[levels.value.length - 1]
  act.value.levels.push(last ? { ...last } : { need: 0, bonus: 0 })
}
function removeLevel() {
  if (levels.value.length > 1) act.value.levels.pop()
}

// ===== 建议：晋级奖金整体按同一倍数调（打码要求不变，升级人数不变，派发 × k） =====
const sugMode = ref<'total' | 'vip1'>('total')
const sugTarget = ref<number | null>(null)
const sugTargetValue = computed(() => (sugTarget.value && sugTarget.value > 0 ? sugTarget.value : periodBudget.value))
const sugVip1 = ref<number | null>(null)
const suggestion = computed(() => {
  if (!data.value || sim.value.payout <= 0) return null
  let k: number
  if (sugMode.value === 'total') {
    if (!(sugTargetValue.value > 0)) return null
    k = sugTargetValue.value / sim.value.payout
  } else {
    const base = levels.value[1]?.bonus ?? 0
    if (!sugVip1.value || sugVip1.value <= 0 || base <= 0) return null
    k = sugVip1.value / base
  }
  const list = levels.value.map((l) => ({ need: l.need, bonus: Math.round(l.bonus * k) }))
  return { k, list, payout: simulate(list, progress.value).payout }
})
function applySuggestion() {
  if (!suggestion.value) return
  if (!confirm(`按建议把晋级奖金整体 × ${suggestion.value.k.toFixed(4)}？（改了还可以「恢复后台规则」）`)) return
  act.value.levels = suggestion.value.list.map((l) => ({ ...l }))
}

// ===== 明细 =====
const keyword = ref('')
const listRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return sim.value.rows
    .filter((r) => !kw || r.userId.includes(kw) || r.account.toLowerCase().includes(kw))
    .sort((a, b) => b.bonus - a.bonus || b.bet - a.bet)
})
const ROW_H = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(listRows, ROW_H)

// ===== 测算 vs 实际：逐级、逐人对一下差在哪 =====
type CmpKind = 'simOnly' | 'actOnly' | 'simMore' | 'simLess'
const CMP_LABEL: Record<CmpKind, string> = { simOnly: '测算升了、实际没升', actOnly: '实际升了、测算没升', simMore: '都升了、测算多', simLess: '都升了、测算少' }
interface CmpRow {
  userId: string
  account: string
  kind: CmpKind
  /** 开始前历史总打码（没有底数是 null） */
  before: number | null
  bet: number
  curLevel: number
  /** 这段时间开始后实际领到的升级条数 */
  since: number
  /** 历史总打码够到的等级 */
  byTotal: number | null
  simFrom: number | null
  simTo: number | null
  actLevels: string
  simBonus: number
  actBonus: number
}
/** 实际奖励金额 → 等级（按现在规则表里的晋级奖金对；对不上显示金额） */
const bonusLevel = computed(() => {
  const m = new Map<number, number>()
  levels.value.forEach((l, i) => {
    if (i > 0 && l.bonus > 0 && !m.has(l.bonus)) m.set(l.bonus, i)
  })
  return m
})
const compare = computed(() => {
  const actualBy = data.value?.vipUpgrade?.actualByUser
  if (!data.value || !actualBy) return null
  const perLevel = levels.value.map((_, i) => ({ sim: sim.value.perLevel[i]?.count ?? 0, simBonus: sim.value.perLevel[i]?.bonus ?? 0, act: 0, actBonus: 0 }))
  let unknownAct = 0
  for (const list of Object.values(actualBy)) {
    for (const a of list) {
      const lv = bonusLevel.value.get(a)
      if (lv === undefined) unknownAct++
      else {
        perLevel[lv].act++
        perLevel[lv].actBonus += a
      }
    }
  }
  const simBy = new Map(sim.value.rows.map((r) => [r.userId, r]))
  const userBy = new Map(users.value.map((u) => [u.userId, u]))
  const cum = cumNeeds(levels.value)
  const lt = lifetime.value
  const rows: CmpRow[] = []
  const sum: Record<CmpKind, { users: number; diff: number }> = { simOnly: { users: 0, diff: 0 }, actOnly: { users: 0, diff: 0 }, simMore: { users: 0, diff: 0 }, simLess: { users: 0, diff: 0 } }
  let matched = 0
  for (const id of new Set([...simBy.keys(), ...Object.keys(actualBy)])) {
    const sr = simBy.get(id)
    const al = actualBy[id] ?? []
    const simBonus = sr?.bonus ?? 0
    const actBonus = al.reduce((t, x) => t + x, 0)
    if (Math.abs(simBonus - actBonus) < 0.01) {
      matched++
      continue
    }
    const kind: CmpKind = !sr ? 'actOnly' : al.length === 0 ? 'simOnly' : simBonus > actBonus ? 'simMore' : 'simLess'
    const u = userBy.get(id)
    const before = lt ? (lt.before[id] ?? 0) : null
    sum[kind].users++
    sum[kind].diff += simBonus - actBonus
    rows.push({
      userId: id,
      account: u?.account ?? sr?.account ?? '',
      kind,
      before,
      bet: u ? betOf(u) : 0,
      curLevel: u?.curLevel ?? 0,
      since: data.value.vipUpgrade?.upgradesSince[id] ?? 0,
      byTotal: before === null ? null : levelByTotal(cum, levels.value, before),
      simFrom: sr?.from ?? (u ? startLevelOf(u) : null),
      simTo: sr?.to ?? null,
      actLevels: al.map((a) => (bonusLevel.value.has(a) ? `VIP${bonusLevel.value.get(a)}` : money(a))).join('、'),
      simBonus,
      actBonus,
    })
  }
  return { perLevel, unknownAct, rows, sum, matched }
})
const cmpKind = ref<CmpKind>('simMore')
const cmpRows = computed(() =>
  (compare.value?.rows ?? []).filter((r) => r.kind === cmpKind.value).sort((a, b) => Math.abs(b.simBonus - b.actBonus) - Math.abs(a.simBonus - a.actBonus))
)
const CMP_ROW_H = 32
const cmpVirtual = useVirtualRows(cmpRows, CMP_ROW_H)
const cmpRef = cmpVirtual.containerRef

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>⬆️ VIP升级 · 按历史打码模拟晋级奖金</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="loading || data?.syncing" title="让数据端马上从后台拉这段时间每天的会员投注（没拉过的天 + 最近 3 天），拉完自动刷新" @click="load(true)">
            {{ data?.syncing ? '⏳ 同步中...' : '⬇️ 同步本期投注' }}
          </button>
          <button class="btn-mini" :disabled="loading" @click="load()">{{ loading ? '查询中...' : '🔄 刷新' }}</button>
        </div>
      </div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button :class="{ active: unit === 'day' }" @click="setUnit('day')">按天</button>
          <button :class="{ active: unit === 'week' }" @click="setUnit('week')">按周</button>
          <button :class="{ active: unit === 'month' }" @click="setUnit('month')">按月</button>
        </div>
        <button class="btn-mini" @click="shiftPeriod(-1)">◀</button>
        <span class="mono font-bold">{{ period[0] === period[1] ? period[0] : `${period[0]} ~ ${period[1]}` }}</span>
        <button class="btn-mini" @click="shiftPeriod(1)">▶</button>
        <button class="btn-mini" @click="period = lastPeriod()">{{ lastLabel }}</button>
        <button class="btn-mini" @click="period = periodOf(todayUtc7())">{{ thisLabel }}</button>
        <span v-if="isCurrentPeriod" class="fc-tag gray">{{ thisLabel }}还没过完，只算到现在</span>
        <span class="fc-label fc-right">打码口径</span>
        <div class="fc-seg">
          <button :class="{ active: act.betField === 'bet' }" @click="act.betField = 'bet'">打码量 (bet)</button>
          <button :class="{ active: act.betField === 'validBet' }" @click="act.betField = 'validBet'">有效投注</button>
        </div>
      </div>
      <div class="fc-bar">
        <span class="fc-label">晋级打码</span>
        <div class="fc-seg">
          <button :class="{ active: act.needMode === 'incremental' }" title="每一级要从上一级起再打这么多码" @click="act.needMode = 'incremental'">每级再打码</button>
          <button :class="{ active: act.needMode === 'cumulative' }" title="表里的数是从 0 开始累计的打码" @click="act.needMode = 'cumulative'">累计打码</button>
        </div>
        <template v-if="lifetime">
          <span class="fc-tag">按历史总打码</span>
          <span class="fc-hint">
            底数 {{ lifetime.startDate }} ~ {{ lifetime.asOf }}（{{ formatNumberWithCommas(lifetime.rows) }} 人）+ 之后的每日投注
            <b v-if="lifetime.gapDays > 0" class="fc-bad">，中间缺 {{ lifetime.gapDays }} 天每日投注，会偏少</b>
          </span>
          <button class="btn-mini" :disabled="data?.baselineSyncing" @click="load(false, true)">{{ data?.baselineSyncing ? '⏳ 拉取中...' : '重新拉历史底数' }}</button>
        </template>
        <template v-else>
          <button class="btn-mini btn-primary" :disabled="!data || data.baselineSyncing" @click="load(false, true)">
            {{ data?.baselineSyncing ? '⏳ 拉取中...' : '⬇️ 拉历史总打码' }}
          </button>
          <span class="fc-hint fc-bad">
            {{ data?.lifetime && !data.lifetime.usable ? `历史底数截至 ${data.lifetime.asOf}，比这段时间晚，选更近的日期或重新拉` : '还没有历史总打码，先用「起始进度」假设' }}
          </span>
          <span class="fc-label">起始进度</span>
          <input v-model.lazy.number="act.startProgress" type="number" min="0" max="99.99" step="1" class="fc-input fc-num" />
          <span class="fc-hint">%</span>
          <button class="btn-mini" :disabled="!data" @click="calibrate">按同期实际校准</button>
          <span v-if="calibrateNote" class="fc-hint">{{ calibrateNote }}</span>
        </template>
        <span class="fc-label fc-right">占活动彩金</span>
        <input v-model.lazy.number="act.sharePct" type="number" min="0" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">% → 本期 {{ periodDays }} 天预算 <b class="mono highlight-blue">{{ money(periodBudget) }}</b></span>
      </div>
    </div>

    <div v-if="error" class="fc-warn fc-bad">⚠️ {{ error }}</div>
    <div v-if="data?.baselineSyncing" class="fc-warn">⏳ {{ data.baselineText || '正在拉历史总打码' }}，拉完自动刷新</div>
    <div v-else-if="data?.baselineError" class="fc-warn fc-bad">⚠️ 拉历史总打码失败：{{ data.baselineError }}</div>
    <div v-if="data && (data.missingDays.length > 0 || data.syncing)" class="fc-warn">
      <template v-if="data.syncing">⏳ {{ data.syncText || '正在拉会员当日投注' }}，拉完自动刷新</template>
      <template v-else>
        这段时间有 {{ data.missingDays.length }} 天还没拉会员当日投注（{{ data.missingDays[0] }}{{ data.missingDays.length > 1 ? ` ~ ${data.missingDays[data.missingDays.length - 1]}` : '' }}），算出来会偏少，点右上角「同步本期投注」
      </template>
    </div>

    <div v-if="data" class="panel-card">
      <div class="fc-kpis">
        <div class="fc-kpi accent">
          <span>测算晋级奖金</span><b class="mono">{{ money(sim.payout) }}</b>
          <small>{{ formatNumberWithCommas(sim.rows.length) }} 人升级 {{ formatNumberWithCommas(sim.upgrades) }} 次</small>
        </div>
        <div v-if="simDays > 1" class="fc-kpi accent">
          <span>每天平均支出</span><b class="mono">{{ money(sim.payout / simDays) }}</b>
          <small>{{ simDays }} 天；每天预算 {{ money(dailyBudget) }}</small>
        </div>
        <div class="fc-kpi">
          <span>同期实际升级奖励</span><b class="mono">{{ money(actual.amount) }}</b>
          <small>{{ formatNumberWithCommas(actual.users) }} 人 {{ formatNumberWithCommas(actual.records) }} 次（优惠明细 VIP升级）</small>
        </div>
        <div class="fc-kpi" :class="{ warn: budgetUse !== null && budgetUse > 1 }">
          <span>占本期预算</span><b class="mono">{{ pctText(budgetUse) }}</b>
          <small>预算 {{ money(periodBudget) }}</small>
        </div>
        <div class="fc-kpi">
          <span>占本期总充值</span><b class="mono">{{ pctText(periodRecharge > 0 ? sim.payout / periodRecharge : null) }}</b>
          <small>总充值 {{ money(periodRecharge) }}</small>
        </div>
        <div class="fc-kpi">
          <span>有打码的会员</span><b class="mono">{{ formatNumberWithCommas(users.length) }}</b>
          <small>已拉 {{ data.syncedDays }} / {{ periodDays }} 天，测试会员不算</small>
        </div>
      </div>
    </div>

    <div v-if="compare" class="panel-card">
      <div class="panel-header">
        <span>🔍 测算 vs 实际（差 {{ money(sim.payout - actual.amount) }}：对上 {{ formatNumberWithCommas(compare.matched) }} 人，下面是对不上的）</span>
      </div>
      <div class="table-wrap fc-rules">
        <table class="data-table">
          <thead>
            <tr>
              <th>升到</th>
              <th class="text-right">测算次数</th>
              <th class="text-right">实际次数</th>
              <th class="text-right">次数差</th>
              <th class="text-right">测算奖金</th>
              <th class="text-right">实际奖金</th>
              <th class="text-right">奖金差</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="(x, lv) in compare.perLevel" :key="lv">
              <tr v-if="x.sim || x.act">
                <td class="mono font-bold">VIP{{ lv }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(x.sim) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(x.act) }}</td>
                <td class="text-right mono" :class="{ 'fc-bad': x.sim !== x.act }">{{ x.sim - x.act > 0 ? '+' : '' }}{{ formatNumberWithCommas(x.sim - x.act) }}</td>
                <td class="text-right mono">{{ money(x.simBonus) }}</td>
                <td class="text-right mono">{{ money(x.actBonus) }}</td>
                <td class="text-right mono font-bold" :class="{ 'fc-bad': Math.abs(x.simBonus - x.actBonus) > 0.01 }">{{ x.simBonus - x.actBonus > 0 ? '+' : '' }}{{ money(x.simBonus - x.actBonus) }}</td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
      <div v-if="compare.unknownAct > 0" class="fc-note">另有 {{ formatNumberWithCommas(compare.unknownAct) }} 次实际奖励金额和规则表里的晋级奖金对不上（规则表可能和后台不一样）</div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button v-for="k in (Object.keys(CMP_LABEL) as CmpKind[])" :key="k" :class="{ active: cmpKind === k }" @click="cmpKind = k">
            {{ CMP_LABEL[k] }} {{ formatNumberWithCommas(compare.sum[k].users) }} 人 · {{ compare.sum[k].diff > 0 ? '+' : '' }}{{ money(compare.sum[k].diff) }}
          </button>
        </div>
      </div>
      <div ref="cmpRef" class="table-wrap fc-list" @scroll="cmpVirtual.onScroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>会员ID</th>
              <th>账号</th>
              <th class="text-right" title="开始前的历史总打码（底数 + 每日投注）">开始前历史打码</th>
              <th class="text-right" title="历史总打码够到的等级">打码够到</th>
              <th class="text-right" title="会员表现在的等级 − 这段时间开始后领到的升级奖励条数">会员表等级 − 已领</th>
              <th class="text-right">本期打码</th>
              <th>测算</th>
              <th>实际领到</th>
              <th class="text-right">测算奖金</th>
              <th class="text-right">实际奖金</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="cmpRows.length === 0">
              <td colspan="10" class="empty-cell">没有</td>
            </tr>
            <template v-else>
              <tr v-if="cmpVirtual.padTop.value > 0" :style="{ height: `${cmpVirtual.padTop.value}px` }"><td colspan="10"></td></tr>
              <tr v-for="{ row: r } in cmpVirtual.visibleRows.value" :key="r.userId" :style="{ height: `${CMP_ROW_H}px` }">
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td class="text-right mono">{{ r.before === null ? '-' : money(r.before) }}</td>
                <td class="text-right mono">{{ r.byTotal === null ? '-' : `VIP${r.byTotal}` }}</td>
                <td class="text-right mono">VIP{{ r.curLevel }} − {{ r.since }}</td>
                <td class="text-right mono">{{ money(r.bet) }}</td>
                <td class="mono">{{ r.simTo === null ? (r.simFrom === null ? '没打码' : `VIP${r.simFrom} 没升`) : `VIP${r.simFrom} → VIP${r.simTo}` }}</td>
                <td class="mono">{{ r.actLevels || '-' }}</td>
                <td class="text-right mono">{{ money(r.simBonus) }}</td>
                <td class="text-right mono">{{ money(r.actBonus) }}</td>
              </tr>
              <tr v-if="cmpVirtual.padBottom.value > 0" :style="{ height: `${cmpVirtual.padBottom.value}px` }"><td colspan="10"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="data && sim.perDate.length > 0 && period[0] !== period[1]" class="panel-card">
      <div class="panel-header"><span>📆 每天晋级奖金支出</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">升级人数</th>
              <th class="text-right">升级次数</th>
              <th class="text-right">晋级奖金</th>
              <th class="text-right">占每天预算</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[d, v] in sim.perDate" :key="d">
              <td class="mono">{{ d }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.users) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.upgrades) }}</td>
              <td class="text-right mono font-bold">{{ money(v.bonus) }}</td>
              <td class="text-right mono" :class="{ 'fc-bad': dailyBudget > 0 && v.bonus > dailyBudget }">{{ pctText(dailyBudget > 0 ? v.bonus / dailyBudget : null) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 VIP 晋级规则（下标 = VIP 等级）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="addLevel">＋ 加一级</button>
          <button class="btn-mini" :disabled="levels.length <= 1" @click="removeLevel">删最后一级</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap fc-rules">
        <table class="data-table">
          <thead>
            <tr>
              <th>VIP</th>
              <th class="text-right">晋级需{{ act.needMode === 'incremental' ? '再' : '累计' }}打码</th>
              <th class="text-right">晋级奖金</th>
              <th class="text-right" title="晋级奖金 ÷ 晋级打码">奖金 / 打码</th>
              <th class="text-right" title="周期开始时在这一级的会员">开始时人数</th>
              <th class="text-right">升到这一级</th>
              <th class="text-right">奖金合计</th>
              <th class="text-right">占派发</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(l, lv) in act.levels" :key="lv" :class="{ 'fc-dim': lv === 0 }">
              <td class="mono font-bold">VIP{{ lv }}</td>
              <td><input v-model.lazy.number="l.need" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="l.bonus" type="number" min="0" class="fc-cell-input" /></td>
              <td class="text-right mono">{{ l.need > 0 && l.bonus > 0 ? pctText(l.bonus / l.need) : '-' }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(startCounts[lv] || 0) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(sim.perLevel[lv]?.count || 0) }}</td>
              <td class="text-right mono font-bold">{{ money(sim.perLevel[lv]?.bonus || 0) }}</td>
              <td class="text-right mono">{{ pctText(sim.payout > 0 ? (sim.perLevel[lv]?.bonus || 0) / sim.payout : null) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td colspan="3"></td>
              <td class="text-right mono">{{ formatNumberWithCommas(users.length) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(sim.upgrades) }}</td>
              <td class="text-right mono">{{ money(sim.payout) }}</td>
              <td class="text-right mono">100%</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="fc-note">
        升级按历史总打码：开始前的历史总打码 = 历史底数 + 之后的每日投注，开始等级取它够到的等级和「会员表等级 − 这段时间开始后领到的升级奖励条数」里大的；
        「每级再打码」时每一级要的历史总打码 = 前面各级加起来。按天累加打码，哪天够了下一级就那天升级、发那一级的晋级奖金（一天打码多可以连升几级）。
        保级条件都是 0，不考虑降级。
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header"><span>💡 建议晋级奖金（按 {{ period[0] }} ~ {{ period[1] }} 的数据，奖金整体按同一倍数调，打码要求不变）</span></div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button :class="{ active: sugMode === 'total' }" @click="sugMode = 'total'">按派发总额</button>
          <button :class="{ active: sugMode === 'vip1' }" @click="sugMode = 'vip1'">按 VIP1 奖金</button>
        </div>
        <template v-if="sugMode === 'total'">
          <span class="fc-label">目标派发</span>
          <input v-model.lazy.number="sugTarget" type="number" min="0" class="fc-input fc-wide" :placeholder="`本期预算 ${money(periodBudget)}`" />
          <span class="fc-hint">空 = 用本期预算</span>
        </template>
        <template v-else>
          <span class="fc-label">VIP1 奖金设成</span>
          <input v-model.lazy.number="sugVip1" type="number" min="0" class="fc-input fc-wide" :placeholder="String(levels[1]?.bonus ?? '')" />
          <span class="fc-hint">其他等级按同样倍数跟着调</span>
        </template>
      </div>
      <template v-if="suggestion">
        <div class="fc-bar">
          <span>
            建议整体 × <b class="mono highlight-blue">{{ suggestion.k.toFixed(4) }}</b>，派发 <b class="mono">{{ money(suggestion.payout) }}</b>
            （现在 {{ money(sim.payout) }}），占本期预算 {{ pctText(periodBudget > 0 ? suggestion.payout / periodBudget : null) }}
          </span>
          <button class="btn-mini btn-primary fc-right" @click="applySuggestion">套用建议</button>
        </div>
        <div class="table-wrap fc-rules">
          <table class="data-table">
            <thead>
              <tr>
                <th>VIP</th>
                <th class="text-right">晋级打码</th>
                <th class="text-right">晋级奖金：现在 → 建议</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(l, lv) in suggestion.list" :key="lv">
                <td class="mono font-bold">VIP{{ lv }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(l.need) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(levels[lv].bonus) }} → <b>{{ formatNumberWithCommas(l.bonus) }}</b></td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <div v-else class="fc-note">
        {{ !data || sim.payout <= 0 ? '按现在的规则这段时间没有人升级（先同步本期投注）' : sugMode === 'total' ? '先填目标派发（或填上面的平均日总充值得到预算）' : '填 VIP1 奖金要设成多少' }}
      </div>
    </div>

    <div v-if="data" class="panel-card">
      <div class="panel-header">
        <span>👤 升级会员（{{ formatNumberWithCommas(listRows.length) }} 人）</span>
        <div class="header-tools">
          <input v-model.lazy="keyword" class="fc-input" placeholder="搜会员ID / 账号，回车搜" />
        </div>
      </div>
      <div ref="containerRef" class="table-wrap fc-list" @scroll="onScroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>会员ID</th>
              <th>账号</th>
              <th class="text-right">本期打码</th>
              <th>升级</th>
              <th class="text-right">晋级奖金</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="6" class="empty-cell">{{ loading ? '查询中...' : '没有会员升级' }}</td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="6"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.userId" :style="{ height: `${ROW_H}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td class="text-right mono">{{ money(r.bet) }}</td>
                <td class="mono">VIP{{ r.from }} → VIP{{ r.to }}</td>
                <td class="text-right mono font-bold">{{ money(r.bonus) }}</td>
              </tr>
              <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td colspan="6"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
