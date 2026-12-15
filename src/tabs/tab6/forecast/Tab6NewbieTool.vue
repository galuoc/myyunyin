<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { useVirtualRows } from '../../../composables/useVirtualRows'
import {
  NEWBIE_MAX_STAGES,
  newbieStageLabel,
  activityDailyBudget,
  addDays,
  daysBetween,
  defaultNewbieStages,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type NewbieTier,
} from './forecastStore'

/**
 * 新人存款测算：会员前几笔（默认 5 笔，可以改）成功充值，按这一笔是第几笔用对应的档位，金额够哪一档发哪一档（只发最高一档），充值时马上发。
 * 拿一段时间的充值记录按规则算，乘领取率（充了没领的本地判断不了），和优惠明细里实际的新人福利充值（9-0）对照
 */

const props = defineProps<{ siteId: string; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.newbie)

interface Deposit {
  userId: string
  account: string
  nth: number
  amount: number
  date: string
}
interface NewbieData {
  deposits: Deposit[]
  actual: { date: string; amount: number; count: number }[]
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

const data = ref<NewbieData | null>(null)
const loading = ref(false)
const error = ref('')
let seq = 0
async function load() {
  const my = ++seq
  loading.value = true
  error.value = ''
  const [startDate, endDate] = period.value
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { newbie: act.value.stages.length } })
    if (my !== seq) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.deposits) || !Array.isArray(res.data.actual)) throw new Error('查数据的程序还是旧版本，不支持新人存款测算，请先更新')
    data.value = res.data
  } catch (err: any) {
    if (my === seq) error.value = err?.message || String(err)
  } finally {
    if (my === seq) loading.value = false
  }
}
// 存款次数变了要重新查（后台只查到第几笔）
watch([period, () => act.value.stages.length], () => void load(), { immediate: true })
onBeforeUnmount(() => {
  seq++
})

// ===== 按规则算 =====
const stages = computed(() => act.value.stages)
const claim = computed(() => Math.min(100, Math.max(0, Number(act.value.claimRate) || 0)) / 100)
/** 这一笔够到第几档（-1 = 不够） */
function tierOf(list: NewbieTier[] | undefined, amount: number): number {
  let idx = -1
  ;(list ?? []).forEach((t, i) => {
    if (t.deposit > 0 && amount >= t.deposit && (idx < 0 || t.deposit >= list![idx].deposit)) idx = i
  })
  return idx
}
interface DepRow extends Deposit {
  tier: number
  reward: number
}
/** 按规则算（k = 奖励整体倍数，建议用）；raw 是没乘领取率的 */
function simulate(list: NewbieTier[][], k = 1) {
  const perStage = list.map((s) => ({ count: 0, raw: 0, perTier: s.map(() => 0) }))
  const perDate = new Map<string, { count: number; raw: number }>()
  const rows: DepRow[] = []
  let raw = 0
  const users = new Set<string>()
  for (const d of data.value?.deposits ?? []) {
    const st = list[d.nth - 1]
    const idx = tierOf(st, d.amount)
    if (!st || idx < 0) continue
    const r = st[idx].reward * k
    perStage[d.nth - 1].count++
    perStage[d.nth - 1].raw += r
    perStage[d.nth - 1].perTier[idx]++
    const pd = perDate.get(d.date) ?? { count: 0, raw: 0 }
    pd.count++
    pd.raw += r
    perDate.set(d.date, pd)
    rows.push({ ...d, tier: idx, reward: r })
    raw += r
    users.add(d.userId)
  }
  return { perStage, perDate, rows, raw, payout: raw * claim.value, users: users.size }
}
const sim = computed(() => simulate(stages.value))

