<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { useVirtualRows } from '../../../composables/useVirtualRows'
import {
  activityDailyBudget,
  addDays,
  daysBetween,
  defaultDailyTaskTiers,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type DailyBetTier,
  type DailyTaskId,
} from './forecastStore'

/**
 * 每日累计投注 / 每日累计亏损测算：会员当天（UTC+7）打码（亏损 = −输赢）≥ 某一档门槛就发这一档奖励，只发达到的最高一档（不叠加），第二天 00:15 左右发。
 * 拿一段时间每个会员每天的打码 / 亏损 / 充值按规则算派发，和优惠明细里实际发的（任务中心 10-31 / 10-36 / 10-29，按发放日期 − 1 天对回投注日期）对照
 * 每周累计投注同一套：每天的打码按周（周一 ~ 周日）加起来再套档位，后台发放代码还不知道，没有实际对照
 */

const props = defineProps<{ siteId: string; activityId: DailyTaskId; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities[props.activityId])
const isLoss = computed(() => props.activityId === 'dailyLoss')
const isRecharge = computed(() => props.activityId === 'dailyRecharge')
/** 每周累计投注：周一 ~ 周日打码加起来够哪一档发哪一档（后台发放代码还不知道，没有实际对照） */
const isWeekly = computed(() => props.activityId === 'weeklyBet')
/** 按打码算（有打码口径可选） */
const isBet = computed(() => !isLoss.value && !isRecharge.value)
/** 门槛叫什么：打码 / 亏损 / 充值 */
const metric = computed(() => (isLoss.value ? '亏损' : isRecharge.value ? '充值' : '打码'))
const title = computed(() => (isLoss.value ? '每日累计亏损' : isRecharge.value ? '每日累计充值' : isWeekly.value ? '每周累计投注' : '每日累计投注'))
const icon = computed(() => (isLoss.value ? '🛟' : isRecharge.value ? '💳' : isWeekly.value ? '📆' : '🎯'))
/** 按天 / 按周累计 */
const dayWord = computed(() => (isWeekly.value ? '当周' : '当天'))
/** 优惠明细里的任务类型 */
const taskCode = computed(() => (isLoss.value ? '10-36' : isRecharge.value ? '10-29' : '10-31'))

interface DailyUser {
  userId: string
  account: string
  vipLevel: number
  /** 日期:充值:打码,… */
  days: string
}
interface DailyBetData {
  dailyUsers: DailyUser[]
  /** 实际发放：投注日期 + 金额 */
  actualDailyBet: { date: string; amount: number; count: number; users: number }[]
  syncedDays: number
  missingDays: string[]
  syncing: boolean
  syncText: string
  maxDays: number
  daily: { date: string; recharge: number }[]
}

// ===== 测算周期：默认按天（昨天），也可以按周 / 月；每周累计投注默认按周（上周），不能按天 =====
type Unit = 'day' | 'week' | 'month'
const unit = ref<Unit>(props.activityId === 'weeklyBet' ? 'week' : 'day')
const unitLabel = computed(() => ({ day: '天', week: '周', month: '月' })[unit.value])
const periodOf = (d: string): [string, string] => (unit.value === 'day' ? [d, d] : unit.value === 'week' ? weekOf(d) : monthOf(d))
const lastPeriod = (): [string, string] =>
  unit.value === 'day'
    ? periodOf(addDays(todayUtc7(), -1))
    : unit.value === 'week'
      ? weekOf(addDays(todayUtc7(), -7))
      : monthOf(addDays(monthOf(todayUtc7())[0], -1))
const lastLabel = computed(() => (unit.value === 'day' ? '昨天' : `上${unitLabel.value}`))
const thisLabel = computed(() => (unit.value === 'day' ? '今天' : `本${unitLabel.value}`))
const period = ref<[string, string]>(lastPeriod())
function setUnit(u: Unit) {
  unit.value = u
  period.value = lastPeriod()
}
function shiftPeriod(dir: -1 | 1) {
  period.value = periodOf(dir < 0 ? addDays(period.value[0], -1) : addDays(period.value[1], 1))
}
const periodDays = computed(() => daysBetween(period.value[0], period.value[1]))
const isCurrentPeriod = computed(() => period.value[1] >= todayUtc7())
/** 算派发的天数（到今天为止） */
const countDays = computed(() => {
  const end = period.value[1] < todayUtc7() ? period.value[1] : todayUtc7()
  return Math.max(1, daysBetween(period.value[0], end))
})

