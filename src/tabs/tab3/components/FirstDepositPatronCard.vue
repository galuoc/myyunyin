<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import type {
  Tab3CustomState,
  Tab3ReportAnalysisResult,
  Tab3MetricsGroup,
  Tab3ProfitSummary,
} from '../../../types/browser'
import {
  getUtc7DateByOffset,
  formatRatioValue,
  formatNumberWithCommas,
} from '../utils/formatters'
import {
  type ExcelCellItem,
  buildWorksheetXml,
  triggerMultiSheetXlsxDownload,
} from '../utils/excelExport'

const props = defineProps<{
  state: Tab3CustomState
  defaultExpanded?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:state', next: Tab3CustomState): void
}>()

const isExpanded = ref(Boolean(props.defaultExpanded))
const reportDate = ref(getUtc7DateByOffset(-1))
const reportAgentId = ref('106001')
watch(
  () => props.state.queryConfig?.agentId,
  (next) => {
    if (typeof next === 'string') {
      reportAgentId.value = next
    }
  },
  { immediate: true }
)
const currentUtc7Month = getUtc7DateByOffset(-1).slice(0, 7)
const selectedMonth = ref<string>(currentUtc7Month)

function getSelectedMetrics(res: Tab3ReportAnalysisResult): Tab3MetricsGroup {
  return res.byRegisterOnly || res.byAllManualOpen
}

function getDeposit2ThenWithdrawCount(res: Tab3ReportAnalysisResult): number {
  const m = getSelectedMetrics(res)
  return (
    res.deposit2ThenFirstWithdrawCount ??
    m?.deposit2ThenFirstWithdrawCount ??
    res.deposit2ThenWithdrawUsers?.length ??
    0
  )
}

function getDeposit2ThenWithdrawRatio(res: Tab3ReportAnalysisResult): number {
  const m = getSelectedMetrics(res)
  if (typeof res.deposit2ThenFirstWithdrawRatio === 'number') {
    return res.deposit2ThenFirstWithdrawRatio
  }
  if (typeof m?.deposit2ThenFirstWithdrawRatio === 'number') {
    return m.deposit2ThenFirstWithdrawRatio
  }
  const base = res.registerTotalCount || res.firstDepositCount || 0
  const count = getDeposit2ThenWithdrawCount(res)
  return base > 0 ? Number((count / base).toFixed(4)) : 0
}

function getSelectedGiftAmount(res: Tab3ReportAnalysisResult): number {
  return res.presetGiftAmountTotal ?? res.profitSummary?.patronQuotaAmount ?? 0
}

function getSecondDepositPatronAmount(res: Tab3ReportAnalysisResult): number {
  return res.secondDepositPatronAmountTotal ?? res.profitSummary?.secondPatronQuotaAmount ?? 0
}

function getProfitSummary(res: Tab3ReportAnalysisResult): Tab3ProfitSummary {
  const firstQuota = Number(res.presetGiftAmountTotal ?? 0)
  const secondQuota = Number(
    res.secondDepositPatronAmountTotal ?? res.profitSummary?.secondPatronQuotaAmount ?? 0
  )
  const totalQuotaFromRes = firstQuota + secondQuota

  if (res.profitSummary) {
    const p = res.profitSummary
    const patronQuotaAmount = Number(
      (totalQuotaFromRes > 0 ? totalQuotaFromRes : p.patronQuotaAmount ?? 0).toFixed(2)
    )
    const actualProfitAmount = Number(
      (p.gameProfitAmount - p.activityPrizeAmount - patronQuotaAmount).toFixed(2)
    )
    const profitRate = p.totalDepositAmount > 0 ? actualProfitAmount / p.totalDepositAmount : 0
    return {
      ...p,
      patronQuotaAmount,
      actualProfitAmount,
      profitRate,
    }
  }
  const totalDepositAmount =
    Number(String(res.dailyReportRow?.totalDeposit || '0').replace(/,/g, '')) || 0
  const totalBetAmount =
    Number(String(res.dailyReportRow?.gameEffectiveBet || '0').replace(/,/g, '')) || 0
  const turnoverMultiple = totalDepositAmount > 0 ? totalBetAmount / totalDepositAmount : 0
  const activityPrizeAmount =
    Number(String(res.dailyReportRow?.giftTotal || '0').replace(/,/g, '')) || 0
  const patronQuotaAmount = Number(totalQuotaFromRes.toFixed(2))
  const gameProfitAmount = Number((totalBetAmount * 0.04).toFixed(2))
  const actualProfitAmount = Number(
    (gameProfitAmount - activityPrizeAmount - patronQuotaAmount).toFixed(2)
  )
  const profitRate = totalDepositAmount > 0 ? actualProfitAmount / totalDepositAmount : 0
  return {
    targetDate: res.targetDate,
    totalDepositAmount,
    totalBetAmount,
    turnoverMultiple: Number(turnoverMultiple.toFixed(2)),
    activityPrizeAmount,
    patronQuotaAmount,
    gameProfitAmount,
    actualProfitAmount,
    profitRate,
  }
}

