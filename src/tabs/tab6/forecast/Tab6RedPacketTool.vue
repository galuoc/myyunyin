<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import {
  activityDailyBudget,
  addDays,
  daysBetween,
  defaultRedPacketTiers,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type RedPacketTier,
} from './forecastStore'

/**
 * 抢红包测算：每天几个时间段放红包，当天累计充值够档的会员能抢，按档位随机金额、限抢次数；每个时间段有总额 / 总个数，抢完就没了。
 * 会员什么时候来抢本地不知道，所以按「这一档会员平均每天抢到几个」（用优惠明细 6-12 同期实际校准，不超过限抢）× 平均金额算，
 * 每天合计不超过 时间段数 × 每段总额 / 总个数
 */

const props = defineProps<{ siteId: string; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.redPacket)

interface DailyUser {
  userId: string
  account: string
  vipLevel: number
  /** 日期:0:充值,… */
  days: string
}
interface RedPacketData {
  dailyUsers: DailyUser[]
  /** 每个会员每天实际抢到几个、多少钱 */
  actualRp: { date: string; userId: string; count: number; amount: number }[]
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

// 数据端只返回充值够最低一档的天，最低档变了要重新查
const tiers = computed(() => act.value.tiers)
const minRecharge = computed(() => Math.min(...tiers.value.map((t) => Number(t.recharge) || 0).filter((v) => v > 0), Infinity))

const data = ref<RedPacketData | null>(null)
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
      filters: { sync, redPacket: { minRecharge: Number.isFinite(minRecharge.value) ? minRecharge.value : 0 } },
    })
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.dailyUsers) || !Array.isArray(res.data.actualRp)) throw new Error('查数据的程序还是旧版本，不支持抢红包测算，请先完全退出程序再打开')
    data.value = res.data
    if (res.data.syncing) pollTimer = setTimeout(() => void load(), 4000)
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}
watch(period, () => void load(), { immediate: true })
watch(minRecharge, () => {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => void load(), 600)
})
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
  if (reloadTimer) clearTimeout(reloadTimer)
})

// ===== 按规则算 =====
const avgAmount = (t: RedPacketTier) => ((Number(t.min) || 0) + (Number(t.max) || Number(t.min) || 0)) / 2
/** 这一档每天最多抢几个：当天限抢，和 时间段数 × 每段限抢 取小的 */
const capOf = (t: RedPacketTier) => {
  const byDay = Number(t.dayLimit) || 0
  const bySlot = (Number(act.value.slots) || 0) * (Number(t.slotLimit) || 0)
  return byDay > 0 && bySlot > 0 ? Math.min(byDay, bySlot) : Math.max(byDay, bySlot)
}
/** 当天充值够到第几档（-1 = 不够） */
function tierOf(list: RedPacketTier[], recharge: number): number {
  let idx = -1
  list.forEach((t, i) => {
    if (t.recharge > 0 && recharge >= t.recharge && (idx < 0 || t.recharge >= list[idx].recharge)) idx = i
  })
  return idx
}
/** 每天红包上限：时间段数 × 每段总个数 / 总额 */
const dayCapCount = computed(() => (Number(act.value.slots) || 0) * (Number(act.value.slotCount) || 0))
const dayCapAmount = computed(() => (Number(act.value.slots) || 0) * (Number(act.value.slotAmount) || 0))

/** 每个会员每天落在哪一档：日期|会员 → 档 */
const userTier = computed(() => {
  const m = new Map<string, number>()
  for (const u of data.value?.dailyUsers ?? []) {
    for (const part of u.days.split(',')) {
      const [d, , v] = part.split(':')
      if (!d) continue
      const idx = tierOf(tiers.value, Number(v) || 0)
      if (idx >= 0) m.set(`${d}|${u.userId}`, idx)
    }
  }
  return m
})