// 数据端只返回打码够最低一档的天，最低门槛变了要重新查
const tiers = computed(() => act.value.tiers)
// 每周累计要每天的打码都拿来加，不能按最低一档筛
const minBet = computed(() => (isWeekly.value ? 0.01 : Math.min(...tiers.value.map((t) => Number(t.bet) || 0).filter((v) => v > 0), Infinity)))

const data = ref<DailyBetData | null>(null)
const loading = ref(false)
const error = ref('')
let pollTimer: ReturnType<typeof setTimeout> | null = null
let reloadTimer: ReturnType<typeof setTimeout> | null = null

async function load(sync = false) {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  loading.value = true
  error.value = ''
  const [startDate, endDate] = period.value
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({
      menu: 'forecast',
      startDate,
      endDate,
      filters: {
        sync,
        dailyBet: { minBet: Number.isFinite(minBet.value) ? minBet.value : 0, betField: act.value.betField, metric: isLoss.value ? 'loss' : isRecharge.value ? 'recharge' : 'bet' },
      },
    })
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.dailyUsers) || !Array.isArray(res.data.actualDailyBet)) throw new Error(`查数据的程序还是旧版本，不支持${title.value}测算，请先更新`)
    data.value = res.data
    if (res.data.syncing) pollTimer = setTimeout(() => void load(), 4000)
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}
watch(period, () => void load(), { immediate: true })
// 最低门槛或打码口径变了：停手 0.6 秒后重新查
watch([minBet, () => act.value.betField], () => {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => void load(), 600)
})
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
  if (reloadTimer) clearTimeout(reloadTimer)
})

// ===== 按规则算 =====
/** 每个会员每天的打码 */
const parsedUsers = computed(() =>
  (data.value?.dailyUsers ?? []).map((u) => {
    const days: { date: string; bet: number }[] = []
    for (const part of u.days.split(',')) {
      const [d, , b] = part.split(':')
      if (d) days.push({ date: d, bet: Number(b) || 0 })
    }
    return { userId: u.userId, account: u.account, vipLevel: u.vipLevel, days }
  })
)
/** 打码够到第几档（-1 = 不够） */
function tierOf(list: DailyBetTier[], bet: number): number {
  let idx = -1
  list.forEach((t, i) => {
    if (t.bet > 0 && bet >= t.bet && (idx < 0 || t.bet >= list[idx].bet)) idx = i
  })
  return idx
}

interface UserRow {
  userId: string
  account: string
  vipLevel: number
  days: number
  bet: number
  amount: number
  /** 最高到过第几档 */
  top: number
}
/** 每周累计：每天的打码按周（周一 ~ 周日）加起来，date 用「周一 ~ 周日」 */
function byWeek(days: { date: string; bet: number }[]) {
  const map = new Map<string, number>()
  for (const d of days) {
    const [a, b] = weekOf(d.date)
    const key = `${a} ~ ${b}`
    map.set(key, (map.get(key) ?? 0) + d.bet)
  }
  return [...map.entries()].map(([date, bet]) => ({ date, bet }))
}
/** 按规则算（k = 奖励整体倍数，建议用） */
function simulate(list: DailyBetTier[], k = 1) {
  const perTier = list.map(() => ({ count: 0, payout: 0 }))
  const perDate = new Map<string, { users: number; payout: number }>()
  const users: UserRow[] = []
  let payout = 0
  for (const u of parsedUsers.value) {
    let amount = 0
    let days = 0
    let bet = 0
    let top = -1
    for (const d of isWeekly.value ? byWeek(u.days) : u.days) {
      const idx = tierOf(list, d.bet)
      if (idx < 0) continue
      const r = list[idx].reward * k
      perTier[idx].count++
      perTier[idx].payout += r
      const pd = perDate.get(d.date) ?? { users: 0, payout: 0 }
      pd.users++
      pd.payout += r
      perDate.set(d.date, pd)
      amount += r
      days++
      bet += d.bet
      if (top < 0 || list[idx].bet > list[top].bet) top = idx
    }
    if (days > 0) {
      users.push({ userId: u.userId, account: u.account, vipLevel: u.vipLevel, days, bet, amount, top })
      payout += amount
    }
  }
  return { perTier, perDate, users, payout }
}
const sim = computed(() => simulate(tiers.value))
const totalTimes = computed(() => sim.value.perTier.reduce((s, x) => s + x.count, 0))

