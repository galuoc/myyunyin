<script setup lang="ts">
import { computed } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { activityDailyBudgetFor, dailyBonusBudget, salaryToNeedRatio, useForecastConfig, type ForecastResult } from './forecastStore'

/**
 * VIP 总览（只看）：VIP升级 / 周俸禄 / 月俸禄的规则按等级并排，加上固定周期的测算
 * （VIP升级按昨天、周俸禄按上周、月俸禄按上月），规则要改去各自的页面
 */

const props = defineProps<{ siteId: string }>()
const cfg = useForecastConfig(props.siteId)
const up = computed(() => cfg.value.activities.vipUpgrade)
const wk = computed(() => cfg.value.activities.vipWeekly)
const mo = computed(() => cfg.value.activities.vipMonthly)

const levelCount = computed(() => Math.max(up.value.levels.length, wk.value.rules.length, mo.value.rules.length))
const bd = (r: ForecastResult | null, lv: number) => r?.breakdown?.[lv] ?? null

const cards = computed(() =>
  [
    { key: 'vipUpgrade' as const, label: '⬆️ VIP升级', res: up.value.stdResult, unit: '昨天' },
    { key: 'vipWeekly' as const, label: '📅 VIP周俸禄', res: wk.value.stdResult, unit: '上周' },
    { key: 'vipMonthly' as const, label: '🗓️ VIP月俸禄', res: mo.value.stdResult, unit: '上月' },
  ].map((c) => {
    const daily = activityDailyBudgetFor(cfg.value, c.key, c.res)
    const budget = c.res ? daily * c.res.days : null
    return { ...c, daily, budget, use: c.res && budget ? c.res.payout / budget : null }
  })
)
const totalDaily = computed(() => cards.value.reduce((s, c) => s + (c.res && c.res.days > 0 ? c.res.payout / c.res.days : 0), 0))
const totalDailyBudget = computed(() => cards.value.reduce((s, c) => s + c.daily, 0))


/** 三个福利按等级加起来，都按各自测算周期的实际天数折合成每月（30 天），才能放一起比 */
const MONTH_DAYS = 30
const perMonth = (r: ForecastResult | null, lv: number) => (r && r.days > 0 ? ((bd(r, lv)?.payout ?? 0) / r.days) * MONTH_DAYS : 0)
const levelSums = computed(() =>
  Array.from({ length: levelCount.value }, (_, i) => {
    const u = perMonth(up.value.stdResult, i)
    const w = perMonth(wk.value.stdResult, i)
    const m = perMonth(mo.value.stdResult, i)
    return { u, w, m, total: u + w + m }
  })
)
const vipMonthTotal = computed(() => levelSums.value.reduce((s, x) => s + x.total, 0))
const bonusMonth = computed(() => dailyBonusBudget(cfg.value) * MONTH_DAYS)
const ratio = (a: number, b: number) => (b > 0 ? a / b : null)

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const num = (v: number) => formatNumberWithCommas(v)
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
const periodText = (r: ForecastResult | null) => (!r ? '计算中…' : r.startDate === r.endDate ? r.startDate : `${r.startDate} ~ ${r.endDate}`)
</script>

