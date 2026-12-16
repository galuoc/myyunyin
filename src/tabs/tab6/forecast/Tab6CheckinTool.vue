<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { useVirtualRows } from '../../../composables/useVirtualRows'
import {
  activityDailyBudget,
  addDays,
  daysBetween,
  defaultCheckinDays,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type CheckinDay,
} from './forecastStore'

/**
 * 签到测算：拿一段时间每个会员每天的充值和打码，按签到规则（第 N 天要充值 ≥ X 且打码 ≥ Y 才能签，签了发固定金额 / 充值百分比 + 额外奖励）
 * 一天天模拟每个会员能签到第几天、领多少，看总派发和预算；规则可以直接改，也可以按目标派发让程序建议奖励金额
 */

const props = defineProps<{ siteId: string ; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.checkin)

interface DailyUser {
  userId: string
  account: string
  vipLevel: number
  /** 日期:充值:打码,… */
  days: string
}
interface CheckinData {
  dailyUsers: DailyUser[]
  actualCheckin: { records: number; users: number; amount: number }
  /** 每天每个金额实际发了几次（旧版数据端没有） */
  actualCheckinDays?: { date: string; amount: number; count: number }[]
  syncedDays: number
  missingDays: string[]
  syncing: boolean
  syncText: string
  maxDays: number
  daily: { date: string; recharge: number }[]
}

// ===== 测算周期：默认按天（昨天），也可以按周 / 月 =====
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
/** 签到进度要从前几天接过来：往前多模拟 WARMUP_DAYS 天，这几天只用来推进度、不算派发 */
const WARMUP_DAYS = 14
const queryStart = computed(() => addDays(period.value[0], -WARMUP_DAYS))
/** 模拟的日期（含往前的预热天，到今天为止） */
const simDates = computed(() => {
  const out: string[] = []
  const end = period.value[1] < todayUtc7() ? period.value[1] : todayUtc7()
  for (let d = queryStart.value; d <= end; d = addDays(d, 1)) out.push(d)
  return out
})
/** 算派发的天数（到今天为止） */
const countDays = computed(() => simDates.value.filter((d) => d >= period.value[0]).length)

// 数据端只返回达到最低要求的天，要求变了要重新查
const rules = computed(() => act.value.days)
const minRecharge = computed(() => Math.min(...rules.value.map((d) => Number(d.recharge) || 0)))
const minBet = computed(() => Math.min(...rules.value.map((d) => Number(d.bet) || 0)))

const data = ref<CheckinData | null>(null)
const loading = ref(false)
const error = ref('')
let pollTimer: ReturnType<typeof setTimeout> | null = null
let reloadTimer: ReturnType<typeof setTimeout> | null = null

async function load(sync = false) {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  loading.value = true
  error.value = ''
  const startDate = queryStart.value
  const endDate = period.value[1]
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({
      menu: 'forecast',
      startDate,
      endDate,
      filters: { sync, checkin: { minRecharge: minRecharge.value, minBet: minBet.value, betField: act.value.betField, from: period.value[0] } },
    })
    if (startDate !== queryStart.value) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.dailyUsers)) throw new Error('查数据的程序还是旧版本，不支持签到测算，请先更新')
    data.value = res.data
    if (res.data.syncing) pollTimer = setTimeout(() => void load(), 4000)
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}
watch(period, () => void load(), { immediate: true })
// 最低充值 / 打码要求或打码口径变了：停手 0.6 秒后重新查
watch([minRecharge, minBet, () => act.value.betField], () => {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => void load(), 600)
})
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
  if (reloadTimer) clearTimeout(reloadTimer)
})

