<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import type { Tab3CustomState, PatronStatusFilter } from '../../../types/browser'
import { getUtc7DateByOffset } from '../utils/formatters'
import { escapeCsvCell } from '../utils/excelExport'

const props = defineProps<{
  state: Tab3CustomState
}>()

const emit = defineEmits<{
  (e: 'update:state', next: Tab3CustomState): void
}>()

const isExpanded = ref(false)
const startDate = ref(getUtc7DateByOffset(-1))
const endDate = ref(getUtc7DateByOffset(-1))
const agentId = ref('106001')
const pageSize = ref(50)
const statusFilter = ref<PatronStatusFilter>('both')
const keyword = ref('')
const showSeconds = ref(false)

watch(
  () => props.state.queryConfig,
  (cfg) => {
    if (cfg) {
      agentId.value = cfg.agentId ?? '106001'
      pageSize.value = cfg.pageSize || 50
      statusFilter.value = cfg.statusFilter || 'both'
    }
  },
  { immediate: true, deep: true }
)

const filteredPatronRows = computed(() => {
  const list = props.state.rows || []
  const kw = keyword.value.trim().toLowerCase()
  return list
    .filter((row) => {
      if (statusFilter.value === 'both' && row.opType !== 3 && row.opType !== 1) return false
      if (statusFilter.value === 'condition_close' && row.opType !== 3) return false
      if (statusFilter.value === 'manual_open' && row.opType !== 1) return false
      if (!kw) return true
      return (
        row.platformId.toLowerCase().includes(kw) ||
        row.platformNickname.toLowerCase().includes(kw) ||
        row.playerId.toLowerCase().includes(kw) ||
        row.merchant.toLowerCase().includes(kw) ||
        row.opTypeText.toLowerCase().includes(kw)
      )
    })
    .map((row, index) => ({
      ...row,
      displaySeq: index + 1,
    }))
})

const patronProgressPercent = computed(() => {
  if (!props.state.totalPages || props.state.totalPages <= 0) return 0
  return Math.min(100, Math.round((props.state.currentPage / props.state.totalPages) * 100))
})

async function handleFetchPatronLogs() {
  const updated = await window.browserAPI.tab3.fetchPatronLogs({
    startDate: startDate.value,
    endDate: endDate.value,
    agentId: agentId.value.trim(),
    pageSize: Number(pageSize.value) || 50,
    statusFilter: statusFilter.value,
  })
  emit('update:state', updated)
}

async function handleStopPatronFetch() {
  const updated = await window.browserAPI.tab3.stopFetch()
  emit('update:state', updated)
}

function downloadPatronCsv() {
  if (filteredPatronRows.value.length === 0) return

  const headers = [
    '序号',
    '操作类型',
    '操作时间',
    '商户',
    '平台ID',
    '平台昵称',
    '玩家ID',
    '养客速度',
    '预设养客额度',
    '实际养客金额',
    '养客期间注单数',
    '成功触发养客注单数',
  ]
  const rows = [headers.join(',')]
  for (const r of filteredPatronRows.value) {
    rows.push(
      [
        r.displaySeq,
        escapeCsvCell(r.opTypeText),
        escapeCsvCell(showSeconds.value ? r.operationTimeUtc7Full : r.operationTimeUtc7),
        escapeCsvCell(r.merchant),
        escapeCsvCell(r.platformId),
        escapeCsvCell(r.platformNickname),
        escapeCsvCell(r.playerId),
        escapeCsvCell(r.patronSpeed),
        escapeCsvCell(r.presetAmount),
        escapeCsvCell(r.actualAmount),
        escapeCsvCell(r.betCount),
        escapeCsvCell(r.successBetCount),
      ].join(',')
    )
  }
  const csvContent = '\uFEFF' + rows.join('\n')
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `养客操作记录_${startDate.value}_${endDate.value}.csv`
  link.click()
  URL.revokeObjectURL(url)
}
</script>

