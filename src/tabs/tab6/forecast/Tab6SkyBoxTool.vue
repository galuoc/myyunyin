<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import {
  activityDailyBudget,
  addDays,
  daysBetween,
  defaultSkyBoxTiers,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type SkyBoxTier,
} from './forecastStore'

/**
 * 天降宝箱测算：后台按本轮 R% 和新 / 老用户概率随机掉宝箱，奖金按本轮充值落档。本地只有每个会员每天的充值 / 输赢汇总，
 * 一轮里的下注过程还原不了，所以按「当天充值够档的会员 × 中奖率 × 这一档平均奖金」算，中奖率用优惠明细（6-53）同期实际校准
 */

const props = defineProps<{ siteId: string; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.skyBox)

interface DailyUser {
  userId: string
  account: string
  vipLevel: number
  /** 日期:0:充值,… */
  days: string
}
interface SkyBoxData {
  dailyUsers: DailyUser[]
  actualBox: { date: string; count: number; users: number; amount: number }[]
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
const minRecharge = computed(() => Math.min(...tiers.value.map((t) => Number(t.min) || 0).filter((v) => v > 0), Infinity))

const data = ref<SkyBoxData | null>(null)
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
      filters: { sync, skyBox: { minRecharge: Number.isFinite(minRecharge.value) ? minRecharge.value : 0 } },
    })
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.dailyUsers) || !Array.isArray(res.data.actualBox)) throw new Error('查数据的程序还是旧版本，不支持天降宝箱测算，请先完全退出程序再打开')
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
const rate = computed(() => Math.min(100, Math.max(0, Number(act.value.hitRate) || 0)) / 100)
const avgBonus = (t: SkyBoxTier) => ((Number(t.bonusMin) || 0) + (Number(t.bonusMax) || Number(t.bonusMin) || 0)) / 2
/** 当天充值落在哪一档（-1 = 不够）；几档都符合时取门槛最高的 */
function tierOf(list: SkyBoxTier[], recharge: number): number {
  let idx = -1
  list.forEach((t, i) => {
    if (t.min > 0 && recharge >= t.min && (!(t.max > 0) || recharge < t.max) && (idx < 0 || t.min >= list[idx].min)) idx = i
  })
  return idx
}
const sim = computed(() => {
  const perTier = tiers.value.map(() => ({ eligible: 0, hits: 0, payout: 0 }))
  const perDate = new Map<string, { eligible: number; hits: number; payout: number }>()
  const users = new Set<string>()
  let eligible = 0
  let payout = 0
  for (const u of data.value?.dailyUsers ?? []) {
    for (const part of u.days.split(',')) {
      const [d, , v] = part.split(':')
      if (!d) continue
      const idx = tierOf(tiers.value, Number(v) || 0)
      if (idx < 0) continue
      const p = avgBonus(tiers.value[idx]) * rate.value
      perTier[idx].eligible++
      perTier[idx].hits += rate.value
      perTier[idx].payout += p
      const pd = perDate.get(d) ?? { eligible: 0, hits: 0, payout: 0 }
      pd.eligible++
      pd.hits += rate.value
      pd.payout += p
      perDate.set(d, pd)
      eligible++
      payout += p
      users.add(u.userId)
    }
  }
  return { perTier, perDate, eligible, hits: eligible * rate.value, payout, users: users.size }
})

// ===== 实际发放（优惠明细 6-53，当天发） =====
const actual = computed(() => {
  const perDate = new Map<string, { count: number; users: number; payout: number }>()
  let count = 0
  let users = 0
  let payout = 0
  for (const r of data.value?.actualBox ?? []) {
    perDate.set(r.date, { count: r.count, users: r.users, payout: r.amount })
    count += r.count
    users += r.users
    payout += r.amount
  }
  return { perDate, count, users, payout }
})
/** 同期实际中奖率 = 实际领到的人次 ÷ 充值够档的人次 */
const actualRate = computed(() => (sim.value.eligible > 0 ? actual.value.users / sim.value.eligible : null))
function useActualRate() {
  if (actualRate.value === null) return
  act.value.hitRate = Number(Math.min(100, actualRate.value * 100).toFixed(1))
}