// ===== 模拟签到 =====
/** 每个会员每天的充值 / 打码 */
const parsedUsers = computed(() =>
  (data.value?.dailyUsers ?? []).map((u) => {
    const map = new Map<string, { recharge: number; bet: number }>()
    for (const part of u.days.split(',')) {
      const [d, r, b] = part.split(':')
      if (d) map.set(d, { recharge: Number(r) || 0, bet: Number(b) || 0 })
    }
    return { userId: u.userId, account: u.account, vipLevel: u.vipLevel, map }
  })
)
/** 周一 = 0 … 周日 = 6 */
const weekdayIdx = (d: string) => (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7
const rewardOf = (rule: CheckinDay, recharge: number, k = 1) =>
  (rule.rewardType === 'percent' ? (recharge * rule.amount) / 100 : rule.amount) * k + (Number(rule.extra) || 0) * k

interface SignRow {
  userId: string
  account: string
  vipLevel: number
  /** 签到的是第几天（1 起），按日期顺序 */
  seq: number[]
  amount: number
}
/** 按规则模拟（k = 奖励整体倍数，建议用） */
function simulate(list: CheckinDay[], k = 1) {
  const n = list.length
  const mode = act.value.mode
  const dates = simDates.value
  const perDay = list.map(() => ({ count: 0, payout: 0 }))
  const from = period.value[0]
  const perDate = new Map<string, { count: number; payout: number }>(dates.filter((d) => d >= from).map((d) => [d, { count: 0, payout: 0 }]))
  const users: SignRow[] = []
  let payout = 0
  for (const u of parsedUsers.value) {
    let pos = 0
    let lastSigned = ''
    const seq: number[] = []
    let amount = 0
    for (const d of dates) {
      if (mode !== 'weekday') {
        if (act.value.weeklyReset && weekdayIdx(d) === 0) pos = 0
        // 连续签到：昨天没签就从第 1 天开始
        if (mode === 'streak' && lastSigned && lastSigned !== addDays(d, -1)) pos = 0
      }
      const idx = mode === 'weekday' ? weekdayIdx(d) : pos
      const rule = list[idx]
      if (!rule) continue
      const day = u.map.get(d)
      if (!day || day.recharge < rule.recharge || day.bet < rule.bet) continue
      lastSigned = d
      if (mode !== 'weekday') pos = (pos + 1) % n
      // 预热天：只推进度
      if (d < from) continue
      const r = rewardOf(rule, day.recharge, k)
      amount += r
      perDay[idx].count++
      perDay[idx].payout += r
      const pd = perDate.get(d)!
      pd.count++
      pd.payout += r
      seq.push(idx + 1)
    }
    if (seq.length > 0) {
      users.push({ userId: u.userId, account: u.account, vipLevel: u.vipLevel, seq, amount })
      payout += amount
    }
  }
  return { perDay, perDate, users, payout }
}
const sim = computed(() => simulate(rules.value))
// ===== 实际（优惠明细 6-13）：金额对回签到第几天（固定金额的天才能对上，几天金额一样时算到第一个） =====
const actual = computed(() => {
  const perDay = rules.value.map(() => ({ count: 0, payout: 0 }))
  const perDate = new Map<string, { count: number; payout: number }>()
  const other = { count: 0, payout: 0 }
  for (const r of data.value?.actualCheckinDays ?? []) {
    const idx = rules.value.findIndex((d) => d.rewardType === 'fixed' && Number(d.amount) + (Number(d.extra) || 0) === r.amount)
    const x = idx >= 0 ? perDay[idx] : other
    x.count += r.count
    x.payout += r.amount * r.count
    const pd = perDate.get(r.date) ?? { count: 0, payout: 0 }
    pd.count += r.count
    pd.payout += r.amount * r.count
    perDate.set(r.date, pd)
  }
  return { perDay, perDate, other, has: !!data.value?.actualCheckinDays }
})
const totalActualSigns = computed(() => actual.value.perDay.reduce((s, x) => s + x.count, 0) + actual.value.other.count)
const totalActualPayout = computed(() => actual.value.perDay.reduce((s, x) => s + x.payout, 0) + actual.value.other.payout)
const totalSigns = computed(() => sim.value.perDay.reduce((s, x) => s + x.count, 0))

const periodRecharge = computed(() =>
  (data.value?.daily ?? []).filter((d) => d.date >= period.value[0]).reduce((s, d) => s + Number(d.recharge || 0), 0)
)
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'checkin'))
const periodBudget = computed(() => dailyBudget.value * periodDays.value)
const budgetUse = computed(() => (periodBudget.value > 0 ? sim.value.payout / periodBudget.value : null))

