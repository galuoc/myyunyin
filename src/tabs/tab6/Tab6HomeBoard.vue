<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Tab5SyncSource, Tab5WarehouseState } from '../../types/browser'
import { formatNumberWithCommas, getUtc7DateByOffset } from '../tab3/utils/formatters'
import GiftLineChart from './giftCharts/GiftLineChart.vue'

/**
 * 窗口 6 首页看板（放在「原始数据纵览」上面）：
 * - 快捷入口：常用菜单 / 子菜单一键跳转，Alt+数字 切换左边菜单
 * - 需要注意：同步异常、昨天充提差为负、充值 / 首充 / 注册比近 7 日明显下滑、优惠占比偏高、成功率下降等
 * - 关键数据：今天（截至现在）、昨天、昨天比前天、昨天比近 7 日日均、上周同日
 * - 近 14 天趋势
 * 数据按天来自 daily（和 Tab5「每日趋势」同一个查询），远程数据端旧版本不支持时只显示快捷入口和同步状态
 */

export interface HomeShortcut {
  menu: string
  sub?: string
  icon: string
  label: string
  desc: string
  key?: string
}

const props = defineProps<{
  siteId: string
  siteState: Tab5WarehouseState
  shortcuts: HomeShortcut[]
}>()
const emit = defineEmits<{ (e: 'go', menu: string, sub?: string): void }>()

interface DayRow {
  date: string
  newUsers: number
  firstDepositUsers: number
  rechargeUsers: number
  rechargeAmount: number
  rechargeSuccessRate: number
  rechargeOrders: number
  withdrawUsers: number
  withdrawAmount: number
  withdrawSuccessRate: number
  withdrawOrders: number
  netDiff: number
  rewardAmount: number
  rewardRatio: number
}

const DAYS = 15
const days = ref<DayRow[]>([])
const loading = ref(false)
const loadError = ref('')

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({
      menu: 'daily',
      startDate: getUtc7DateByOffset(-(DAYS - 1)),
      endDate: getUtc7DateByOffset(0),
    })
    if (!res?.ok) throw new Error(res?.error || '查询失败')
    if (!Array.isArray(res.data)) throw new Error('数据格式不对')
    days.value = res.data
  } catch (err: any) {
    const msg = err?.message || String(err)
    loadError.value = /不允许查询/.test(msg) ? '数据端程序是旧版本，不支持首页数据，请对方更新程序并重启' : msg
    days.value = []
  } finally {
    loading.value = false
  }
}
void load()
defineExpose({ load })

// ===== 按天取数 =====
const byDate = computed(() => new Map(days.value.map((d) => [d.date, d])))
const EMPTY: DayRow = {
  date: '',
  newUsers: 0,
  firstDepositUsers: 0,
  rechargeUsers: 0,
  rechargeAmount: 0,
  rechargeSuccessRate: 0,
  rechargeOrders: 0,
  withdrawUsers: 0,
  withdrawAmount: 0,
  withdrawSuccessRate: 0,
  withdrawOrders: 0,
  netDiff: 0,
  rewardAmount: 0,
  rewardRatio: 0,
}
const dayAt = (offset: number): DayRow => {
  const d = getUtc7DateByOffset(offset)
  return byDate.value.get(d) ?? { ...EMPTY, date: d }
}
const today = computed(() => dayAt(0))
const yesterday = computed(() => dayAt(-1))
const dayBefore = computed(() => dayAt(-2))
const lastWeek = computed(() => dayAt(-8))
/** 前 7 天（-8 ~ -2，不含昨天）日均，昨天和它比 */
const avg7 = computed(() => {
  const list = [-8, -7, -6, -5, -4, -3, -2].map(dayAt)
  const out: Record<string, number> = {}
  for (const k of Object.keys(EMPTY) as (keyof DayRow)[]) {
    if (k === 'date') continue
    out[k] = list.reduce((s, d) => s + Number(d[k] || 0), 0) / list.length
  }
  // 比例按合计重新算，不是比例的平均
  const rc = list.reduce((s, d) => s + d.rechargeAmount, 0)
  out.rewardRatio = rc > 0 ? list.reduce((s, d) => s + d.rewardAmount, 0) / rc : 0
  const ro = list.reduce((s, d) => s + d.rechargeOrders, 0)
  out.rechargeSuccessRate = ro > 0 ? list.reduce((s, d) => s + d.rechargeSuccessRate * d.rechargeOrders, 0) / ro : 0
  const wo = list.reduce((s, d) => s + d.withdrawOrders, 0)
  out.withdrawSuccessRate = wo > 0 ? list.reduce((s, d) => s + d.withdrawSuccessRate * d.withdrawOrders, 0) / wo : 0
  return out as unknown as DayRow
})
const hasData = computed(() => days.value.length > 0)

