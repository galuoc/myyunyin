<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import type { Tab4OddsItem, Tab4ScriptState } from '../../types/browser'
import {
  buildWorksheetXml,
  triggerMultiSheetXlsxDownload,
  type ExcelCellItem,
} from '../tab3/utils/excelExport'

const GAME_TYPE_OPTIONS = [
  { value: '', label: '全部' },
  { value: 'lottery28', label: '28类 (lottery28)' },
  { value: 'quick3', label: '快三 (quick3)' },
  { value: 'aus5', label: '澳洲幸运5 (aus5)' },
  { value: 'aus10', label: '澳洲幸运10 (aus10)' },
  { value: 'marksix', label: '六合彩 (marksix)' },
]

const GAME_TYPE_LABEL_MAP: Record<string, string> = {
  '': '全部',
  lottery28: '28类',
  quick3: '快三',
  aus5: '澳洲幸运5',
  aus10: '澳洲幸运10',
  marksix: '六合彩',
}

const state = ref<Tab4ScriptState>({
  selectedGameType: 'marksix',
  autoRefreshEnabled: false,
  autoRefreshMinutes: 10,
  lastAutoRefreshTime: '',
  lastUserActiveTimestamp: Date.now(),
  isFetching: false,
  fetchProgressText: '待拉取 (选择分类后点击导出赔率列表)',
  fetchedCount: 0,
  totalCount: 0,
  exportedCount: 0,
  importedFileName: '',
  importedTotalCount: 0,
  changedCount: 0,
  diffPreviewList: [],
  onlyUpdateChanged: true,
  isUpdating: false,
  updateProgressCount: 0,
  updateTotalCount: 0,
  updateSuccessCount: 0,
  updateFailCount: 0,
  lastActionText: '就绪',
  errorMessage: '',
  logs: [],
})

const selectedGameTypeInput = ref('marksix')
const refreshMinsInput = ref(10)
const isSavingRefreshCfg = ref(false)
const fileInputRef = ref<HTMLInputElement | null>(null)
const isParsingImport = ref(false)
const isExportCardExpanded = ref(true)
const isImportCardExpanded = ref(true)
const isKeepAliveCardExpanded = ref(true)
const isLogsCardExpanded = ref(false)

const nowTick = ref(Date.now())
let timer: number | null = null
let offListener: (() => void) | null = null

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

const keepAliveCountdown = computed(() => {
  if (!state.value.autoRefreshEnabled) {
    return '已停止 (不会自动请求)'
  }
  const totalSec = Math.max(1, Number(state.value.autoRefreshMinutes) || 10) * 60
  const idleSec = Math.max(
    0,
    Math.floor((nowTick.value - (state.value.lastUserActiveTimestamp || nowTick.value)) / 1000)
  )
  const remainSec = Math.max(0, totalSec - idleSec)
  const m = Math.floor(remainSec / 60)
  const s = remainSec % 60
  return `无操作 ${pad(m)}分${pad(s)}秒 后请求保活`
})

const updateTargetCount = computed(() => {
  if (state.value.onlyUpdateChanged) {
    return state.value.changedCount
  }
  return state.value.importedTotalCount
})

const updateProgressPercent = computed(() => {
  if (!state.value.updateTotalCount || state.value.updateTotalCount <= 0) return 0
  return Math.min(
    100,
    Math.round((state.value.updateProgressCount / state.value.updateTotalCount) * 100)
  )
})

