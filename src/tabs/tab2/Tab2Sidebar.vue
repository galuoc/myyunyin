<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import type { Tab2ScriptState, Tab2RequestResult } from '../../types/browser'

const state = ref<Tab2ScriptState>({
  enabled: false,
  lastRunText: '',
  token: '',
  lastTestResult: null,
  logs: [],
})

const method = ref<'GET' | 'POST'>('GET')
const url = ref('/v2/user/getUserPatronControlLogList')
const paramsText = ref(
  '{\n  "page": 1,\n  "size": 50,\n  "agent_id": 106001,\n  "start_time": 1794330000,\n  "end_time": 1794416399,\n  "type": 14\n}'
)
const dataText = ref('{\n  "page": 1,\n  "size": 50\n}')
const tokenInput = ref('')
const tokenStatusMsg = ref('')

const isRunning = ref(false)
const activeResultTab = ref<'decrypted' | 'envelope' | 'raw'>('decrypted')

// PP / PG 游戏限红 Excel 批量修改
const ppFileInputRef = ref<HTMLInputElement | null>(null)
const ppAgentId = ref<number | ''>('')
const isImportingPpExcel = ref(false)
const showPpUnmatched = ref(false)

const PP_MERCHANT_OPTIONS = [
  { id: 106001, label: '【106001】 md_idr' },
  { id: 106124, label: '【106124】 5x_yue' },
]

const ppState = computed(() => state.value.ppBetLimit)
const ppProgressPercent = computed(() => {
  const pp = ppState.value
  if (!pp || !pp.totalToRun) return 0
  return Math.min(100, Math.round((pp.currentIndex / pp.totalToRun) * 100))
})

function triggerPpExcelUpload() {
  ppFileInputRef.value?.click()
}

function handlePpExcelSelected(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input?.files?.[0]
  if (!file) return
  isImportingPpExcel.value = true
  const reader = new FileReader()
  reader.onload = async () => {
    try {
      const dataUrl = String(reader.result || '')
      const base64Data = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl
      const res = await window.browserAPI.tab2.ppParseExcel({
        fileName: file.name,
        base64Data,
      })
      if (res?.state) {
        state.value = res.state
      }
    } finally {
      isImportingPpExcel.value = false
      input.value = ''
    }
  }
  reader.onerror = () => {
    isImportingPpExcel.value = false
    input.value = ''
  }
  reader.readAsDataURL(file)
}

async function handlePpPreviewFirst3() {
  if (!ppAgentId.value) return
  state.value = await window.browserAPI.tab2.ppPreviewFirst3({
    agentId: Number(ppAgentId.value),
    token: tokenInput.value.trim(),
  })
}

async function handlePpRunBatch(mode: 'first3' | 'all') {
  if (!ppAgentId.value) return
  state.value = await window.browserAPI.tab2.ppRunBatch({
    mode,
    agentId: Number(ppAgentId.value),
    token: tokenInput.value.trim(),
  })
}

async function handlePpStopBatch() {
  state.value = await window.browserAPI.tab2.ppStopBatch()
}

// cURL 请求参数 & 接口返回数据解密 (支持 v2 g=2 与 v1)
const curlInput = ref('')
const capturedRawInput = ref('')
const curlResponseStatus = ref(200)
const curlDecryptResult = ref<any>(null)
const activeCurlTab = ref<'request' | 'response' | 'full'>('request')
const isDecryptingCaptured = ref(false)
const copiedCurlTip = ref(false)

let offListener: (() => void) | null = null

const latestResult = computed<Tab2RequestResult | null>(() => state.value.lastTestResult)

const formattedDecryptedJson = computed(() => {
  if (!latestResult.value) return ''
  try {
    return JSON.stringify(latestResult.value.decryptedData, null, 2)
  } catch {
    return String(latestResult.value.decryptedData)
  }
})

const formattedEnvelopeJson = computed(() => {
  if (!latestResult.value) return ''
  return JSON.stringify(
    {
      innerPlaintext: latestResult.value.innerPlaintext,
      requestEnvelope: latestResult.value.requestEnvelope,
    },
    null,
    2
  )
})

const formattedRawResponseJson = computed(() => {
  if (!latestResult.value) return ''
  return JSON.stringify(latestResult.value.rawEncryptedResponse, null, 2)
})