const cachedForSelectedDate = computed(
  () => props.state.analysisHistory.find((h) => h.targetDate === reportDate.value) || null
)

const currentAnalysis = computed(
  () =>
    cachedForSelectedDate.value ||
    props.state.analysisResult ||
    props.state.analysisHistory[0] ||
    null
)

const allAnalysisList = computed(() => {
  if (props.state.analysisHistory.length > 0) {
    return props.state.analysisHistory
  }
  return props.state.analysisResult ? [props.state.analysisResult] : []
})

const availableMonths = computed(() => {
  const countMap = new Map<string, number>()
  countMap.set(currentUtc7Month, 0)
  for (const item of allAnalysisList.value) {
    const m = String(item.targetDate || '').slice(0, 7)
    if (/^\d{4}-\d{2}$/.test(m)) {
      countMap.set(m, (countMap.get(m) || 0) + 1)
    }
  }
  return Array.from(countMap.entries())
    .map(([month, count]) => ({
      month,
      count,
      isCurrent: month === currentUtc7Month,
    }))
    .sort((a, b) => b.month.localeCompare(a.month))
})

const displayAnalysisList = computed(() => {
  if (selectedMonth.value === 'all') {
    return allAnalysisList.value
  }
  return allAnalysisList.value.filter((item) =>
    String(item.targetDate || '').startsWith(selectedMonth.value)
  )
})

async function handleSearchReport() {
  const targetMonth = String(reportDate.value || '').slice(0, 7)
  if (/^\d{4}-\d{2}$/.test(targetMonth)) {
    selectedMonth.value = targetMonth
  }
  const updated = await window.browserAPI.tab3.analyzeReport({
    targetDate: reportDate.value,
    agentId: reportAgentId.value.trim(),
    lookupMissingUsers: true,
  })
  emit('update:state', updated)
}

async function handleStopAnalysis() {
  const updated = await window.browserAPI.tab3.stopAnalysis()
  emit('update:state', updated)
}

async function handleClearHistory() {
  const updated = await window.browserAPI.tab3.clearAnalysisHistory()
  emit('update:state', updated)
}

