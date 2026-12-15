<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { useVirtualRows } from '../../../composables/useVirtualRows'
import {
  activityDailyBudget,
  addDays,
  daysBetween,
  AGENT_GAMES,
  defaultAgentTiers,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type AgentTier,
} from './forecastStore'

/**
 * 全民代理测算：代理拿直属下级当天有效投注 × 比例（按下级投注够哪一档、游戏类别）的佣金，第二天 00:05 左右发（优惠明细代理佣金 task_type 7）。
 * 本地没有分类别投注，按类别占比加权；会员表里上下级关系不全，所以再乘系数（用同期实际校准）
 */

const props = defineProps<{ siteId: string; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.agent)

interface AgentDay {
  agentId: string
  account: string
  date: string
  /** 直属下级当天有效投注合计 */
  teamBet: number
  /** 当天有投注的下级人数 */
  kids: number
  /** 代理自己当天有没有投注 */
  self: boolean
}
interface AgentData {
  agentDaily: AgentDay[]
  /** 实际佣金：下级投注日期、代理、金额 */
  actualAgent: { date: string; agentId: string; amount: number }[]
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

const tiers = computed(() => act.value.tiers)

const data = ref<AgentData | null>(null)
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
    const res: any = await window.browserAPI.tab6.queryAnalytics({
      menu: 'forecast',
      startDate,
      endDate,
      filters: { sync, agent: true },
    })
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.agentDaily) || !Array.isArray(res.data.actualAgent)) throw new Error('查数据的程序还是旧版本，不支持全民代理测算，请先完全退出程序再打开')
    data.value = res.data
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

// ===== 按规则算 =====
/** 按类别占比加权的比例（%） */
function blendedRate(t: AgentTier): number {
  let w = 0
  let sum = 0
  for (const g of AGENT_GAMES) {
    const m = Math.max(0, Number(act.value.mix[g.key]) || 0)
    w += m
    sum += m * (Number(t.rates[g.key]) || 0)
  }
  return w > 0 ? sum / w : 0
}
const mixTotal = computed(() => AGENT_GAMES.reduce((s, g) => s + (Math.max(0, Number(act.value.mix[g.key]) || 0)), 0))
/** 下级投注够到第几档（-1 = 不够） */
function tierOf(list: AgentTier[], bet: number): number {
  let idx = -1
  list.forEach((t, i) => {
    if (bet > 0 && bet >= (Number(t.bet) || 0) && (idx < 0 || t.bet >= list[idx].bet)) idx = i
  })
  return idx
}
const factor = computed(() => Math.max(0, Number(act.value.factor) || 0))

interface AgentRow {
  agentId: string
  account: string
  days: number
  teamBet: number
  /** 没乘系数的 */
  raw: number
  sim: number
  actual: number
  skipped: number
}
const sim = computed(() => {
  const perTier = tiers.value.map(() => ({ days: 0, teamBet: 0, raw: 0 }))
  const perDate = new Map<string, { agents: number; teamBet: number; raw: number }>()
  const agents = new Map<string, AgentRow>()
  let raw = 0
  let skippedDays = 0
  let skippedRaw = 0
  for (const a of data.value?.agentDaily ?? []) {
    const idx = tierOf(tiers.value, a.teamBet)
    if (idx < 0) continue
    const c = (a.teamBet * blendedRate(tiers.value[idx])) / 100
    const row = agents.get(a.agentId) ?? { agentId: a.agentId, account: a.account, days: 0, teamBet: 0, raw: 0, sim: 0, actual: 0, skipped: 0 }
    agents.set(a.agentId, row)
    if (act.value.requireSelfBet && !a.self) {
      skippedDays++
      skippedRaw += c
      row.skipped += c
      continue
    }
    perTier[idx].days++
    perTier[idx].teamBet += a.teamBet
    perTier[idx].raw += c
    const pd = perDate.get(a.date) ?? { agents: 0, teamBet: 0, raw: 0 }
    pd.agents++
    pd.teamBet += a.teamBet
    pd.raw += c
    perDate.set(a.date, pd)
    row.days++
    row.teamBet += a.teamBet
    row.raw += c
    row.sim += c * factor.value
    raw += c
  }
  return { perTier, perDate, agents, raw, payout: raw * factor.value, skippedDays, skippedRaw }
})