async function handleToggleEnabled() {
  state.value = await window.browserAPI.tab2.setEnabled(!state.value.enabled)
}

async function handleExtractToken() {
  tokenStatusMsg.value = '正在从窗口2提取 Token...'
  const res = await window.browserAPI.tab2.extractToken()
  if (res.token) {
    tokenInput.value = res.token
  }
  tokenStatusMsg.value = res.message
}

async function handleSendTestRequest() {
  isRunning.value = true
  tokenStatusMsg.value = ''
  try {
    const res = await window.browserAPI.tab2.testRequest({
      method: method.value,
      url: url.value,
      paramsText: paramsText.value,
      dataText: dataText.value,
      token: tokenInput.value,
    })
    state.value.lastTestResult = res
    activeResultTab.value = 'decrypted'
  } finally {
    isRunning.value = false
  }
}

function handleFillPreset(preset: 'patronLog' | 'userInfo' | 'homeBase') {
  if (preset === 'patronLog') {
    method.value = 'GET'
    url.value = '/v2/user/getUserPatronControlLogList'
    paramsText.value = '{\n  "page": 1,\n  "limit": 20\n}'
  } else if (preset === 'userInfo') {
    method.value = 'GET'
    url.value = '/v2/admin/getUserInfo'
    paramsText.value = '{}'
  } else if (preset === 'homeBase') {
    method.value = 'GET'
    url.value = '/v2/admin/getHomeBaseData'
    paramsText.value = '{}'
  }
}

const formattedCurlRequestJson = computed(() => {
  if (!curlDecryptResult.value) return ''
  const r = curlDecryptResult.value
  if (r.decryptedRequest) {
    return JSON.stringify(
      {
        method: r.meta?.method,
        pathname: r.meta?.pathname,
        query: r.decryptedRequest.query,
        queryParams: r.decryptedRequest.queryParams,
        body: r.decryptedRequest.body,
        timestamp: r.decryptedRequest.timestamp,
        content_type: r.decryptedRequest.content_type,
      },
      null,
      2
    )
  }
  return JSON.stringify(
    {
      error: r.requestError || r.error || '未能解密请求参数',
      meta: r.meta || null,
    },
    null,
    2
  )
})

const formattedCurlResponseJson = computed(() => {
  if (!curlDecryptResult.value) return ''
  const r = curlDecryptResult.value
  if (r.decryptedResponse !== undefined && r.decryptedResponse !== null) {
    try {
      return typeof r.decryptedResponse === 'string'
        ? r.decryptedResponse
        : JSON.stringify(r.decryptedResponse, null, 2)
    } catch {
      return String(r.decryptedResponse)
    }
  }
  if (r.decryptedData !== undefined && r.decryptedData !== null) {
    try {
      return JSON.stringify(r.decryptedData, null, 2)
    } catch {
      return String(r.decryptedData)
    }
  }
  return r.responseError || r.error || '未填写接口返回数据，或未能解密返回数据'
})

const formattedCurlFullJson = computed(() => {
  if (!curlDecryptResult.value) return ''
  try {
    return JSON.stringify(curlDecryptResult.value, null, 2)
  } catch {
    return String(curlDecryptResult.value)
  }
})

async function handleDecryptCurl() {
  if (!curlInput.value.trim() && !capturedRawInput.value.trim()) return
  isDecryptingCaptured.value = true
  try {
    const res = await window.browserAPI.tab2.decryptCurl({
      curlText: curlInput.value.trim(),
      rawResponseText: capturedRawInput.value.trim(),
      status: Number(curlResponseStatus.value) || 200,
    })
    curlDecryptResult.value = res
    if (capturedRawInput.value.trim() && (res.decryptedResponse || res.decryptedData)) {
      activeCurlTab.value = 'response'
    } else if (res.decryptedRequest) {
      activeCurlTab.value = 'request'
    } else {
      activeCurlTab.value = 'full'
    }
  } finally {
    isDecryptingCaptured.value = false
  }
}

