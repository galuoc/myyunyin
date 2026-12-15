<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import {
  activityDailyBudget,
  addDays,
  daysBetween,
  REBATE_GAMES,
  defaultRebateTiers,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type RebateTier,
} from './forecastStore'

/**
 * 返水测算：会员当天有效投注够哪一档，返水 = 有效投注 × 这一档的比例；本地没有分类别投注，全部有效投注按一个类别（默认电子）的比例算。
 * 和优惠明细打码返水（task_type 8，实时领取，按领取日期）对照
 */

const props = defineProps<{ siteId: string; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.rebate)

interface RebateData {
  /** 每天每一档（-1 = 一档都不够）的人数、有效投注 */
  buckets: { date: string; tier: number; users: number; validBet: number }[]
  actualRebate: { date: string; count: number; users: number; amount: number }[]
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
const countDays = computed(() => {
  const end = period.value[1] < todayUtc7() ? period.value[1] : todayUtc7()
  return Math.max(1, daysBetween(period.value[0], end))
})

// 数据端按档位门槛分组汇总，门槛变了要重新查
const tiers = computed(() => act.value.tiers)
const thresholds = computed(() => tiers.value.map((t) => Number(t.bet) || 0))

const data = ref<RebateData | null>(null)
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
      filters: { sync, rebate: { thresholds: thresholds.value } },
    })
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.buckets) || !Array.isArray(res.data.actualRebate)) throw new Error('查数据的程序还是旧版本，不支持返水测算，请先完全退出程序再打开')
    data.value = res.data
    if (res.data.syncing) pollTimer = setTimeout(() => void load(), 4000)
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}
watch(period, () => void load(), { immediate: true })
watch(() => thresholds.value.join(','), () => {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => void load(), 600)
})
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
  if (reloadTimer) clearTimeout(reloadTimer)
})

// ===== 按规则算 =====
const rateOf = (t: RebateTier | undefined) => (t ? Number(t.rates[act.value.useGame]) || 0 : 0)
const sim = computed(() => {
  const perTier = tiers.value.map(() => ({ userDays: 0, validBet: 0, payout: 0 }))
  const perDate = new Map<string, { userDays: number; validBet: number; payout: number }>()
  let payout = 0
  let validBet = 0
  let userDays = 0
  for (const b of data.value?.buckets ?? []) {
    const t = tiers.value[b.tier]
    if (!t) continue
    const p = (b.validBet * rateOf(t)) / 100
    perTier[b.tier].userDays += b.users
    perTier[b.tier].validBet += b.validBet
    perTier[b.tier].payout += p
    const pd = perDate.get(b.date) ?? { userDays: 0, validBet: 0, payout: 0 }
    pd.userDays += b.users
    pd.validBet += b.validBet
    pd.payout += p
    perDate.set(b.date, pd)
    payout += p
    validBet += b.validBet
    userDays += b.users
  }
  return { perTier, perDate, payout, validBet, userDays }
})

// ===== 实际返水（task_type 8，实时领取，按领取日期） =====
const actual = computed(() => {
  const perDate = new Map<string, { count: number; users: number; payout: number }>()
  let payout = 0
  let count = 0
  for (const r of data.value?.actualRebate ?? []) {
    perDate.set(r.date, { count: r.count, users: r.users, payout: r.amount })
    payout += r.amount
    count += r.count
  }
  return { perDate, payout, count }
})

const dateRows = computed(() => {
  const dates = new Set([...sim.value.perDate.keys(), ...actual.value.perDate.keys()])
  return [...dates].sort().map((d) => ({ date: d, sim: sim.value.perDate.get(d), act: actual.value.perDate.get(d) }))
})

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'rebate'))
const periodBudget = computed(() => dailyBudget.value * periodDays.value)
const budgetUse = computed(() => (periodBudget.value > 0 ? sim.value.payout / periodBudget.value : null))

