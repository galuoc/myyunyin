<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import Tab6VipSalaryTool from './Tab6VipSalaryTool.vue'
import Tab6CheckinTool from './Tab6CheckinTool.vue'
import { exportForecastExcel } from './forecastExport'
import Tab6PatronTool from './Tab6PatronTool.vue'
import Tab6VipUpgradeTool from './Tab6VipUpgradeTool.vue'
import Tab6VipOverview from './Tab6VipOverview.vue'
import Tab6DailyBetTool from './Tab6DailyBetTool.vue'
import Tab6NewbieTool from './Tab6NewbieTool.vue'
import Tab6SkyBoxTool from './Tab6SkyBoxTool.vue'
import Tab6RedPacketTool from './Tab6RedPacketTool.vue'
import Tab6AgentTool from './Tab6AgentTool.vue'
import Tab6RebateTool from './Tab6RebateTool.vue'
import {
  ACTIVITY_DEFS,
  PERIOD_DAYS,
  WEEKDAY_LABELS,
  activityDailyBudgetFor,
  addDays,
  dailyBonusBudget,
  rechargeBonusAvgPct,
  rechargeBonusDaily,
  todayUtc7,
  useForecastConfig,
  type ActivityId,
} from './forecastStore'

/**
 * 活动预测：上面填平均日总充值和活动彩金占比（总预算），下面每个活动一个工具页（先做 VIP 周 / 月俸禄），
 * 最后「预测统计」汇总所有活动的预算和测算派发；配置只存这台电脑
 */

const props = defineProps<{ siteId: string }>()
const cfg = useForecastConfig(props.siteId)

type SubTab = ActivityId | 'summary' | 'vip'
const tabKey = `tab6ForecastTab_${props.siteId}`
const loadTab = (): SubTab => {
  try {
    const t = localStorage.getItem(tabKey)
    if (t === 'summary' || t === 'vip' || ACTIVITY_DEFS.some((d) => d.id === t)) return t as SubTab
  } catch {}
  return ACTIVITY_DEFS[0].id
}
const tab = ref<SubTab>(loadTab())
function switchTab(t: SubTab) {
  tab.value = t
  try {
    localStorage.setItem(tabKey, t)
  } catch {}
}
/** 打开过的工具页保留（v-show），切回来不重新查 */
const opened = ref(new Set<SubTab>([tab.value]))
const isOpened = (t: SubTab) => opened.value.has(t) || tab.value === t
/**
 * 看过 VIP 总览 / 预测统计：每个活动在后台按固定周期（周俸禄上周、月俸禄上月、其他昨天）另算一份（不显示界面），
 * 结果存 stdResult，总览、汇总和导出都用它
 */
const stdOn = ref(tab.value === 'summary' || tab.value === 'vip')
watch(tab, (t) => {
  if (t === 'summary' || t === 'vip') stdOn.value = true
})
const markOpened = (t: SubTab) => {
  opened.value.add(t)
  switchTab(t)
}

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)

// ===== 用最近 N 天日运营报表的平均日充值填 =====
const avgDays = ref(30)
const avgLoading = ref(false)
const avgNote = ref('')
async function fillAvgRecharge() {
  avgLoading.value = true
  avgNote.value = ''
  try {
    const endDate = addDays(todayUtc7(), -1)
    const startDate = addDays(endDate, -(avgDays.value - 1))
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { rechargeOnly: true } })
    if (!res?.ok || !Array.isArray(res.data?.daily)) throw new Error(res?.error || '查数据的程序还是旧版本，不支持活动预测')
    const list: { recharge: number }[] = res.data.daily.filter((d: any) => Number(d.recharge) > 0)
    if (list.length === 0) throw new Error('这段时间没有日运营报表数据，先在窗口 5 同步日运营报表')
    cfg.value.avgDailyRecharge = Math.round(list.reduce((s, d) => s + Number(d.recharge), 0) / list.length)
    avgNote.value = `已按 ${startDate} ~ ${endDate} 中 ${list.length} 天日运营报表的总充值算平均`
  } catch (err: any) {
    avgNote.value = `⚠️ ${err?.message || err}`
  } finally {
    avgLoading.value = false
  }
}