function handleApplyCurlToTester() {
  const r = curlDecryptResult.value
  if (!r || !r.meta) return
  if (r.meta.method === 'POST' || r.meta.method === 'GET') {
    method.value = r.meta.method
  }
  if (r.meta.pathname) {
    url.value = r.meta.pathname.replace(/^\/api(?=\/)/, '')
  }
  if (r.meta.token) {
    tokenInput.value = r.meta.token
  }
  if (r.decryptedRequest) {
    const qp = r.decryptedRequest.queryParams
    if (qp && Object.keys(qp).length > 0) {
      paramsText.value = JSON.stringify(qp, null, 2)
    } else {
      paramsText.value = '{}'
    }
    if (r.meta.method === 'POST' && r.decryptedRequest.bodyRaw) {
      try {
        dataText.value = JSON.stringify(JSON.parse(r.decryptedRequest.bodyRaw), null, 2)
      } catch {
        dataText.value = r.decryptedRequest.bodyRaw
      }
    }
  }
}

function handleClearCurlDecrypt() {
  curlInput.value = ''
  capturedRawInput.value = ''
  curlDecryptResult.value = null
}

async function handleCopyCurlOutput() {
  const text =
    activeCurlTab.value === 'request'
      ? formattedCurlRequestJson.value
      : activeCurlTab.value === 'response'
        ? formattedCurlResponseJson.value
        : formattedCurlFullJson.value
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    copiedCurlTip.value = true
    setTimeout(() => {
      copiedCurlTip.value = false
    }, 1200)
  } catch {}
}

async function handleClearLogs() {
  state.value = await window.browserAPI.tab2.clearLogs()
}

onMounted(async () => {
  const initial = await window.browserAPI.tab2.getState()
  state.value = initial
  if (initial.token && !tokenInput.value) {
    tokenInput.value = initial.token
  }
  offListener = window.browserAPI.tab2.onStateUpdated((next) => {
    state.value = next
    if (next.token && !tokenInput.value) {
      tokenInput.value = next.token
    }
  })
})

onUnmounted(() => {
  if (offListener) offListener()
})
</script>