// ===== 实际发放（优惠明细 新人福利充值 9-0，充值时发，按发放日期） =====
const actual = computed(() => {
  const list = data.value?.actual ?? []
  const perDate = new Map<string, { count: number; payout: number }>()
  let count = 0
  let payout = 0
  for (const r of list) {
    const pd = perDate.get(r.date) ?? { count: 0, payout: 0 }
    pd.count += r.count
    pd.payout += r.amount * r.count
    perDate.set(r.date, pd)
    count += r.count
    payout += r.amount * r.count
  }
  return { perDate, count, payout }
})
function useActualClaimRate() {
  if (sim.value.raw <= 0 || actual.value.payout <= 0) return
  act.value.claimRate = Number(Math.min(100, (actual.value.payout / sim.value.raw) * 100).toFixed(1))
}

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'newbie'))
const periodBudget = computed(() => dailyBudget.value * periodDays.value)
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
      users: sim.value.users,
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: sim.value.perStage.map((x, i) => ({
        label: newbieStageLabel(i),
        count: Math.round(x.count * claim.value),
        payout: Number((x.raw * claim.value).toFixed(2)),
      })),
    }
  }
)

// ===== 规则编辑 =====
function resetRules() {
  if (!confirm('把新人存款规则恢复成后台现在的规则？')) return
  act.value.stages = defaultNewbieStages()
}
function addTier(si: number) {
  const list = act.value.stages[si]
  const last = list[list.length - 1]
  list.push(last ? { deposit: last.deposit * 2, reward: last.reward * 2 } : { deposit: 10_000, reward: 0 })
}
function removeTier(si: number) {
  if (act.value.stages[si].length > 1) act.value.stages[si].pop()
}
/** 加一存：照最后一存的档位 */
function addStage() {
  const list = act.value.stages
  if (list.length >= NEWBIE_MAX_STAGES) return
  list.push((list[list.length - 1] ?? [{ deposit: 10_000, reward: 0 }]).map((t) => ({ ...t })))
}
function removeStage() {
  const list = act.value.stages
  if (list.length <= 1 || !confirm(`删掉${newbieStageLabel(list.length - 1)}？`)) return
  list.pop()
}
/** 把首存的档位复制到其他几笔 */
function copyFirst() {
  if (act.value.stages.length <= 1) return
  if (!confirm(`把首存的档位复制到二存 ~ ${newbieStageLabel(act.value.stages.length - 1)}？`)) return
  act.value.stages = act.value.stages.map((s, i) => (i === 0 ? s : act.value.stages[0].map((t) => ({ ...t }))))
}

// ===== 建议：奖励整体按同一倍数调 =====
const sugTarget = ref<number | null>(null)
const sugTargetValue = computed(() => (sugTarget.value && sugTarget.value > 0 ? sugTarget.value : periodBudget.value))
const suggestion = computed(() => {
  if (!data.value || sim.value.payout <= 0 || !(sugTargetValue.value > 0)) return null
  const k = sugTargetValue.value / sim.value.payout
  const list = stages.value.map((s) => s.map((t) => ({ deposit: t.deposit, reward: Math.round(t.reward * k) })))
  return { k, list, payout: simulate(list).payout }
})
function applySuggestion() {
  if (!suggestion.value) return
  if (!confirm(`按建议把所有奖励整体 × ${suggestion.value.k.toFixed(4)}？（改了还可以「恢复后台规则」）`)) return
  act.value.stages = suggestion.value.list.map((s) => s.map((t) => ({ ...t })))
}