// ===== 关键数据表 =====
type Kind = 'count' | 'money' | 'pct'
interface Metric {
  key: string
  label: string
  kind: Kind
  /** 涨了是好事（提现、优惠涨了算坏事） */
  upGood: boolean
  get: (d: DayRow) => number
}
const firstRate = (d: DayRow) => (d.newUsers > 0 ? d.firstDepositUsers / d.newUsers : 0)
const METRICS: Metric[] = [
  { key: 'newUsers', label: '新注册', kind: 'count', upGood: true, get: (d) => d.newUsers },
  { key: 'firstDepositUsers', label: '首充人数', kind: 'count', upGood: true, get: (d) => d.firstDepositUsers },
  { key: 'firstRate', label: '注册首充率', kind: 'pct', upGood: true, get: firstRate },
  { key: 'rechargeUsers', label: '充值人数', kind: 'count', upGood: true, get: (d) => d.rechargeUsers },
  { key: 'rechargeAmount', label: '充值金额', kind: 'money', upGood: true, get: (d) => d.rechargeAmount },
  { key: 'withdrawUsers', label: '提现人数', kind: 'count', upGood: false, get: (d) => d.withdrawUsers },
  { key: 'withdrawAmount', label: '提现金额', kind: 'money', upGood: false, get: (d) => d.withdrawAmount },
  { key: 'netDiff', label: '充提差', kind: 'money', upGood: true, get: (d) => d.netDiff },
  { key: 'rewardAmount', label: '优惠金额', kind: 'money', upGood: false, get: (d) => d.rewardAmount },
  { key: 'rewardRatio', label: '优惠占充值', kind: 'pct', upGood: false, get: (d) => d.rewardRatio },
  { key: 'rechargeSuccessRate', label: '充值成功率', kind: 'pct', upGood: true, get: (d) => d.rechargeSuccessRate },
  { key: 'withdrawSuccessRate', label: '提现成功率', kind: 'pct', upGood: true, get: (d) => d.withdrawSuccessRate },
]
const fmt = (v: number, kind: Kind) =>
  kind === 'pct' ? `${(v * 100).toFixed(1)}%` : formatNumberWithCommas(Math.round(v))
/** 变化：比例类显示差几个百分点，其他显示涨跌幅；返回文字和好坏 */
function change(m: Metric, cur: number, base: number): { text: string; tone: 'good' | 'bad' | 'flat' } {
  if (m.kind === 'pct') {
    const pp = (cur - base) * 100
    if (Math.abs(pp) < 0.05) return { text: '持平', tone: 'flat' }
    return { text: `${pp > 0 ? '↑' : '↓'} ${Math.abs(pp).toFixed(1)} 个百分点`, tone: pp > 0 === m.upGood ? 'good' : 'bad' }
  }
  if (base === 0) return { text: cur === 0 ? '持平' : '-', tone: 'flat' }
  const r = (cur - base) / Math.abs(base)
  if (Math.abs(r) < 0.005) return { text: '持平', tone: 'flat' }
  return { text: `${r > 0 ? '↑' : '↓'} ${Math.abs(r * 100).toFixed(1)}%`, tone: r > 0 === m.upGood ? 'good' : 'bad' }
}
const metricRows = computed(() =>
  METRICS.map((m) => {
    const y = m.get(yesterday.value)
    return {
      m,
      today: m.get(today.value),
      yesterday: y,
      vsBefore: change(m, y, m.get(dayBefore.value)),
      vsAvg: change(m, y, m.key === 'firstRate' ? (avg7.value.newUsers > 0 ? avg7.value.firstDepositUsers / avg7.value.newUsers : 0) : m.get(avg7.value)),
      lastWeek: m.get(lastWeek.value),
      vsLastWeek: change(m, y, m.get(lastWeek.value)),
    }
  })
)