const sim = computed(() => {
  const perTier = tiers.value.map(() => ({ userDays: 0, count: 0, payout: 0 }))
  const perDate = new Map<string, { userDays: number; count: number; payout: number; capped: boolean }>()
  for (const [key, idx] of userTier.value) {
    const d = key.slice(0, 10)
    const t = tiers.value[idx]
    const n = Math.min(Math.max(0, Number(t.perUser) || 0), capOf(t))
    const p = n * avgAmount(t)
    perTier[idx].userDays++
    perTier[idx].count += n
    perTier[idx].payout += p
    const pd = perDate.get(d) ?? { userDays: 0, count: 0, payout: 0, capped: false }
    pd.userDays++
    pd.count += n
    pd.payout += p
    perDate.set(d, pd)
  }
  // 每天合计超过红包总个数 / 总额就按上限算（各档按比例缩）
  let count = 0
  let payout = 0
  let cappedDays = 0
  const scale = new Map<string, number>()
  for (const [d, pd] of perDate) {
    const k = Math.min(1, dayCapCount.value > 0 ? dayCapCount.value / (pd.count || 1) : 1, dayCapAmount.value > 0 ? dayCapAmount.value / (pd.payout || 1) : 1)
    if (k < 1) {
      pd.count *= k
      pd.payout *= k
      pd.capped = true
      cappedDays++
    }
    scale.set(d, k)
    count += pd.count
    payout += pd.payout
  }
  if (cappedDays > 0) {
    for (const x of perTier) {
      x.count = 0
      x.payout = 0
    }
    for (const [key, idx] of userTier.value) {
      const t = tiers.value[idx]
      const k = scale.get(key.slice(0, 10)) ?? 1
      const n = Math.min(Math.max(0, Number(t.perUser) || 0), capOf(t)) * k
      perTier[idx].count += n
      perTier[idx].payout += n * avgAmount(t)
    }
  }
  return { perTier, perDate, count, payout, cappedDays, userDays: userTier.value.size }
})

// ===== 实际发放（优惠明细 6-12，当天发）：按会员当天的充值对回档位 =====
const actual = computed(() => {
  const perTier = tiers.value.map(() => ({ users: 0, count: 0, payout: 0 }))
  const perDate = new Map<string, { users: number; count: number; payout: number }>()
  const other = { users: 0, count: 0, payout: 0 }
  let count = 0
  let payout = 0
  for (const r of data.value?.actualRp ?? []) {
    const idx = userTier.value.get(`${r.date}|${r.userId}`)
    const x = idx === undefined ? other : perTier[idx]
    x.users++
    x.count += r.count
    x.payout += r.amount
    const pd = perDate.get(r.date) ?? { users: 0, count: 0, payout: 0 }
    pd.users++
    pd.count += r.count
    pd.payout += r.amount
    perDate.set(r.date, pd)
    count += r.count
    payout += r.amount
  }
  return { perTier, perDate, other, count, payout }
})
/** 用同期实际：每档人均次数 = 这一档会员实际抢到的个数 ÷ 这一档的人次 */
const hasActual = computed(() => actual.value.count > 0)
function useActualPerUser() {
  if (!hasActual.value || !confirm('按这段时间实际抢到的个数，重算每一档的「人均抢到个数」？')) return
  act.value.tiers.forEach((t, i) => {
    const days = sim.value.perTier[i]?.userDays ?? 0
    if (days > 0) t.perUser = Number((actual.value.perTier[i].count / days).toFixed(2))
  })
}