// ===== 充值明细 =====
const keyword = ref('')
const listRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return sim.value.rows
    .filter((r) => !kw || r.userId.includes(kw) || r.account.toLowerCase().includes(kw))
    .sort((a, b) => b.reward - a.reward || b.amount - a.amount)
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
        <span>💰 新人存款 · 按第几笔充值算</span>
        <div class="header-tools">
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
        <span class="fc-label">流水</span>
        <div class="fc-seg">
          <button :class="{ active: act.turnoverMode === 'bonus' }" @click="act.turnoverMode = 'bonus'">彩金</button>
          <button :class="{ active: act.turnoverMode === 'bonusPrincipal' }" @click="act.turnoverMode = 'bonusPrincipal'">彩金 + 本金</button>
        </div>
        <input v-model.lazy.number="act.turnover" type="number" min="0" step="1" class="fc-input fc-num" />
        <span class="fc-hint">倍（只记着，不影响派发）</span>
        <span class="fc-label">领取率</span>
        <input v-model.lazy.number="act.claimRate" type="number" min="0" max="100" step="1" class="fc-input fc-num" />
        <span class="fc-hint">%</span>
        <button class="btn-mini" :disabled="!data || sim.raw <= 0 || actual.payout <= 0" title="领取率 = 同期实际发放 ÷ 按规则算的全部应发" @click="useActualClaimRate">用同期实际</button>
        <span class="fc-label fc-right">占活动彩金</span>
        <input v-model.lazy.number="act.sharePct" type="number" min="0" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">% → 每天预算 <b class="mono">{{ money(dailyBudget) }}</b>，本期 {{ periodDays }} 天 <b class="mono highlight-blue">{{ money(periodBudget) }}</b></span>
      </div>
    </div>

    <div v-if="error" class="fc-warn fc-bad">⚠️ {{ error }}</div>

    <div v-if="data" class="panel-card">
      <div class="fc-kpis">
        <div class="fc-kpi accent">
          <span>测算派发合计</span><b class="mono">{{ money(sim.payout) }}</b>
          <small>按规则全部应发 {{ money(sim.raw) }} × 领取率 {{ act.claimRate }}%；{{ formatNumberWithCommas(sim.rows.length) }} 笔、{{ formatNumberWithCommas(sim.users) }} 人</small>
        </div>
        <div class="fc-kpi">
          <span>同期实际发放</span><b class="mono">{{ money(actual.payout) }}</b>
          <small>{{ formatNumberWithCommas(actual.count) }} 次，测算差 {{ diffText(sim.payout, actual.payout) }}（优惠明细 新人福利充值 9-0）</small>
        </div>
        <div class="fc-kpi" :class="{ warn: budgetUse !== null && budgetUse > 1 }">
          <span>占本期预算</span><b class="mono">{{ pctText(budgetUse) }}</b>
          <small>预算 {{ money(periodBudget) }}<template v-if="budgetUse !== null">，{{ budgetUse > 1 ? '超出' : '剩余' }} {{ money(Math.abs(periodBudget - sim.payout)) }}</template></small>
        </div>
        <div class="fc-kpi">
          <span>占本期总充值</span><b class="mono">{{ pctText(periodRecharge > 0 ? sim.payout / periodRecharge : null) }}</b>
          <small>总充值 {{ money(periodRecharge) }}</small>
        </div>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 新人存款规则（这一笔是第几笔充值用哪张表，金额够哪一档发哪一档，只发最高一档；改了马上重算并自动保存）</span>
        <div class="header-tools">
          <span class="fc-hint">活动到第</span>
          <button class="btn-mini" :disabled="act.stages.length <= 1" @click="removeStage">－</button>
          <b class="mono">{{ act.stages.length }}</b>
          <button class="btn-mini" :disabled="act.stages.length >= NEWBIE_MAX_STAGES" @click="addStage">＋</button>
          <span class="fc-hint">存（最多 {{ NEWBIE_MAX_STAGES }}）</span>
          <button class="btn-mini" :disabled="act.stages.length <= 1" @click="copyFirst">首存档位复制到其他</button>
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="nb-grid">
        <div v-for="(st, si) in act.stages" :key="si" class="nb-stage">
          <div class="nb-stage-head">
            <b>{{ newbieStageLabel(si) }}</b>
            <span class="fc-hint">
              {{ formatNumberWithCommas(Math.round((sim.perStage[si]?.count || 0) * claim)) }} 笔 · {{ money((sim.perStage[si]?.raw || 0) * claim) }}
            </span>
            <span class="fc-right">
              <button class="btn-mini" @click="addTier(si)">＋</button>
              <button class="btn-mini" :disabled="st.length <= 1" @click="removeTier(si)">－</button>
            </span>
          </div>
          <table class="data-table">
            <thead>
              <tr>
                <th class="text-right">充值 ≥</th>
                <th class="text-right">奖励</th>
                <th class="text-right">比例</th>
                <th class="text-right">笔数</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(t, ti) in st" :key="ti">
                <td><input v-model.lazy.number="t.deposit" type="number" min="0" class="fc-cell-input" /></td>
                <td><input v-model.lazy.number="t.reward" type="number" min="0" class="fc-cell-input" /></td>
                <td class="text-right mono">{{ t.deposit > 0 ? `${((t.reward / t.deposit) * 100).toFixed(2)}%` : '-' }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(sim.perStage[si]?.perTier[ti] || 0) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="fc-note">
        会员第 1 ~ {{ act.stages.length }} 笔成功充值（按完成时间排），这一笔金额够哪一档就发哪一档，只发最高一档，充值时马上发；测试会员不算，首存不在本地充值记录里的会员（第几笔数不准）不算。
        笔数是按规则全部应发的；有些会员充了没领（比如没参加活动、连着充值第二笔没算），本地判断不了，所以派发再乘领取率，可以点「用同期实际」按优惠明细校准。
      </div>
    </div>

    <div v-if="data && period[0] !== period[1] && sim.perDate.size > 0" class="panel-card">
      <div class="panel-header"><span>📆 每天派发</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">应发笔数</th>
              <th class="text-right">测算派发（× 领取率）</th>
              <th class="text-right">实际次数</th>
              <th class="text-right">实际发放</th>
              <th class="text-right">占每天预算</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[d, v] in [...sim.perDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))" :key="d">
              <td class="mono">{{ d }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.count) }}</td>
              <td class="text-right mono font-bold">{{ money(v.raw * claim) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(actual.perDate.get(d)?.count || 0) }}</td>
              <td class="text-right mono">{{ money(actual.perDate.get(d)?.payout || 0) }}</td>
              <td class="text-right mono" :class="{ 'fc-bad': dailyBudget > 0 && v.raw * claim > dailyBudget }">{{ pctText(dailyBudget > 0 ? (v.raw * claim) / dailyBudget : null) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header"><span>💡 建议奖励（按 {{ period[0] }} ~ {{ period[1] }} 的数据，所有奖励整体按同一倍数调，充值门槛不变）</span></div>
      <div class="fc-bar">
        <span class="fc-label">目标派发</span>
        <input v-model.lazy.number="sugTarget" type="number" min="0" class="fc-input fc-wide" :placeholder="`本期预算 ${money(periodBudget)}`" />
        <span class="fc-hint">空 = 用本期预算</span>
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
        <div class="nb-grid">
          <div v-for="(st, si) in suggestion.list" :key="si" class="nb-stage">
            <div class="nb-stage-head"><b>{{ newbieStageLabel(si) }}</b></div>
            <table class="data-table">
              <thead>
                <tr>
                  <th class="text-right">充值 ≥</th>
                  <th class="text-right">奖励：现在 → 建议</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(t, ti) in st" :key="ti">
                  <td class="text-right mono">{{ formatNumberWithCommas(t.deposit) }}</td>
                  <td class="text-right mono">{{ formatNumberWithCommas(stages[si][ti].reward) }} → <b>{{ formatNumberWithCommas(t.reward) }}</b></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
      <div v-else class="fc-note">{{ !data || sim.payout <= 0 ? '这段时间按现在的规则没有人能领' : '先填目标派发（或填上面的平均日总充值得到预算）' }}</div>
    </div>

    <div v-if="data" class="panel-card">
      <div class="panel-header">
        <span>👤 能领的充值（{{ formatNumberWithCommas(listRows.length) }} 笔，没乘领取率）</span>
        <div class="header-tools">
          <input v-model.lazy="keyword" class="fc-input" placeholder="搜会员ID / 账号，回车搜" />
        </div>
      </div>
      <div ref="containerRef" class="table-wrap fc-list" @scroll="onScroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>日期</th>
              <th>会员ID</th>
              <th>账号</th>
              <th>第几笔</th>
              <th class="text-right">充值金额</th>
              <th class="text-right">档</th>
              <th class="text-right">奖励</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="8" class="empty-cell">{{ loading ? '查询中...' : '没有' }}</td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="8"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="`${r.userId}-${r.nth}`" :style="{ height: `${ROW_H}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.date }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td>{{ newbieStageLabel(r.nth - 1) }}</td>
                <td class="text-right mono">{{ money(r.amount) }}</td>
                <td class="text-right mono">第 {{ r.tier + 1 }} 档</td>
                <td class="text-right mono font-bold">{{ money(r.reward) }}</td>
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
<style scoped>
.nb-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 12px;
  padding: 12px;
}
.nb-stage {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #fff;
  overflow: hidden;
}
.nb-stage-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
}
.nb-stage .fc-cell-input {
  width: 110px;
}
</style>