const dateRows = computed(() => {
  const dates = new Set([...sim.value.perDate.keys(), ...actual.value.perDate.keys()])
  return [...dates].sort().map((d) => ({ date: d, sim: sim.value.perDate.get(d), act: actual.value.perDate.get(d) }))
})

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'skyBox'))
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
      users: Math.round(sim.value.hits),
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perTier.map((x, i) => ({
        label: `充值 ≥ ${formatNumberWithCommas(tiers.value[i].min)}`,
        count: Math.round(x.hits),
        payout: Number(x.payout.toFixed(2)),
      })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm('把天降宝箱充值档位恢复成后台现在的？')) return
  act.value.tiers = defaultSkyBoxTiers()
}
function addTier() {
  const last = tiers.value[tiers.value.length - 1]
  act.value.tiers.push(last ? { min: last.max > 0 ? last.max : last.min * 2, max: 0, bonusMin: last.bonusMin, bonusMax: last.bonusMax } : { min: 10_000, max: 0, bonusMin: 0, bonusMax: 0 })
}
function removeTier(i: number) {
  if (tiers.value.length > 1) act.value.tiers.splice(i, 1)
}

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
const diffText = (a: number, b: number) => `${a - b > 0 ? '+' : ''}${money(a - b)}`
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🎁 天降宝箱 · 按每天充值 × 中奖率算</span>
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
        <span class="fc-label">中奖率</span>
        <input v-model.lazy.number="act.hitRate" type="number" min="0" max="100" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">%（当天充值够档的会员里拿到宝箱的比例，每人每天最多 1 次）</span>
        <button class="btn-mini" :disabled="actualRate === null || actual.users === 0" @click="useActualRate">
          用同期实际{{ actualRate !== null && actual.users > 0 ? `（${pctText(actualRate)}）` : '' }}
        </button>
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
          <small>约 {{ formatNumberWithCommas(Math.round(sim.hits)) }} 次 = {{ formatNumberWithCommas(sim.eligible) }} 人次够档 × {{ act.hitRate }}%</small>
        </div>
        <div class="fc-kpi">
          <span>同期实际发放</span><b class="mono">{{ money(actual.payout) }}</b>
          <small>{{ formatNumberWithCommas(actual.count) }} 次，实际中奖率 {{ pctText(actualRate) }}，测算差 {{ diffText(sim.payout, actual.payout) }}（优惠明细 6-53）</small>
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
          <span>充值够档的会员</span><b class="mono">{{ formatNumberWithCommas(sim.users) }}</b>
          <small>人；已拉 {{ data.syncedDays }} / {{ periodDays }} 天，测试会员不算</small>
        </div>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 充值档位（当天充值落在哪一档，中了就在彩金上下限之间随机，按平均算；改了马上重算并自动保存）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="addTier">＋ 加一档</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>档</th>
              <th class="text-right">充值下限（含）</th>
              <th class="text-right">充值上限（不含，0 = 不限）</th>
              <th class="text-right">彩金下限</th>
              <th class="text-right">彩金上限</th>
              <th class="text-right">平均彩金</th>
              <th class="text-right">够档人次</th>
              <th class="text-right">测算次数</th>
              <th class="text-right">测算派发</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(t, i) in act.tiers" :key="i">
              <td class="mono">第 {{ i + 1 }} 档</td>
              <td><input v-model.lazy.number="t.min" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.max" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.bonusMin" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.bonusMax" type="number" min="0" class="fc-cell-input" /></td>
              <td class="text-right mono">{{ money(avgBonus(t)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(sim.perTier[i]?.eligible ?? 0) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(Math.round(sim.perTier[i]?.hits ?? 0)) }}</td>
              <td class="text-right mono font-bold">{{ money(sim.perTier[i]?.payout ?? 0) }}</td>
              <td><button class="btn-mini" :disabled="act.tiers.length <= 1" @click="removeTier(i)">删</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="fc-note">
        后台是按「本轮 R% =（本轮下注 − 本轮派彩）÷ 本轮充值」和新 / 老用户的概率随机掉宝箱，本地只有每个会员每天的充值、输赢汇总，一轮里的下注过程还原不了，
        所以改 R 区间概率没法直接算；这里按「当天充值够档的会员 × 中奖率 × 平均彩金」测算。后台改了概率后，过几天点「用同期实际」重新校准中奖率。
        12-12 ~ 12-15 实际中奖率稳定在 22% ~ 24%。
      </div>
    </div>

    <div v-if="data && dateRows.length > 0" class="panel-card">
      <div class="panel-header"><span>📅 每天测算 vs 实际</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">充值够档人次</th>
              <th class="text-right">测算次数</th>
              <th class="text-right">测算派发</th>
              <th class="text-right">实际人数</th>
              <th class="text-right">实际派发</th>
              <th class="text-right">实际中奖率</th>
              <th class="text-right">差额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dateRows" :key="r.date">
              <td class="mono">{{ r.date }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.sim?.eligible ?? 0) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(Math.round(r.sim?.hits ?? 0)) }}</td>
              <td class="text-right mono">{{ money(r.sim?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.act?.users ?? 0) }}</td>
              <td class="text-right mono">{{ money(r.act?.payout ?? 0) }}</td>
              <td class="text-right mono">{{ pctText(r.sim?.eligible ? (r.act?.users ?? 0) / r.sim.eligible : null) }}</td>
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