// ===== 实际佣金（task_type 7） =====
const actual = computed(() => {
  const perDate = new Map<string, { agents: number; payout: number }>()
  const byAgent = new Map<string, number>()
  let payout = 0
  let agents = 0
  for (const r of data.value?.actualAgent ?? []) {
    const pd = perDate.get(r.date) ?? { agents: 0, payout: 0 }
    pd.agents++
    pd.payout += r.amount
    perDate.set(r.date, pd)
    byAgent.set(r.agentId, (byAgent.get(r.agentId) ?? 0) + r.amount)
    payout += r.amount
    agents++
  }
  return { perDate, byAgent, payout, agents }
})
/** 领到佣金、但本地找不到他直属下级投注的代理（会员表上下级关系不全） */
const unmatched = computed(() => {
  let n = 0
  let amount = 0
  for (const [id, amt] of actual.value.byAgent) {
    if (!sim.value.agents.has(id)) {
      n++
      amount += amt
    }
  }
  return { n, amount }
})
function useActualFactor() {
  if (!(sim.value.raw > 0) || !(actual.value.payout > 0)) return
  act.value.factor = Number((actual.value.payout / sim.value.raw).toFixed(2))
}

const dateRows = computed(() => {
  const dates = new Set([...sim.value.perDate.keys(), ...actual.value.perDate.keys()])
  return [...dates].sort().map((d) => ({ date: d, sim: sim.value.perDate.get(d), act: actual.value.perDate.get(d) }))
})

