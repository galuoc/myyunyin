<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import {
  SHARE_WHEEL_CLAIM_CONDS,
  SHARE_WHEEL_COND_LABELS,
  activityDailyBudget,
  addDays,
  defaultShareWheelRules,
  todayUtc7,
  useForecastConfig,
} from './forecastStore'

/**
 * 分享转盘：后台配置照抄在这里（导出时一起导），本地没有邀请关系 / 抽奖进度，算不出谁能领，
 * 测算按「每天领取次数 × 领取金额」，领取次数手填，可以参考优惠明细（6-17）最近每天实际领了几次
 */

const props = defineProps<{ siteId: string; /** 固定周期测算（不显示界面，结果写到 stdResult，预测统计 / 导出用） */ std?: boolean }>()

const cfg = useForecastConfig(props.siteId)
const act = computed(() => cfg.value.activities.shareWheel)

// ===== 最近 N 天实际（优惠明细 6-17）和日报表充值 =====
const days = ref(14)
const actualRows = ref<{ date: string; count: number; users: number; amount: number }[]>([])
const dailyRecharge = ref<{ date: string; recharge: number }[]>([])
const loading = ref(false)
const error = ref('')
const yesterday = () => addDays(todayUtc7(), -1)
async function load() {
  loading.value = true
  error.value = ''
  const endDate = yesterday()
  const startDate = addDays(endDate, -(days.value - 1))
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'forecast', startDate, endDate, filters: { rechargeOnly: true } })
    if (!res?.ok) throw new Error(res?.error || '查询失败')
    if (!Array.isArray(res.data?.shareWheel)) throw new Error('查数据的程序还是旧版本，不支持分享转盘，请先完全退出程序再打开')
    actualRows.value = res.data.shareWheel
    dailyRecharge.value = Array.isArray(res.data.daily) ? res.data.daily : []
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}
watch(days, () => void load(), { immediate: true })

/** 每天一行（没领的天补 0） */
const dateRows = computed(() => {
  const m = new Map(actualRows.value.map((r) => [r.date, r]))
  const end = yesterday()
  return Array.from({ length: days.value }, (_, i) => {
    const d = addDays(end, -(days.value - 1 - i))
    const r = m.get(d)
    return { date: d, count: r?.count ?? 0, users: r?.users ?? 0, amount: r?.amount ?? 0 }
  })
})
const actualTotal = computed(() => dateRows.value.reduce((s, r) => ({ count: s.count + r.count, amount: s.amount + r.amount }), { count: 0, amount: 0 }))
/** 每天领取次数的中位数（有一天集中领很多时比平均靠谱） */
const medianCount = computed(() => {
  const list = dateRows.value.map((r) => r.count).sort((a, b) => a - b)
  if (!list.length) return 0
  const m = Math.floor(list.length / 2)
  return list.length % 2 ? list[m] : (list[m - 1] + list[m]) / 2
})

// ===== 测算 =====
const dailyPayout = computed(() => (Number(act.value.claimsPerDay) || 0) * (Number(act.value.claimAmount) || 0))
const dailyBudget = computed(() => activityDailyBudget(cfg.value, 'shareWheel'))
const budgetUse = computed(() => (dailyBudget.value > 0 ? dailyPayout.value / dailyBudget.value : null))

// 测算结果存起来（按昨天一天），预测统计里汇总
watch(
  [dailyPayout, () => act.value.claimsPerDay, dailyRecharge],
  () => {
    const d = yesterday()
    act.value[props.std ? 'stdResult' : 'lastResult'] = {
      startDate: d,
      endDate: d,
      days: 1,
      payout: Number(dailyPayout.value.toFixed(2)),
      users: Number(act.value.claimsPerDay) || 0,
      recharge: Number(dailyRecharge.value.find((x) => x.date === d)?.recharge ?? 0),
      computedAt: Date.now(),
      breakdown: [{ label: `领取 ${formatNumberWithCommas(act.value.claimAmount)}`, count: Number(act.value.claimsPerDay) || 0, payout: Number(dailyPayout.value.toFixed(2)) }],
    }
  },
  { immediate: true }
)

// ===== 规则编辑 =====
function addInviteCond() {
  act.value.inviteConds.push({ kind: 'bet', value: 0 })
}
function removeInviteCond(i: number) {
  act.value.inviteConds.splice(i, 1)
}
function resetRules() {
  if (!confirm('把分享转盘配置恢复成后台现在的？（每天领取次数不动）')) return
  act.value.inviteCount = 3
  act.value.inviteConds = [
    { kind: 'recharge', value: 10_000 },
    { kind: 'bet', value: 50_000 },
  ]
  act.value.inviteSpins = 1
  act.value.rules = defaultShareWheelRules()
  act.value.claimAmount = 4_000
  act.value.spinsToClaim = 1
  act.value.claimCond = '充值次数'
  act.value.claimCondValue = 0
}

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : `${(v * 100).toFixed(2)}%`)
</script>

