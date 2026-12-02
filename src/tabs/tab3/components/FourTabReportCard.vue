<script setup lang="ts">
import { ref, computed } from 'vue'
import type { Tab3CustomState, Tab3BackendDailyReportItem } from '../../../types/browser'
import { getUtc7DateByOffset } from '../utils/formatters'
import {
  computeDailyOpRows,
  computeDailyOpSummary,
  computeBonusTableRows,
  computeBonusTableSummary,
  exportFourTabExcel,
} from '../utils/fourTabComputations'
import RawOpMappingPanel from './four-tab/RawOpMappingPanel.vue'
import Report1DailyOpTable from './four-tab/Report1DailyOpTable.vue'
import Report2DataCategoryTable from './four-tab/Report2DataCategoryTable.vue'
import Report3BonusTable from './four-tab/Report3BonusTable.vue'
import Report4RechargeChannelTable from './four-tab/Report4RechargeChannelTable.vue'

const props = defineProps<{
  state: Tab3CustomState
}>()

const emit = defineEmits<{
  (e: 'update:state', next: Tab3CustomState): void
}>()

const isExpanded = ref(false)
const opStartDate = ref(getUtc7DateByOffset(-1))
const opEndDate = ref(getUtc7DateByOffset(-1))
const currentUtc7Month = getUtc7DateByOffset(-1).slice(0, 7)
const selectedMonth = ref<string>(currentUtc7Month)
const showRawOpMapping = ref(false)
const selectedRawOpDate = ref('')