watch(
  [() => sim.value.payout, () => data.value],
  () => {
    if (!data.value) return
    act.value[props.std ? 'stdResult' : 'lastResult'] = {
      startDate: period.value[0],
      endDate: period.value[1],
      days: countDays.value || periodDays.value,
      payout: Number(sim.value.payout.toFixed(2)),
      users: sim.value.users.length,
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perDay.map((x, i) => ({ label: `第 ${i + 1} 天`, count: x.count, payout: Number(x.payout.toFixed(2)) })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm('把签到规则恢复成后台现在的规则？')) return
  act.value.days = defaultCheckinDays()
}
function addDay() {
  const last = rules.value[rules.value.length - 1]
  act.value.days.push(last ? { ...last } : { rewardType: 'fixed', amount: 0, recharge: 0, bet: 0, extra: 0 })
}
function removeDay() {
  if (rules.value.length > 1) act.value.days.pop()
}

// ===== 建议：奖励金额整体按同一倍数调 =====
const sugMode = ref<'total' | 'day1'>('total')
const sugTarget = ref<number | null>(null)
const sugTargetValue = computed(() => (sugTarget.value && sugTarget.value > 0 ? sugTarget.value : periodBudget.value))
const sugDay1 = ref<number | null>(null)
const roundReward = (v: number, type: CheckinDay['rewardType']) => (type === 'percent' ? Number(v.toFixed(4)) : Math.round(v))
const suggestion = computed(() => {
  if (!data.value || sim.value.payout <= 0) return null
  let k: number
  if (sugMode.value === 'total') {
    if (!(sugTargetValue.value > 0)) return null
    // 签不签得上只看充值 / 打码，奖励整体 × k 派发也 × k
    k = sugTargetValue.value / sim.value.payout
  } else {
    const base = rules.value[0]?.amount ?? 0
    if (!sugDay1.value || sugDay1.value <= 0 || base <= 0) return null
    k = sugDay1.value / base
  }
  const list: CheckinDay[] = rules.value.map((d) => ({
    ...d,
    amount: roundReward(d.amount * k, d.rewardType),
    extra: Math.round((Number(d.extra) || 0) * k),
  }))
  return { k, list, payout: simulate(list).payout }
})
function applySuggestion() {
  if (!suggestion.value) return
  if (!confirm(`按建议把签到奖励整体 × ${suggestion.value.k.toFixed(4)}？（改了还可以「恢复后台规则」）`)) return
  act.value.days = suggestion.value.list.map((d) => ({ ...d }))
}

// ===== 会员明细 =====
const keyword = ref('')
const listRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return sim.value.users
    .filter((r) => !kw || r.userId.includes(kw) || r.account.toLowerCase().includes(kw))
    .sort((a, b) => b.amount - a.amount || b.seq.length - a.seq.length)
})
const ROW_H = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(listRows, ROW_H)

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>✅ 签到 · 按历史充值和打码模拟</span>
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
        <span class="fc-label">签到方式</span>
        <div class="fc-seg">
          <button :class="{ active: act.mode === 'streak' }" title="昨天没签，今天从第 1 天开始" @click="act.mode = 'streak'">连续签到（断了重来）</button>
          <button :class="{ active: act.mode === 'cumulative' }" title="不用连续，签一次往后一天" @click="act.mode = 'cumulative'">累计签到</button>
          <button :class="{ active: act.mode === 'weekday' }" title="周一按第 1 天的规则，周日按第 7 天" @click="act.mode = 'weekday'">按星期几</button>
        </div>
        <label v-if="act.mode !== 'weekday'" class="fc-hint"><input v-model="act.weeklyReset" type="checkbox" /> 每周一从第 1 天重新开始</label>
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
          <small>{{ formatNumberWithCommas(sim.users.length) }} 人签到 {{ formatNumberWithCommas(totalSigns) }} 次</small>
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
          <span>后台实际签到发放</span><b class="mono">{{ money(data.actualCheckin.amount) }}</b>
          <small>{{ formatNumberWithCommas(data.actualCheckin.users) }} 人 {{ formatNumberWithCommas(data.actualCheckin.records) }} 次（优惠明细 6-13，按发放日期）</small>
        </div>
        <div class="fc-kpi">
          <span>达到最低要求的会员</span><b class="mono">{{ formatNumberWithCommas(parsedUsers.length) }}</b>
          <small>某天充值 ≥ {{ money(minRecharge) }} 且打码 ≥ {{ money(minBet) }}；已拉 {{ data.syncedDays }} / {{ periodDays }} 天</small>
        </div>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 签到规则（改了马上重算并自动保存）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="addDay">＋ 加一天</button>
          <button class="btn-mini" :disabled="rules.length <= 1" @click="removeDay">删最后一天</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap fc-rules">
        <table class="data-table">
          <thead>
            <tr>
              <th>天</th>
              <th>奖励类型</th>
              <th class="text-right">奖励金额</th>
              <th class="text-right">充值要求</th>
              <th class="text-right">打码要求</th>
              <th class="text-right">额外奖励</th>
              <th class="text-right">测算次数</th>
              <th class="text-right">测算派发</th>
              <th class="text-right">占派发</th>
              <th v-if="actual.has" class="text-right" title="优惠明细 6-13，按金额对回签到第几天">实际次数</th>
              <th v-if="actual.has" class="text-right">实际派发</th>
              <th v-if="actual.has" class="text-right">测算 − 实际</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(d, i) in act.days" :key="i">
              <td class="mono font-bold">第 {{ i + 1 }} 天<span v-if="act.mode === 'weekday'" class="fc-hint">（{{ WEEKDAYS[i] || '不会用到' }}）</span></td>
              <td>
                <select v-model="d.rewardType" class="fc-input">
                  <option value="fixed">固定金额</option>
                  <option value="percent">当天充值 %</option>
                </select>
              </td>
              <td><input v-model.lazy.number="d.amount" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="d.recharge" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="d.bet" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="d.extra" type="number" min="0" class="fc-cell-input" /></td>
              <td class="text-right mono">{{ formatNumberWithCommas(sim.perDay[i]?.count || 0) }}</td>
              <td class="text-right mono font-bold">{{ money(sim.perDay[i]?.payout || 0) }}</td>
              <td class="text-right mono">{{ pctText(sim.payout > 0 ? (sim.perDay[i]?.payout || 0) / sim.payout : null) }}</td>
              <template v-if="actual.has">
                <td class="text-right mono">{{ formatNumberWithCommas(actual.perDay[i]?.count || 0) }}</td>
                <td class="text-right mono">{{ money(actual.perDay[i]?.payout || 0) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas((sim.perDay[i]?.count || 0) - (actual.perDay[i]?.count || 0)) }} 次</td>
              </template>
            </tr>
            <tr v-if="actual.has && actual.other.count > 0" class="fc-dim">
              <td colspan="9" class="text-muted">实际里金额对不上任何一天的（改过规则 / 百分比奖励）</td>
              <td class="text-right mono">{{ formatNumberWithCommas(actual.other.count) }}</td>
              <td class="text-right mono">{{ money(actual.other.payout) }}</td>
              <td></td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td colspan="5"></td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalSigns) }}</td>
              <td class="text-right mono">{{ money(sim.payout) }}</td>
              <td class="text-right mono">100%</td>
              <template v-if="actual.has">
                <td class="text-right mono">{{ formatNumberWithCommas(totalActualSigns) }}</td>
                <td class="text-right mono">{{ money(totalActualPayout) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(totalSigns - totalActualSigns) }} 次</td>
              </template>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="fc-note">
        会员某天充值 ≥ 充值要求且打码 ≥ 打码要求就能签到这一天，领奖励金额（或当天充值 × %）+ 额外奖励。充值和打码按当天（UTC+7）算，测试会员不算。
        连续签到：昨天没签今天从第 1 天开始；签满最后一天后下一次回到第 1 天。签到进度从这段时间前 14 天接着往下推（前 14 天只推进度、不算派发）。
      </div>
    </div>

    <div v-if="data && sim.perDate.size > 1" class="panel-card">
      <div class="panel-header"><span>📆 每天签到</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">测算签到人数</th>
              <th class="text-right">测算派发</th>
              <th v-if="actual.has" class="text-right">实际次数</th>
              <th v-if="actual.has" class="text-right">实际派发</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[d, v] in sim.perDate" :key="d">
              <td class="mono">{{ d }} <span class="fc-hint">{{ WEEKDAYS[weekdayIdx(d)] }}</span></td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.count) }}</td>
              <td class="text-right mono">{{ money(v.payout) }}</td>
              <template v-if="actual.has">
                <td class="text-right mono">{{ formatNumberWithCommas(actual.perDate.get(d)?.count || 0) }}</td>
                <td class="text-right mono">{{ money(actual.perDate.get(d)?.payout || 0) }}</td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header"><span>💡 建议奖励（按 {{ period[0] }} ~ {{ period[1] }} 的数据，奖励金额整体按同一倍数调，充值 / 打码要求不变）</span></div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button :class="{ active: sugMode === 'total' }" @click="sugMode = 'total'">按派发总额</button>
          <button :class="{ active: sugMode === 'day1' }" @click="sugMode = 'day1'">按第 1 天奖励</button>
        </div>
        <template v-if="sugMode === 'total'">
          <span class="fc-label">目标派发</span>
          <input v-model.lazy.number="sugTarget" type="number" min="0" class="fc-input fc-wide" :placeholder="`本期预算 ${money(periodBudget)}`" />
          <span class="fc-hint">空 = 用本期预算</span>
        </template>
        <template v-else>
          <span class="fc-label">第 1 天奖励设成</span>
          <input v-model.lazy.number="sugDay1" type="number" min="0" class="fc-input fc-wide" :placeholder="String(rules[0]?.amount ?? '')" />
          <span class="fc-hint">其他天按同样倍数跟着调</span>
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
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>天</th>
                <th class="text-right">奖励：现在 → 建议</th>
                <th class="text-right">额外奖励：现在 → 建议</th>
                <th class="text-right">充值 / 打码要求</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(d, i) in suggestion.list" :key="i">
                <td class="mono font-bold">第 {{ i + 1 }} 天</td>
                <td class="text-right mono">
                  {{ formatNumberWithCommas(rules[i].amount) }} → <b>{{ formatNumberWithCommas(d.amount) }}</b>{{ d.rewardType === 'percent' ? '%' : '' }}
                </td>
                <td class="text-right mono">{{ formatNumberWithCommas(rules[i].extra) }} → <b>{{ formatNumberWithCommas(d.extra) }}</b></td>
                <td class="text-right mono">{{ formatNumberWithCommas(d.recharge) }} / {{ formatNumberWithCommas(d.bet) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <div v-else class="fc-note">{{ !data || sim.payout <= 0 ? '这段时间按现在的规则没有人能签到' : sugMode === 'total' ? '先填目标派发（或填上面的平均日总充值得到预算）' : '填第 1 天奖励要设成多少' }}</div>
    </div>

    <div v-if="data" class="panel-card">
      <div class="panel-header">
        <span>👤 签到会员（{{ formatNumberWithCommas(listRows.length) }} 人）</span>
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
              <th class="text-right">签到次数</th>
              <th>签到的第几天（按日期顺序）</th>
              <th class="text-right">领取合计</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="7" class="empty-cell">{{ loading ? '查询中...' : '没有会员签到' }}</td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="7"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.userId" :style="{ height: `${ROW_H}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td class="text-right mono">{{ r.vipLevel }}</td>
                <td class="text-right mono">{{ r.seq.length }}</td>
                <td class="mono">{{ r.seq.join(' → ') }}</td>
                <td class="text-right mono font-bold">{{ money(r.amount) }}</td>
              </tr>
              <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td colspan="7"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