<template>
  <div class="tab-panel-list">
    <div class="scope-banner tab2">
      <span>🔒 仅在【窗口 2：数据中心 https://zk.omgsoft.cc/】执行</span>
    </div>

    <!-- 0. PP / PG 游戏限红 Excel 批量导入与修改 -->
    <div class="card">
      <div class="card-header">
        <div>
          <div class="script-name">
            🎰 PP / PG 游戏限红批量修改
            <span v-if="ppState?.fileName" class="pp-line-tag" style="margin-left: 4px">
              {{ ppState.vendor || 'PP' }} 模式
            </span>
          </div>
          <div class="script-file">自动识别 PP(常规最小/最大) 或 PG(投注大小cs×1000) → 先审核前 3 条 → 批量修改</div>
        </div>
        <span
          class="status-badge"
          :class="ppState?.isRunning || ppState?.isPreviewing ? 'running' : 'stopped'"
        >
          <span class="dot"></span>
          <span>{{
            ppState?.isRunning
              ? `修改中 ${ppState.currentIndex}/${ppState.totalToRun}`
              : ppState?.isPreviewing
                ? '预检前3条...'
                : ppState?.matchedCount
                  ? `已匹配 ${ppState.matchedCount} 款`
                  : '待导入'
          }}</span>
        </span>
      </div>

      <div class="field-group" style="margin-bottom: 8px">
        <div class="field-header">
          <label>目标商户 (agent_id)</label>
        </div>
        <select
          v-model="ppAgentId"
          class="text-input"
          :disabled="ppState?.isRunning || ppState?.isPreviewing"
        >
          <option value="" disabled>-- 请先选择目标商户 --</option>
          <option v-for="m in PP_MERCHANT_OPTIONS" :key="m.id" :value="m.id">
            {{ m.label }}
          </option>
        </select>
      </div>

      <input
        ref="ppFileInputRef"
        type="file"
        accept=".xlsx"
        style="display: none"
        @change="handlePpExcelSelected"
      />

      <div class="control-row" style="margin-bottom: 8px">
        <button
          class="btn btn-restore"
          style="flex: 1"
          :disabled="isImportingPpExcel || ppState?.isRunning || ppState?.isPreviewing"
          @click="triggerPpExcelUpload"
        >
          {{
            isImportingPpExcel
              ? '正在解析 Excel...'
              : ppState?.fileName
                ? `📂 重新导入 (${ppState.fileName})`
                : '📂 导入 PP / PG 限红 Excel (.xlsx)'
          }}
        </button>
        <button
          v-if="ppState?.matchedCount"
          class="btn btn-start"
          style="flex: 1"
          :disabled="!ppAgentId || ppState?.isPreviewing || ppState?.isRunning"
          :title="!ppAgentId ? '请先在上方选择目标商户' : ''"
          @click="handlePpPreviewFirst3"
        >
          {{
            ppState?.isPreviewing
              ? '⏳ 正在查前3条...'
              : !ppAgentId
                ? '请先选择商户'
                : '🔍 先审核前 3 条改动值'
          }}
        </button>
      </div>

      <div v-if="ppState?.fileName" class="clock-box" style="margin-bottom: 8px">
        <div class="clock-row">
          <span class="clock-label">当前商户</span>
          <span class="clock-val" :class="{ 'text-err': !ppAgentId }">{{
            ppAgentId
              ? PP_MERCHANT_OPTIONS.find((m) => m.id === Number(ppAgentId))?.label || ppAgentId
              : '未选择（请先选择目标商户）'
          }}</span>
        </div>
        <div class="clock-row">
          <span class="clock-label">匹配统计</span>
          <span class="clock-val">
            Sheet2 共 {{ ppState.sheet2Count }} 款 · 匹配限红
            <b class="text-ok">{{ ppState.matchedCount }}</b> 款
            <template v-if="ppState.unmatchedNames.length > 0">
              · 未匹配
              <button class="link-btn" @click="showPpUnmatched = !showPpUnmatched">
                {{ ppState.unmatchedNames.length }} 款 ({{ showPpUnmatched ? '收起' : '查看' }})
              </button>
            </template>
          </span>
        </div>
        <div v-if="ppState.statusText" class="clock-row">
          <span class="clock-label">当前状态</span>
          <span class="clock-val" style="white-space: normal; text-align: right">{{
            ppState.statusText
          }}</span>
        </div>
      </div>

      <div v-if="showPpUnmatched && ppState?.unmatchedNames.length" class="pp-unmatched-box">
        未在 Sheet1 匹配到限红的游戏：{{ ppState.unmatchedNames.join('、') }}
      </div>

      <!-- 前 3 条改动审核预览区 -->
      <div v-if="ppState?.previewItems && ppState.previewItems.length > 0" class="pp-preview-wrap">
        <div class="section-title" style="margin-bottom: 6px">
          <span>📋 前 {{ ppState.previewItems.length }} 条改动值审核（尚未写入，请核对）</span>
        </div>

        <div
          v-for="item in ppState.previewItems"
          :key="`pp-prev-${item.gameId}`"
          class="pp-preview-item"
          :class="{ fail: !item.ok }"
        >
          <div class="pp-prev-head">
            <span>
              <b>#{{ item.gameId }} {{ item.gameName }}</b>
            </span>
            <span class="pp-line-tag" v-if="item.ok">
              {{ item.lines }} 线 · 等级 {{ item.levelsText }}
            </span>
            <span v-else class="text-err">查询失败</span>
          </div>

          <template v-if="item.ok">
            <template v-if="item.vendor === 'PG'">
              <div class="pp-prev-line">
                <span class="pp-lbl">表格 cs 档位：</span>
                <span>{{ item.pgCsRawText }} → <b class="text-ok">{{ item.pgAmountDisplayText }}</b> (×1000)</span>
              </div>
              <div class="pp-prev-line">
                <span class="pp-lbl">a_slots_amount：</span>
                <span class="pp-mono">{{ item.oldAmountRaw }} → <b>{{ item.newAmountRaw }}</b></span>
              </div>
              <div class="pp-prev-line">
                <span class="pp-lbl">默认押注：</span>
                <span>
                  <span class="pp-old">{{ item.oldDefaultDesc }}</span>
                  →
                  <b class="text-ok">{{ item.newDefaultDesc }}</b>
                </span>
              </div>
              <div class="pp-prev-line">
                <span class="pp-lbl">a_slots_defaultamount：</span>
                <span class="pp-mono">{{ item.oldDefaultRaw }} → <b>{{ item.newDefaultRaw }}</b></span>
              </div>
            </template>
            <template v-else>
              <div class="pp-prev-line">
                <span class="pp-lbl">表格目标：</span>
                <span>最小 <b>{{ item.targetMinBet }}</b> / 最大 <b>{{ item.targetMaxBet }}</b></span>
              </div>
              <div class="pp-prev-line">
                <span class="pp-lbl">设定上下限：</span>
                <span>
                  <span class="pp-old">{{ item.oldMinLimit }} ~ {{ item.oldMaxLimit }}</span>
                  →
                  <b class="text-ok">{{ item.newMinLimit }} ~ {{ item.newMaxLimit }}</b>
                  <span class="pp-sub">(总押 {{ item.actualMinTotalBet }} ~ {{ item.actualMaxTotalBet }})</span>
                </span>
              </div>
              <div class="pp-prev-line">
                <span class="pp-lbl">接口限红值：</span>
                <span class="pp-mono">{{ item.oldAmountRaw }} → <b>{{ item.newAmountRaw }}</b></span>
              </div>
              <div class="pp-prev-line">
                <span class="pp-lbl">默认押注：</span>
                <span>
                  <span class="pp-old">{{ item.oldDefaultDesc }}</span>
                  →
                  <b class="text-ok">{{ item.newDefaultDesc }}</b>
                </span>
              </div>
              <div class="pp-prev-line">
                <span class="pp-lbl">接口默认值：</span>
                <span class="pp-mono">{{ item.oldDefaultRaw }} → <b>{{ item.newDefaultRaw }}</b></span>
              </div>
            </template>
          </template>
          <div v-else class="text-err" style="font-size: 11px; margin-top: 3px">
            {{ item.error }}
          </div>
        </div>

        <div class="control-row" style="margin-top: 8px">
          <template v-if="!ppState.isRunning">
            <button
              class="btn btn-restore"
              style="flex: 1"
              :disabled="!ppAgentId"
              @click="handlePpRunBatch('first3')"
            >
              ✅ 仅提交前 3 条测试
            </button>
            <button
              class="btn btn-start"
              style="flex: 1"
              :disabled="!ppAgentId"
              @click="handlePpRunBatch('all')"
            >
              🚀 批量修改全部 ({{ ppState.matchedCount }} 条)
            </button>
          </template>
          <button
            v-else
            class="btn btn-stop"
            style="width: 100%"
            @click="handlePpStopBatch"
          >
            ■ 停止修改 ({{ ppState.currentIndex }}/{{ ppState.totalToRun }})
          </button>
        </div>
      </div>

      <!-- 执行进度条与结果明细 -->
      <div v-if="ppState?.isRunning || (ppState?.recentResults && ppState.recentResults.length > 0)" style="margin-top: 8px">
        <div v-if="ppState.totalToRun > 0" class="pp-progress-wrap">
          <div class="pp-progress-bar">
            <div class="pp-progress-fill" :style="{ width: `${ppProgressPercent}%` }"></div>
          </div>
          <span class="pp-progress-num">
            {{ ppState.currentIndex }}/{{ ppState.totalToRun }} (成功 {{ ppState.successCount }} / 失败 {{ ppState.failCount }})
          </span>
        </div>

        <div v-if="ppState.recentResults.length > 0" class="pp-result-list">
          <div
            v-for="r in ppState.recentResults"
            :key="`pp-res-${r.gameId}`"
            class="pp-result-row"
            :class="{ fail: !r.ok }"
          >
            <span><b>#{{ r.gameId }}</b> {{ r.gameName }}</span>
            <span :class="r.ok ? 'text-ok' : 'text-err'">{{ r.summary }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 1. 加密传输测试与解析器 (GET / POST) -->
    <div class="card">
      <div class="card-header">
        <div>
          <div class="script-name">传输层加解密测试 (RSA-OAEP + AES-GCM)</div>
          <div class="script-file">electron/main/tabs/tab2/transportCrypto.ts</div>
        </div>
        <span class="status-badge" :class="state.enabled ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{ state.enabled ? '脚本开启' : '脚本待命' }}</span>
        </span>
      </div>

      <div class="clock-box">
        <div class="clock-row">
          <span class="clock-label">公钥 KeyID</span>
          <span class="clock-val">fa7503787950d74d8501725e</span>
        </div>
        <div class="clock-row">
          <span class="clock-label">网关地址</span>
          <span class="clock-val">https://dash.omgapi.cc/api</span>
        </div>
        <div class="clock-row">
          <span class="clock-label">上次请求</span>
          <span class="clock-val">{{ state.lastRunText || '暂无' }}</span>
        </div>
      </div>

      <!-- 快捷预设接口 -->
      <div class="preset-row">
        <span class="preset-label">快捷接口：</span>
        <button class="chip-btn" @click="handleFillPreset('patronLog')">
          扶持控制日志 (示例1)
        </button>
        <button class="chip-btn" @click="handleFillPreset('userInfo')">
          当前管理员信息
        </button>
        <button class="chip-btn" @click="handleFillPreset('homeBase')">
          首页基础配置
        </button>
      </div>

      <!-- 请求方式与路径 -->
      <div class="field-group">
        <div class="field-header">
          <label>请求方法 & 接口路径 (支持相对路径或完整URL)</label>
        </div>
        <div class="method-url-row">
          <select v-model="method" class="method-select">
            <option value="GET">GET</option>
            <option value="POST">POST</option>
          </select>
          <input
            v-model="url"
            type="text"
            class="text-input url-input"
            placeholder="/v2/user/getUserPatronControlLogList"
          />
        </div>
      </div>

      <!-- Authorization Bearer Token -->
      <div class="field-group">
        <div class="field-header">
          <label>Authorization Token (Bearer)</label>
          <button class="link-btn" @click="handleExtractToken">从窗口2提取登录Token</button>
        </div>
        <input
          v-model="tokenInput"
          type="text"
          class="text-input"
          placeholder="Bearer eyJhbGci..."
        />
        <div v-if="tokenStatusMsg" class="token-hint">{{ tokenStatusMsg }}</div>
      </div>

      <!-- Query 参数 (GET/POST 均支持) -->
      <div class="field-group">
        <div class="field-header">
          <label>Query 参数 (JSON 或 k1=v1&k2=v2，自动加密进内层 query)</label>
        </div>
        <textarea
          v-model="paramsText"
          rows="3"
          class="code-textarea"
          placeholder='{"page": 1, "limit": 20}'
        ></textarea>
      </div>

      <!-- POST Body 参数 -->
      <div v-if="method === 'POST'" class="field-group">
        <div class="field-header">
          <label>POST 请求体 Body (JSON，自动 Base64 编码后 AES-GCM 加密)</label>
        </div>
        <textarea
          v-model="dataText"
          rows="4"
          class="code-textarea"
          placeholder='{"id": 123}'
        ></textarea>
      </div>

      <div class="control-row">
        <button
          class="btn btn-start"
          :disabled="isRunning"
          @click="handleSendTestRequest"
        >
          {{ isRunning ? '加密请求与解密中...' : `⚡ 发送 ${method} 加密请求并解析` }}
        </button>
        <button
          class="btn"
          :class="state.enabled ? 'btn-stop' : 'btn-restore'"
          @click="handleToggleEnabled"
        >
          {{ state.enabled ? '停止窗口2脚本' : '启动窗口2脚本' }}
        </button>
      </div>
    </div>

    <!-- 2. 解密返回内容解析展示 -->
    <div v-if="latestResult" class="card">
      <div class="section-title">
        <span>
          响应解析结果
          <strong :class="latestResult.ok ? 'text-ok' : 'text-err'">
            (HTTP {{ latestResult.status }} · {{ latestResult.durationMs }}ms)
          </strong>
        </span>
      </div>

      <div class="result-tabs">
        <button
          class="rtab-btn"
          :class="{ active: activeResultTab === 'decrypted' }"
          @click="activeResultTab = 'decrypted'"
        >
          🔓 解密后明文数据
        </button>
        <button
          class="rtab-btn"
          :class="{ active: activeResultTab === 'envelope' }"
          @click="activeResultTab = 'envelope'"
        >
          🔐 发送的加密信封
        </button>
        <button
          class="rtab-btn"
          :class="{ active: activeResultTab === 'raw' }"
          @click="activeResultTab = 'raw'"
        >
          📦 原始加密响应
        </button>
      </div>

      <pre v-if="activeResultTab === 'decrypted'" class="json-viewer">{{
        formattedDecryptedJson
      }}</pre>
      <pre v-else-if="activeResultTab === 'envelope'" class="json-viewer">{{
        formattedEnvelopeJson
      }}</pre>
      <pre v-else class="json-viewer">{{ formattedRawResponseJson }}</pre>
    </div>

    <!-- 3. cURL 请求参数 & 接口返回数据解密工具 (支持 v2 g=2 与 v1) -->
    <div class="card">
      <div class="section-title">
        <span>🔓 cURL 请求参数 & 接口返回解密 (支持 g=2 / v1)</span>
        <button
          v-if="curlInput || capturedRawInput || curlDecryptResult"
          class="link-btn"
          @click="handleClearCurlDecrypt"
        >
          清空
        </button>
      </div>

      <div class="field-group">
        <div class="field-header">
          <label>1. 粘贴 cURL 请求（含 ?_transport=... 或 POST 加密体）</label>
        </div>
        <textarea
          v-model="curlInput"
          rows="4"
          class="code-textarea"
          placeholder="粘贴窗口 2 DevTools 复制的 curl 'https://dash.omgapi.cc/api/...?_transport=...' 命令"
        ></textarea>
      </div>

      <div class="field-group">
        <div class="field-header">
          <label>2. 粘贴接口返回数据（选填，支持 {"g":2,"d":"..."} 或 v1 JSON）</label>
          <span class="status-inline">
            HTTP状态码
            <input
              v-model.number="curlResponseStatus"
              type="number"
              class="status-mini-input"
              min="100"
              max="599"
            />
          </span>
        </div>
        <textarea
          v-model="capturedRawInput"
          rows="3"
          class="code-textarea"
          placeholder='粘贴该 cURL 对应的加密响应 JSON，如 {"g": 2, "d": "..."}'
        ></textarea>
      </div>

      <div class="control-row">
        <button
          class="btn btn-start"
          style="flex: 1"
          :disabled="isDecryptingCaptured || (!curlInput.trim() && !capturedRawInput.trim())"
          @click="handleDecryptCurl"
        >
          {{ isDecryptingCaptured ? '正在解密...' : '🔓 一键解密 cURL 参数与返回数据' }}
        </button>
        <button
          v-if="curlDecryptResult?.meta"
          class="btn btn-restore"
          title="将解密出的接口路径、参数与 Token 自动填入上方请求测试区"
          @click="handleApplyCurlToTester"
        >
          ↗ 填入上方测试
        </button>
      </div>

      <div v-if="curlDecryptResult" style="margin-top: 10px">
        <div class="curl-meta-bar" :class="curlDecryptResult.ok ? 'ok' : 'err'">
          <span v-if="curlDecryptResult.meta">
            {{ curlDecryptResult.meta.method }} {{ curlDecryptResult.meta.pathname }} · v{{
              curlDecryptResult.meta.version
            }}
            ({{ curlDecryptResult.meta.keySource }})
          </span>
          <span v-else>{{ curlDecryptResult.error || '解析失败' }}</span>
          <button class="link-btn" @click="handleCopyCurlOutput">
            {{ copiedCurlTip ? '已复制' : '复制当前结果' }}
          </button>
        </div>

        <div class="result-tabs">
          <button
            class="rtab-btn"
            :class="{ active: activeCurlTab === 'request' }"
            @click="activeCurlTab = 'request'"
          >
            📋 请求明文参数
          </button>
          <button
            class="rtab-btn"
            :class="{ active: activeCurlTab === 'response' }"
            @click="activeCurlTab = 'response'"
          >
            🔓 接口返回明文
          </button>
          <button
            class="rtab-btn"
            :class="{ active: activeCurlTab === 'full' }"
            @click="activeCurlTab = 'full'"
          >
            🔍 完整解析
          </button>
        </div>

        <pre v-if="activeCurlTab === 'request'" class="json-viewer">{{
          formattedCurlRequestJson
        }}</pre>
        <pre v-else-if="activeCurlTab === 'response'" class="json-viewer">{{
          formattedCurlResponseJson
        }}</pre>
        <pre v-else class="json-viewer">{{ formattedCurlFullJson }}</pre>
      </div>
    </div>

    <!-- 4. 执行日志 -->
    <div class="card">
      <div class="section-title">
        <span>窗口 2 请求与脚本日志</span>
        <button class="link-btn" @click="handleClearLogs">清空记录</button>
      </div>
      <div class="log-list">
        <div v-if="!state.logs.length" class="log-empty">暂无执行记录</div>
        <div
          v-for="(item, idx) in state.logs"
          :key="idx"
          class="log-item"
          :class="{ fail: !item.ok }"
        >
          <div class="log-meta">
            <span>⚡ {{ item.source || '手动' }}</span>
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
</template>

<style scoped>
.preset-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.preset-label {
  font-size: 11px;
  color: #9ca3af;
}

.chip-btn {
  padding: 3px 8px;
  border-radius: 4px;
  border: 1px solid #374151;
  background: #1f2937;
  color: #93c5fd;
  font-size: 11px;
  cursor: pointer;
}

.chip-btn:hover {
  background: #374151;
}

.field-group {
  margin-bottom: 10px;
}

.field-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
  font-size: 11px;
  color: #9ca3af;
}

