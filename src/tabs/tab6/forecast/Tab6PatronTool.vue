<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { useVirtualRows } from '../../../composables/useVirtualRows'
import {
  PATRON_TIER_LABELS,
  activityDailyBudget,
  addDays,
  daysBetween,
  defaultPatronTiers,
  monthOf,
  todayUtc7,
  useForecastConfig,
  weekOf,
  type PatronTier,
} from './forecastStore'

/**
 * 养客测算：拿一段时间新会员的首存 / 二存 / 三存，按规则（指定注册来源才进；二存 / 三存之前提现过不进；
 * 赠送 = 存款 × 比例，不超过最高赠送）算会进养客的笔数和赠送金额；
 * 「来源 ID 之前没用过」本地查不到，用进入率折算（可以按同期实际开启的养客算出来）
 */

const props = defineProps<{ siteId: string ; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.patron)

interface Deposit {
  userId: string
  account: string
  source: string
  nth: number
  amount: number
  date: string
  withdrewBefore: boolean
}
interface PatronData {
  deposits: Deposit[]
  actualBySource: { source: string; count: number; amount: number }[]
  daily: { date: string; recharge: number }[]
}

// ===== 测算周期 =====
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

const data = ref<PatronData | null>(null)
const loading = ref(false)
const error = ref('')
let seq = 0
async function load() {
  const my = ++seq
  loading.value = true
  error.value = ''
  const [startDate, endDate] = period.value
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { patron: true } })
    if (my !== seq) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.deposits)) throw new Error('查数据的程序还是旧版本，不支持养客测算，请先更新')
    data.value = res.data
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    if (my === seq) loading.value = false
  }
}
watch(period, () => void load(), { immediate: true })
onBeforeUnmount(() => {
  seq++
})

// ===== 来源 =====
const deposits = computed(() => data.value?.deposits ?? [])
/** 数据里出现的来源（按笔数从多到少），加上已勾选但这段时间没出现的 */
const sourceOptions = computed(() => {
  const count = new Map<string, number>()
  for (const d of deposits.value) count.set(d.source, (count.get(d.source) ?? 0) + 1)
  for (const s of act.value.sources) if (!count.has(s)) count.set(s, 0)
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([source, n]) => ({ source, n }))
})
function toggleSource(s: string) {
  const list = act.value.sources
  act.value.sources = list.includes(s) ? list.filter((x) => x !== s) : [...list, s]
}
const sourceLabel = (s: string) => s || '（没有来源）'

// ===== 测算 =====
const rate = computed(() => Math.max(0, Number(act.value.entryRate) || 0) / 100)
const giftOf = (t: PatronTier, amount: number, k = 1) => Math.min((amount * (Number(t.pct) || 0)) / 100, (Number(t.max) || 0) * k)

interface Row extends Deposit {
  eligible: boolean
  /** 不进的原因 */
  reason: string
  gift: number
}
function evaluate(tiers: PatronTier[], k = 1) {
  const sources = new Set(act.value.sources)
  const rows: Row[] = []
  for (const d of deposits.value) {
    const t = tiers[d.nth - 1]
    let reason = ''
    if (!t || !t.enabled) reason = `${PATRON_TIER_LABELS[d.nth - 1]}不送`
    else if (!sources.has(d.source)) reason = '来源不对'
    else if (d.nth > 1 && act.value.excludeWithdrawn && d.withdrewBefore) reason = '之前提现过'
    const gift = reason ? 0 : giftOf(t, d.amount, k)
    rows.push({ ...d, eligible: !reason, reason, gift })
  }
  return rows
}
const rows = computed(() => evaluate(act.value.tiers))
const tierStats = computed(() =>
  PATRON_TIER_LABELS.map((_, i) => {
    const list = rows.value.filter((r) => r.nth === i + 1)
    const ok = list.filter((r) => r.eligible)
    return {
      all: list.length,
      wrongSource: list.filter((r) => r.reason === '来源不对').length,
      withdrew: list.filter((r) => r.reason === '之前提现过').length,
      eligible: ok.length,
      capped: ok.filter((r) => r.gift >= (Number(act.value.tiers[i].max) || 0)).length,
      deposit: ok.reduce((s, r) => s + r.amount, 0),
      gift: ok.reduce((s, r) => s + r.gift, 0),
    }
  })
)
const rawGift = computed(() => tierStats.value.reduce((s, t) => s + t.gift, 0))
const rawCount = computed(() => tierStats.value.reduce((s, t) => s + t.eligible, 0))
/** 乘上进入率之后的预计 */
const payout = computed(() => rawGift.value * rate.value)
const expectedCount = computed(() => rawCount.value * rate.value)