function exportItemsToExcel(items: Tab4OddsItem[], gameType: string) {
  const categoryName = GAME_TYPE_LABEL_MAP[gameType] || gameType || '全部'
  const headerTitles = [
    'ID',
    '游戏分类代码',
    '游戏分类名称',
    '玩法分组',
    '投注项名称',
    '玩法代码',
    '结算赔率(rate)',
    '展示赔率(showRate)',
    '彩种代码(lotteryCode)',
    '分类代码(categoryCode)',
    '英文名(nameEn)',
    '印尼名(nameId)',
    '越南名(nameVi)',
    '项类型(itemType)',
    '幸运号(luckyNumbers)',
    '最大限额(maxAmount)',
    '排序(sort)',
  ]

  const headerRow: ExcelCellItem[] = headerTitles.map((title, idx) => ({
    value: title,
    isHeader: true,
    // 结算赔率与展示赔率列使用醒目的表头样式区分
    headerStyleIdx: idx === 6 || idx === 7 ? 15 : 14,
  }))

  const dataRows: ExcelCellItem[][] = items.map((item) => {
    const gt = String(item.gameType ?? '')
    const gtLabel = GAME_TYPE_LABEL_MAP[gt] || gt
    return [
      { value: String(item.id ?? ''), customStyleIdx: 0 },
      { value: gt, customStyleIdx: 0 },
      { value: gtLabel, customStyleIdx: 0 },
      { value: String(item.groupName ?? ''), customStyleIdx: 0 },
      { value: String(item.item ?? ''), customStyleIdx: 0 },
      { value: String(item.code ?? ''), customStyleIdx: 0 },
      // 结算赔率与展示赔率使用浅黄高亮底色 (s=22) 方便定位修改
      { value: String(item.rate ?? ''), customStyleIdx: 22 },
      { value: String(item.showRate ?? ''), customStyleIdx: 22 },
      { value: item.lotteryCode !== null && item.lotteryCode !== undefined ? String(item.lotteryCode) : '', customStyleIdx: 0 },
      { value: item.categoryCode !== null && item.categoryCode !== undefined ? String(item.categoryCode) : '', customStyleIdx: 0 },
      { value: item.nameEn !== null && item.nameEn !== undefined ? String(item.nameEn) : '', customStyleIdx: 0 },
      { value: item.nameId !== null && item.nameId !== undefined ? String(item.nameId) : '', customStyleIdx: 0 },
      { value: item.nameVi !== null && item.nameVi !== undefined ? String(item.nameVi) : '', customStyleIdx: 0 },
      { value: item.itemType !== null && item.itemType !== undefined ? String(item.itemType) : '', customStyleIdx: 0 },
      { value: item.luckyNumbers !== null && item.luckyNumbers !== undefined ? String(item.luckyNumbers) : '', customStyleIdx: 0 },
      { value: item.maxAmount !== null && item.maxAmount !== undefined ? String(item.maxAmount) : '', customStyleIdx: 0 },
      { value: item.sort !== null && item.sort !== undefined ? String(item.sort) : '', customStyleIdx: 0 },
    ]
  })

  const colWidths = [10, 16, 14, 16, 18, 22, 16, 18, 16, 16, 14, 14, 14, 12, 14, 14, 10]
  const xml = buildWorksheetXml([headerRow, ...dataRows], colWidths, 14, [], 24, 1)

  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const dateTag = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`
  const fileName = `游戏中心赔率表_${categoryName}_${dateTag}.xlsx`

  triggerMultiSheetXlsxDownload([{ name: `赔率列表_${categoryName}`, xml }], fileName)
}

async function handleFetchAndExport() {
  if (state.value.isFetching) return
  const res = await window.browserAPI.tab4.fetchOddsList({
    gameType: selectedGameTypeInput.value,
  })
  if (res?.state) {
    state.value = res.state
  }
  if (res?.ok && Array.isArray(res.items) && res.items.length > 0) {
    exportItemsToExcel(res.items, selectedGameTypeInput.value)
  }
}

function triggerSelectImportFile() {
  fileInputRef.value?.click()
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

async function handleImportFileSelected(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input?.files?.[0]
  if (!file) return

  isParsingImport.value = true
  try {
    const buffer = await file.arrayBuffer()
    const base64Data = arrayBufferToBase64(buffer)
    const res = await window.browserAPI.tab4.parseImportExcel({
      fileName: file.name,
      base64Data,
    })
    if (res?.state) {
      state.value = res.state
    }
  } finally {
    isParsingImport.value = false
    input.value = ''
  }
}

async function handleToggleOnlyChanged(onlyChanged: boolean) {
  const updated = await window.browserAPI.tab4.setOnlyUpdateChanged(onlyChanged)
  state.value = updated
}

async function handleRunBatchUpdate() {
  if (state.value.isUpdating) return
  const updated = await window.browserAPI.tab4.runBatchUpdate({
    onlyUpdateChanged: state.value.onlyUpdateChanged,
  })
  state.value = updated
}

async function handleStopBatchUpdate() {
  const updated = await window.browserAPI.tab4.stopBatchUpdate()
  state.value = updated
}

async function handleClearLogs() {
  const updated = await window.browserAPI.tab4.clearLogs()
  state.value = updated
}

async function handleSaveRefreshMins() {
  isSavingRefreshCfg.value = true
  const mins = Math.max(1, Math.min(1440, Number(refreshMinsInput.value) || 10))
  refreshMinsInput.value = mins
  try {
    const updated = await window.browserAPI.tab4.setAutoRefreshConfig({ minutes: mins })
    state.value = updated
  } finally {
    setTimeout(() => {
      isSavingRefreshCfg.value = false
    }, 900)
  }
}

async function handleToggleKeepAlive() {
  const nextEnabled = !state.value.autoRefreshEnabled
  const mins = Math.max(1, Math.min(1440, Number(refreshMinsInput.value) || 10))
  const updated = await window.browserAPI.tab4.setAutoRefreshConfig({
    enabled: nextEnabled,
    minutes: mins,
  })
  state.value = updated
}

onMounted(async () => {
  const initial = await window.browserAPI.tab4.getState()
  if (initial) {
    state.value = initial
    selectedGameTypeInput.value = initial.selectedGameType ?? 'marksix'
    refreshMinsInput.value = initial.autoRefreshMinutes || 10
  }
  offListener = window.browserAPI.tab4.onStateUpdated((next) => {
    state.value = next
  })
  timer = window.setInterval(() => {
    nowTick.value = Date.now()
  }, 1000)
})

onUnmounted(() => {
  if (offListener) offListener()
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="tab-panel-list">
    <div class="scope-banner tab4-banner">
      <span>🎮 仅在【窗口 4：游戏中心】执行 (赔率导出与批量修改)</span>
    </div>

    <!-- 卡片 1：拉取并导出某个分类的赔率列表 -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isExportCardExpanded = !isExportCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isExportCardExpanded }">▶</span>
          <div>
            <div class="script-name">① 导出赔率列表 (.xlsx)</div>
            <div class="script-file">/plottery/odds/list 分页拉取全部并导出表格</div>
          </div>
        </div>
        <span class="status-badge" :class="state.isFetching ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{ state.isFetching ? '拉取中...' : `已导出 ${state.exportedCount} 条` }}</span>
        </span>
      </div>

      <div v-show="isExportCardExpanded" class="card-body">
        <div class="form-group" style="border-color: rgba(245, 158, 11, 0.35)">
          <div class="form-label">
            <span style="color: #fbbf24; font-weight: 600">选择游戏分类 (gameType)</span>
          </div>
          <select v-model="selectedGameTypeInput" class="select-input">
            <option v-for="opt in GAME_TYPE_OPTIONS" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
        </div>

        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">拉取进度</span>
            <span class="clock-val">{{
              state.totalCount > 0
                ? `${state.fetchedCount} / ${state.totalCount} 条`
                : '等待拉取'
            }}</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">状态说明</span>
            <span class="clock-val ellipsis" :title="state.fetchProgressText">{{
              state.fetchProgressText
            }}</span>
          </div>
        </div>

        <div class="control-row">
          <button
            class="btn btn-apply"
            :disabled="state.isFetching || state.isUpdating"
            @click="handleFetchAndExport"
          >
            {{
              state.isFetching
                ? `正在拉取 (${state.fetchedCount}/${state.totalCount || '?'})...`
                : '拉取并导出赔率 Excel'
            }}
          </button>
        </div>
      </div>
    </div>

    <!-- 卡片 2：导入修改后的表格并逐条修改赔率 -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isImportCardExpanded = !isImportCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isImportCardExpanded }">▶</span>
          <div>
            <div class="script-name">② 导入表格并逐条修改赔率</div>
            <div class="script-file">/plottery/odds/update 修改结算(rate)与展示(showRate)</div>
          </div>
        </div>
        <span
          class="status-badge"
          :class="state.isUpdating || state.importedTotalCount > 0 ? 'running' : 'stopped'"
        >
          <span class="dot"></span>
          <span>{{
            state.isUpdating
              ? `${state.updateProgressCount}/${state.updateTotalCount}`
              : `变动 ${state.changedCount} 条`
          }}</span>
        </span>
      </div>

      <div v-show="isImportCardExpanded" class="card-body">
        <div class="form-group" style="border-color: rgba(56, 189, 248, 0.35)">
          <div class="form-label">
            <span style="color: #38bdf8; font-weight: 600">导入修改后的赔率 Excel / CSV</span>
            <input
              ref="fileInputRef"
              type="file"
              accept=".xlsx,.csv"
              style="display: none"
              @change="handleImportFileSelected"
            />
            <button
              class="mini-save-btn"
              :disabled="isParsingImport || state.isUpdating"
              @click="triggerSelectImportFile"
            >
              {{ isParsingImport ? '解析中...' : '选择表格文件' }}
            </button>
          </div>
          <div class="import-summary-text">
            <template v-if="state.importedFileName">
              📄 当前文件：<b>{{ state.importedFileName }}</b>
              <br />
              共读取 <b>{{ state.importedTotalCount }}</b> 条记录，其中
              <b style="color: #fbbf24">{{ state.changedCount }}</b> 条赔率有变动
            </template>
            <template v-else>
              导出 Excel 后，在表格中修改【结算赔率(rate)】与【展示赔率(showRate)】列，保存后点击右上角「选择表格文件」导入。
            </template>
          </div>
        </div>

        <!-- 修改模式切换：仅修改有变动的赔率 vs 全部逐条重新提交 -->
        <div class="mode-switch-row">
          <button
            type="button"
            class="mode-btn"
            :class="{ active: state.onlyUpdateChanged }"
            :disabled="state.isUpdating"
            @click="handleToggleOnlyChanged(true)"
          >
            仅修改变动行 ({{ state.changedCount }} 条)
          </button>
          <button
            type="button"
            class="mode-btn"
            :class="{ active: !state.onlyUpdateChanged }"
            :disabled="state.isUpdating"
            @click="handleToggleOnlyChanged(false)"
          >
            全部逐条修改 ({{ state.importedTotalCount }} 条)
          </button>
        </div>

        <!-- 变更预览列表 -->
        <div v-if="state.diffPreviewList.length > 0" class="diff-preview-box">
          <div class="diff-header">
            <span>赔率变更预览 (前 {{ state.diffPreviewList.length }} 条)</span>
            <span>结算(rate) / 展示(showRate)</span>
          </div>
          <div class="diff-list">
            <div v-for="d in state.diffPreviewList" :key="d.id" class="diff-item">
              <div class="diff-title">
                <span class="diff-id">#{{ d.id }}</span>
                <span>[{{ d.groupName }}] {{ d.item }}</span>
              </div>
              <div class="diff-rates">
                <span :class="{ changed: d.oldRate !== d.newRate }">
                  结算: {{ d.oldRate }} → <b>{{ d.newRate }}</b>
                </span>
                <span :class="{ changed: d.oldShowRate !== d.newShowRate }">
                  展示: {{ d.oldShowRate }} → <b>{{ d.newShowRate }}</b>
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 逐条修改进度面板 -->
        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">执行进度</span>
            <span class="clock-val">
              {{ state.updateProgressCount }} / {{ state.updateTotalCount }} ({{
                updateProgressPercent
              }}%)
            </span>
          </div>
          <div class="clock-row">
            <span class="clock-label">成功 / 失败</span>
            <span class="clock-val">
              <span style="color: #34d399">成功 {{ state.updateSuccessCount }}</span>
              /
              <span :style="{ color: state.updateFailCount > 0 ? '#f87171' : '#94a3b8' }">
                失败 {{ state.updateFailCount }}
              </span>
            </span>
          </div>
          <div class="clock-row">
            <span class="clock-label">最新状态</span>
            <span class="clock-val ellipsis" :title="state.lastActionText">{{
              state.lastActionText
            }}</span>
          </div>
        </div>

        <div v-if="state.errorMessage" class="err-box">⚠️ {{ state.errorMessage }}</div>

        <div class="control-row">
          <button
            v-if="!state.isUpdating"
            class="btn btn-start"
            :disabled="updateTargetCount === 0 || state.isFetching"
            @click="handleRunBatchUpdate"
          >
            开始逐条修改赔率 ({{ updateTargetCount }} 条)
          </button>
          <button v-else class="btn btn-stop" @click="handleStopBatchUpdate">
            停止修改 ({{ state.updateProgressCount }}/{{ state.updateTotalCount }})
          </button>
        </div>
      </div>
    </div>

    <!-- 卡片 3：无操作接口静默保活脚本 (/dashboard/todayFocus/data) -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isKeepAliveCardExpanded = !isKeepAliveCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isKeepAliveCardExpanded }">▶</span>
          <div>
            <div class="script-name">③ 无操作接口保活 (防会话过期)</div>
            <div class="script-file">静默请求 /dashboard/todayFocus/data 保活</div>
          </div>
        </div>
        <span class="status-badge" :class="state.autoRefreshEnabled ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{
            state.autoRefreshEnabled ? `运行中 (${state.autoRefreshMinutes}分钟)` : '已停止'
          }}</span>
        </span>
      </div>

      <div v-show="isKeepAliveCardExpanded" class="card-body">
        <div class="config-input-row">
          <span>无操作</span>
          <input
            v-model.number="refreshMinsInput"
            class="num-input"
            type="number"
            min="1"
            max="1440"
          />
          <span>分钟请求一次</span>
          <button class="mini-save-btn" @click="handleSaveRefreshMins">
            {{ isSavingRefreshCfg ? '已保存' : '保存设置' }}
          </button>
        </div>

        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">下次保活倒计时</span>
            <span class="clock-val">{{ keepAliveCountdown }}</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">上次保活请求</span>
            <span class="clock-val">{{ state.lastAutoRefreshTime || '暂无' }}</span>
          </div>
        </div>

        <div class="control-row">
          <button
            class="btn"
            :class="state.autoRefreshEnabled ? 'btn-stop' : 'btn-start'"
            @click="handleToggleKeepAlive"
          >
            {{ state.autoRefreshEnabled ? '停止自动保活' : '启动自动保活' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 卡片 4：执行日志 -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isLogsCardExpanded = !isLogsCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isLogsCardExpanded }">▶</span>
          <div>
            <div class="script-name">窗口 4 执行日志</div>
            <div class="script-file">共 {{ state.logs.length }} 条记录</div>
          </div>
        </div>
        <button class="link-btn" @click.stop="handleClearLogs">清空记录</button>
      </div>

      <div v-show="isLogsCardExpanded" class="card-body">
        <div class="log-list">
          <div v-if="!state.logs.length" class="log-empty">暂无执行记录</div>
          <div
            v-for="(item, idx) in state.logs"
            :key="idx"
            class="log-item"
            :class="{ fail: !item.ok }"
          >
            <div class="log-meta">
              <span>{{ item.source }}</span>
              <span>{{ item.timeText }}</span>
            </div>
            <div v-for="(s, sIdx) in item.steps" :key="sIdx" class="log-step">
              <span>{{ s.name }}</span>
              <span :class="s.ok ? 'ok' : 'err'">{{ s.message }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tab4-banner {
  background: rgba(217, 119, 6, 0.16);
  border: 1px solid rgba(245, 158, 11, 0.4);
  color: #fcd34d;
}

.clickable-header {
  cursor: pointer;
  user-select: none;
}

.header-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.collapse-icon {
  font-size: 10px;
  color: #94a3b8;
  transition: transform 0.18s ease;
  display: inline-block;
  flex-shrink: 0;
}

.collapse-icon.open {
  transform: rotate(90deg);
  color: #fbbf24;
}

.card-body {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding-top: 8px;
  border-top: 1px solid #334155;
}

.select-input {
  width: 100%;
  height: 32px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid #475569;
  background: #1e293b;
  color: #f8fafc;
  font-size: 12.5px;
  outline: none;
}

.select-input:focus {
  border-color: #fbbf24;
}

.import-summary-text {
  font-size: 11.5px;
  color: #cbd5e1;
  line-height: 1.55;
}

.mode-switch-row {
  display: flex;
  gap: 6px;
}

.mode-btn {
  flex: 1;
  height: 28px;
  border-radius: 6px;
  border: 1px solid #334155;
  background: #0f172a;
  color: #94a3b8;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
}

.mode-btn.active {
  background: rgba(59, 130, 246, 0.2);
  border-color: #3b82f6;
  color: #60a5fa;
}

.diff-preview-box {
  background: #0f172a;
  border: 1px solid #334155;
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.diff-header {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 600;
  color: #94a3b8;
  padding-bottom: 4px;
  border-bottom: 1px solid #1e293b;
}

.diff-list {
  max-height: 160px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.diff-item {
  font-size: 11px;
  padding: 5px 7px;
  border-radius: 5px;
  background: #1e293b;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.diff-title {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #f8fafc;
  font-weight: 600;
}

.diff-id {
  color: #38bdf8;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.diff-rates {
  display: flex;
  justify-content: space-between;
  color: #94a3b8;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.diff-rates .changed {
  color: #fbbf24;
}

.err-box {
  font-size: 11.5px;
  color: #fca5a5;
  background: rgba(239, 68, 68, 0.15);
  border: 1px solid rgba(239, 68, 68, 0.35);
  border-radius: 6px;
  padding: 7px 9px;
  line-height: 1.45;
}
</style>