const availableMonths = computed(() => {
  const countMap = new Map<string, number>()
  countMap.set(currentUtc7Month, 0)
  for (const item of props.state.dailyOpHistory || []) {
    const m = String(item.reportDate || '').slice(0, 7)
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

const filteredDailyOpHistory = computed(() => {
  const all = props.state.dailyOpHistory || []
  if (selectedMonth.value === 'all') return all
  return all.filter((item) => String(item.reportDate || '').startsWith(selectedMonth.value))
})

const filteredDataCategoryHistory = computed(() => {
  const all = props.state.dataCategoryHistory || []
  if (selectedMonth.value === 'all') return all
  return all.filter((item) => String(item.reportDate || '').startsWith(selectedMonth.value))
})

const filteredRechargeChannelHistory = computed(() => {
  const all = props.state.rechargeChannelHistory || []
  if (selectedMonth.value === 'all') return all
  return all.filter((item) => String(item.reportDate || '').startsWith(selectedMonth.value))
})

const dailyOpComputedRows = computed(() =>
  computeDailyOpRows(filteredDailyOpHistory.value)
)

const dailyOpSummary = computed(() => computeDailyOpSummary(dailyOpComputedRows.value))

const bonusTableRows = computed(() =>
  computeBonusTableRows(dailyOpComputedRows.value, filteredDataCategoryHistory.value)
)

const bonusTableSummary = computed(() => computeBonusTableSummary(bonusTableRows.value))

const currentRawOpItem = computed<Tab3BackendDailyReportItem | null>(() => {
  const list = filteredDailyOpHistory.value
  if (list.length === 0) return null
  if (selectedRawOpDate.value) {
    const found = list.find((r) => r.reportDate === selectedRawOpDate.value)
    if (found) return found
  }
  return list[0]
})

async function handleFetchDailyOpReport() {
  const startMonth = String(opStartDate.value || '').slice(0, 7)
  if (/^\d{4}-\d{2}$/.test(startMonth)) {
    selectedMonth.value = startMonth
  }
  const updated = await window.browserAPI.tab3.fetchDailyOpReport({
    startDate: opStartDate.value,
    endDate: opEndDate.value,
  })
  emit('update:state', updated)
  if (updated.dailyOpHistory.length > 0 && !selectedRawOpDate.value) {
    selectedRawOpDate.value = updated.dailyOpHistory[0].reportDate
  }
}

async function handleManualFieldBlur(payload: {
  reportDate: string
  field: 'adCost' | 'otherTrafficCost' | 'withdrawFee'
  event: Event
}) {
  const inputEl = payload.event.target as HTMLInputElement
  const rawStr = inputEl.value.trim()
  const parsed = rawStr === '' ? null : Number(rawStr.replace(/,/g, ''))
  const safeVal = parsed !== null && Number.isFinite(parsed) ? parsed : null

  const req: {
    reportDate: string
    adCost?: number | null
    otherTrafficCost?: number | null
    withdrawFee?: number | null
  } = { reportDate: payload.reportDate }
  req[payload.field] = safeVal

  const updated = await window.browserAPI.tab3.updateDailyOpManual(req)
  emit('update:state', updated)
}

function handleDownloadFourTabExcel() {
  exportFourTabExcel({
    dailyOpRows: dailyOpComputedRows.value,
    dailyOpSummary: dailyOpSummary.value,
    dataCategoryHistory: filteredDataCategoryHistory.value,
    bonusRows: bonusTableRows.value,
    bonusSummary: bonusTableSummary.value,
    rechargeChannelHistory: filteredRechargeChannelHistory.value,
    startDate: opStartDate.value,
    endDate: opEndDate.value,
  })
}
</script>

<template>
  <div class="collapsible-card">
    <div class="collapsible-header" @click="isExpanded = !isExpanded">
      <div class="header-left">
        <span class="collapse-arrow" :class="{ expanded: isExpanded }">▶</span>
        <span class="card-badge primary">4-Tab 运营报表</span>
        <h3>
          后台日运营报表 (含 4 个 Excel Tab：后台日运营报表 / 数据分类 / 奖金表 / 充值渠道数据)
        </h3>
      </div>
      <div class="header-right">
        <span class="header-status" :class="{ busy: state.isFetchingDailyOpReport }">
          {{ state.dailyOpStepText }}
        </span>
        <span class="expand-hint">{{ isExpanded ? '收起' : '展开报表' }}</span>
      </div>
    </div>

    <div v-show="isExpanded" class="collapsible-body">
      <div class="search-bar">
        <div class="form-item">
          <label>查询日期范围 (UTC+7)</label>
          <div class="inline-row">
            <input v-model="opStartDate" type="date" class="form-input" />
            <span class="date-sep">→</span>
            <input v-model="opEndDate" type="date" class="form-input" />
          </div>
        </div>

        <div class="form-item">
          <label>缓存历史月份</label>
          <select v-model="selectedMonth" class="form-select">
            <option
              v-for="m in availableMonths"
              :key="m.month"
              :value="m.month"
            >
              {{ m.month }}{{ m.isCurrent ? ' (本月)' : '' }} — 已缓存 {{ m.count }} 天
            </option>
            <option value="all">
              全部月份 — 共 {{ (state.dailyOpHistory || []).length }} 天
            </option>
          </select>
        </div>

        <div class="form-actions">
          <button
            class="btn btn-primary"
            :disabled="state.isFetchingDailyOpReport"
            @click="handleFetchDailyOpReport"
          >
            {{
              state.isFetchingDailyOpReport
                ? '⏳ 正在拉取运营与留存报表...'
                : '🔍 搜索并拉取数据'
            }}
          </button>
          <button
            class="btn btn-secondary"
            :disabled="dailyOpComputedRows.length === 0"
            @click="handleDownloadFourTabExcel"
          >
            📥 导出 4-Tab Excel (.xlsx)
          </button>
          <button
            v-if="currentRawOpItem"
            class="btn btn-secondary"
            @click="showRawOpMapping = !showRawOpMapping"
          >
            {{ showRawOpMapping ? '🔼 收起接口原始36项映射' : '📋 查看接口原始36项数据映射' }}
          </button>
          <span v-if="dailyOpComputedRows.length > 0" class="cache-hit-badge">
            ✓ 当前月份展示 {{ dailyOpComputedRows.length }} 天数据
          </span>
        </div>
      </div>

      <div v-if="state.dailyOpError" class="error-banner">
        ⚠️ {{ state.dailyOpError }}
      </div>

      <!-- 接口原始 36 项字段对应核对面板 -->
      <RawOpMappingPanel
        v-if="showRawOpMapping && currentRawOpItem"
        :item="currentRawOpItem"
        :history="filteredDailyOpHistory"
        :selected-date="selectedRawOpDate || currentRawOpItem.reportDate"
        @update:selected-date="selectedRawOpDate = $event"
      />

      <!-- 报表一：后台日运营报表 -->
      <Report1DailyOpTable
        :rows="dailyOpComputedRows"
        :summary="dailyOpSummary"
        :selected-date="selectedRawOpDate"
        @update:selected-date="selectedRawOpDate = $event"
        @manual-blur="handleManualFieldBlur"
      />

      <!-- 报表二：数据分类 -->
      <Report2DataCategoryTable
        :history="filteredDataCategoryHistory"
        :selected-date="selectedRawOpDate"
        @update:selected-date="selectedRawOpDate = $event"
      />

      <!-- 报表三：奖金表 -->
      <Report3BonusTable
        :rows="bonusTableRows"
        :summary="bonusTableSummary"
        :selected-date="selectedRawOpDate"
        @update:selected-date="selectedRawOpDate = $event"
      />

      <!-- 报表四：充值渠道数据 -->
      <Report4RechargeChannelTable
        :rows="filteredRechargeChannelHistory"
        :selected-date="selectedRawOpDate"
        @update:selected-date="selectedRawOpDate = $event"
      />
    </div>
  </div>
</template>

<style scoped src="../styles/tab3Shared.css"></style>