.method-url-row {
  display: flex;
  gap: 6px;
}

.method-select {
  width: 76px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid #374151;
  background: #111827;
  color: #60a5fa;
  font-weight: 600;
  font-size: 12px;
}

.text-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid #374151;
  background: #111827;
  color: #f3f4f6;
  font-size: 12px;
}

.url-input {
  flex: 1;
}

.code-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid #374151;
  background: #111827;
  color: #e5e7eb;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  resize: vertical;
}

.token-hint {
  margin-top: 4px;
  font-size: 11px;
  color: #34d399;
}

.result-tabs {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}

.rtab-btn {
  flex: 1;
  padding: 5px 6px;
  border-radius: 5px;
  border: 1px solid #374151;
  background: #111827;
  color: #9ca3af;
  font-size: 11px;
  cursor: pointer;
}

.rtab-btn.active {
  background: #1d4ed8;
  border-color: #2563eb;
  color: #ffffff;
}

.json-viewer {
  margin: 0;
  padding: 10px;
  max-height: 300px;
  overflow: auto;
  border-radius: 6px;
  border: 1px solid #1f2937;
  background: #090d16;
  color: #a7f3d0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}

.text-ok {
  color: #34d399;
}

.text-err {
  color: #f87171;
}

.status-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: #9ca3af;
}