// ===== 需要注意 =====
type Level = 'critical' | 'warning' | 'info' | 'good'
interface Alert {
  level: Level
  text: string
  go?: { menu: string; sub?: string; label: string }
}
const LEVEL_ICON: Record<Level, string> = { critical: '⛔', warning: '⚠️', info: 'ℹ️', good: '✅' }
const LEVEL_LABEL: Record<Level, string> = { critical: '严重', warning: '注意', info: '提示', good: '正常' }
const SOURCE_LABEL: Record<Tab5SyncSource, string> = {
  users: '会员列表',
  recharges: '充值',
  withdraws: '提现',
  rewards: '优惠明细',
  patrons: '养客记录',
}
/** 多久没同步算异常（分钟） */
const STALE_MIN = 60
const pctText = (r: number) => `${Math.abs(r * 100).toFixed(0)}%`
const alerts = computed<Alert[]>(() => {
  const out: Alert[] = []
  const now = Date.now()
  // 同步状态
  const states = props.siteState.syncStates || ({} as Record<Tab5SyncSource, any>)
  for (const src of ['recharges', 'withdraws', 'rewards', 'users'] as Tab5SyncSource[]) {
    const st = states[src]
    if (!st) continue
    if (st.lastError) out.push({ level: 'warning', text: `${SOURCE_LABEL[src]}同步出错：${String(st.lastError).slice(0, 80)}` })
    else if (st.lastSyncAt > 0 && now - st.lastSyncAt > STALE_MIN * 60_000) {
      const min = Math.round((now - st.lastSyncAt) / 60_000)
      out.push({ level: 'warning', text: `${SOURCE_LABEL[src]}已经 ${min >= 120 ? `${Math.round(min / 60)} 小时` : `${min} 分钟`}没有同步，下面的数据可能不是最新的` })
    }
  }
  if (!props.siteState.isAutoSyncEnabled) out.push({ level: 'info', text: '数据端没开自动同步，数据不会自己更新' })
  if (!hasData.value) return out

  const y = yesterday.value
  const a = avg7.value
  const t = today.value
  if (y.netDiff < 0) out.push({ level: 'critical', text: `昨天充提差为负：${formatNumberWithCommas(Math.round(y.netDiff))}（提现比充值多）`, go: { menu: 'ops', sub: 'abuse', label: '看疑似刷子' } })
  if (t.withdrawAmount > t.rechargeAmount && t.rechargeAmount > 0)
    out.push({ level: 'warning', text: `今天到现在提现 ${formatNumberWithCommas(Math.round(t.withdrawAmount))} 已经超过充值 ${formatNumberWithCommas(Math.round(t.rechargeAmount))}`, go: { menu: 'orders', label: '查提现明细' } })
  const drop = (cur: number, base: number) => (base > 0 ? (cur - base) / base : 0)
  const r = drop(y.rechargeAmount, a.rechargeAmount)
  if (r <= -0.2) out.push({ level: 'warning', text: `昨天充值金额比前 7 天日均少 ${pctText(r)}`, go: { menu: 'ops', sub: 'rechargeTier', label: '看充值分层' } })
  else if (r >= 0.3) out.push({ level: 'info', text: `昨天充值金额比前 7 天日均多 ${pctText(r)}` })
  const fd = drop(y.firstDepositUsers, a.firstDepositUsers)
  if (fd <= -0.3) out.push({ level: 'warning', text: `昨天首充人数 ${y.firstDepositUsers}，比前 7 天日均少 ${pctText(fd)}`, go: { menu: 'channels', label: '看渠道' } })
  const nu = drop(y.newUsers, a.newUsers)
  if (nu <= -0.3) out.push({ level: 'warning', text: `昨天新注册 ${y.newUsers}，比前 7 天日均少 ${pctText(nu)}`, go: { menu: 'channels', label: '看渠道' } })
  const wd = drop(y.withdrawAmount, a.withdrawAmount)
  if (wd >= 0.5) out.push({ level: 'warning', text: `昨天提现金额比前 7 天日均多 ${pctText(wd)}`, go: { menu: 'ops', sub: 'abuse', label: '看疑似刷子' } })
  if (y.rewardRatio > 0.05 && y.rewardRatio > a.rewardRatio * 1.5)
    out.push({ level: 'warning', text: `昨天优惠占充值 ${(y.rewardRatio * 100).toFixed(1)}%，前 7 天平均 ${(a.rewardRatio * 100).toFixed(1)}%`, go: { menu: 'rewards', label: '看优惠结构' } })
  if (y.rechargeOrders > 20 && y.rechargeSuccessRate < a.rechargeSuccessRate - 0.1)
    out.push({ level: 'warning', text: `昨天充值成功率 ${(y.rechargeSuccessRate * 100).toFixed(1)}%，比前 7 天低 ${((a.rechargeSuccessRate - y.rechargeSuccessRate) * 100).toFixed(1)} 个百分点，看看是不是三方通道出问题`, go: { menu: 'channels', label: '看通道' } })
  if (y.withdrawOrders > 20 && y.withdrawSuccessRate < a.withdrawSuccessRate - 0.1)
    out.push({ level: 'warning', text: `昨天提现成功率 ${(y.withdrawSuccessRate * 100).toFixed(1)}%，比前 7 天低 ${((a.withdrawSuccessRate - y.withdrawSuccessRate) * 100).toFixed(1)} 个百分点` })
  const order: Record<Level, number> = { critical: 0, warning: 1, info: 2, good: 3 }
  out.sort((x, z) => order[x.level] - order[z.level])
  if (!out.some((x) => x.level === 'critical' || x.level === 'warning')) out.push({ level: 'good', text: '昨天各项指标都在正常范围，同步也正常' })
  return out
})