const periodRecharge = computed(() => (data.value?.daily ?? []).reduce((s, d) => s + Number(d.recharge || 0), 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'patron'))
const periodBudget = computed(() => dailyBudget.value * periodDays.value)
const budgetUse = computed(() => (periodBudget.value > 0 ? payout.value / periodBudget.value : null))

// 同期实际开启的养客（勾选的来源 / 全部）
const actualSel = computed(() => {
  const sources = new Set(act.value.sources)
  const list = (data.value?.actualBySource ?? []).filter((a) => sources.has(a.source))
  return { count: list.reduce((s, a) => s + a.count, 0), amount: list.reduce((s, a) => s + a.amount, 0) }
})
const actualAll = computed(() => {
  const list = data.value?.actualBySource ?? []
  return { count: list.reduce((s, a) => s + a.count, 0), amount: list.reduce((s, a) => s + a.amount, 0) }
})
/** 实际进入率 = 同期勾选来源实际开启的养客笔数 ÷ 按规则符合的笔数 */
const actualRate = computed(() => (rawCount.value > 0 ? actualSel.value.count / rawCount.value : null))
function useActualRate() {
  if (actualRate.value === null) return
  act.value.entryRate = Number((Math.min(1, actualRate.value) * 100).toFixed(1))
}

watch(
  [payout, () => data.value],
  () => {
    if (!data.value) return
    act.value[props.std ? 'stdResult' : 'lastResult'] = {
      startDate: period.value[0],
      endDate: period.value[1],
      days: periodDays.value,
      payout: Number(payout.value.toFixed(2)),
      users: Math.round(expectedCount.value),
      recharge: periodRecharge.value,
      computedAt: Date.now(),
      breakdown: tierStats.value.map((t, i) => ({ label: PATRON_TIER_LABELS[i], count: Math.round(t.eligible * rate.value), payout: Number((t.gift * rate.value).toFixed(2)) })),
    }
  }
)

function resetRules() {
  if (!confirm('把养客规则恢复成后台现在的规则？')) return
  act.value.tiers = defaultPatronTiers()
  act.value.sources = ['Facebook', 'Instagram']
  act.value.excludeWithdrawn = true
}

// ===== 建议：最高赠送整体按同一倍数调 =====
const sugTarget = ref<number | null>(null)
const sugTargetValue = computed(() => (sugTarget.value && sugTarget.value > 0 ? sugTarget.value : periodBudget.value))
const suggestion = computed(() => {
  if (!data.value || rawCount.value === 0 || !(sugTargetValue.value > 0) || rate.value <= 0) return null
  // 赠送 = min(存款 × 比例, 最高 × k) × 进入率，随 k 单调
  const at = (k: number) => evaluate(act.value.tiers, k).reduce((s, r) => s + r.gift, 0) * rate.value
  const target = sugTargetValue.value
  let hi = 1
  while (at(hi) < target && hi < 1e3) hi *= 2
  const note = at(hi) < target ? '最高赠送调到很大也到不了目标（赠送已经等于存款 × 比例），下面是能到的最大值' : ''
  let lo = 0
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2
    if (at(mid) < target) lo = mid
    else hi = mid
  }
  const k = hi
  const tiers = act.value.tiers.map((t) => ({ ...t, max: Math.round(((Number(t.max) || 0) * k) / 100) * 100 }))
  const pay = evaluate(tiers).reduce((s, r) => s + r.gift, 0) * rate.value
  return { k, tiers, payout: pay, note }
})
function applySuggestion() {
  if (!suggestion.value) return
  if (!confirm(`把首存 / 二存 / 三存的最高赠送按建议改成 ${suggestion.value.tiers.map((t) => formatNumberWithCommas(t.max)).join(' / ')}？`)) return
  act.value.tiers = suggestion.value.tiers.map((t) => ({ ...t }))
}