.status-mini-input {
  width: 52px;
  padding: 2px 5px;
  border-radius: 4px;
  border: 1px solid #374151;
  background: #111827;
  color: #f3f4f6;
  font-size: 11px;
  text-align: center;
}

.curl-meta-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  margin-bottom: 6px;
  border-radius: 5px;
  font-size: 11px;
  word-break: break-all;
}

.curl-meta-bar.ok {
  background: rgba(16, 185, 129, 0.12);
  border: 1px solid rgba(16, 185, 129, 0.3);
  color: #6ee7b7;
}

.curl-meta-bar.err {
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.3);
  color: #fca5a5;
}

.pp-unmatched-box {
  margin-bottom: 8px;
  padding: 6px 8px;
  border-radius: 5px;
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.3);
  color: #fcd34d;
  font-size: 11px;
  line-height: 1.45;
  max-height: 90px;
  overflow: auto;
}

.pp-preview-wrap {
  margin-top: 6px;
}

.pp-preview-item {
  padding: 7px 8px;
  margin-bottom: 6px;
  border-radius: 6px;
  background: #0b1120;
  border: 1px solid #1e293b;
  border-left: 3px solid #38bdf8;
  font-size: 11px;
  line-height: 1.5;
}

.pp-preview-item.fail {
  border-left-color: #f87171;
}

