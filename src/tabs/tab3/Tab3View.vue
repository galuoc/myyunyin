<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import type { Tab3CustomState } from '../../types/browser'
import { getUtc7DateByOffset } from './utils/formatters'
import FourTabReportCard from './components/FourTabReportCard.vue'
import FirstDepositPatronCard from './components/FirstDepositPatronCard.vue'
import PatronLogsCard from './components/PatronLogsCard.vue'

const state = ref<Tab3CustomState>({
  notes: '',
  lastActionText: '待查询 (展开面板点击搜索后拉取)',
  queryConfig: {
    startDate: getUtc7DateByOffset(-1),
    endDate: getUtc7DateByOffset(-1),
    agentId: '106001',
    pageSize: 50,
    statusFilter: 'both',
  },
  isFetching: false,
  currentPage: 0,
  totalPages: 0,
  apiTotalCount: 0,
  fetchedRawCount: 0,
  matchedCount: 0,
  conditionCloseCount: 0,
  manualOpenCount: 0,
  utc7RangeText: '',
  utc0RangeText: '',
  lastFetchTimeText: '',
  errorMessage: '',
  rows: [],
  isAnalyzingReport: false,
  analysisStepText: '待查询 (点击搜索后拉取 Tab 1 与 Tab 2 数据)',
  analysisProgressPercent: 0,
  analysisError: '',
  analysisResult: null,
  analysisHistory: [],
  isFetchingDailyOpReport: false,
  dailyOpStepText: '待查询 (选择日期范围点击搜索拉取运营报表、留存报表、数据分类与充值渠道数据)',
  dailyOpError: '',
  dailyOpHistory: [],
  dataCategoryHistory: [],
  rechargeChannelHistory: [],
})

let offListener: (() => void) | null = null

function handleUpdateState(next: Tab3CustomState) {
  state.value = next
}

onMounted(async () => {
  const initial = await window.browserAPI.tab3.getState()
  state.value = initial

  offListener = window.browserAPI.tab3.onStateUpdated((next) => {
    state.value = next
  })
})

onUnmounted(() => {
  if (offListener) offListener()
})
</script>

<template>
  <div class="tab3-page">
    <div class="tab3-container">
      <!-- 卡片 0：4-Tab 综合运营报表 (后台日运营报表 / 数据分类 / 奖金表 / 成功率分布图) -->
      <FourTabReportCard :state="state" @update:state="handleUpdateState" />

      <!-- 卡片 1：2.xlsx 首存养客综合数据分析报表 -->
      <FirstDepositPatronCard :state="state" @update:state="handleUpdateState" />

      <!-- 卡片 2：窗口 2 养客操作记录 (UTC+7) 查询面板 -->
      <PatronLogsCard :state="state" @update:state="handleUpdateState" />
    </div>
  </div>
</template>

<style scoped>
.tab3-page {
  flex: 1;
  height: 100%;
  background: #0b1120;
  color: #f8fafc;
  padding: 16px 20px;
  overflow-y: auto;
  text-align: left;
}

.tab3-container {
  max-width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
</style>
