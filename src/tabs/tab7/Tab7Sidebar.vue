<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { Tab7ChangeItem, Tab7ConfigRow, Tab7ScriptState } from '../../types/browser'
import {
  buildWorksheetXml,
  triggerMultiSheetXlsxDownload,
  type ExcelCellItem,
} from '../tab3/utils/excelExport'

/** 窗口 7：PL 游戏配置 赔率 / 单项限红 —— 导出 Excel → 修改 → 导入逐条提交 */

const GAME_TYPE_LABELS: Record<string, string> = {
  lottery28: '28类',
  quick3: '快三',
  aus5: '澳洲幸运5',
  aus10: '澳洲幸运10',
  marksix: '六合彩',
}

const state = ref<Tab7ScriptState>({
  hasToken: false,
  tokenSource: '',
  catalog: [],
  isLoadingCatalog: false,
  isFetching: false,
  fetchProgressText: '',
  fetchedLotteries: 0,
  totalLotteries: 0,
  exportedRows: 0,
  importedFileName: '',
  importedRowCount: 0,
  changes: [],
  isUpdating: false,
  updateProgressCount: 0,
  updateTotalCount: 0,
  updateSuccessCount: 0,
  updateFailCount: 0,
  lastActionText: '就绪',
  errorMessage: '',
  logs: [],
})

const manualTokenInput = ref('')
const gameTypeFilter = ref('')
const selectedCodes = ref<string[]>([])
const fileInputRef = ref<HTMLInputElement | null>(null)
const isParsingImport = ref(false)
const isLogsExpanded = ref(false)
let offListener: (() => void) | null = null

const gameTypeOptions = computed(() => {
  const types = Array.from(new Set(state.value.catalog.map((c) => c.gameType)))
  return types.map((t) => ({ value: t, label: `${GAME_TYPE_LABELS[t] || t} (${t})` }))
})

const visibleLotteries = computed(() =>
  state.value.catalog.filter((c) => !gameTypeFilter.value || c.gameType === gameTypeFilter.value)
)

const pendingCount = computed(() => state.value.changes.filter((c) => c.status !== 'ok').length)
const oddsChangeCount = computed(() => state.value.changes.filter((c) => c.kind === 'odds').length)
const limitChangeCount = computed(() => state.value.changes.filter((c) => c.kind === 'limit').length)

const updatePercent = computed(() =>
  state.value.updateTotalCount > 0
    ? Math.round((state.value.updateProgressCount / state.value.updateTotalCount) * 100)
    : 0
)

function toggleCode(code: string) {
  const sel = selectedCodes.value
  selectedCodes.value = sel.includes(code) ? sel.filter((c) => c !== code) : [...sel, code]
}

function selectVisible() {
  selectedCodes.value = Array.from(new Set([...selectedCodes.value, ...visibleLotteries.value.map((c) => c.lotteryCode)]))
}

async function handleSaveManualToken() {
  state.value = await window.browserAPI.tab7.setManualToken(manualTokenInput.value)
  manualTokenInput.value = ''
}

async function handleLoadCatalog() {
  state.value = await window.browserAPI.tab7.loadCatalog()
}