<template>
  <div v-if="std" class="fc-std"></div>
  <div v-else class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🎡 分享转盘 · 按每天领取次数 × 领取金额算</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="loading" @click="load()">{{ loading ? '查询中...' : '🔄 刷新' }}</button>
        </div>
      </div>
      <div class="fc-bar">
        <span class="fc-label">每天领取</span>
        <input v-model.lazy.number="act.claimsPerDay" type="number" min="0" class="fc-input fc-num" />
        <span class="fc-hint">次 × 领取金额 {{ money(act.claimAmount) }} = 每天 <b class="mono highlight-blue">{{ money(dailyPayout) }}</b></span>
        <button class="btn-mini" :disabled="!dateRows.length" title="最近每天领取次数的中位数（有一天集中领很多时比平均靠谱）" @click="act.claimsPerDay = Math.round(medianCount)">
          用近 {{ days }} 天中位数（{{ medianCount }}）
        </button>
        <span class="fc-label fc-right">占活动彩金</span>
        <input v-model.lazy.number="act.sharePct" type="number" min="0" step="0.5" class="fc-input fc-num" />
        <span class="fc-hint">% → 每天预算 <b class="mono">{{ money(dailyBudget) }}</b>，占预算 <b class="mono" :class="{ 'fc-bad': budgetUse !== null && budgetUse > 1 }">{{ pctText(budgetUse) }}</b></span>
      </div>
    </div>

    <div v-if="error" class="fc-warn fc-bad">⚠️ {{ error }}</div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📐 分享转盘配置（照后台填，导出时一起导出；本地没有邀请 / 抽奖数据，这些规则不参与测算）</span>
        <div class="header-tools">
          <button class="btn-mini" @click="resetRules">恢复后台规则</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>获得抽奖次数</th>
              <th>条件</th>
              <th class="text-right">抽奖次数</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="font-bold">（活动期间）邀请人数</td>
              <td>
                <div class="sw-line">
                  <input v-model.lazy.number="act.inviteCount" type="number" min="0" class="fc-input fc-num" />
                  <span class="fc-hint">人，被邀请人满足条件：</span>
                  <button class="btn-mini" @click="addInviteCond">＋ 条件</button>
                </div>
                <div v-for="(c, i) in act.inviteConds" :key="i" class="sw-line">
                  <select v-model="c.kind" class="fc-input">
                    <option v-for="(l, k) in SHARE_WHEEL_COND_LABELS" :key="k" :value="k">{{ l }}</option>
                  </select>
                  <input v-model.lazy.number="c.value" type="number" min="0" class="fc-input fc-wide" />
                  <button class="btn-mini" @click="removeInviteCond(i)">删</button>
                </div>
              </td>
              <td><input v-model.lazy.number="act.inviteSpins" type="number" min="0" class="fc-cell-input" /></td>
            </tr>
            <tr v-for="r in act.rules" :key="r.key">
              <td class="font-bold">{{ r.label }}</td>
              <td>
                <input v-model.lazy.number="r.value" type="number" min="0" class="fc-input fc-wide" />
                <span v-if="!r.value" class="fc-hint">无需条件</span>
              </td>
              <td><input v-model.lazy.number="r.spins" type="number" min="0" class="fc-cell-input" /></td>
            </tr>
            <tr>
              <td class="font-bold">设置领取金额</td>
              <td><input v-model.lazy.number="act.claimAmount" type="number" min="0" class="fc-input fc-wide" /></td>
              <td></td>
            </tr>
            <tr>
              <td class="font-bold">达到领取金额的抽奖次数</td>
              <td><span class="fc-hint">抽几次能到领取金额</span></td>
              <td><input v-model.lazy.number="act.spinsToClaim" type="number" min="0" class="fc-cell-input" /></td>
            </tr>
            <tr>
              <td class="font-bold">领取条件</td>
              <td colspan="2">
                <div class="sw-line">
                  <select v-model="act.claimCond" class="fc-input">
                    <option v-for="c in SHARE_WHEEL_CLAIM_CONDS" :key="c" :value="c">{{ c }}</option>
                  </select>
                  <input v-if="act.claimCond !== '无'" v-model.lazy.number="act.claimCondValue" type="number" min="0" class="fc-input fc-wide" />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="fc-note">
        本地没有邀请关系和抽奖进度，算不出谁能领，测算按「每天领取次数 × 领取金额」；领取次数参考下面最近每天实际（优惠明细 6-17）。
        12-14 凌晨集中领了 2,895 次（像是改规则前攒的），之后每天几十次，所以按钮用中位数。
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📅 最近每天实际领取（优惠明细 6-17）</span>
        <div class="header-tools">
          <select v-model.number="days" class="fc-input">
            <option :value="7">近 7 天</option>
            <option :value="14">近 14 天</option>
            <option :value="30">近 30 天</option>
          </select>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">领取次数</th>
              <th class="text-right">领取人数</th>
              <th class="text-right">金额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dateRows" :key="r.date">
              <td class="mono">{{ r.date }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.count) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.users) }}</td>
              <td class="text-right mono">{{ money(r.amount) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="fc-total">
              <td>合计</td>
              <td class="text-right mono">{{ formatNumberWithCommas(actualTotal.count) }}</td>
              <td></td>
              <td class="text-right mono">{{ money(actualTotal.amount) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
<style scoped>
.sw-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin: 2px 0;
}
</style>