// ===== 每天 / 明细 =====
const perDate = computed(() => {
  const map = new Map<string, { n: number[]; gift: number }>()
  for (const r of rows.value) {
    if (!r.eligible) continue
    const x = map.get(r.date) ?? { n: [0, 0, 0], gift: 0 }
    x.n[r.nth - 1]++
    x.gift += r.gift
    map.set(r.date, x)
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
})
const onlyEligible = ref(true)
const keyword = ref('')
const listRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return rows.value
    .filter((r) => (!onlyEligible.value || r.eligible) && (!kw || r.userId.includes(kw) || r.account.toLowerCase().includes(kw)))
    .sort((a, b) => a.date.localeCompare(b.date) || a.nth - b.nth)
})
const ROW_H = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(listRows, ROW_H)

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🌱 养客 · 按历史首存 / 二存 / 三存测算</span>
        <button class="btn-mini" :disabled="loading" @click="load()">{{ loading ? '查询中...' : '🔄 刷新' }}</button>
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
        <span class="fc-label fc-right">占活动彩金</span>
        <input v-model.lazy.number="act.sharePct" type="number" min="0" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">% → 每天预算 <b class="mono">{{ money(dailyBudget) }}</b>，本期 {{ periodDays }} 天 <b class="mono highlight-blue">{{ money(periodBudget) }}</b></span>
      </div>
      <div class="fc-bar">
        <span class="fc-label">进养客的注册来源</span>
        <label v-for="o in sourceOptions.slice(0, 12)" :key="o.source" class="fc-hint">
          <input type="checkbox" :checked="act.sources.includes(o.source)" @change="toggleSource(o.source)" />
          {{ sourceLabel(o.source) }}<span class="text-muted">（{{ formatNumberWithCommas(o.n) }}）</span>
        </label>
      </div>
      <div class="fc-bar">
        <label class="fc-hint"><input v-model="act.excludeWithdrawn" type="checkbox" /> 二存 / 三存之前提现过的不进</label>
        <span class="fc-label fc-right">进入率</span>
        <input v-model.lazy.number="act.entryRate" type="number" min="0" max="100" step="1" class="fc-input fc-num" />
        <span class="fc-hint">%</span>
        <button class="btn-mini" :disabled="actualRate === null" @click="useActualRate">用同期实际（{{ pctText(actualRate) }}）</button>
        <span class="fc-hint">「来源 ID 之前没用过」本地查不到，按这个比例折算</span>
      </div>
    </div>

    <div v-if="error" class="fc-warn fc-bad">⚠️ {{ error }}</div>

    <div v-if="data" class="panel-card">
      <div class="fc-kpis">
        <div class="fc-kpi accent">
          <span>预计赠送合计</span><b class="mono">{{ money(payout) }}</b>
          <small>符合 {{ formatNumberWithCommas(rawCount) }} 笔 × 进入率 {{ act.entryRate }}% ≈ {{ formatNumberWithCommas(Math.round(expectedCount)) }} 笔</small>
        </div>
        <div class="fc-kpi" :class="{ warn: budgetUse !== null && budgetUse > 1 }">
          <span>占本期预算</span><b class="mono">{{ pctText(budgetUse) }}</b>
          <small>预算 {{ money(periodBudget) }}<template v-if="budgetUse !== null">，{{ budgetUse > 1 ? '超出' : '剩余' }} {{ money(Math.abs(periodBudget - payout)) }}</template></small>
        </div>
        <div class="fc-kpi">
          <span>占本期总充值</span><b class="mono">{{ pctText(periodRecharge > 0 ? payout / periodRecharge : null) }}</b>
          <small>总充值 {{ money(periodRecharge) }}</small>
        </div>
        <div class="fc-kpi">
          <span>同期实际开启养客（勾选来源）</span><b class="mono">{{ money(actualSel.amount) }}</b>
          <small>{{ formatNumberWithCommas(actualSel.count) }} 笔；全部来源 {{ formatNumberWithCommas(actualAll.count) }} 笔 {{ money(actualAll.amount) }}（预设金额）</small>
        </div>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 养客规则（改了马上重算并自动保存）</span>
        <button class="btn-mini" @click="resetRules">恢复后台规则</button>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>新人存款次数</th>
              <th>送</th>
              <th class="text-right">赠送比例（存款的 %）</th>
              <th class="text-right">最高赠送金额</th>
              <th class="text-right">这段时间笔数</th>
              <th class="text-right">来源不对</th>
              <th class="text-right">之前提现过</th>
              <th class="text-right">符合</th>
              <th class="text-right">按最高送</th>
              <th class="text-right">赠送（未折算）</th>
              <th class="text-right">每笔平均</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(t, i) in act.tiers" :key="i" :class="{ 'fc-dim': !t.enabled }">
              <td class="font-bold">{{ PATRON_TIER_LABELS[i] }}</td>
              <td><input v-model="t.enabled" type="checkbox" /></td>
              <td><input v-model.lazy.number="t.pct" type="number" min="0" class="fc-cell-input" /></td>
              <td><input v-model.lazy.number="t.max" type="number" min="0" class="fc-cell-input" /></td>
              <td class="text-right mono">{{ formatNumberWithCommas(tierStats[i].all) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(tierStats[i].wrongSource) }}</td>
              <td class="text-right mono">{{ i === 0 ? '-' : formatNumberWithCommas(tierStats[i].withdrew) }}</td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(tierStats[i].eligible) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(tierStats[i].capped) }}</td>
              <td class="text-right mono font-bold">{{ money(tierStats[i].gift) }}</td>
              <td class="text-right mono">{{ tierStats[i].eligible ? money(tierStats[i].gift / tierStats[i].eligible) : '-' }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td colspan="3"></td>
              <td class="text-right mono">{{ formatNumberWithCommas(tierStats.reduce((s, t) => s + t.all, 0)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(tierStats.reduce((s, t) => s + t.wrongSource, 0)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(tierStats.reduce((s, t) => s + t.withdrew, 0)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(rawCount) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(tierStats.reduce((s, t) => s + t.capped, 0)) }}</td>
              <td class="text-right mono">{{ money(rawGift) }}</td>
              <td class="text-right mono">{{ rawCount ? money(rawGift / rawCount) : '-' }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="fc-note">
        新会员（首存在本地充值记录里）的第 1 / 2 / 3 笔成功充值，注册来源是勾选的才进养客；二存 / 三存之前有成功提现的不进。
        赠送 = 存款 × 比例，不超过最高赠送；预计赠送 = 赠送 × 进入率。实际开启的养客是后台「手动开启」的预设金额，按会员账号对上注册来源。
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header"><span>💡 建议最高赠送（按 {{ period[0] }} ~ {{ period[1] }} 的数据，首存 / 二存 / 三存一起按同一倍数调）</span></div>
      <div class="fc-bar">
        <span class="fc-label">目标赠送</span>
        <input v-model.lazy.number="sugTarget" type="number" min="0" class="fc-input fc-wide" :placeholder="`本期预算 ${money(periodBudget)}`" />
        <span class="fc-hint">空 = 用本期预算（已按进入率折算）</span>
      </div>
      <template v-if="suggestion">
        <div class="fc-bar">
          <span>
            最高赠送建议改成
            <b v-for="(t, i) in suggestion.tiers" :key="i" class="mono highlight-blue">{{ PATRON_TIER_LABELS[i] }} {{ formatNumberWithCommas(t.max) }}　</b>
            预计赠送 <b class="mono">{{ money(suggestion.payout) }}</b>（现在 {{ money(payout) }}），占本期预算 {{ pctText(periodBudget > 0 ? suggestion.payout / periodBudget : null) }}
          </span>
          <button class="btn-mini btn-primary fc-right" @click="applySuggestion">套用建议</button>
        </div>
        <div v-if="suggestion.note" class="fc-warn">{{ suggestion.note }}</div>
      </template>
      <div v-else class="fc-note">
        {{ !data || rawCount === 0 ? '这段时间没有符合养客条件的存款' : rate <= 0 ? '进入率是 0' : '先填目标赠送（或填上面的平均日总充值得到预算）' }}
      </div>
    </div>

    <div v-if="perDate.length > 1" class="panel-card">
      <div class="panel-header"><span>📆 每天进养客（未折算）</span></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">首存</th>
              <th class="text-right">二存</th>
              <th class="text-right">三存</th>
              <th class="text-right">赠送</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[d, v] in perDate" :key="d">
              <td class="mono">{{ d }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.n[0]) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.n[1]) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(v.n[2]) }}</td>
              <td class="text-right mono">{{ money(v.gift) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="data" class="panel-card">
      <div class="panel-header">
        <span>👤 存款明细（{{ formatNumberWithCommas(listRows.length) }} 笔）</span>
        <div class="header-tools">
          <input v-model.lazy="keyword" class="fc-input" placeholder="搜会员ID / 账号，回车搜" />
          <label class="fc-hint"><input v-model="onlyEligible" type="checkbox" /> 只看符合的</label>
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
              <th>来源</th>
              <th>第几存</th>
              <th class="text-right">存款</th>
              <th class="text-right">赠送</th>
              <th>不进的原因</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="9" class="empty-cell">{{ loading ? '查询中...' : '没有存款' }}</td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="9"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="`${r.userId}-${r.nth}`" :style="{ height: `${ROW_H}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.date }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td>{{ sourceLabel(r.source) }}</td>
                <td>{{ PATRON_TIER_LABELS[r.nth - 1] }}</td>
                <td class="text-right mono">{{ money(r.amount) }}</td>
                <td class="text-right mono font-bold">{{ r.eligible ? money(r.gift) : '-' }}</td>
                <td class="text-muted">{{ r.reason }}</td>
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