// 测算结果存起来，预测统计里汇总
watch(
  [() => sim.value.payout, () => data.value],
  () => {
    if (!data.value) return
    act.value[props.std ? 'stdResult' : 'lastResult'] = {
      startDate: period.value[0],
      endDate: period.value[1],
      days: countDays.value,
      payout: Number(sim.value.payout.toFixed(2)),
      users: sim.value.userDays,
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perTier.map((x, i) => ({
        label: `有效投注 ≥ ${formatNumberWithCommas(tiers.value[i].bet)}`,
        count: x.userDays,
        payout: Number(x.payout.toFixed(2)),
      })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm('把返水比例恢复成后台现在的？')) return
  act.value.tiers = defaultRebateTiers()
}
function addTier() {
  const last = tiers.value[tiers.value.length - 1]
  act.value.tiers.push(last ? { bet: last.bet * 10, rates: { ...last.rates } } : defaultRebateTiers()[0])
}
function removeTier(i: number) {
  if (tiers.value.length > 1) act.value.tiers.splice(i, 1)
}
const gameLabel = computed(() => REBATE_GAMES.find((g) => g.key === act.value.useGame)?.label ?? '')

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const num1 = (v: number) => formatNumberWithCommas(Math.round(v))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
const diffText = (a: number, b: number) => `${a - b > 0 ? '+' : ''}${money(a - b)}`
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>💧 返水 · 按会员当天全部有效投注算</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="loading || data?.syncing" title="让数据端马上从后台拉这段时间每天的会员投注 / 充值，拉完自动刷新" @click="load(true)">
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
      </div>
      <div class="fc-bar">
        <span class="fc-label">按哪个类别的比例算</span>
        <select v-model="act.useGame" class="fc-input">
          <option v-for="g in REBATE_GAMES" :key="g.key" :value="g.key">{{ g.label }}</option>
        </select>
        <span class="fc-hint">（本地没有分类别投注，会员全部有效投注都按这一类算）</span>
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
          <span>测算返水合计</span><b class="mono">{{ money(sim.payout) }}</b>
          <small>有效投注 {{ money(sim.validBet) }}，{{ num1(sim.userDays) }} 人次</small>
        </div>
        <div class="fc-kpi">
          <span>同期实际返水</span><b class="mono">{{ money(actual.payout) }}</b>
          <small>{{ num1(actual.count) }} 次，测算差 {{ diffText(sim.payout, actual.payout) }}（打码返水 task_type 8，实时领取）</small>
        </div>
        <div class="fc-kpi" :class="{ warn: budgetUse !== null && budgetUse > 1 }">
          <span>占本期预算</span><b class="mono">{{ pctText(budgetUse) }}</b>
          <small>预算 {{ money(periodBudget) }}<template v-if="budgetUse !== null">，{{ budgetUse > 1 ? '超出' : '剩余' }} {{ money(Math.abs(periodBudget - sim.payout)) }}</template></small>
        </div>
        <div class="fc-kpi">
          <span>占本期总充值</span><b class="mono">{{ pctText(periodRecharge > 0 ? sim.payout / periodRecharge : null) }}</b>
          <small>总充值 {{ money(periodRecharge) }}；已拉 {{ data.syncedDays }} / {{ periodDays }} 天</small>
        </div>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 返水比例（%，会员当天有效投注够哪一档按哪一档；测算只用「{{ gameLabel }}」这一列；改了马上重算并自动保存）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="addTier">＋ 加一档</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th class="text-right">有效投注 ≥</th>
              <th v-for="g in REBATE_GAMES" :key="g.key" class="text-right" :class="{ 'rb-use': g.key === act.useGame }">{{ g.label }}</th>
              <th class="text-right">人次</th>
              <th class="text-right">有效投注</th>
              <th class="text-right">测算返水</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(t, i) in act.tiers" :key="i">
              <td><input v-model.lazy.number="t.bet" type="number" min="0" class="fc-cell-input" /></td>
              <td v-for="g in REBATE_GAMES" :key="g.key" :class="{ 'rb-use': g.key === act.useGame }">
                <input v-model.lazy.number="t.rates[g.key]" type="number" min="0" step="0.05" class="fc-cell-input" />
              </td>
              <td class="text-right mono">{{ num1(sim.perTier[i]?.userDays ?? 0) }}</td>
              <td class="text-right mono">{{ money(sim.perTier[i]?.validBet ?? 0) }}</td>
              <td class="text-right mono font-bold">{{ money(sim.perTier[i]?.payout ?? 0) }}</td>
              <td><button class="btn-mini" :disabled="act.tiers.length <= 1" @click="removeTier(i)">删</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="fc-note">
        返水 = 会员当天有效投注 × 这一档的比例（档位按会员当天有效投注判断）。本地没有分类别投注，全部有效投注按「{{ gameLabel }}」的比例算；
        核对 12-14：领返水的会员当天有效投注 21.78 亿 × 0.80% ≈ 1,742 万，实际 1,753 万。返水是实时领取，实际按领取日期，跨天领的会有一点偏差。
      </div>
    </div>

    <div v-if="data && dateRows.length > 0" class="panel-card">
      <div class="panel-header"><span>📅 每天测算 vs 实际</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">有投注人数</th>
              <th class="text-right">有效投注</th>
              <th class="text-right">测算返水</th>
              <th class="text-right">实际人数</th>
              <th class="text-right">实际返水</th>
              <th class="text-right">实际 ÷ 有效投注</th>
              <th class="text-right">差额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dateRows" :key="r.date">
              <td class="mono">{{ r.date }}</td>
              <td class="text-right mono">{{ num1(r.sim?.userDays ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.sim?.validBet ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.sim?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ num1(r.act?.users ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.act?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ pctText(r.sim?.validBet ? (r.act?.payout ?? 0) / r.sim.validBet : null) }}</td>
              <td class="text-right mono">{{ diffText(r.sim?.payout ?? 0, r.act?.payout ?? 0) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
<style scoped>
.rb-use {
  background: #eef6ff;
}
</style>