// ===== 代理明细 =====
const keyword = ref('')
const listRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const rows = [...sim.value.agents.values()].map((r) => ({ ...r, actual: actual.value.byAgent.get(r.agentId) ?? 0 }))
  return rows
    .filter((r) => !kw || r.agentId.includes(kw) || r.account.toLowerCase().includes(kw))
    .sort((a, b) => b.sim - a.sim || b.actual - a.actual)
})
const ROW_H = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(listRows, ROW_H)

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'agent'))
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
      users: [...sim.value.agents.values()].filter((r) => r.days > 0).length,
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perTier.map((x, i) => ({
        label: `下级投注 ≥ ${formatNumberWithCommas(tiers.value[i].bet)}`,
        count: x.days,
        payout: Number((x.raw * factor.value).toFixed(2)),
      })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm('把全民代理比例恢复成后台现在的？')) return
  act.value.tiers = defaultAgentTiers()
}
function addTier() {
  const last = tiers.value[tiers.value.length - 1]
  act.value.tiers.push(last ? { bet: last.bet * 10, rates: { ...last.rates } } : { bet: 1, rates: { slot: 0, live: 0, sport: 0, card: 0 } })
}
function removeTier(i: number) {
  if (tiers.value.length > 1) act.value.tiers.splice(i, 1)
}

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
        <span>🤝 全民代理 · 按直属下级有效投注算</span>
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
        <span class="fc-label">下级投注类别占比</span>
        <template v-for="g in AGENT_GAMES" :key="g.key">
          <span class="fc-hint">{{ g.label }}</span>
          <input v-model.lazy.number="act.mix[g.key]" type="number" min="0" class="fc-input fc-num" />
          <span class="fc-hint">%</span>
        </template>
        <span class="fc-hint" :class="{ 'fc-bad': mixTotal !== 100 }">合计 {{ mixTotal }}%（本地没有分类别投注，按这个占比加权）</span>
      </div>
      <div class="fc-bar">
        <label class="fc-hint"><input v-model="act.requireSelfBet" type="checkbox" /> 只算代理自己当天也有投注的</label>
        <span class="fc-label">系数</span>
        <input v-model.lazy.number="act.factor" type="number" min="0" step="0.05" class="fc-input fc-num" />
        <button class="btn-mini" :disabled="!(sim.raw > 0) || !(actual.payout > 0)" @click="useActualFactor">
          用同期实际{{ sim.raw > 0 && actual.payout > 0 ? `（${(actual.payout / sim.raw).toFixed(2)}）` : '' }}
        </button>
        <span class="fc-label">彩金</span>
        <input v-model.lazy.number="act.turnover" type="number" min="0" class="fc-input fc-num" />
        <span class="fc-hint">倍流水（只记着）</span>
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
          <span>测算佣金合计</span><b class="mono">{{ money(sim.payout) }}</b>
          <small>按规则 {{ money(sim.raw) }} × 系数 {{ factor }}，{{ num1(listRows.filter((r) => r.days > 0).length) }} 个代理</small>
        </div>
        <div class="fc-kpi">
          <span>同期实际佣金</span><b class="mono">{{ money(actual.payout) }}</b>
          <small>{{ num1(actual.agents) }} 人次，测算差 {{ diffText(sim.payout, actual.payout) }}（代理佣金，第二天发，已对回投注日期）</small>
        </div>
        <div class="fc-kpi" :class="{ warn: budgetUse !== null && budgetUse > 1 }">
          <span>占本期预算</span><b class="mono">{{ pctText(budgetUse) }}</b>
          <small>预算 {{ money(periodBudget) }}<template v-if="budgetUse !== null">，{{ budgetUse > 1 ? '超出' : '剩余' }} {{ money(Math.abs(periodBudget - sim.payout)) }}</template></small>
        </div>
        <div class="fc-kpi">
          <span>本地找不到下级的代理</span><b class="mono">{{ num1(unmatched.n) }}</b>
          <small>实际领了 {{ money(unmatched.amount) }}（会员表上下级关系不全，靠系数补）</small>
        </div>
        <div v-if="act.requireSelfBet" class="fc-kpi">
          <span>代理自己没投注、不算</span><b class="mono">{{ num1(sim.skippedDays) }}</b>
          <small>代理·天，按规则本来 {{ money(sim.skippedRaw) }}</small>
        </div>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 佣金比例（直属下级当天有效投注够哪一档，各类别按这一档的比例；改了马上重算并自动保存）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="addTier">＋ 加一档</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th class="text-right">下级投注 ≥</th>
              <th v-for="g in AGENT_GAMES" :key="g.key" class="text-right">{{ g.label }}（%）</th>
              <th class="text-right" title="按上面的类别占比加权">加权比例</th>
              <th class="text-right">代理·天</th>
              <th class="text-right">下级投注</th>
              <th class="text-right">测算佣金</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(t, i) in act.tiers" :key="i">
              <td><input v-model.lazy.number="t.bet" type="number" min="0" class="fc-cell-input" /></td>
              <td v-for="g in AGENT_GAMES" :key="g.key"><input v-model.lazy.number="t.rates[g.key]" type="number" min="0" step="0.01" class="fc-cell-input" /></td>
              <td class="text-right mono">{{ blendedRate(t).toFixed(4) }}%</td>
              <td class="text-right mono">{{ num1(sim.perTier[i]?.days ?? 0) }}</td>
              <td class="text-right mono">{{ money(sim.perTier[i]?.teamBet ?? 0) }}</td>
              <td class="text-right mono font-bold">{{ money((sim.perTier[i]?.raw ?? 0) * factor) }}</td>
              <td><button class="btn-mini" :disabled="act.tiers.length <= 1" @click="removeTier(i)">删</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="fc-note">
        代理每天拿直属下级（会员表里代理账号是他的）当天有效投注 × 比例，第二天 00:05 左右发；本地核对 12-13：领到佣金又能在本地找到下级的 105 个代理里，88 个正好 = 下级有效投注 × 0.05%，
        而且领到的都是自己当天也有投注的代理。本地没有分类别投注，按类别占比加权；会员表上下级关系不全（有的代理领了佣金但本地找不到下级），所以再乘系数，点「用同期实际」校准。
        奖励需完成 {{ act.turnover }} 倍有效投注后才能提现。
      </div>
    </div>

    <div v-if="data && dateRows.length > 0" class="panel-card">
      <div class="panel-header"><span>📅 每天测算 vs 实际（按下级投注日期）</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">代理数</th>
              <th class="text-right">下级投注</th>
              <th class="text-right">按规则</th>
              <th class="text-right">测算（× 系数）</th>
              <th class="text-right">实际代理数</th>
              <th class="text-right">实际佣金</th>
              <th class="text-right">实际 ÷ 按规则</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dateRows" :key="r.date">
              <td class="mono">{{ r.date }}</td>
              <td class="text-right mono">{{ num1(r.sim?.agents ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.sim?.teamBet ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.sim?.raw ?? 0) }}</td>
              <td class="text-right mono">{{ money((r.sim?.raw ?? 0) * factor) }}</td>
              <td class="text-right mono">{{ num1(r.act?.agents ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.act?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ r.sim?.raw ? ((r.act?.payout ?? 0) / r.sim.raw).toFixed(2) : '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="data" class="panel-card">
      <div class="panel-header">
        <span>👤 代理明细（{{ num1(listRows.length) }} 个）</span>
        <div class="header-tools">
          <input v-model.lazy="keyword" class="fc-input" placeholder="搜代理ID / 账号，回车搜" />
        </div>
      </div>
      <div ref="containerRef" class="table-wrap fc-list" @scroll="onScroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>代理ID</th>
              <th>账号</th>
              <th class="text-right">算佣金天数</th>
              <th class="text-right">下级投注</th>
              <th class="text-right">测算佣金</th>
              <th class="text-right">实际佣金</th>
              <th class="text-right" title="代理自己当天没投注、没算的佣金（按规则）">没算的</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="8" class="empty-cell">{{ loading ? '查询中...' : '没有代理' }}</td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="8"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.agentId" :style="{ height: `${ROW_H}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.agentId }}</td>
                <td>{{ r.account }}</td>
                <td class="text-right mono">{{ r.days }}</td>
                <td class="text-right mono">{{ money(r.teamBet) }}</td>
                <td class="text-right mono font-bold">{{ r.sim > 0 ? money(r.sim) : '-' }}</td>
                <td class="text-right mono">{{ r.actual > 0 ? money(r.actual) : '-' }}</td>
                <td class="text-right mono">{{ r.skipped > 0 ? money(r.skipped) : '-' }}</td>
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