<template>
  <div class="collapsible-card">
    <div class="collapsible-header" @click="isExpanded = !isExpanded">
      <div class="header-left">
        <span class="collapse-arrow" :class="{ expanded: isExpanded }">▶</span>
        <span class="card-badge secondary">窗口 2 明细</span>
        <h3>养客操作记录查询 (接口 UTC+0 自动转 UTC+7 分页拉取)</h3>
      </div>
      <div class="header-right">
        <span class="header-status" :class="{ busy: state.isFetching }">
          {{ state.lastActionText }}
        </span>
        <span class="expand-hint">{{ isExpanded ? '收起' : '展开搜索' }}</span>
      </div>
    </div>

    <div v-show="isExpanded" class="collapsible-body">
      <div class="search-bar">
        <div class="form-item">
          <label>日期选择 (UTC+7 00:00~23:59)</label>
          <div class="inline-row">
            <input v-model="startDate" type="date" class="form-input" />
            <span class="date-sep">→</span>
            <input v-model="endDate" type="date" class="form-input" />
          </div>
        </div>

        <div class="form-item">
          <label>商户 (agent_id)</label>
          <select v-model="agentId" class="form-select">
            <option value="106001">【106001】 md_idr (201)</option>
            <option value="106124">【106124】 106站点</option>
            <option value="">全部商户</option>
          </select>
        </div>

        <div class="form-item">
          <label>操作类型状态</label>
          <select v-model="statusFilter" class="form-select">
            <option value="both">达成条件关闭 + 手动开启 (默认)</option>
            <option value="condition_close">仅 达成条件关闭</option>
            <option value="manual_open">仅 手动开启</option>
            <option value="all">全部状态</option>
          </select>
        </div>

        <div class="form-item">
          <label>单页条数</label>
          <select v-model.number="pageSize" class="form-select">
            <option :value="50">50 / 页</option>
            <option :value="100">100 / 页</option>
            <option :value="20">20 / 页</option>
          </select>
        </div>

        <div class="form-item">
          <label>页内筛选</label>
          <input
            v-model="keyword"
            type="text"
            class="form-input"
            placeholder="搜平台ID / 昵称 / 玩家ID..."
          />
        </div>

        <div class="form-actions">
          <button v-if="!state.isFetching" class="btn btn-primary" @click="handleFetchPatronLogs">
            🔍 搜索
          </button>
          <button v-else class="btn btn-danger" @click="handleStopPatronFetch">
            ■ 停止 ({{ state.currentPage }}/{{ state.totalPages }})
          </button>
          <button
            class="btn btn-secondary"
            :disabled="filteredPatronRows.length === 0"
            @click="downloadPatronCsv"
          >
            导出 CSV
          </button>
        </div>
      </div>

      <div class="meta-bar">
        <div class="meta-left">
          <span><strong>目标时间段 (UTC+7):</strong> {{ state.utc7RangeText || '--' }}</span>
          <span class="meta-divider">|</span>
          <span class="muted">
            <strong>对应接口 (UTC+0):</strong> {{ state.utc0RangeText || '--' }}
          </span>
        </div>
        <div class="meta-right">
          <span>
            符合条件: <b>{{ filteredPatronRows.length }}</b> 条 (达成条件关闭:
            <b>{{ state.conditionCloseCount }}</b> / 手动开启: <b>{{ state.manualOpenCount }}</b>)
          </span>
          <label class="sec-toggle">
            <input v-model="showSeconds" type="checkbox" />
            <span>显示秒数</span>
          </label>
        </div>
      </div>

      <div v-if="state.isFetching" class="progress-track">
        <div class="progress-fill" :style="{ width: `${patronProgressPercent}%` }"></div>
      </div>

      <div v-if="state.errorMessage" class="error-banner">
        ⚠️ {{ state.errorMessage }}
      </div>

      <div class="table-scroll max-h-table">
        <table class="data-table">
          <thead>
            <tr>
              <th class="col-seq">序号</th>
              <th>操作类型</th>
              <th>操作时间 (UTC+7)</th>
              <th>商户</th>
              <th>平台ID</th>
              <th>平台昵称</th>
              <th>玩家ID</th>
              <th>养客速度</th>
              <th class="text-right">预设养客额度</th>
              <th class="text-right">实际养客金额</th>
              <th class="text-right">养客期间注单数</th>
              <th class="text-right">成功触发养客注单数</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredPatronRows.length === 0">
              <td colspan="12" class="empty-cell">
                {{
                  state.isFetching
                    ? '正在一页页拉取并解密接口数据，请稍候...'
                    : '默认不自动拉取数据，请点击上方「🔍 搜索」按钮查询'
                }}
              </td>
            </tr>
            <tr v-for="row in filteredPatronRows" :key="row.id">
              <td class="col-seq">{{ row.displaySeq }}</td>
              <td>
                <span
                  class="op-tag"
                  :class="{
                    'op-close': row.opType === 3,
                    'op-open': row.opType === 1,
                  }"
                >
                  {{ row.opTypeText }}
                </span>
              </td>
              <td class="mono" :title="`原始 UTC+0 时间: ${row.operationTimeUtc0}`">
                {{ showSeconds ? row.operationTimeUtc7Full : row.operationTimeUtc7 }}
              </td>
              <td class="mono">{{ row.merchant }}</td>
              <td class="mono">{{ row.platformId }}</td>
              <td class="col-nick" :title="row.platformNickname">{{ row.platformNickname }}</td>
              <td class="mono">{{ row.playerId }}</td>
              <td>{{ row.patronSpeed }}</td>
              <td class="text-right mono">{{ row.presetAmount }}</td>
              <td class="text-right mono highlight-emerald">{{ row.actualAmount }}</td>
              <td class="text-right mono">{{ row.betCount }}</td>
              <td class="text-right mono">{{ row.successBetCount }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab3Shared.css"></style>