<template>
  <div class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>👑 VIP 总览（只看；规则在 VIP升级 / 周俸禄 / 月俸禄 页面改）</span>
      </div>
      <div class="fc-kpis">
        <div v-for="c in cards" :key="c.key" class="fc-kpi" :class="{ warn: c.use !== null && c.use > 1 }">
          <span>{{ c.label }} · {{ c.unit }}</span>
          <b class="mono">{{ c.res ? money(c.res.payout) : '-' }}</b>
          <small>{{ periodText(c.res) }}<template v-if="c.res">，{{ num(c.res.users) }} 人，占预算 {{ pctText(c.use) }}</template></small>
        </div>
        <div class="fc-kpi accent">
          <span>VIP 合计折合每天</span><b class="mono">{{ money(totalDaily) }}</b>
          <small>每天预算 {{ money(totalDailyBudget) }}，占 {{ pctText(totalDailyBudget > 0 ? totalDaily / totalDailyBudget : null) }}</small>
        </div>
        <div class="fc-kpi accent">
          <span>VIP 合计折合每月（30 天）</span><b class="mono">{{ money(vipMonthTotal) }}</b>
          <small>每月活动彩金 {{ money(bonusMonth) }}，VIP 占 {{ pctText(ratio(vipMonthTotal, bonusMonth)) }}</small>
        </div>
      </div>
      <div class="table-wrap fc-rules">
        <table class="data-table">
          <thead>
            <tr>
              <th rowspan="2">VIP</th>
              <th colspan="5" class="text-center">VIP升级（{{ up.needMode === 'cumulative' ? '累计打码' : '每级再打码' }}）· 昨天</th>
              <th colspan="6" class="text-center">周俸禄 · 上周</th>
              <th colspan="6" class="text-center">月俸禄 · 上月</th>
              <th colspan="4" class="text-center fc-sum-col">三项合计 · 折合每月（30 天）</th>
            </tr>
            <tr>
              <th class="text-right">晋级打码</th>
              <th class="text-right">晋级存款</th>
              <th class="text-right">晋级奖金</th>
              <th class="text-right">升级人数</th>
              <th class="text-right">奖金</th>
              <template v-for="a in [wk, mo]" :key="a === wk ? 'hw' : 'hm'">
                <th class="text-right">打码 ≥</th>
                <th class="text-right">充值 ≥</th>
                <th class="text-right">{{ a.payMode === 'fixed' ? '固定金额' : '比例 / 封顶' }}</th>
                <th class="text-right" :title="`${a.payMode === 'fixed' ? '固定金额' : '封顶'} ÷ 这一级的晋级打码（VIP升级规则里同一等级${up.needMode === 'cumulative' ? '，累计打码按本级减上一级' : ''}）`">占晋级打码</th>
                <th class="text-right">达标</th>
                <th class="text-right">派发</th>
              </template>
              <th class="text-right fc-sum-col">彩金</th>
              <th class="text-right fc-sum-col" title="这个等级三项合计 ÷ 所有等级三项合计">占VIP</th>
              <th class="text-right fc-sum-col" title="这个等级三项合计 ÷ 每月活动彩金（平均日总充值 × 活动彩金% × 30）">占活动彩金</th>
              <th class="text-right fc-sum-col" title="升级 / 周俸禄 / 月俸禄 各占这个等级合计的比例">升级 / 周 / 月</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="lv in levelCount" :key="lv">
              <td class="mono font-bold">VIP{{ lv - 1 }}</td>
              <template v-if="up.levels[lv - 1]">
                <td class="text-right mono">{{ num(up.levels[lv - 1].need) }}</td>
                <td class="text-right mono">{{ up.levels[lv - 1].recharge ? num(up.levels[lv - 1].recharge) : '-' }}</td>
                <td class="text-right mono">{{ num(up.levels[lv - 1].bonus) }}</td>
              </template>
              <template v-else><td></td><td></td><td></td></template>
              <td class="text-right mono">{{ bd(up.stdResult, lv - 1)?.count || '-' }}</td>
              <td class="text-right mono font-bold">{{ bd(up.stdResult, lv - 1)?.payout ? money(bd(up.stdResult, lv - 1)!.payout) : '-' }}</td>
              <template v-for="a in [wk, mo]" :key="a === wk ? 'w' : 'm'">
                <template v-if="a.rules[lv - 1]">
                  <td class="text-right mono">{{ num(a.rules[lv - 1].threshold) }}</td>
                  <td class="text-right mono">{{ a.rules[lv - 1].recharge ? num(a.rules[lv - 1].recharge) : '-' }}</td>
                  <td class="text-right mono">
                    <template v-if="a.payMode === 'fixed'">{{ a.rules[lv - 1].fixed ? num(a.rules[lv - 1].fixed) : '-' }}</template>
                    <template v-else>{{ a.rules[lv - 1].pct }} / {{ a.rules[lv - 1].cap ? num(a.rules[lv - 1].cap) : '-' }}</template>
                  </td>
                  <td class="text-right mono">{{ pctText(salaryToNeedRatio(up, a, a.rules[lv - 1], lv - 1)) }}</td>
                </template>
                <template v-else><td></td><td></td><td></td><td></td></template>
                <td class="text-right mono">{{ bd(a.stdResult, lv - 1)?.count || '-' }}</td>
                <td class="text-right mono font-bold">{{ bd(a.stdResult, lv - 1)?.payout ? money(bd(a.stdResult, lv - 1)!.payout) : '-' }}</td>
              </template>
              <template v-for="x in [levelSums[lv - 1]]" :key="'s'">
                <td class="text-right mono font-bold fc-sum-col">{{ x.total ? money(x.total) : '-' }}</td>
                <td class="text-right mono fc-sum-col">{{ x.total ? pctText(ratio(x.total, vipMonthTotal)) : '-' }}</td>
                <td class="text-right mono fc-sum-col">{{ x.total ? pctText(ratio(x.total, bonusMonth)) : '-' }}</td>
                <td class="text-right mono fc-sum-col fc-split">
                  {{ x.total ? `${((x.u / x.total) * 100).toFixed(0)}% / ${((x.w / x.total) * 100).toFixed(0)}% / ${((x.m / x.total) * 100).toFixed(0)}%` : '-' }}
                </td>
              </template>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td colspan="3"></td>
              <td class="text-right mono">{{ up.stdResult ? num(up.stdResult.breakdown?.reduce((s, x) => s + x.count, 0) ?? 0) : '-' }}</td>
              <td class="text-right mono">{{ up.stdResult ? money(up.stdResult.payout) : '-' }}</td>
              <td colspan="4"></td>
              <td class="text-right mono">{{ wk.stdResult ? num(wk.stdResult.users) : '-' }}</td>
              <td class="text-right mono">{{ wk.stdResult ? money(wk.stdResult.payout) : '-' }}</td>
              <td colspan="4"></td>
              <td class="text-right mono">{{ mo.stdResult ? num(mo.stdResult.users) : '-' }}</td>
              <td class="text-right mono">{{ mo.stdResult ? money(mo.stdResult.payout) : '-' }}</td>
              <td class="text-right mono fc-sum-col">{{ money(vipMonthTotal) }}</td>
              <td class="text-right mono fc-sum-col">{{ vipMonthTotal ? '100.00%' : '-' }}</td>
              <td class="text-right mono fc-sum-col">{{ pctText(ratio(vipMonthTotal, bonusMonth)) }}</td>
              <td class="text-right mono fc-sum-col fc-split">
                {{
                  vipMonthTotal
                    ? ['u', 'w', 'm'].map((k) => ((levelSums.reduce((s, x) => s + x[k as 'u' | 'w' | 'm'], 0) / vipMonthTotal) * 100).toFixed(0) + '%').join(' / ')
                    : '-'
                }}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="fc-note">测算按固定周期：VIP升级算昨天一天、周俸禄算上周、月俸禄算上月，用的是各页面现在的规则；还没拉会员投注的日期算出来会偏少。
        「三项合计」把三项都按各自测算周期的天数折合成每月 30 天再相加（升级 = 昨天 × 30，周俸禄 = 上周 ÷ 7 × 30，月俸禄 = 上月 ÷ 当月天数 × 30）；
        占活动彩金 = ÷（平均日总充值 × 活动彩金% × 30）。
        周 / 月俸禄的「占晋级打码」= 固定金额（比例模式用封顶）÷ VIP升级规则里同一等级的晋级打码。</div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
<style scoped>
.fc-sum-col { background: #f5f9ff; }
.fc-split { color: #64748b; font-size: 12px; white-space: nowrap; }
</style>