const dateRows = computed(() => {
  const dates = new Set([...sim.value.perDate.keys(), ...actual.value.perDate.keys()])
  return [...dates].sort().map((d) => ({ date: d, sim: sim.value.perDate.get(d), act: actual.value.perDate.get(d) }))
})

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'redPacket'))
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
      users: Math.round(sim.value.count),
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perTier.map((x, i) => ({
        label: `充值 ≥ ${formatNumberWithCommas(tiers.value[i].recharge)}`,
        count: Math.round(x.count),
        payout: Number(x.payout.toFixed(2)),
      })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm('把抢红包档位和时间段设置恢复成后台现在的？')) return
  act.value.tiers = defaultRedPacketTiers()
  act.value.slots = 9
  act.value.slotAmount = 350_000
  act.value.slotCount = 350
}
function addTier() {
  const last = tiers.value[tiers.value.length - 1]
  act.value.tiers.push(last ? { ...last, recharge: last.recharge * 2 } : { recharge: 10_000, min: 0, max: 0, dayLimit: 1, slotLimit: 1, perUser: 0 })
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
        <span>🧧 抢红包 · 按每天充值档位算</span>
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
        <span class="fc-label">每天</span>
        <input v-model.lazy.number="act.slots" type="number" min="0" class="fc-input fc-num" />
        <span class="fc-hint">个时间段，每段红包总额</span>
        <input v-model.lazy.number="act.slotAmount" type="number" min="0" class="fc-input fc-wide" />
        <span class="fc-hint">、总个数</span>
        <input v-model.lazy.number="act.slotCount" type="number" min="0" class="fc-input fc-num" />
        <span class="fc-hint">→ 每天最多 {{ num1(dayCapCount) }} 个 / {{ money(dayCapAmount) }}</span>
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
          <small>约 {{ num1(sim.count) }} 个，{{ num1(sim.userDays) }} 人次够档<template v-if="sim.cappedDays">，{{ sim.cappedDays }} 天到了每天上限</template></small>
        </div>
        <div class="fc-kpi">
          <span>同期实际发放</span><b class="mono">{{ money(actual.payout) }}</b>
          <small>{{ num1(actual.count) }} 个，测算差 {{ diffText(sim.payout, actual.payout) }}（优惠明细 6-12）</small>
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
        <span>📐 红包档位（当天累计充值够哪一档按哪一档；改了马上重算并自动保存）</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="!hasActual" title="每档人均抢到个数 = 这段时间这一档会员实际抢到的个数 ÷ 人次" @click="useActualPerUser">人均个数用同期实际</button>
          <button class="btn-mini" @click="addTier">＋ 加一档</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th class="text-right">当天充值 ≥</th>
              <th class="text-right">随机最小</th>
              <th class="text-right">随机最大</th>
              <th class="text-right">当天限抢</th>
              <th class="text-right">每段限抢</th>
              <th class="text-right" title="这一档会员平均每天抢到几个（不超过限抢），用同期实际校准">人均抢到个数</th>
              <th class="text-right">够档人次</th>
              <th class="text-right">测算个数</th>
              <th class="text-right">测算派发</th>
              <th class="text-right">实际个数</th>
              <th class="text-right">实际派发</th>
              <th class="text-right">实际人均</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(t, i) in act.tiers" :key="i">
              <td><input v-model.lazy.number="t.recharge" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.min" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.max" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.dayLimit" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.slotLimit" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.perUser" type="number" min="0" step="0.05" class="fc-cell-input" /></td>
              <td class="text-right mono">{{ num1(sim.perTier[i]?.userDays ?? 0) }}</td>
              <td class="text-right mono">{{ num1(sim.perTier[i]?.count ?? 0) }}</td>
              <td class="text-right mono font-bold">{{ money(sim.perTier[i]?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ num1(actual.perTier[i]?.count ?? 0) }}</td>
              <td class="text-right mono">{{ money(actual.perTier[i]?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ sim.perTier[i]?.userDays ? ((actual.perTier[i]?.count ?? 0) / sim.perTier[i].userDays).toFixed(2) : '-' }}</td>
              <td><button class="btn-mini" :disabled="act.tiers.length <= 1" @click="removeTier(i)">删</button></td>
            </tr>
            <tr v-if="actual.other.count > 0" class="fc-dim">
              <td colspan="9" class="text-muted">当天充值不够最低档的会员（抢的时候够、或数据没拉全）</td>
              <td class="text-right mono">{{ num1(actual.other.count) }}</td>
              <td class="text-right mono">{{ money(actual.other.payout) }}</td>
              <td colspan="2"></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="fc-note">
        会员当天累计充值够哪一档，抢到的红包就在这一档的最小 ~ 最大之间随机（按平均算），每天最多抢「当天限抢」和「时间段数 × 每段限抢」里小的那个。
        会员什么时候来抢本地不知道，所以按「人均抢到个数」（这一档会员平均每天实际抢到几个，可以点「人均个数用同期实际」校准）算；
        每天合计超过 时间段数 × 每段总额 / 总个数 就按上限算。改限抢次数只影响上限，人均个数要另外调。
      </div>
    </div>

    <div v-if="data && dateRows.length > 0" class="panel-card">
      <div class="panel-header"><span>📅 每天测算 vs 实际</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">够档人次</th>
              <th class="text-right">测算个数</th>
              <th class="text-right">测算派发</th>
              <th class="text-right">实际人数</th>
              <th class="text-right">实际个数</th>
              <th class="text-right">实际派发</th>
              <th class="text-right">差额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dateRows" :key="r.date">
              <td class="mono">{{ r.date }}<span v-if="r.sim?.capped" class="fc-tag gray">到上限</span></td>
              <td class="text-right mono">{{ num1(r.sim?.userDays ?? 0) }}</td>
              <td class="text-right mono">{{ num1(r.sim?.count ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.sim?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ num1(r.act?.users ?? 0) }}</td>
              <td class="text-right mono">{{ num1(r.act?.count ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.act?.payout ?? 0) }}</td>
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