// ===== 预测统计 =====
const bonusDaily = computed(() => dailyBonusBudget(cfg.value))
const totalShare = computed(
  () =>
    ACTIVITY_DEFS.reduce((s, d) => s + (Number(cfg.value.activities[d.id].sharePct) || 0), 0) +
    (Number(cfg.value.rechargeBonus.sharePct) || 0) +
    (Number(cfg.value.shareWheel.sharePct) || 0)
)
const summaryRows = computed(() =>
  ACTIVITY_DEFS.map((d) => {
    const a = cfg.value.activities[d.id]
    const r = a.stdResult
    // 周 / 月俸禄按上周 / 上月的平均日充值，其他按上面填的
    const daily = activityDailyBudgetFor(cfg.value, d.id, r)
    const resultDaily = r && r.days > 0 ? r.payout / r.days : null
    return {
      ...d,
      sharePct: Number(a.sharePct) || 0,
      daily,
      periodBudget: daily * PERIOD_DAYS[d.period],
      result: r,
      resultDaily,
      /** 测算出来的日均派发占日预算 */
      use: resultDaily !== null && daily > 0 ? resultDaily / daily : null,
      rechargeRatio: r && r.recharge > 0 ? r.payout / r.recharge : null,
    }
  })
)
// 笔笔充：没有工具页，按平均日总充值 × 平均赠送比例直接算
const rbBudget = computed(() => (bonusDaily.value * (Number(cfg.value.rechargeBonus.sharePct) || 0)) / 100)
const rbDaily = computed(() => rechargeBonusDaily(cfg.value))
const rbAvgPct = computed(() => rechargeBonusAvgPct(cfg.value.rechargeBonus))
/** 近 28 天（4 个完整星期）日运营报表的实际充值赠送，对照用 */
// 分享转盘：本地算不出谁能领，按 每天领取次数 × 领取金额
const swBudget = computed(() => (bonusDaily.value * (Number(cfg.value.shareWheel.sharePct) || 0)) / 100)
const swDaily = computed(() => (Number(cfg.value.shareWheel.claimsPerDay) || 0) * (Number(cfg.value.shareWheel.amount) || 0))
/** 近 28 天每天实际领取（优惠明细 6-17） */
const swActual = ref<{ date: string; count: number; amount: number }[]>([])
const rbActual = ref<{ days: number; gift: number; recharge: number; mdGift: number; mdRecharge: number; mdDays: number } | null>(null)
async function loadRbActual() {
  const endDate = addDays(todayUtc7(), -1)
  const startDate = addDays(endDate, -27)
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { rechargeOnly: true } })
    swActual.value = Array.isArray(res?.data?.shareWheel) ? res.data.shareWheel : []
    const list: { date: string; recharge: number; rechargeGift?: number }[] = (res?.data?.daily ?? []).filter((d: any) => Number(d.recharge) > 0)
    if (!list.length || list[0].rechargeGift === undefined) return
    const a = { days: list.length, gift: 0, recharge: 0, mdGift: 0, mdRecharge: 0, mdDays: 0 }
    for (const d of list) {
      a.gift += Number(d.rechargeGift) || 0
      a.recharge += Number(d.recharge) || 0
      if (new Date(`${d.date}T00:00:00Z`).getUTCDay() === cfg.value.rechargeBonus.memberWeekday) {
        a.mdGift += Number(d.rechargeGift) || 0
        a.mdRecharge += Number(d.recharge) || 0
        a.mdDays++
      }
    }
    rbActual.value = a
  } catch {}
}
watch(
  [() => tab.value === 'summary', () => cfg.value.rechargeBonus.memberWeekday],
  ([on]) => {
    if (on) void loadRbActual()
  },
  { immediate: true }
)
const sumDailyBudget = computed(() => summaryRows.value.reduce((s, r) => s + r.daily, 0) + rbBudget.value + swBudget.value)
const sumResultDaily = computed(() => summaryRows.value.reduce((s, r) => s + (r.resultDaily ?? 0), 0) + rbDaily.value + swDaily.value)
const fmtTime = (ts: number) => {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
</script>

<template>
  <div class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🔮 活动预测 · 总预算（只存在这台电脑，改了自动保存）</span>
      </div>
      <div class="fc-bar">
        <span class="fc-label">平均日总充值</span>
        <input v-model.lazy.number="cfg.avgDailyRecharge" type="number" min="0" class="fc-input fc-wide" placeholder="填金额" />
        <button class="btn-mini" :disabled="avgLoading" @click="fillAvgRecharge">{{ avgLoading ? '计算中...' : `用近 ${avgDays} 天日均` }}</button>
        <select v-model.number="avgDays" class="fc-input">
          <option :value="7">7 天</option>
          <option :value="14">14 天</option>
          <option :value="30">30 天</option>
          <option :value="60">60 天</option>
        </select>
        <span class="fc-label">× 活动彩金占比</span>
        <input v-model.lazy.number="cfg.bonusPct" type="number" min="0" max="100" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">%</span>
        <span class="fc-hint">
          = 每天活动彩金 <b class="mono highlight-blue">{{ money(bonusDaily) }}</b>（每周 {{ money(bonusDaily * 7) }}，每月 {{ money(bonusDaily * 30) }}）
        </span>
        <span v-if="avgNote" class="fc-hint" :class="{ 'fc-bad': avgNote.startsWith('⚠️') }">{{ avgNote }}</span>
      </div>
      <div class="fc-bar">
        <div class="fc-seg">
          <button v-for="d in ACTIVITY_DEFS" :key="d.id" :class="{ active: tab === d.id }" @click="markOpened(d.id)">
            {{ d.icon }} {{ d.label }} · {{ cfg.activities[d.id].sharePct }}%
          </button>
          <button :class="{ active: tab === 'vip' }" @click="switchTab('vip')">👑 VIP</button>
          <button :class="{ active: tab === 'summary' }" @click="switchTab('summary')">📊 预测统计</button>
        </div>
        <span class="fc-hint">各活动已分配 {{ Number(totalShare.toFixed(2)) }}% 活动彩金<template v-if="totalShare > 100">，<b class="fc-bad">超过 100%</b></template></span>
      </div>
    </div>

    <template v-for="d in ACTIVITY_DEFS" :key="d.id">
      <template v-if="isOpened(d.id)">
        <Tab6CheckinTool v-if="d.id === 'checkin'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6PatronTool v-else-if="d.id === 'patron'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6VipUpgradeTool v-else-if="d.id === 'vipUpgrade'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6DailyBetTool v-else-if="d.id === 'dailyBet' || d.id === 'dailyLoss' || d.id === 'dailyRecharge'" v-show="tab === d.id" :site-id="siteId" :activity-id="d.id" />
        <Tab6NewbieTool v-else-if="d.id === 'newbie'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6SkyBoxTool v-else-if="d.id === 'skyBox'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6RedPacketTool v-else-if="d.id === 'redPacket'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6AgentTool v-else-if="d.id === 'agent'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6RebateTool v-else-if="d.id === 'rebate'" v-show="tab === d.id" :site-id="siteId" />
        <Tab6VipSalaryTool v-else-if="d.id === 'vipWeekly' || d.id === 'vipMonthly'" v-show="tab === d.id" :site-id="siteId" :activity-id="d.id" />
      </template>
    </template>

    <!-- 固定周期测算（不显示） -->
    <template v-if="stdOn">
      <Tab6VipUpgradeTool std :site-id="siteId" />
      <Tab6VipSalaryTool std :site-id="siteId" activity-id="vipWeekly" />
      <Tab6VipSalaryTool std :site-id="siteId" activity-id="vipMonthly" />
      <Tab6CheckinTool std :site-id="siteId" />
      <Tab6PatronTool std :site-id="siteId" />
      <Tab6DailyBetTool std :site-id="siteId" activity-id="dailyBet" />
      <Tab6DailyBetTool std :site-id="siteId" activity-id="dailyLoss" />
      <Tab6DailyBetTool std :site-id="siteId" activity-id="dailyRecharge" />
      <Tab6NewbieTool std :site-id="siteId" />
      <Tab6SkyBoxTool std :site-id="siteId" />
      <Tab6RedPacketTool std :site-id="siteId" />
      <Tab6AgentTool std :site-id="siteId" />
      <Tab6RebateTool std :site-id="siteId" />
    </template>
    <Tab6VipOverview v-if="stdOn" v-show="tab === 'vip'" :site-id="siteId" />

    <div v-show="tab === 'summary'" class="panel-card">
      <div class="panel-header">
        <span>📊 预测统计 · 各活动预算和测算派发</span>
        <button class="btn-mini btn-primary" title="把总预算、各活动预测和每个活动的配置导出成一个 Excel（每个活动一页）" @click="exportForecastExcel(cfg, siteId)">📥 导出 Excel</button>
      </div>
      <div class="fc-kpis">
        <div class="fc-kpi accent">
          <span>每天活动彩金</span><b class="mono">{{ money(bonusDaily) }}</b>
          <small>平均日总充值 {{ money(cfg.avgDailyRecharge ?? 0) }} × {{ cfg.bonusPct }}%</small>
        </div>
        <div class="fc-kpi">
          <span>已分配给活动</span><b class="mono">{{ money(sumDailyBudget) }}</b>
          <small>占活动彩金 {{ Number(totalShare.toFixed(2)) }}%，未分配 {{ money(Math.max(0, bonusDaily - sumDailyBudget)) }}</small>
        </div>
        <div class="fc-kpi" :class="{ warn: sumResultDaily > sumDailyBudget && sumDailyBudget > 0 }">
          <span>测算日均派发</span><b class="mono">{{ money(sumResultDaily) }}</b>
          <small>占已分配预算 {{ pctText(sumDailyBudget > 0 ? sumResultDaily / sumDailyBudget : null) }}，占日充值 {{ pctText(cfg.avgDailyRecharge ? sumResultDaily / cfg.avgDailyRecharge : null) }}</small>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>活动</th>
              <th class="text-right">占活动彩金</th>
              <th class="text-right">每天预算</th>
              <th class="text-right">每期预算</th>
              <th>最近测算周期</th>
              <th class="text-right">测算派发</th>
              <th class="text-right">达标人数</th>
              <th class="text-right">折合每天</th>
              <th class="text-right">占预算</th>
              <th class="text-right">占同期充值</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in summaryRows" :key="r.id">
              <td class="font-bold">{{ r.icon }} {{ r.label }}</td>
              <td class="text-right"><input v-model.lazy.number="cfg.activities[r.id].sharePct" type="number" min="0" step="0.5" class="fc-cell-input" style="width: 80px" /> %</td>
              <td class="text-right mono">{{ money(r.daily) }}</td>
              <td class="text-right mono">{{ money(r.periodBudget) }}<span class="fc-hint">/{{ r.period === 'day' ? '天' : r.period === 'week' ? '周' : '月' }}</span></td>
              <td class="mono">
                <template v-if="r.result">{{ r.result.startDate }} ~ {{ r.result.endDate }} <span class="fc-hint">（{{ fmtTime(r.result.computedAt) }} 算）</span></template>
                <span v-else class="text-muted">计算中…（没有会员投注数据时去页面同步）</span>
              </td>
              <td class="text-right mono font-bold">{{ r.result ? money(r.result.payout) : '-' }}</td>
              <td class="text-right mono">{{ r.result ? formatNumberWithCommas(r.result.users) : '-' }}</td>
              <td class="text-right mono">{{ r.resultDaily === null ? '-' : money(r.resultDaily) }}</td>
              <td class="text-right mono" :class="{ 'fc-bad': r.use !== null && r.use > 1 }">{{ pctText(r.use) }}</td>
              <td class="text-right mono">{{ pctText(r.rechargeRatio) }}</td>
              <td><button class="btn-mini" @click="markOpened(r.id)">去测算</button></td>
            </tr>
            <tr>
              <td class="font-bold">🔁 笔笔充</td>
              <td class="text-right"><input v-model.lazy.number="cfg.rechargeBonus.sharePct" type="number" min="0" step="0.5" class="fc-cell-input" style="width: 80px" /> %</td>
              <td class="text-right mono">{{ money(rbBudget) }}</td>
              <td class="text-right mono">{{ money(rbBudget) }}<span class="fc-hint">/天</span></td>
              <td>
                <span class="fc-hint">每笔送充值的</span>
                <input v-model.lazy.number="cfg.rechargeBonus.pct" type="number" min="0" step="0.1" class="fc-cell-input" style="width: 60px" />
                <span class="fc-hint">%，会员日</span>
                <select v-model.number="cfg.rechargeBonus.memberWeekday" class="fc-input">
                  <option v-for="(w, i) in WEEKDAY_LABELS" :key="i" :value="i">{{ w }}</option>
                </select>
                <input v-model.lazy.number="cfg.rechargeBonus.memberDayPct" type="number" min="0" step="0.1" class="fc-cell-input" style="width: 60px" />
                <span class="fc-hint">%</span>
                <div v-if="rbActual" class="fc-hint">
                  近 {{ rbActual.days }} 天实际（日报表充值赠送）日均 {{ money(rbActual.gift / rbActual.days) }}，占充值
                  {{ pctText(rbActual.recharge > 0 ? rbActual.gift / rbActual.recharge : null) }}；{{ WEEKDAY_LABELS[cfg.rechargeBonus.memberWeekday] }}
                  {{ pctText(rbActual.mdRecharge > 0 ? rbActual.mdGift / rbActual.mdRecharge : null) }}（{{ rbActual.mdDays }} 天）
                </div>
              </td>
              <td class="text-right mono font-bold">{{ money(rbDaily) }}<span class="fc-hint">/天</span></td>
              <td class="text-right mono">-</td>
              <td class="text-right mono">{{ money(rbDaily) }}</td>
              <td class="text-right mono" :class="{ 'fc-bad': rbBudget > 0 && rbDaily > rbBudget }">{{ pctText(rbBudget > 0 ? rbDaily / rbBudget : null) }}</td>
              <td class="text-right mono">{{ pctText(rbAvgPct / 100) }}</td>
              <td></td>
            </tr>
            <tr>
              <td class="font-bold">🎡 分享转盘</td>
              <td class="text-right"><input v-model.lazy.number="cfg.shareWheel.sharePct" type="number" min="0" step="0.5" class="fc-cell-input" style="width: 80px" /> %</td>
              <td class="text-right mono">{{ money(swBudget) }}</td>
              <td class="text-right mono">{{ money(swBudget) }}<span class="fc-hint">/天</span></td>
              <td>
                <span class="fc-hint">每天领取</span>
                <input v-model.lazy.number="cfg.shareWheel.claimsPerDay" type="number" min="0" class="fc-cell-input" style="width: 70px" />
                <span class="fc-hint">次 × 领取金额</span>
                <input v-model.lazy.number="cfg.shareWheel.amount" type="number" min="0" class="fc-cell-input" style="width: 80px" />
                <div v-if="swActual.length" class="fc-hint">
                  近期实际（优惠明细 6-17）：{{ swActual.slice(-7).map((x) => `${x.date.slice(5)} ${x.count} 次`).join('，') }}
                </div>
              </td>
              <td class="text-right mono font-bold">{{ money(swDaily) }}<span class="fc-hint">/天</span></td>
              <td class="text-right mono">{{ cfg.shareWheel.claimsPerDay || '-' }}</td>
              <td class="text-right mono">{{ money(swDaily) }}</td>
              <td class="text-right mono" :class="{ 'fc-bad': swBudget > 0 && swDaily > swBudget }">{{ pctText(swBudget > 0 ? swDaily / swBudget : null) }}</td>
              <td class="text-right mono">{{ pctText(cfg.avgDailyRecharge ? swDaily / cfg.avgDailyRecharge : null) }}</td>
              <td></td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td class="text-right mono">{{ Number(totalShare.toFixed(2)) }}%</td>
              <td class="text-right mono">{{ money(sumDailyBudget) }}</td>
              <td></td>
              <td></td>
              <td></td>
              <td></td>
              <td class="text-right mono">{{ money(sumResultDaily) }}</td>
              <td class="text-right mono">{{ pctText(sumDailyBudget > 0 ? sumResultDaily / sumDailyBudget : null) }}</td>
              <td></td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="fc-note">
        每天预算 = 平均日充值 × 活动彩金占比 × 这个活动的占比，周俸禄用上周的平均日充值、月俸禄用上月的（日运营报表），其他用上面填的平均日总充值；每期预算按天、周 7 天、月 30 天算。
        笔笔充 = 平均日总充值 × （6 天平时比例 + 1 天会员日比例）÷ 7；分享转盘 = 每天领取次数 × 领取金额（本地没有邀请关系 / 领取条件的数据，算不出谁能领），这两项不用单独测算。
        测算按固定周期：周俸禄上周、月俸禄上月、其他昨天（打开这一页时在后台算，用的是各页面现在的规则），折合每天 = 派发 ÷ 周期天数。以后加的工具也会列在这里。
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