// ===== 实际发放（优惠明细）：金额对回档位 =====
const actual = computed(() => {
  // 每周累计投注不知道后台发放代码，不对照（旧版数据端会把每日累计投注的实际发放带回来，不能用）
  const list = isWeekly.value ? [] : (data.value?.actualDailyBet ?? [])
  const perTier = tiers.value.map(() => ({ count: 0, payout: 0 }))
  const perDate = new Map<string, { count: number; payout: number }>()
  let other = 0
  let count = 0
  let payout = 0
  for (const r of list) {
    const idx = tiers.value.findIndex((t) => t.reward === r.amount)
    if (idx >= 0) {
      perTier[idx].count += r.count
      perTier[idx].payout += r.amount * r.count
    } else other += r.count
    const pd = perDate.get(r.date) ?? { count: 0, payout: 0 }
    pd.count += r.count
    pd.payout += r.amount * r.count
    perDate.set(r.date, pd)
    count += r.count
    payout += r.amount * r.count
  }
  return { perTier, perDate, other, count, payout }
})
/** 规则改过（和后台不一样）时实际按金额对不上档位 */
const rulesChanged = computed(() => JSON.stringify(tiers.value) !== JSON.stringify(defaultDailyTaskTiers(props.activityId)))

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, props.activityId))
const periodBudget = computed(() => dailyBudget.value * periodDays.value)
/** 每天 / 每周派发表里一行的预算 */
const rowBudget = computed(() => dailyBudget.value * (isWeekly.value ? 7 : 1))
const budgetUse = computed(() => (periodBudget.value > 0 ? sim.value.payout / periodBudget.value : null))