// ===== 近 14 天趋势（不含今天，今天还没过完） =====
const trendDays = computed(() => [...days.value].filter((d) => d.date < getUtc7DateByOffset(0)).sort((a, b) => (a.date < b.date ? -1 : 1)))
const trendCats = computed(() => trendDays.value.map((d) => `${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8, 10))}`))
const moneySeries = computed(() => [
  { name: '充值', values: trendDays.value.map((d) => d.rechargeAmount) },
  { name: '提现', values: trendDays.value.map((d) => d.withdrawAmount) },
  { name: '优惠', values: trendDays.value.map((d) => d.rewardAmount) },
])
const userSeries = computed(() => [
  { name: '充值人数', values: trendDays.value.map((d) => d.rechargeUsers) },
  { name: '新注册', values: trendDays.value.map((d) => d.newUsers) },
  { name: '首充人数', values: trendDays.value.map((d) => d.firstDepositUsers) },
])
const fmtMoney = (v: number) => formatNumberWithCommas(Math.round(v))
const fmtCount = (v: number) => `${formatNumberWithCommas(Math.round(v))} 人`
</script>

<template>
  <div class="home-board">
    <div class="panel-card">
      <div class="panel-header">
        <span>🚀 快捷入口</span>
        <span class="home-hint">左边菜单也可以按 Alt + 数字 切换</span>
      </div>
      <div class="home-shortcuts">
        <button v-for="s in shortcuts" :key="`${s.menu}-${s.sub || ''}`" class="home-shortcut" @click="emit('go', s.menu, s.sub)">
          <span class="home-sc-icon">{{ s.icon }}</span>
          <span class="home-sc-text">
            <b>{{ s.label }}</b>
            <em>{{ s.desc }}</em>
          </span>
          <kbd v-if="s.key" class="home-kbd">{{ s.key }}</kbd>
        </button>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>🔔 需要注意</span>
        <button class="btn-mini" :disabled="loading" @click="load">{{ loading ? '刷新中...' : '刷新' }}</button>
      </div>
      <div v-if="loadError" class="home-note text-red">⚠️ {{ loadError }}</div>
      <ul class="home-alerts">
        <li v-for="(al, i) in alerts" :key="i" class="home-alert" :class="`lv-${al.level}`">
          <span class="home-alert-tag">{{ LEVEL_ICON[al.level] }} {{ LEVEL_LABEL[al.level] }}</span>
          <span class="home-alert-text">{{ al.text }}</span>
          <button v-if="al.go" class="btn-mini" @click="emit('go', al.go.menu, al.go.sub)">{{ al.go.label }} →</button>
        </li>
      </ul>
      <div class="home-note text-muted">
        对比口径：昨天和前 7 天（不含昨天）的日均比；充值少 20%、首充 / 注册少 30%、提现多 50%、优惠占比是平时 1.5 倍以上、成功率低 10 个百分点以上会提醒。
      </div>
    </div>

    <div v-if="hasData" class="panel-card">
      <div class="panel-header">
        <span>📌 关键数据</span>
        <span class="home-hint">今天还没过完，只到现在；箭头颜色：绿 = 变好，红 = 变差</span>
      </div>
      <div class="table-wrap">
        <table class="data-table home-table">
          <thead>
            <tr>
              <th>指标</th>
              <th class="text-right">今天（到现在）</th>
              <th class="text-right">昨天 {{ yesterday.date.slice(5) }}</th>
              <th class="text-right">比前天</th>
              <th class="text-right">比前 7 天日均</th>
              <th class="text-right">上周同日 {{ lastWeek.date.slice(5) }}</th>
              <th class="text-right">比上周同日</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in metricRows" :key="row.m.key">
              <td>{{ row.m.label }}</td>
              <td class="text-right mono">{{ fmt(row.today, row.m.kind) }}</td>
              <td class="text-right mono font-bold" :class="{ 'text-red': row.m.key === 'netDiff' && row.yesterday < 0 }">{{ fmt(row.yesterday, row.m.kind) }}</td>
              <td class="text-right mono" :class="`tone-${row.vsBefore.tone}`">{{ row.vsBefore.text }}</td>
              <td class="text-right mono" :class="`tone-${row.vsAvg.tone}`">{{ row.vsAvg.text }}</td>
              <td class="text-right mono">{{ fmt(row.lastWeek, row.m.kind) }}</td>
              <td class="text-right mono" :class="`tone-${row.vsLastWeek.tone}`">{{ row.vsLastWeek.text }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="trendDays.length > 1" class="home-grid">
      <div class="panel-card home-chart">
        <div class="home-chart-title">近 {{ trendDays.length }} 天充值 / 提现 / 优惠金额</div>
        <GiftLineChart :categories="trendCats" :series="moneySeries" :format="fmtMoney" :height="240" />
      </div>
      <div class="panel-card home-chart">
        <div class="home-chart-title">近 {{ trendDays.length }} 天充值人数 / 新注册 / 首充</div>
        <GiftLineChart :categories="trendCats" :series="userSeries" :format="fmtCount" :height="240" />
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.home-board {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-bottom: 14px;
}

.home-hint {
  font-size: 12px;
  font-weight: 400;
  color: #64748b;
}

.home-note {
  padding: 6px 16px 10px;
  font-size: 12px;
}

.home-shortcuts {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 10px;
  padding: 12px 16px;
}

.home-shortcut {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #ffffff;
  color: #0f172a;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}

.home-shortcut:hover {
  border-color: #93c5fd;
  background: #eff6ff;
}

.home-sc-icon {
  font-size: 20px;
}

.home-sc-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.home-sc-text b {
  font-size: 13px;
}

.home-sc-text em {
  font-style: normal;
  font-size: 11.5px;
  color: #64748b;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.home-kbd {
  padding: 1px 6px;
  border: 1px solid #cbd5e1;
  border-bottom-width: 2px;
  border-radius: 4px;
  background: #f8fafc;
  color: #475569;
  font-size: 11px;
  font-family: ui-monospace, monospace;
  white-space: nowrap;
}

.home-alerts {
  list-style: none;
  margin: 0;
  padding: 10px 16px 4px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.home-alert {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
  font-size: 12.5px;
  color: #0f172a;
}

.home-alert-tag {
  flex-shrink: 0;
  font-weight: 700;
  font-size: 12px;
}

.home-alert-text {
  flex: 1;
}

.lv-critical {
  border-color: #fecaca;
  background: #fef2f2;
}
.lv-critical .home-alert-tag {
  color: #b91c1c;
}
.lv-warning {
  border-color: #fde68a;
  background: #fffbeb;
}
.lv-warning .home-alert-tag {
  color: #b45309;
}
.lv-info .home-alert-tag {
  color: #1d4ed8;
}
.lv-good {
  border-color: #bbf7d0;
  background: #f0fdf4;
}
.lv-good .home-alert-tag {
  color: #047857;
}

.home-table td,
.home-table th {
  white-space: nowrap;
}

.tone-good {
  color: #047857;
}
.tone-bad {
  color: #b91c1c;
}
.tone-flat {
  color: #94a3b8;
}

.home-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
  gap: 14px;
}

.home-chart {
  padding: 12px 16px 8px;
  min-width: 0;
}

.home-chart-title {
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
  margin-bottom: 4px;
}
</style>
