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
 * VIP 升级测算：拿一段时间每个会员的打码量，从这段时间开始时的等级往上升（每一级要再打够「晋级需再打码」），
 * 每升一级发这一级的晋级奖金，看总派发和预算。
 * 开始时的等级 = 会员表现在的等级 − 这段时间开始后领到的升级奖励条数；开始时离下一级打了多少本地不知道，
 * 用「起始进度」假设（可以按同期实际发的升级奖励校准）
 */

const props = defineProps<{ siteId: string }>()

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
  vipUpgrade?: { upgradesSince: Record<string, number>; actual: { records: number; users: number; amount: number } }
  syncedDays: number
  missingDays: string[]
  syncing: boolean
  syncText: string
  maxDays: number
  daily: { date: string; recharge: number }[]
}

// ===== 测算周期 =====
const unit = ref<'week' | 'month'>('week')
const unitLabel = computed(() => (unit.value === 'week' ? '周' : '月'))
const periodOf = (d: string): [string, string] => (unit.value === 'week' ? weekOf(d) : monthOf(d))
const lastPeriod = (): [string, string] => (unit.value === 'week' ? weekOf(addDays(todayUtc7(), -7)) : monthOf(addDays(monthOf(todayUtc7())[0], -1)))
const period = ref<[string, string]>(lastPeriod())
function setUnit(u: 'week' | 'month') {
  unit.value = u
  period.value = lastPeriod()
}
function shiftPeriod(dir: -1 | 1) {
  period.value = periodOf(dir < 0 ? addDays(period.value[0], -1) : addDays(period.value[1], 1))
}
const periodDays = computed(() => daysBetween(period.value[0], period.value[1]))
const isCurrentPeriod = computed(() => period.value[1] >= todayUtc7())

const data = ref<UpgradeData | null>(null)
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
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { sync, vipUpgrade: true } })
    if (startDate !== period.value[0]) return
    if (!res?.ok) {
      throw new Error(
        /不允许查询这个页面/.test(String(res?.error)) ? '查数据的程序还是旧版本，不支持活动预测。本机请完全退出程序再打开；连远程的请对方更新程序并重启' : res?.error || '查询失败'
      )
    }
    if (!res.data || !Array.isArray(res.data.users) || !res.data.vipUpgrade) throw new Error('查数据的程序还是旧版本，不支持 VIP 升级测算，请先更新')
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
/** progress：开始时离下一级已打的比例（0~1）；k：奖金倍数 */
function simulate(list: VipUpgradeLevel[], progress: number, k = 1) {
  const perLevel = list.map(() => ({ count: 0, bonus: 0 }))
  const rows: SimRow[] = []
  let payout = 0
  let upgrades = 0
  const cumulative = act.value.needMode === 'cumulative'
  for (const u of users.value) {
    const from = startLevelOf(u)
    let lv = from
    let bonus = 0
    const bet = betOf(u)
    if (cumulative) {
      // 表里是累计打码：开始时已打 = 这一级的累计 + 到下一级差额 × 进度
      const cur = list[lv]?.need ?? 0
      const next = list[lv + 1]?.need ?? cur
      const total = cur + (next - cur) * progress + bet
      while (list[lv + 1] && total >= list[lv + 1].need && list[lv + 1].need > 0) {
        lv++
        const b = list[lv].bonus * k
        bonus += b
        perLevel[lv].count++
        perLevel[lv].bonus += b
      }
    } else {
      let left = bet
      let need = (list[lv + 1]?.need ?? 0) * (1 - progress)
      while (list[lv + 1] && list[lv + 1].need > 0 && left >= need) {
        left -= need
        lv++
        const b = list[lv].bonus * k
        bonus += b
        perLevel[lv].count++
        perLevel[lv].bonus += b
        need = list[lv + 1]?.need ?? 0
      }
    }
    if (lv > from) {
      rows.push({ userId: u.userId, account: u.account, bet, from, to: lv, bonus })
      payout += bonus
      upgrades += lv - from
    }
  }
  return { perLevel, rows, payout, upgrades }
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
    act.value.lastResult = {
      startDate: period.value[0],
      endDate: period.value[1],
      days: periodDays.value,
      payout: Number(sim.value.payout.toFixed(2)),
      users: sim.value.rows.length,
      recharge: periodRecharge.value,
      computedAt: Date.now(),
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

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
</script>

<template>
  <div class="fc-wrap">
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
          <button :class="{ active: unit === 'week' }" @click="setUnit('week')">按周</button>
          <button :class="{ active: unit === 'month' }" @click="setUnit('month')">按月</button>
        </div>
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
        <span class="fc-label">晋级打码</span>
        <div class="fc-seg">
          <button :class="{ active: act.needMode === 'incremental' }" title="每一级要从上一级起再打这么多码" @click="act.needMode = 'incremental'">每级再打码</button>
          <button :class="{ active: act.needMode === 'cumulative' }" title="表里的数是从 0 开始累计的打码" @click="act.needMode = 'cumulative'">累计打码</button>
        </div>
        <span class="fc-label">起始进度</span>
        <input v-model.lazy.number="act.startProgress" type="number" min="0" max="99.99" step="1" class="fc-input fc-num" />
        <span class="fc-hint">%</span>
        <button class="btn-mini" :disabled="!data" @click="calibrate">按同期实际校准</button>
        <span class="fc-hint">{{ calibrateNote || '周期开始时离下一级已经打了多少，本地不知道；0 = 都从头打' }}</span>
        <span class="fc-label fc-right">占活动彩金</span>
        <input v-model.lazy.number="act.sharePct" type="number" min="0" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">% → 本期 {{ periodDays }} 天预算 <b class="mono highlight-blue">{{ money(periodBudget) }}</b></span>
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
          <span>测算晋级奖金</span><b class="mono">{{ money(sim.payout) }}</b>
          <small>{{ formatNumberWithCommas(sim.rows.length) }} 人升级 {{ formatNumberWithCommas(sim.upgrades) }} 次</small>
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
        开始时的等级 = 会员表现在的等级 − 这段时间开始后领到的 VIP 升级奖励条数；这段时间的打码从开始等级往上一级一级升，每升一级发那一级的晋级奖金（一次打码多可以连升几级）。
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