watch(
  [() => sim.value.payout, () => data.value],
  () => {
    if (!data.value) return
    act.value[props.std ? 'stdResult' : 'lastResult'] = {
      startDate: period.value[0],
      endDate: period.value[1],
      days: countDays.value,
      payout: Number(sim.value.payout.toFixed(2)),
      users: sim.value.users.length,
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perTier.map((x, i) => ({ label: `≥ ${formatNumberWithCommas(tiers.value[i].bet)}`, count: x.count, payout: Number(x.payout.toFixed(2)) })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm(`把${title.value}规则恢复成后台现在的规则？`)) return
  act.value.tiers = defaultDailyTaskTiers(props.activityId)
}
function addTier() {
  const last = tiers.value[tiers.value.length - 1]
  act.value.tiers.push(last ? { bet: last.bet * 10, reward: last.reward * 10 } : { bet: 0, reward: 0 })
}
function removeTier() {
  if (tiers.value.length > 1) act.value.tiers.pop()
}

// ===== 建议：奖励整体按同一倍数调（门槛不变，领到的人不变，派发 × k） =====
const sugMode = ref<'total' | 'tier1'>('total')
const sugTarget = ref<number | null>(null)
const sugTargetValue = computed(() => (sugTarget.value && sugTarget.value > 0 ? sugTarget.value : periodBudget.value))
const sugTier1 = ref<number | null>(null)
const suggestion = computed(() => {
  if (!data.value || sim.value.payout <= 0) return null
  let k: number
  if (sugMode.value === 'total') {
    if (!(sugTargetValue.value > 0)) return null
    k = sugTargetValue.value / sim.value.payout
  } else {
    const base = tiers.value[0]?.reward ?? 0
    if (!sugTier1.value || sugTier1.value <= 0 || base <= 0) return null
    k = sugTier1.value / base
  }
  const list: DailyBetTier[] = tiers.value.map((t) => ({ bet: t.bet, reward: Math.round(t.reward * k) }))
  return { k, list, payout: simulate(list).payout }
})
function applySuggestion() {
  if (!suggestion.value) return
  if (!confirm(`按建议把奖励整体 × ${suggestion.value.k.toFixed(4)}？（改了还可以「恢复后台规则」）`)) return
  act.value.tiers = suggestion.value.list.map((t) => ({ ...t }))
}

// ===== 会员明细 =====
const keyword = ref('')
const listRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return sim.value.users
    .filter((r) => !kw || r.userId.includes(kw) || r.account.toLowerCase().includes(kw))
    .sort((a, b) => b.amount - a.amount || b.bet - a.bet)
})
const ROW_H = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(listRows, ROW_H)

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
const diffText = (a: number, b: number) => `${a - b > 0 ? '+' : ''}${money(a - b)}`
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>{{ icon }} {{ title }} · 按每{{ isWeekly ? '周' : '天' }}{{ metric }}算</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="loading || data?.syncing" title="让数据端马上从后台拉这段时间每天的会员投注（没拉过的天 + 最近 3 天），拉完自动刷新" @click="load(true)">
            {{ data?.syncing ? '⏳ 同步中...' : '⬇️ 同步本期投注' }}
          </button>
          <button class="btn-mini" :disabled="loading" @click="load()">{{ loading ? '查询中...' : '🔄 刷新' }}</button>
        </div>
      </div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button v-if="!isWeekly" :class="{ active: unit === 'day' }" @click="setUnit('day')">按天</button>
          <button :class="{ active: unit === 'week' }" @click="setUnit('week')">按周</button>
          <button :class="{ active: unit === 'month' }" @click="setUnit('month')">按月</button>
        </div>
        <button class="btn-mini" @click="shiftPeriod(-1)">◀</button>
        <span class="mono font-bold">{{ period[0] === period[1] ? period[0] : `${period[0]} ~ ${period[1]}` }}</span>
        <button class="btn-mini" @click="shiftPeriod(1)">▶</button>
        <button class="btn-mini" @click="period = lastPeriod()">{{ lastLabel }}</button>
        <button class="btn-mini" @click="period = periodOf(todayUtc7())">{{ thisLabel }}</button>
        <span v-if="isCurrentPeriod" class="fc-tag gray">{{ thisLabel }}还没过完，只算到现在</span>
        <span v-if="isBet" class="fc-label fc-right">打码口径</span>
        <span v-else-if="isLoss" class="fc-hint fc-right">亏损 = 当天输赢取负（会员输的钱）</span>
        <span v-else class="fc-hint fc-right">充值 = 当天成功充值合计</span>
        <div v-if="isBet" class="fc-seg">
          <button :class="{ active: act.betField === 'validBet' }" @click="act.betField = 'validBet'">有效投注</button>
          <button :class="{ active: act.betField === 'bet' }" @click="act.betField = 'bet'">打码量 (bet)</button>
        </div>
      </div>
      <div class="fc-bar">
        <span class="fc-label">彩金</span>
        <input v-model.lazy.number="act.turnover" type="number" min="0" step="1" class="fc-input fc-num" />
        <span class="fc-hint">倍流水（只记着，不影响派发）</span>
        <span class="fc-label fc-right">占活动彩金</span>
        <input v-model.lazy.number="act.sharePct" type="number" min="0" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">% → 每天预算 <b class="mono">{{ money(dailyBudget) }}</b>，本期 {{ periodDays }} 天 <b class="mono highlight-blue">{{ money(periodBudget) }}</b></span>
      </div>
    </div>

    <div v-if="error" class="fc-warn fc-bad">⚠️ {{ error }}</div>
    <div v-if="data && (data.missingDays.length > 0 || data.syncing)" class="fc-warn">
      <template v-if="data.syncing">⏳ {{ data.syncText || '正在拉会员当日投注' }}，拉完自动刷新</template>
      <template v-else>
        这段时间有 {{ data.missingDays.length }} 天还没拉会员当日投注（{{ data.missingDays[0] }}{{ data.missingDays.length > 1 ? ` ~ ${data.missingDays[data.missingDays.length - 1]}` : '' }}），算出来会偏少，点右上角「同步本期投注」
      </template>
    </div>

    <div v-if="data" class="panel-card">
      <div class="fc-kpis">
        <div class="fc-kpi accent">
          <span>测算派发合计</span><b class="mono">{{ money(sim.payout) }}</b>
          <small>{{ formatNumberWithCommas(sim.users.length) }} 人领 {{ formatNumberWithCommas(totalTimes) }} 次</small>
        </div>
        <div v-if="!isWeekly" class="fc-kpi">
          <span>同期实际发放</span><b class="mono">{{ money(actual.payout) }}</b>
          <small>
            {{ formatNumberWithCommas(actual.count) }} 次，测算差 {{ diffText(sim.payout, actual.payout) }}（优惠明细 {{ taskCode }}，第二天发，已对回{{ metric }}日期）
          </small>
        </div>
        <div class="fc-kpi" :class="{ warn: budgetUse !== null && budgetUse > 1 }">
          <span>占本期预算</span><b class="mono">{{ pctText(budgetUse) }}</b>
          <small>预算 {{ money(periodBudget) }}<template v-if="budgetUse !== null">，{{ budgetUse > 1 ? '超出' : '剩余' }} {{ money(Math.abs(periodBudget - sim.payout)) }}</template></small>
        </div>
        <div class="fc-kpi">
          <span>占本期总充值</span><b class="mono">{{ pctText(periodRecharge > 0 ? sim.payout / periodRecharge : null) }}</b>
          <small>总充值 {{ money(periodRecharge) }}</small>
        </div>
        <div class="fc-kpi">
          <span>{{ metric }}够最低一档</span><b class="mono">{{ formatNumberWithCommas(parsedUsers.length) }}</b>
          <small>人；已拉 {{ data.syncedDays }} / {{ periodDays }} 天，测试会员不算</small>
        </div>
      </div>
      <div v-if="isCurrentPeriod && !isWeekly" class="fc-note">今天的奖励明天 00:15 左右才发，今天还没有实际发放</div>
      <div v-if="isWeekly" class="fc-note">后台发放代码还不知道，没有实际发放对照；周跨两个月时，按月看只算到这个月里的那几天</div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 {{ title }}规则（{{ dayWord }}{{ metric }}够哪一档发哪一档，只发最高一档；改了马上重算并自动保存）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="addTier">＋ 加一档</button>
          <button class="btn-mini" :disabled="tiers.length <= 1" @click="removeTier">删最后一档</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap fc-rules">
        <table class="data-table">
          <thead>
            <tr>
              <th>档</th>
              <th class="text-right">累计{{ metric }} ≥</th>
              <th class="text-right">奖励</th>
              <th class="text-right">比例</th>
              <th class="text-right">测算次数</th>
              <th class="text-right">测算派发</th>
              <template v-if="!isWeekly">
                <th class="text-right">实际次数</th>
                <th class="text-right">实际发放</th>
                <th class="text-right">差</th>
              </template>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(t, i) in act.tiers" :key="i">
              <td class="mono font-bold">第 {{ i + 1 }} 档</td>
              <td><input v-model.lazy.number="t.bet" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.reward" type="number" min="0" class="fc-cell-input" /></td>
              <td class="text-right mono">{{ t.bet > 0 ? `${((t.reward / t.bet) * 100).toFixed(2)}%` : '-' }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(sim.perTier[i]?.count || 0) }}</td>
              <td class="text-right mono font-bold">{{ money(sim.perTier[i]?.payout || 0) }}</td>
              <template v-if="!isWeekly">
                <td class="text-right mono">{{ formatNumberWithCommas(actual.perTier[i]?.count || 0) }}</td>
                <td class="text-right mono">{{ money(actual.perTier[i]?.payout || 0) }}</td>
                <td class="text-right mono" :class="{ 'fc-bad': Math.abs((sim.perTier[i]?.payout || 0) - (actual.perTier[i]?.payout || 0)) > 0.01 }">
                  {{ diffText(sim.perTier[i]?.payout || 0, actual.perTier[i]?.payout || 0) }}
                </td>
              </template>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td colspan="3"></td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalTimes) }}</td>
              <td class="text-right mono">{{ money(sim.payout) }}</td>
              <template v-if="!isWeekly">
                <td class="text-right mono">{{ formatNumberWithCommas(actual.count) }}</td>
                <td class="text-right mono">{{ money(actual.payout) }}</td>
                <td class="text-right mono">{{ diffText(sim.payout, actual.payout) }}</td>
              </template>
            </tr>
          </tfoot>
        </table>
      </div>
      <div v-if="isWeekly" class="fc-note">会员当周（周一 ~ 周日，UTC+7）{{ metric }}加起来 ≥ 某一档就发这一档奖励，只发达到的最高一档，周结束后发；测试会员不算。</div>
      <div v-else class="fc-note">
        会员当天（UTC+7）{{ metric }} ≥ 某一档就发这一档奖励，只发达到的最高一档，第二天发；测试会员不算。
        实际发放按金额对回档位<template v-if="rulesChanged">（规则已改过，和后台金额不一样的档位对不上，看合计就行）</template><template v-if="actual.other > 0">，有 {{ formatNumberWithCommas(actual.other) }} 次金额对不上任何一档</template>。
      </div>
    </div>

    <div v-if="data && period[0] !== period[1] && sim.perDate.size > 0" class="panel-card">
      <div class="panel-header"><span>📆 每{{ isWeekly ? '周' : '天' }}派发</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>{{ isWeekly ? '投注周' : '投注日期' }}</th>
              <th class="text-right">测算人数</th>
              <th class="text-right">测算派发</th>
              <template v-if="!isWeekly">
                <th class="text-right">实际次数</th>
                <th class="text-right">实际发放</th>
              </template>
              <th class="text-right">占每{{ isWeekly ? '周' : '天' }}预算</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[d, v] in [...sim.perDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))" :key="d">
              <td class="mono">{{ d }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.users) }}</td>
              <td class="text-right mono font-bold">{{ money(v.payout) }}</td>
              <template v-if="!isWeekly">
                <td class="text-right mono">{{ formatNumberWithCommas(actual.perDate.get(d)?.count || 0) }}</td>
                <td class="text-right mono">{{ money(actual.perDate.get(d)?.payout || 0) }}</td>
              </template>
              <td class="text-right mono" :class="{ 'fc-bad': rowBudget > 0 && v.payout > rowBudget }">{{ pctText(rowBudget > 0 ? v.payout / rowBudget : null) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header"><span>💡 建议奖励（按 {{ period[0] }} ~ {{ period[1] }} 的数据，奖励整体按同一倍数调，{{ metric }}门槛不变）</span></div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button :class="{ active: sugMode === 'total' }" @click="sugMode = 'total'">按派发总额</button>
          <button :class="{ active: sugMode === 'tier1' }" @click="sugMode = 'tier1'">按第 1 档奖励</button>
        </div>
        <template v-if="sugMode === 'total'">
          <span class="fc-label">目标派发</span>
          <input v-model.lazy.number="sugTarget" type="number" min="0" class="fc-input fc-wide" :placeholder="`本期预算 ${money(periodBudget)}`" />
          <span class="fc-hint">空 = 用本期预算</span>
        </template>
        <template v-else>
          <span class="fc-label">第 1 档奖励设成</span>
          <input v-model.lazy.number="sugTier1" type="number" min="0" class="fc-input fc-wide" :placeholder="String(tiers[0]?.reward ?? '')" />
          <span class="fc-hint">其他档按同样倍数跟着调</span>
        </template>
      </div>
      <template v-if="suggestion">
        <div class="fc-bar">
          <span>
            建议整体 × <b class="mono highlight-blue">{{ suggestion.k.toFixed(4) }}</b>，派发 <b class="mono">{{ money(suggestion.payout) }}</b>
            （现在 {{ money(sim.payout) }}），占本期预算 {{ pctText(periodBudget > 0 ? suggestion.payout / periodBudget : null) }}，
            占本期总充值 {{ pctText(periodRecharge > 0 ? suggestion.payout / periodRecharge : null) }}
          </span>
          <button class="btn-mini btn-primary fc-right" @click="applySuggestion">套用建议</button>
        </div>
        <div class="table-wrap fc-rules">
          <table class="data-table">
            <thead>
              <tr>
                <th>档</th>
                <th class="text-right">累计{{ metric }} ≥</th>
                <th class="text-right">奖励：现在 → 建议</th>
                <th class="text-right">比例</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(t, i) in suggestion.list" :key="i">
                <td class="mono font-bold">第 {{ i + 1 }} 档</td>
                <td class="text-right mono">{{ formatNumberWithCommas(t.bet) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(tiers[i].reward) }} → <b>{{ formatNumberWithCommas(t.reward) }}</b></td>
                <td class="text-right mono">{{ t.bet > 0 ? `${((t.reward / t.bet) * 100).toFixed(2)}%` : '-' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <div v-else class="fc-note">{{ !data || sim.payout <= 0 ? '这段时间按现在的规则没有人能领（先同步本期投注）' : sugMode === 'total' ? '先填目标派发（或填上面的平均日总充值得到预算）' : '填第 1 档奖励要设成多少' }}</div>
    </div>

    <div v-if="data" class="panel-card">
      <div class="panel-header">
        <span>👤 领取会员（{{ formatNumberWithCommas(listRows.length) }} 人）</span>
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
              <th class="text-right">VIP</th>
              <th class="text-right">领取天数</th>
              <th class="text-right">达标天{{ metric }}合计</th>
              <th class="text-right">最高档</th>
              <th class="text-right">领取合计</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="8" class="empty-cell">{{ loading ? '查询中...' : '没有会员能领' }}</td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="8"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.userId" :style="{ height: `${ROW_H}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td class="text-right mono">{{ r.vipLevel }}</td>
                <td class="text-right mono">{{ r.days }}</td>
                <td class="text-right mono">{{ money(r.bet) }}</td>
                <td class="text-right mono">第 {{ r.top + 1 }} 档</td>
                <td class="text-right mono font-bold">{{ money(r.amount) }}</td>
              </tr>
              <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td colspan="8"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