.pp-prev-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
  color: #f1f5f9;
}

.pp-line-tag {
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(56, 189, 248, 0.15);
  color: #38bdf8;
  font-size: 10.5px;
  font-weight: 600;
}

.pp-prev-line {
  display: flex;
  gap: 4px;
  color: #cbd5e1;
  word-break: break-all;
}

.pp-lbl {
  color: #94a3b8;
  flex-shrink: 0;
}

.pp-old {
  color: #94a3b8;
  text-decoration: line-through;
}

.pp-sub {
  color: #94a3b8;
  font-size: 10.5px;
  margin-left: 4px;
}

.pp-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  color: #93c5fd;
  font-size: 10.5px;
}

.pp-progress-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 6px;
}

.pp-progress-bar {
  width: 100%;
  height: 6px;
  background: #1e293b;
  border-radius: 999px;
  overflow: hidden;
}

.pp-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, #38bdf8, #10b981);
  transition: width 0.2s ease;
}

.pp-progress-num {
  font-size: 11px;
  color: #94a3b8;
  text-align: right;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.pp-result-list {
  max-height: 180px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pp-result-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 7px;
  border-radius: 5px;
  background: #090d16;
  border: 1px solid #1f2937;
  font-size: 11px;
  color: #e2e8f0;
}

.pp-result-row.fail {
  border-color: rgba(248, 113, 113, 0.35);
}
</style>