function exportRowsToExcel(rows: Tab7ConfigRow[]) {
  const titles = [
    '游戏分类(gameType)',
    '分类名称',
    '彩种代码(lotteryCode)',
    '彩种名称',
    '投注项ID(itemId)',
    '分组(group)',
    '投注项(item)',
    '项类型(itemType)',
    '赔率(rate)',
    '展示赔率(showRate)',
    '单项限红(maxAmount)',
  ]
  const EDITABLE_FROM = 8
  const header: ExcelCellItem[] = titles.map((t, i) => ({
    value: t,
    isHeader: true,
    headerStyleIdx: i >= EDITABLE_FROM ? 15 : 14,
  }))
  const body: ExcelCellItem[][] = rows.map((r) =>
    [r.gameType, r.categoryName, r.lotteryCode, r.lotteryName, r.itemId, r.group, r.item, r.itemType, r.rate, r.showRate, r.maxAmount].map(
      (v, i) => ({ value: v ?? '', customStyleIdx: i >= EDITABLE_FROM ? 22 : 0 })
    )
  )
  const xml = buildWorksheetXml([header, ...body], [16, 14, 18, 14, 14, 10, 12, 12, 12, 16, 18], 14, [], 24, 1)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const tag = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`
  triggerMultiSheetXlsxDownload([{ name: '赔率与限红', xml }], `PL游戏赔率限红_${tag}.xlsx`)
}

async function handleExport() {
  if (state.value.isFetching || state.value.isUpdating) return
  const codes = selectedCodes.value.length ? selectedCodes.value : visibleLotteries.value.map((c) => c.lotteryCode)
  const res = await window.browserAPI.tab7.exportConfigs({ lotteryCodes: [...codes] })
  if (res?.ok && res.rows.length > 0) exportRowsToExcel(res.rows)
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

async function handleImportFileSelected(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input?.files?.[0]
  if (!file) return
  isParsingImport.value = true
  try {
    const base64Data = arrayBufferToBase64(await file.arrayBuffer())
    const res = await window.browserAPI.tab7.parseImport({ fileName: file.name, base64Data })
    if (res?.state) state.value = res.state
  } finally {
    isParsingImport.value = false
    input.value = ''
  }
}

async function handleRunUpdate() {
  if (state.value.isUpdating || pendingCount.value === 0) return
  const ok = window.confirm(`确定要提交 ${pendingCount.value} 条修改到线上后台吗？\n（赔率 ${oddsChangeCount.value} 条 / 限红 ${limitChangeCount.value} 条，提交后会自动核对是否生效）`)
  if (!ok) return
  state.value = await window.browserAPI.tab7.runUpdate()
}

async function handleStopUpdate() {
  state.value = await window.browserAPI.tab7.stopUpdate()
}

async function handleClearImport() {
  state.value = await window.browserAPI.tab7.clearImport()
}

async function handleClearLogs() {
  state.value = await window.browserAPI.tab7.clearLogs()
}

function changeText(c: Tab7ChangeItem) {
  if (c.kind === 'limit') return `限红 ${c.oldValue || '-'} → ${c.newValue}`
  const show = c.oldShowRate !== c.newShowRate ? `，展示 ${c.oldShowRate || '-'} → ${c.newShowRate || '-'}` : ''
  return `赔率 ${c.oldValue || '-'} → ${c.newValue}${show}`
}

onMounted(async () => {
  const initial = await window.browserAPI.tab7.getState()
  if (initial) state.value = initial
  offListener = window.browserAPI.tab7.onStateUpdated((next) => {
    state.value = next
  })
})

onUnmounted(() => {
  offListener?.()
})
</script>

<template>
  <div class="tab-panel-list">
    <div class="scope-banner tab7-banner">
      <span>🎯 仅在【窗口 7：PL 游戏配置】执行（赔率 / 单项限红导出与批量修改）</span>
    </div>

    <!-- 登录状态 -->
    <div class="card">
      <div class="card-header">
        <div>
          <div class="script-name">登录状态</div>
          <div class="script-file">先在窗口 7 登录 su.tt9527lo.com 后台</div>
        </div>
        <span class="status-badge" :class="state.hasToken ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{ state.hasToken ? `已获取 Token（${state.tokenSource}）` : '未获取 Token' }}</span>
        </span>
      </div>
      <div class="card-body">
        <div class="hint-text">
          登录后在页面随便点一下（让页面请求一次接口）即可自动识别。识别不到时可把浏览器里复制的 Token 粘到下面（只存在内存，重启失效）。
        </div>
        <div class="config-input-row">
          <input v-model="manualTokenInput" class="text-input" type="password" placeholder="手动粘贴 Bearer Token（可选）" />
          <button class="mini-save-btn" :disabled="!manualTokenInput.trim()" @click="handleSaveManualToken">保存</button>
        </div>
      </div>
    </div>

    <!-- ① 导出 -->
    <div class="card">
      <div class="card-header">
        <div>
          <div class="script-name">① 导出赔率 / 限红 (.xlsx)</div>
          <div class="script-file">/api/game/pl/catalog + /config/detail</div>
        </div>
        <span class="status-badge" :class="state.isFetching ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{ state.isFetching ? `拉取中 ${state.fetchedLotteries}/${state.totalLotteries}` : `已导出 ${state.exportedRows} 行` }}</span>
        </span>
      </div>
      <div class="card-body">
        <div class="control-row">
          <button class="btn btn-apply" :disabled="state.isLoadingCatalog || state.isFetching" @click="handleLoadCatalog">
            {{ state.isLoadingCatalog ? '加载中...' : state.catalog.length ? `刷新彩种目录（${state.catalog.length} 个）` : '加载彩种目录' }}
          </button>
        </div>

        <template v-if="state.catalog.length">
          <select v-model="gameTypeFilter" class="select-input">
            <option value="">全部分类（{{ state.catalog.length }} 个彩种）</option>
            <option v-for="o in gameTypeOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
          <div class="lottery-actions">
            <button class="link-btn" @click="selectVisible">全选当前分类</button>
            <button class="link-btn" @click="selectedCodes = []">清空</button>
            <span class="muted">已选 {{ selectedCodes.length }} 个（不选 = 导出当前分类全部）</span>
          </div>
          <div class="lottery-list">
            <label v-for="c in visibleLotteries" :key="c.lotteryCode" class="lottery-item">
              <input type="checkbox" :checked="selectedCodes.includes(c.lotteryCode)" @change="toggleCode(c.lotteryCode)" />
              <span class="lottery-name">{{ c.lotteryName }}</span>
              <span class="muted mono">{{ c.lotteryCode }}</span>
            </label>
          </div>
          <div class="control-row">
            <button class="btn btn-apply" :disabled="state.isFetching || state.isUpdating" @click="handleExport">
              {{ state.isFetching ? `正在拉取 ${state.fetchedLotteries}/${state.totalLotteries}...` : `导出 Excel（${selectedCodes.length || visibleLotteries.length} 个彩种）` }}
            </button>
          </div>
        </template>
        <div v-if="state.fetchProgressText" class="hint-text">{{ state.fetchProgressText }}</div>
      </div>
    </div>

    <!-- ② 导入并修改 -->
    <div class="card">
      <div class="card-header">
        <div>
          <div class="script-name">② 导入表格并逐条修改</div>
          <div class="script-file">odds/save（赔率）· item-limit/save（单项限红）</div>
        </div>
        <span class="status-badge" :class="state.isUpdating || state.changes.length ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{ state.isUpdating ? `${state.updateProgressCount}/${state.updateTotalCount}` : `待改 ${pendingCount} 条` }}</span>
        </span>
      </div>
      <div class="card-body">
        <div class="form-group">
          <div class="form-label">
            <span style="color: #38bdf8; font-weight: 600">导入修改后的 Excel / CSV</span>
            <input ref="fileInputRef" type="file" accept=".xlsx,.csv" style="display: none" @change="handleImportFileSelected" />
            <button class="mini-save-btn" :disabled="isParsingImport || state.isUpdating || state.isFetching" @click="fileInputRef?.click()">
              {{ isParsingImport ? '核对中...' : '选择表格文件' }}
            </button>
          </div>
          <div class="hint-text">
            <template v-if="state.importedFileName">
              📄 {{ state.importedFileName }}：读取 {{ state.importedRowCount }} 行，赔率变动
              <b class="warn">{{ oddsChangeCount }}</b> 条、限红变动 <b class="warn">{{ limitChangeCount }}</b> 条
              <button class="link-btn" :disabled="state.isUpdating" @click="handleClearImport">清除</button>
            </template>
            <template v-else>
              只改黄色的三列：赔率(rate)、展示赔率(showRate)、单项限红(maxAmount)。留空 = 不改。导入时会先拉线上最新值对比，只提交真正有变化的行。
            </template>
          </div>
        </div>

        <div v-if="state.changes.length" class="diff-list">
          <div v-for="c in state.changes" :key="c.key" class="diff-item" :class="c.status">
            <div class="diff-title">
              <span>{{ c.lotteryName }} · {{ c.item }}</span>
              <span class="muted mono">#{{ c.itemId }}</span>
            </div>
            <div class="diff-desc">{{ changeText(c) }}</div>
            <div v-if="c.message" class="diff-msg">{{ c.status === 'fail' ? '❌' : c.status === 'ok' ? '✅' : '' }} {{ c.message }}</div>
          </div>
        </div>

        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">执行进度</span>
            <span class="clock-val">{{ state.updateProgressCount }} / {{ state.updateTotalCount }}（{{ updatePercent }}%）</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">成功 / 失败</span>
            <span class="clock-val">
              <span style="color: #34d399">{{ state.updateSuccessCount }}</span> /
              <span :style="{ color: state.updateFailCount ? '#f87171' : '#94a3b8' }">{{ state.updateFailCount }}</span>
            </span>
          </div>
          <div class="clock-row">
            <span class="clock-label">最新状态</span>
            <span class="clock-val ellipsis" :title="state.lastActionText">{{ state.lastActionText }}</span>
          </div>
        </div>

        <div v-if="state.errorMessage" class="err-box">⚠️ {{ state.errorMessage }}</div>

        <div class="control-row">
          <button v-if="!state.isUpdating" class="btn btn-start" :disabled="pendingCount === 0 || state.isFetching" @click="handleRunUpdate">
            开始逐条修改（{{ pendingCount }} 条）
          </button>
          <button v-else class="btn btn-stop" @click="handleStopUpdate">
            停止（{{ state.updateProgressCount }}/{{ state.updateTotalCount }}）
          </button>
        </div>
      </div>
    </div>

    <!-- 日志 -->
    <div class="card">
      <div class="card-header clickable-header" @click="isLogsExpanded = !isLogsExpanded">
        <div>
          <div class="script-name">窗口 7 执行日志</div>
          <div class="script-file">共 {{ state.logs.length }} 条记录</div>
        </div>
        <button class="link-btn" @click.stop="handleClearLogs">清空记录</button>
      </div>
      <div v-show="isLogsExpanded" class="card-body">
        <div class="log-list">
          <div v-if="!state.logs.length" class="log-empty">暂无执行记录</div>
          <div v-for="(item, idx) in state.logs" :key="idx" class="log-item" :class="{ fail: !item.ok }">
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
.tab7-banner {
  background: rgba(219, 39, 119, 0.16);
  border: 1px solid rgba(236, 72, 153, 0.4);
  color: #f9a8d4;
}
.clickable-header {
  cursor: pointer;
  user-select: none;
}
.card-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid #334155;
}
.hint-text {
  font-size: 11.5px;
  color: #cbd5e1;
  line-height: 1.55;
}
.text-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid #475569;
  background: #1e293b;
  color: #f8fafc;
  font-size: 12px;
  outline: none;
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
.lottery-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
}
.lottery-list {
  max-height: 200px;
  overflow-y: auto;
  background: #0f172a;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 4px;
}
.lottery-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 4px;
  font-size: 12px;
  color: #e2e8f0;
  cursor: pointer;
}
.lottery-item:hover {
  background: #1e293b;
}
.lottery-name {
  flex: 1;
}
.muted {
  color: #94a3b8;
  font-size: 11px;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.warn {
  color: #fbbf24;
}
.diff-list {
  max-height: 240px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.diff-item {
  font-size: 11px;
  padding: 5px 7px;
  border-radius: 5px;
  background: #1e293b;
  border-left: 3px solid #fbbf24;
}
.diff-item.ok {
  border-left-color: #34d399;
}
.diff-item.fail {
  border-left-color: #f87171;
}
.diff-title {
  display: flex;
  justify-content: space-between;
  color: #f8fafc;
  font-weight: 600;
}
.diff-desc {
  color: #fbbf24;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  margin-top: 2px;
}
.diff-msg {
  color: #94a3b8;
  margin-top: 2px;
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