function downloadCombinedExcel() {
  const list = displayAnalysisList.value
  if (list.length === 0) return

  const sheet1Headers = [
    '日期',
    '首存人数',
    '首存养客人数',
    '首存养客金额',
    '养客提现人数',
    '养客提现比例',
    '养客提现复存人数',
    '养客提现复存比例',
    '养客二存',
    '二存养客金额',
    '二存比例',
    '二存后首提人数',
    '二存后首提占首存比例',
    '养客三存',
    '三存比例',
  ]
  const sheet1Rows: (string | number)[][] = [sheet1Headers]
  for (const r of list) {
    const m = getSelectedMetrics(r)
    const gift = getSelectedGiftAmount(r)
    const secondGift = getSecondDepositPatronAmount(r)
    sheet1Rows.push([
      r.targetDate,
      r.registerTotalCount || r.firstDepositCount,
      r.patronManualOpenCount,
      gift,
      m.withdrawCount,
      formatRatioValue(m.withdrawRatio),
      m.withdrawRedepositCount,
      formatRatioValue(m.withdrawRedepositRatio),
      m.deposit2Count,
      secondGift,
      formatRatioValue(m.deposit2Ratio),
      getDeposit2ThenWithdrawCount(r),
      formatRatioValue(getDeposit2ThenWithdrawRatio(r)),
      m.deposit3Count,
      formatRatioValue(m.deposit3Ratio),
    ])
  }

  const sheet2Headers = [
    '日期',
    '充值总额',
    '投注总额',
    '流水倍数',
    '活动彩金',
    '养客总金额',
    '游戏盈利',
    '实际盈利',
    '利润点',
  ]
  const sheet2Rows: (string | number | ExcelCellItem)[][] = [sheet2Headers]
  for (const r of list) {
    const p = getProfitSummary(r)
    sheet2Rows.push([
      p.targetDate,
      p.totalDepositAmount,
      p.totalBetAmount,
      Number(p.turnoverMultiple.toFixed(2)),
      p.activityPrizeAmount,
      p.patronQuotaAmount,
      { value: p.gameProfitAmount, signed: true },
      { value: p.actualProfitAmount, signed: true },
      { value: formatRatioValue(p.profitRate), signed: true },
    ])
  }

  const sheet1Xml = buildWorksheetXml(
    sheet1Rows,
    [16, 14, 16, 18, 16, 16, 18, 18, 14, 18, 14, 18, 22, 14, 14],
    1
  )
  const sheet2Xml = buildWorksheetXml(sheet2Rows, [16, 20, 20, 14, 18, 18, 18, 18, 14], 8)

  const sheets = [
    { name: '首存养客统计表', xml: sheet1Xml },
    { name: '养客盈利统计表', xml: sheet2Xml },
  ]

  const deposit2WithdrawList = currentAnalysis.value?.deposit2ThenWithdrawUsers || []
  if (deposit2WithdrawList.length > 0) {
    const d2Headers = [
      '序号',
      '会员ID',
      '会员账号',
      '注册渠道',
      '注册时间',
      '首充时间',
      '首充金额',
      '成功二存时间',
      '二存金额',
      '首次提现成功时间',
      '首提金额',
      '充值次数',
      '提现次数',
      '总充值金额',
      '总提现金额',
      '点控档位',
    ]
    const d2Rows: (string | number)[][] = [d2Headers]
    for (const u of deposit2WithdrawList) {
      d2Rows.push([
        u.seq,
        u.userId,
        u.account,
        u.channelSource,
        u.regTime,
        u.firstRechargeTime,
        u.firstRechargeMoney,
        u.secondRechargeTime,
        u.secondRechargeMoney,
        u.firstWithdrawTime,
        u.firstWithdrawMoney,
        u.rechargeTimes,
        u.withdrawTimes,
        u.totalRecharge,
        u.totalWithdraw,
        u.patronSpeed,
      ])
    }
    const d2Xml = buildWorksheetXml(
      d2Rows,
      [8, 14, 24, 16, 20, 20, 16, 20, 16, 20, 16, 12, 12, 16, 16, 12],
      1
    )
    sheets.push({
      name: `二存后首提养客会员_${currentAnalysis.value?.targetDate || ''}`.slice(0, 31),
      xml: d2Xml,
    })
  }

  const unmatchedList = currentAnalysis.value?.unmatchedFirstDepositUsers || []
  if (unmatchedList.length > 0) {
    const sheet3Headers = [
      '序号',
      '会员ID',
      '会员账号',
      '注册来源',
      '注册渠道',
      '会员层级',
      '注册时间',
      '首充时间',
      '首充金额',
      '充值次数',
      '提现次数',
      '总充值金额',
      '总提现金额',
      '总充提差额',
      '总有效投注',
      '总余额',
      '最后活跃时间',
    ]
    const sheet3Rows: (string | number)[][] = [sheet3Headers]
    for (const u of unmatchedList) {
      sheet3Rows.push([
        u.seq,
        u.userId,
        u.account,
        u.registerSource,
        u.registerChannelName,
        u.userTierName,
        u.regTime,
        u.firstRechargeTime,
        u.firstRechargeMoney,
        u.rechargeTimes,
        u.withdrawTimes,
        u.totalRecharge,
        u.totalWithdraw,
        u.totalRechargeSubWithdraw,
        u.totalBet,
        u.totalBalance,
        u.lastActiveTime,
      ])
    }
    const sheet3Xml = buildWorksheetXml(
      sheet3Rows,
      [8, 14, 24, 14, 16, 14, 20, 20, 16, 12, 12, 16, 16, 16, 18, 14, 20],
      1
    )
    sheets.push({
      name: `未进养客首充会员_${currentAnalysis.value?.targetDate || ''}`.slice(0, 31),
      xml: sheet3Xml,
    })
  }

  triggerMultiSheetXlsxDownload(
    sheets,
    `首存养客综合分析报表_${reportDate.value}.xlsx`
  )
}
</script>

<template>
  <div class="collapsible-card">
    <div class="collapsible-header" @click="isExpanded = !isExpanded">
      <div class="header-left">
        <span class="collapse-arrow" :class="{ expanded: isExpanded }">▶</span>
        <span class="card-badge primary">核心报表 (2.xlsx)</span>
        <h3>首存养客数据统计分析 (联动窗口 1 运营报表/会员列表 + 窗口 2 养客记录)</h3>
      </div>
      <div class="header-right">
        <span class="header-status" :class="{ busy: state.isAnalyzingReport }">
          {{ state.analysisStepText }}
        </span>
        <span class="expand-hint">{{ isExpanded ? '收起' : '展开查询' }}</span>
      </div>
    </div>

    <div v-show="isExpanded" class="collapsible-body">
      <div class="search-bar">
        <div class="form-item">
          <label>统计日期 (UTC+7)</label>
          <input v-model="reportDate" type="date" class="form-input" />
        </div>

        <div class="form-item">
          <label>缓存历史月份</label>
          <select v-model="selectedMonth" class="form-select">
            <option v-for="m in availableMonths" :key="m.month" :value="m.month">
              {{ m.month }}{{ m.isCurrent ? ' (本月)' : '' }} — 已缓存 {{ m.count }} 天
            </option>
            <option value="all">全部月份 — 共 {{ allAnalysisList.length }} 天</option>
          </select>
        </div>

        <div class="form-item">
          <label>窗口 2 商户 (agent_id)</label>
          <select v-model="reportAgentId" class="form-select">
            <option value="106001">【106001】 md_idr (201)</option>
            <option value="106124">【106124】 106站点</option>
            <option value="">全部商户</option>
          </select>
        </div>

        <div class="form-actions">
          <button v-if="!state.isAnalyzingReport" class="btn btn-primary" @click="handleSearchReport">
            {{
              cachedForSelectedDate
                ? `🔄 重新分析并覆盖 (${reportDate})`
                : '🔍 搜索并分析数据'
            }}
          </button>
          <button v-else class="btn btn-danger" @click="handleStopAnalysis">■ 停止分析</button>
          <button class="btn btn-secondary" :disabled="!currentAnalysis && state.analysisHistory.length === 0"
            @click="downloadCombinedExcel">
            📥 导出 Excel
          </button>
          <button v-if="state.analysisHistory.length > 0 || currentAnalysis" class="btn btn-secondary"
            :disabled="state.isAnalyzingReport" @click="handleClearHistory">
            🗑️ 清空缓存
          </button>
          <span v-if="cachedForSelectedDate" class="cache-hit-badge">
            ✓ {{ reportDate }} 已缓存
          </span>
          <span v-else-if="displayAnalysisList.length > 0" class="cache-fallback-badge">
            当前日期未分析，正在展示已缓存的 {{ displayAnalysisList.length }} 天历史数据
          </span>
        </div>
      </div>

      <div v-if="state.isAnalyzingReport" class="progress-track">
        <div class="progress-fill" :style="{ width: `${state.analysisProgressPercent}%` }"></div>
      </div>

      <div v-if="state.analysisError" class="error-banner">
        ⚠️ {{ state.analysisError }}
      </div>

      <!-- 1. 首存养客统计表 -->
      <div class="sub-section">
        <div class="sub-header">
          <span>📊 首存养客统计表</span>
          <div class="inline-row">
            <span v-if="currentAnalysis" class="sub-note">
              当日首充(全渠道): <b>{{ currentAnalysis.firstDepositCount }}</b> | FB+Instagram交叉命中养客人数:
              <b>{{ currentAnalysis.patronManualOpenCount }}</b> | 首存养客金额:
              <b>{{ formatNumberWithCommas(getSelectedGiftAmount(currentAnalysis)) }}</b> | 二存养客金额:
              <b>{{ formatNumberWithCommas(getSecondDepositPatronAmount(currentAnalysis)) }}</b> | FB+Instagram未进养客人数:
              <b class="cell-negative">{{
                currentAnalysis.unmatchedFirstDepositUsers?.length ?? 0
              }}</b>
            </span>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>日期</th>
                <th class="text-right">首存人数</th>
                <th class="text-right">首存养客人数</th>
                <th class="text-right">首存养客金额</th>
                <th class="text-right">养客提现人数</th>
                <th class="text-right">养客提现比例</th>
                <th class="text-right">养客提现复存人数</th>
                <th class="text-right">养客提现复存比例</th>
                <th class="text-right">养客二存</th>
                <th class="text-right">二存养客金额</th>
                <th class="text-right">二存比例</th>
                <th class="text-right">二存后首提人数</th>
                <th class="text-right">二存后首提占首存比例</th>
                <th class="text-right">养客三存</th>
                <th class="text-right">三存比例</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="displayAnalysisList.length === 0">
                <td colspan="15" class="empty-cell">
                  暂无缓存数据，请选择统计日期后点击「🔍 搜索并分析数据」
                </td>
              </tr>
              <tr v-for="item in displayAnalysisList" :key="item.targetDate"
                :class="{ 'active-cache-row': item.targetDate === reportDate }" @click="reportDate = item.targetDate">
                <td class="mono font-bold">{{ item.targetDate }}</td>
                <td class="text-right mono">{{ item.registerTotalCount || item.firstDepositCount }}</td>
                <td class="text-right mono highlight-blue">{{ item.patronManualOpenCount }}</td>
                <td class="text-right mono highlight-emerald">
                  {{ formatNumberWithCommas(getSelectedGiftAmount(item)) }}
                </td>
                <td class="text-right mono">{{ getSelectedMetrics(item).withdrawCount }}</td>
                <td class="text-right mono">
                  {{ formatRatioValue(getSelectedMetrics(item).withdrawRatio) }}
                </td>
                <td class="text-right mono">
                  {{ getSelectedMetrics(item).withdrawRedepositCount }}
                </td>
                <td class="text-right mono">
                  {{ formatRatioValue(getSelectedMetrics(item).withdrawRedepositRatio) }}
                </td>
                <td class="text-right mono">{{ getSelectedMetrics(item).deposit2Count }}</td>
                <td class="text-right mono highlight-emerald">
                  {{ formatNumberWithCommas(getSecondDepositPatronAmount(item)) }}
                </td>
                <td class="text-right mono">
                  {{ formatRatioValue(getSelectedMetrics(item).deposit2Ratio) }}
                </td>
                <td class="text-right mono highlight-emerald font-bold">
                  {{ getDeposit2ThenWithdrawCount(item) }}
                </td>
                <td class="text-right mono highlight-emerald font-bold">
                  {{ formatRatioValue(getDeposit2ThenWithdrawRatio(item)) }}
                </td>
                <td class="text-right mono">{{ getSelectedMetrics(item).deposit3Count }}</td>
                <td class="text-right mono">
                  {{ formatRatioValue(getSelectedMetrics(item).deposit3Ratio) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 2. 养客盈利统计表 -->
      <div class="sub-section">
        <div class="sub-header">
          <span>💰 养客盈利统计表</span>
          <div class="inline-row">
            <span class="sub-note">
              流水倍数 = 投注/充值 | 游戏盈利 = 投注×0.04 | 实际盈利 = 游戏盈利-活动彩金-养客-二存养客金额 | 利润点 = 实际盈利/充值
            </span>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>日期</th>
                <th class="text-right">充值总额</th>
                <th class="text-right">投注总额</th>
                <th class="text-right">流水倍数</th>
                <th class="text-right">活动彩金</th>
                <th class="text-right">养客总</th>
                <th class="text-right">游戏盈利</th>
                <th class="text-right">实际盈利</th>
                <th class="text-right">利润点</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="displayAnalysisList.length === 0">
                <td colspan="9" class="empty-cell">
                  暂无缓存数据，请选择统计日期后点击「🔍 搜索并分析数据」
                </td>
              </tr>
              <tr v-for="item in displayAnalysisList" :key="`profit-${item.targetDate}`"
                :class="{ 'active-cache-row': item.targetDate === reportDate }" @click="reportDate = item.targetDate">
                <td class="mono font-bold">{{ getProfitSummary(item).targetDate }}</td>
                <td class="text-right mono">
                  {{ formatNumberWithCommas(getProfitSummary(item).totalDepositAmount) }}
                </td>
                <td class="text-right mono">
                  {{ formatNumberWithCommas(getProfitSummary(item).totalBetAmount) }}
                </td>
                <td class="text-right mono highlight-blue">
                  {{ getProfitSummary(item).turnoverMultiple.toFixed(2) }}
                </td>
                <td class="text-right mono">
                  {{ formatNumberWithCommas(getProfitSummary(item).activityPrizeAmount) }}
                </td>
                <td class="text-right mono highlight-emerald">
                  {{ formatNumberWithCommas(getProfitSummary(item).patronQuotaAmount) }}
                </td>
                <td class="text-right mono font-bold" :class="getProfitSummary(item).gameProfitAmount > 0
                  ? 'cell-positive'
                  : getProfitSummary(item).gameProfitAmount < 0
                    ? 'cell-negative'
                    : ''
                  ">
                  {{
                    getProfitSummary(item).gameProfitAmount > 0
                      ? `+${formatNumberWithCommas(getProfitSummary(item).gameProfitAmount)}`
                      : formatNumberWithCommas(getProfitSummary(item).gameProfitAmount)
                  }}
                </td>
                <td class="text-right mono font-bold" :class="getProfitSummary(item).actualProfitAmount > 0
                  ? 'cell-positive'
                  : getProfitSummary(item).actualProfitAmount < 0
                    ? 'cell-negative'
                    : ''
                  ">
                  {{
                    getProfitSummary(item).actualProfitAmount > 0
                      ? `+${formatNumberWithCommas(getProfitSummary(item).actualProfitAmount)}`
                      : formatNumberWithCommas(getProfitSummary(item).actualProfitAmount)
                  }}
                </td>
                <td class="text-right mono font-bold" :class="getProfitSummary(item).profitRate > 0
                  ? 'cell-positive'
                  : getProfitSummary(item).profitRate < 0
                    ? 'cell-negative'
                    : ''
                  ">
                  {{
                    getProfitSummary(item).profitRate > 0
                      ? `+${formatRatioValue(getProfitSummary(item).profitRate)}`
                      : formatRatioValue(getProfitSummary(item).profitRate)
                  }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 3. 二存或二存以上后才首次提现的养客会员明细表 -->
      <div v-if="currentAnalysis" class="sub-section">
        <div class="sub-header">
          <span>
            ✅ 二存或二存以上后才首次提现的养客用户 ({{ currentAnalysis.targetDate }} — 共
            <b class="highlight-emerald">{{ getDeposit2ThenWithdrawCount(currentAnalysis) }}</b> 人，占注册且首充人数比例
            <b class="highlight-emerald">{{ formatRatioValue(getDeposit2ThenWithdrawRatio(currentAnalysis)) }}</b>)
          </span>
          <div class="inline-row">
            <span class="sub-note">
              判定规则：今日注册且充值≥2次且属于养客（命中 `/v2/user/getUserPatronControlLogList`），查询 `/transferMoney/list` 成功二存时间与
              `/withdraw/list` 首次提现成功时间，首次提现时间 ≥ 成功二存时间
            </span>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>序号</th>
                <th>会员ID</th>
                <th>会员账号</th>
                <th>注册渠道</th>
                <th>注册时间</th>
                <th>首充时间</th>
                <th class="text-right">首充金额</th>
                <th>成功二存时间</th>
                <th class="text-right">二存金额</th>
                <th>首次提现成功时间</th>
                <th class="text-right">首提金额</th>
                <th class="text-right">充值次数</th>
                <th class="text-right">提现次数</th>
                <th class="text-right">总充/提金额</th>
                <th>点控档位</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="
                !currentAnalysis.deposit2ThenWithdrawUsers ||
                currentAnalysis.deposit2ThenWithdrawUsers.length === 0
              ">
                <td colspan="15" class="empty-cell">
                  暂无符合「二存或二存以上后才首次提现」的养客用户数据（如果是旧缓存数据，请点击上方「🔄 重新分析并覆盖」拉取）
                </td>
              </tr>
              <tr v-for="u in currentAnalysis.deposit2ThenWithdrawUsers" :key="`d2w-${u.userId}`">
                <td class="mono">{{ u.seq }}</td>
                <td class="mono font-bold highlight-blue">{{ u.userId }}</td>
                <td class="mono font-bold">{{ u.account }}</td>
                <td>{{ u.channelSource }}</td>
                <td class="mono">{{ u.regTime }}</td>
                <td class="mono">{{ u.firstRechargeTime }}</td>
                <td class="text-right mono">{{ u.firstRechargeMoney }}</td>
                <td class="mono highlight-blue font-bold">{{ u.secondRechargeTime }}</td>
                <td class="text-right mono highlight-blue">{{ u.secondRechargeMoney }}</td>
                <td class="mono highlight-emerald font-bold">{{ u.firstWithdrawTime }}</td>
                <td class="text-right mono highlight-emerald">{{ u.firstWithdrawMoney }}</td>
                <td class="text-right mono">{{ u.rechargeTimes }}</td>
                <td class="text-right mono">{{ u.withdrawTimes }}</td>
                <td class="text-right mono">{{ u.totalRecharge }} / {{ u.totalWithdraw }}</td>
                <td class="mono">{{ u.patronSpeed }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 4. 交叉对比：未进入养客表的当日注册首充用户明细表 -->
      <div v-if="currentAnalysis" class="sub-section">
        <div class="sub-header">
          <span>
            ⚠️ 未进入养客表的当日注册首充用户 ({{ currentAnalysis.targetDate }} — 共
            <b>{{ currentAnalysis.unmatchedFirstDepositUsers?.length ?? 0 }}</b> 人)
          </span>
          <div class="inline-row">
            <span class="sub-note">
              筛选逻辑：在窗口 1 当日注册且首充列表中筛选 `channelSource="Facebook"` 或 `"Instagram"` 的用户，且未出现在窗口 2
              `/v2/user/getUserPatronControlLogList` 全量养客列表中的用户
            </span>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>序号</th>
                <th>会员ID</th>
                <th>会员账号</th>
                <th>注册来源</th>
                <th>注册渠道</th>
                <th>会员层级</th>
                <th>注册时间</th>
                <th>首充时间</th>
                <th class="text-right">首充金额</th>
                <th class="text-right">充值次数</th>
                <th class="text-right">提现次数</th>
                <th class="text-right">总充/提金额</th>
                <th class="text-right">总充提差额</th>
                <th class="text-right">总有效投注</th>
                <th class="text-right">总余额</th>
                <th>最后活跃时间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="
                !currentAnalysis.unmatchedFirstDepositUsers ||
                currentAnalysis.unmatchedFirstDepositUsers.length === 0
              ">
                <td colspan="16" class="empty-cell">
                  {{
                    currentAnalysis.registerTotalCount > 0 &&
                      currentAnalysis.registerTotalCount === currentAnalysis.patronManualOpenCount
                      ? '🎉 当日所有注册首充用户均已进入养客表，无遗漏用户'
                      : '暂无未进养客用户数据（请点击上方「🔍 搜索并分析数据」获取该日期的对比明细）'
                  }}
                </td>
              </tr>
              <tr v-for="u in currentAnalysis.unmatchedFirstDepositUsers" :key="`unmatched-${u.userId}`">
                <td class="mono">{{ u.seq }}</td>
                <td class="mono font-bold highlight-blue">{{ u.userId }}</td>
                <td class="mono">{{ u.account }}</td>
                <td>{{ u.registerSource }}</td>
                <td>{{ u.registerChannelName }}</td>
                <td>{{ u.userTierName }}</td>
                <td class="mono">{{ u.regTime }}</td>
                <td class="mono">{{ u.firstRechargeTime }}</td>
                <td class="text-right mono highlight-emerald">{{ u.firstRechargeMoney }}</td>
                <td class="text-right mono">{{ u.rechargeTimes }}</td>
                <td class="text-right mono">{{ u.withdrawTimes }}</td>
                <td class="text-right mono">{{ u.totalRecharge }} / {{ u.totalWithdraw }}</td>
                <td class="text-right mono font-bold" :class="String(u.totalRechargeSubWithdraw).startsWith('-')
                  ? 'cell-negative'
                  : 'cell-positive'
                  ">
                  {{ u.totalRechargeSubWithdraw }}
                </td>
                <td class="text-right mono">{{ u.totalBet }}</td>
                <td class="text-right mono">{{ u.totalBalance }}</td>
                <td class="mono">{{ u.lastActiveTime }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 4. 窗口 1 当日运营统计报表概览 -->
      <div v-if="currentAnalysis?.dailyReportRow" class="sub-section">
        <div class="sub-header">
          <span>📈 窗口 1 当日运营统计报表 (/report/operationalStatic/dailyOperationReport/list)</span>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>日期</th>
                <th>币种</th>
                <th class="text-right">账号余额</th>
                <th class="text-right">访问量</th>
                <th class="text-right">新增代理(人数)</th>
                <th class="text-right">注册</th>
                <th class="text-right">首充</th>
                <th class="text-right">登录</th>
                <th class="text-right">充值人数</th>
                <th class="text-right">充值次数</th>
                <th class="text-right">提现人数</th>
                <th class="text-right">提现次数</th>
                <th class="text-right">大R玩家(人)</th>
                <th class="text-right">首充金额</th>
                <th class="text-right">充值总额</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="mono">{{ currentAnalysis.dailyReportRow.reportDate }}</td>
                <td>{{ currentAnalysis.dailyReportRow.currencyDesc }}</td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.accountBalance }}</td>
                <td class="text-right mono">
                  {{ currentAnalysis.dailyReportRow.channelLinkUniqueIpCount }}
                </td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.newAgents }}</td>
                <td class="text-right mono">
                  {{ currentAnalysis.dailyReportRow.newMembersRegistered }}
                </td>
                <td class="text-right mono highlight-blue">
                  {{ currentAnalysis.dailyReportRow.firstDepositMembers }}
                </td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.loginMembers }}</td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.depositMembers }}</td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.depositTimes }}</td>
                <td class="text-right mono">
                  {{ currentAnalysis.dailyReportRow.withdrawMembers }}
                </td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.withdrawTimes }}</td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.bigPlayers }}</td>
                <td class="text-right mono">
                  {{ currentAnalysis.dailyReportRow.firstDepositAmount }}
                </td>
                <td class="text-right mono">{{ currentAnalysis.dailyReportRow.totalDeposit }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab3Shared.css"></style>
