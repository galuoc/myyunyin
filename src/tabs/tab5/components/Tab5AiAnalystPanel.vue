<script lang="ts">
import { ref, type Ref } from 'vue'
import type { Tab5AiExportFile, Tab5AiSqlStep, Tab5AiUsage } from '../../../types/browser'

interface ChatItem {
  role: 'user' | 'assistant'
  content: string
  steps?: Tab5AiSqlStep[]
  usage?: Tab5AiUsage
  model?: string
  files?: Tab5AiExportFile[]
  error?: string
}

// 放在模块作用域：切换左侧菜单时组件会卸载，对话记录保留到程序关闭；201 / 106 各一份
const chatHistories: Record<'201' | '106', Ref<ChatItem[]>> = {
  '201': ref<ChatItem[]>([]),
  '106': ref<ChatItem[]>([]),
}
</script>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import type { Tab5AiEffort, Tab5AiProvider, Tab5AiPublicConfig, Tab5LocalAiState } from '../../../types/browser'
import { renderSimpleMarkdown } from '../utils/simpleMarkdown'
import { ALL_PRESETS, CLAUDE_PRESETS, EFFORT_OPTIONS, OPENAI_PRESETS, PROVIDERS, effortNoteOf, formatCost } from '../utils/aiModels'

const props = defineProps<{
  siteId: '201' | '106'
  startDate: string
  endDate: string
}>()

// 组件按站点 key 挂载，siteId 在实例内不变
const chatHistory = chatHistories[props.siteId]

const CUSTOM_MODEL = '__custom__'

const config = ref<Tab5AiPublicConfig | null>(null)
const showSettings = ref(false)
const form = ref({
  provider: 'openai' as Tab5AiProvider,
  apiKey: '',
  baseUrl: '',
  model: '',
  claudeApiKey: '',
  claudeModel: '',
  codexModel: '',
  codexPath: '',
  extraNotes: '',
  effort: 'high' as Tab5AiEffort,
})
const settingsMsg = ref<{ ok: boolean; text: string } | null>(null)
const isSaving = ref(false)
const isTesting = ref(false)
const modelSelect = ref('')

const activePresets = computed(() => (form.value.provider === 'claude' ? CLAUDE_PRESETS : OPENAI_PRESETS))

function getFormModel(): string {
  return form.value.provider === 'claude' ? form.value.claudeModel : form.value.model
}

function setFormModel(v: string) {
  if (form.value.provider === 'claude') form.value.claudeModel = v
  else form.value.model = v
}

function syncModelSelect() {
  const cur = getFormModel()
  modelSelect.value = activePresets.value.some((m) => m.id === cur) ? cur : CUSTOM_MODEL
}

function onModelSelectChange() {
  setFormModel(modelSelect.value === CUSTOM_MODEL ? '' : modelSelect.value)
}

watch(() => form.value.provider, syncModelSelect)

/** 某个服务商能不能用：OpenAI / Claude 看有没有存 Key，本机 Codex 看有没有登录 */
function providerReady(cfg: Tab5AiPublicConfig, p: Tab5AiProvider): boolean {
  return p === 'codex' ? cfg.codexLoggedIn : p === 'claude' ? cfg.hasClaudeKey : cfg.hasApiKey
}
/** 已保存配置里当前服务商是否可用（提问用的是已保存的配置） */
const savedHasKey = computed(() => (config.value ? providerReady(config.value, config.value.provider) : false))
const formHasSavedKey = computed(() => (config.value ? providerReady(config.value, form.value.provider) : false))
const savedModelLabel = computed(() => {
  if (!config.value) return ''
  if (config.value.provider === 'codex') return `本机 Codex · ${config.value.codexModel || '默认模型'}`
  const id = config.value.provider === 'claude' ? config.value.claudeModel : config.value.model
  return ALL_PRESETS.find((m) => m.id === id)?.label || id
})

const question = ref('')
const isAsking = ref(false)
const liveSteps = ref<Tab5AiSqlStep[]>([])
const chatBox = ref<HTMLElement | null>(null)

const QUICK_QUESTIONS = [
  '最近 7 天每天的充值、提现、首充人数和杀率走势如何？有什么异常？',
  '分析新人赠送的分阶段流失，二存流失的人有什么特征？',
  '最近 30 天哪个注册来源的首充用户价值最高（充提差、复充率）？',
  '昨天的养客盈利情况怎么样？和前 7 天平均比有什么变化？',
]

// 提问用本地模型还是云端服务商；本地模型状态来自「本地 AI 模型」页面
const engine = ref<'local' | 'cloud'>('cloud')
const localState = ref<Tab5LocalAiState | null>(null)
const localUsable = computed(
  () =>
    !!localState.value &&
    (localState.value.status === 'running' ||
      (localState.value.config.autoStart && !!localState.value.serverExe && !!localState.value.modelPath))
)
const engineReady = computed(() => (engine.value === 'local' ? localUsable.value : savedHasKey.value))
const canAsk = computed(() => engineReady.value && !isAsking.value && !!question.value.trim())

function setEngine(v: 'local' | 'cloud') {
  engine.value = v
  try {
    localStorage.setItem('tab5-ai-engine', v)
  } catch {
    // 存不了就只在本次生效
  }
}

function fillForm(cfg: Tab5AiPublicConfig) {
  form.value = {
    provider: cfg.provider,
    apiKey: '',
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    claudeApiKey: '',
    claudeModel: cfg.claudeModel,
    codexModel: cfg.codexModel ?? '',
    codexPath: cfg.codexPath ?? '',
    extraNotes: cfg.extraNotes,
    effort: cfg.effort ?? 'high',
  }
  syncModelSelect()
}

async function loadConfig() {
  if (!window.browserAPI?.tab5?.aiGetConfig) return
  const cfg = await window.browserAPI.tab5.aiGetConfig()
  config.value = cfg
  fillForm(cfg)
  localState.value = (await window.browserAPI.tab5.localGetState?.()) || null
  let saved = ''
  try {
    saved = localStorage.getItem('tab5-ai-engine') || ''
  } catch {
    // 忽略
  }
  // 没选过时：没填云端 Key 但本地可用就默认本地
  engine.value = saved === 'local' || saved === 'cloud' ? saved : !savedHasKey.value && localUsable.value ? 'local' : 'cloud'
  if (engine.value === 'cloud' && !savedHasKey.value) showSettings.value = true
}

async function saveSettings() {
  isSaving.value = true
  settingsMsg.value = null
  try {
    const cfg = await window.browserAPI.tab5.aiSaveConfig({
      provider: form.value.provider,
      apiKey: form.value.apiKey,
      baseUrl: form.value.baseUrl,
      model: form.value.model,
      claudeApiKey: form.value.claudeApiKey,
      claudeModel: form.value.claudeModel,
      codexModel: form.value.codexModel,
      codexPath: form.value.codexPath,
      extraNotes: form.value.extraNotes,
      effort: form.value.effort,
    })
    config.value = cfg
    fillForm(cfg)
    settingsMsg.value = { ok: true, text: '已保存' }
  } finally {
    isSaving.value = false
  }
}

async function clearApiKey() {
  const cfg = await window.browserAPI.tab5.aiSaveConfig(
    form.value.provider === 'claude' ? { claudeApiKey: null } : { apiKey: null }
  )
  config.value = cfg
  fillForm(cfg)
  settingsMsg.value = { ok: true, text: 'API Key 已清除' }
}

async function testConnection() {
  // 测试用的是已保存的配置，先保存当前填写的内容
  await saveSettings()
  isTesting.value = true
  settingsMsg.value = null
  try {
    const res = await window.browserAPI.tab5.aiTest()
    settingsMsg.value = res.ok
      ? { ok: true, text: `连接成功：${res.reply || ''}` }
      : { ok: false, text: res.error || '连接失败' }
  } finally {
    isTesting.value = false
  }
}

function scrollToBottom() {
  void nextTick(() => {
    if (chatBox.value) chatBox.value.scrollTop = chatBox.value.scrollHeight
  })
}

async function ask(text?: string) {
  const q = (text ?? question.value).trim()
  if (!q || isAsking.value || !engineReady.value) return
  chatHistory.value.push({ role: 'user', content: q })
  question.value = ''
  isAsking.value = true
  liveSteps.value = []
  scrollToBottom()
  try {
    const messages = chatHistory.value
      .filter((m) => !m.error)
      .map((m) => ({ role: m.role, content: m.content }))
    const res = await window.browserAPI.tab5.aiChat({
      messages,
      startDate: props.startDate,
      endDate: props.endDate,
      engine: engine.value,
    })
    chatHistory.value.push({
      role: 'assistant',
      content: res.ok ? res.reply : '',
      steps: res.steps,
      usage: res.usage,
      model: res.model,
      files: res.files,
      error: res.ok ? undefined : res.error || '分析失败',
    })
  } catch (err: any) {
    chatHistory.value.push({ role: 'assistant', content: '', error: err?.message || String(err) })
  } finally {
    isAsking.value = false
    liveSteps.value = []
    scrollToBottom()
  }
}

function showExport(f: Tab5AiExportFile) {
  void window.browserAPI.tab5.aiShowExport(f.path)
}

function stopAsking() {
  void window.browserAPI.tab5.aiStop()
}

function clearChat() {
  chatHistory.value = []
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    void ask()
  }
}

function formatCell(v: any): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toLocaleString('en-US', { maximumFractionDigits: 4 })
  return String(v)
}

let offStep: (() => void) | null = null
let offLocal: (() => void) | null = null
onMounted(() => {
  void loadConfig()
  offLocal =
    window.browserAPI?.tab5?.onLocalState?.((s) => {
      localState.value = s
    }) || null
  offStep = window.browserAPI?.tab5?.onAiStep?.((step) => {
    if (!isAsking.value || step.siteId !== props.siteId) return
    liveSteps.value.push(step)
    scrollToBottom()
  }) || null
  scrollToBottom()
})
onUnmounted(() => {
  offStep?.()
  offLocal?.()
})
</script>

<template>
  <div class="panel-card ai-panel">
    <div class="panel-header">
      <div class="ai-title">
        <span>🤖 AI 数据分析 · {{ siteId }} 库</span>
        <span class="panel-note">
          AI 会自己写只读 SQL 查 {{ siteId }} 本地库再给出分析（接口设置只对 {{ siteId }} 生效） · 默认区间 {{ startDate }} ~ {{ endDate }}
          <template v-if="savedHasKey"> · 当前使用 {{ savedModelLabel }}</template>
        </span>
      </div>
      <div class="ai-header-actions">
        <button class="btn-mini" :disabled="chatHistory.length === 0 || isAsking" @click="clearChat">清空对话</button>
        <button class="btn-mini" @click="showSettings = !showSettings">
          {{ showSettings ? '收起设置' : '⚙️ 接口设置' }}
        </button>
      </div>
    </div>

    <div v-if="showSettings" class="settings-box">
      <div class="provider-switch">
        <span class="field-label">AI 服务商</span>
        <button
          v-for="p in PROVIDERS"
          :key="p.id"
          class="provider-btn"
          :class="{ active: form.provider === p.id }"
          @click="form.provider = p.id"
        >
          {{ p.label }}
          <span v-if="config && providerReady(config, p.id)" class="key-dot" :title="p.id === 'codex' ? '已登录' : '已保存 Key'">●</span>
        </button>
      </div>
      <div class="settings-grid">
        <label v-if="form.provider === 'openai'" class="field">
          <span class="field-label">OpenAI API Key <b class="req">*</b></span>
          <input
            v-model="form.apiKey"
            type="password"
            class="field-input mono"
            :placeholder="config?.hasApiKey ? `已保存 ${config.apiKeyMasked}（留空则不修改）` : 'sk-...'"
            autocomplete="off"
          />
          <span class="field-hint">在 platform.openai.com 的 API keys 页面创建。加密保存在本机，只在主进程里使用。</span>
        </label>
        <template v-else-if="form.provider === 'codex'">
          <div class="field field-wide">
            <span class="field-label">本机 Codex 状态</span>
            <span class="field-hint" :class="config?.codexLoggedIn ? 'text-emerald' : 'text-red'">
              {{ config?.codexLoggedIn ? '✅ 已登录 ChatGPT 账号' : '❌ 还没登录：请先打开 OpenAI Codex 桌面版，用 ChatGPT 账号登录' }}
              <template v-if="config?.codexExe"> · {{ config.codexExe }}</template>
            </span>
            <span class="field-hint">
              不用 API Key，用的是本机 Codex 桌面版登录的 ChatGPT 账号（额度算在该账号的订阅里）。Codex 不能执行命令、读不到文件，
              只告诉程序要查什么，SQL 仍由程序只读执行。每一步都要启动一次 Codex，比 API 慢一些（每步约 5~15 秒）。
            </span>
          </div>
          <label class="field">
            <span class="field-label">模型（可选）</span>
            <input v-model="form.codexModel" class="field-input mono" placeholder="留空 = 用 Codex 设置里的默认模型" />
            <span class="field-hint">填 Codex 支持的模型 ID，如 gpt-6.3-astra；不确定就留空。</span>
          </label>
          <label class="field">
            <span class="field-label">codex.exe 路径（可选）</span>
            <input v-model="form.codexPath" class="field-input mono" placeholder="留空 = 自动查找 Codex 桌面版" />
            <span class="field-hint">一般留空；自动找不到时再填。</span>
          </label>
        </template>
        <label v-else class="field">
          <span class="field-label">Claude API Key <b class="req">*</b></span>
          <input
            v-model="form.claudeApiKey"
            type="password"
            class="field-input mono"
            :placeholder="config?.hasClaudeKey ? `已保存 ${config.claudeKeyMasked}（留空则不修改）` : 'sk-ant-...'"
            autocomplete="off"
          />
          <span class="field-hint">在 platform.claude.com 的 API Keys 页面创建。加密保存在本机，只在主进程里使用。</span>
        </label>
        <label v-if="form.provider === 'openai'" class="field">
          <span class="field-label">接口地址 (Base URL)</span>
          <input v-model="form.baseUrl" class="field-input mono" placeholder="https://api.openai.com/v1" />
          <span class="field-hint">直连 OpenAI 用默认值；用中转/代理时填它的地址（到 /v1 为止），该服务必须支持 /responses 接口。</span>
        </label>
        <div v-if="form.provider !== 'codex'" class="field">
          <span class="field-label">模型</span>
          <select v-model="modelSelect" class="field-input" @change="onModelSelectChange">
            <option v-for="m in activePresets" :key="m.id" :value="m.id">
              {{ m.label }}（输入 ${{ m.input }} / 输出 ${{ m.output }}）
            </option>
            <option :value="CUSTOM_MODEL">✏️ 手动输入其他模型...</option>
          </select>
          <input
            v-if="modelSelect === CUSTOM_MODEL"
            :value="getFormModel()"
            class="field-input mono"
            :placeholder="form.provider === 'claude' ? '输入模型 ID，如 claude-opus-5-5' : '输入模型 ID，如 gpt-6.2-sol'"
            @input="setFormModel(($event.target as HTMLInputElement).value)"
          />
          <span v-if="form.provider === 'openai'" class="field-hint">价格为每百万 token 美元。通过 Responses API（/responses）调用。</span>
          <span v-else class="field-hint">
            价格为每百万 token 美元，系统提示会自动缓存，多轮查库时重复部分按缓存价计费。Haiku 5.5 的价格适用于 10 万 token 以内的请求。
          </span>
        </div>
        <div class="field">
          <span class="field-label">推理强度</span>
          <select v-model="form.effort" class="field-input">
            <option v-for="e in EFFORT_OPTIONS" :key="e.id" :value="e.id">{{ e.label }}</option>
          </select>
          <span class="field-hint">
            越高想得越深、越准，也越慢越贵（最高档一次复杂分析可能要几分钟、费用翻几倍）；窗口 6 活动预测的 AI 也用这个。
            <template v-if="form.provider !== 'codex'">当前模型：{{ effortNoteOf(getFormModel()) }}</template>
          </span>
        </div>
        <label class="field field-wide">
          <span class="field-label">补充业务说明（可选）</span>
          <textarea
            v-model="form.extraNotes"
            class="field-input"
            rows="3"
            placeholder="例如：新人福利充值第 2~5 次赠送门槛分别为 3万/5万/10万/20万；杀率目标 5%；Facebook 和 Instagram 是投放渠道……"
          ></textarea>
          <span class="field-hint">会附加到每次提问的系统提示里，帮助 AI 理解你们的业务规则和目标。</span>
        </label>
      </div>
      <div class="settings-actions">
        <button class="btn-mini btn-primary" :disabled="isSaving" @click="saveSettings">
          {{ isSaving ? '保存中...' : '保存设置' }}
        </button>
        <button
          class="btn-mini"
          :disabled="isTesting || (form.provider !== 'codex' && !formHasSavedKey && !(form.provider === 'claude' ? form.claudeApiKey : form.apiKey).trim())"
          @click="testConnection"
        >
          {{ isTesting ? '测试中...' : '测试连接' }}
        </button>
        <button v-if="formHasSavedKey && form.provider !== 'codex'" class="btn-mini btn-danger" @click="clearApiKey">清除当前服务商的 Key</button>
        <span v-if="settingsMsg" :class="settingsMsg.ok ? 'text-emerald' : 'text-red'" class="settings-msg">
          {{ settingsMsg.text }}
        </span>
      </div>
      <div class="privacy-note">
        ⚠️ 保存后，提问会使用上面选中的服务商。AI 查到的数据（可能包含会员账号、充提金额等）会发送给该服务商（OpenAI 或 Anthropic；本机 Codex 也是发给 OpenAI）。请确认符合你们的数据安全要求。
      </div>
    </div>

    <div ref="chatBox" class="chat-box">
      <div v-if="chatHistory.length === 0 && !isAsking" class="chat-empty">
        <div v-if="!engineReady && engine === 'local'" class="empty-tip">
          本地模型还没配置好，请到左侧「🖥️ 本地 AI 模型」页面选择目录并启动；或切换到「☁️ 云端」。
        </div>
        <div v-else-if="!engineReady" class="empty-tip">先在「⚙️ 接口设置」里选择 AI 服务商、填写 API Key 并保存，就可以开始提问；或切换到「🖥️ 本地」。</div>
        <template v-else>
          <div class="empty-tip">直接用中文提问，比如：</div>
          <div class="quick-list">
            <button v-for="q in QUICK_QUESTIONS" :key="q" class="quick-btn" @click="ask(q)">{{ q }}</button>
          </div>
        </template>
      </div>

      <div v-for="(m, idx) in chatHistory" :key="idx" class="msg" :class="m.role">
        <div v-if="m.role === 'user'" class="bubble user-bubble">{{ m.content }}</div>
        <div v-else class="bubble ai-bubble">
          <details v-if="m.steps && m.steps.length > 0" class="steps">
            <summary>🔍 查询了 {{ m.steps.length }} 次数据库（点击查看 SQL 与结果）</summary>
            <div v-for="(s, si) in m.steps" :key="si" class="step">
              <div class="step-head">
                <span>#{{ si + 1 }} {{ s.purpose || '查询' }}</span>
                <span :class="s.ok ? 'text-emerald' : 'text-red'">
                  {{ s.ok ? `${s.rowCount} 行${s.truncated ? '（已截断）' : ''} · ${s.elapsedMs}ms` : s.error }}
                </span>
              </div>
              <pre class="step-sql">{{ s.sql }}</pre>
              <div v-if="s.ok && s.previewRows.length > 0" class="table-wrap step-table">
                <table class="data-table">
                  <thead>
                    <tr><th v-for="c in s.previewColumns" :key="c">{{ c }}</th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="(r, ri) in s.previewRows" :key="ri">
                      <td v-for="c in s.previewColumns" :key="c" class="mono">{{ formatCell(r[c]) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </details>
          <div v-if="m.error" class="text-red">❌ {{ m.error }}</div>
          <!-- renderSimpleMarkdown 先整体转义 HTML，只输出受控标签 -->
          <div v-else class="md" v-html="renderSimpleMarkdown(m.content)"></div>
          <div v-for="f in m.files || []" :key="f.path" class="export-line">
            📥 导出文件 <b>{{ f.name }}</b>（{{ f.rowCount.toLocaleString('en-US') }} 行<template v-if="f.written < f.rowCount">，文件含前 {{ f.written.toLocaleString('en-US') }} 行</template>）
            <button class="btn-mini" @click="showExport(f)">在文件夹中显示</button>
          </div>
          <div v-if="m.usage && (m.usage.inputTokens || m.usage.outputTokens)" class="usage-line">
            {{ formatCost(m.model, m.usage) }}
          </div>
        </div>
      </div>

      <div v-if="isAsking" class="msg assistant">
        <div class="bubble ai-bubble thinking">
          <div>🤔 正在分析{{ liveSteps.length > 0 ? `，已查询 ${liveSteps.length} 次数据库` : '' }}...</div>
          <div v-for="(s, si) in liveSteps" :key="si" class="live-step">
            <span :class="s.ok ? 'text-emerald' : 'text-red'">{{ s.ok ? '✓' : '✗' }}</span>
            {{ s.purpose || s.sql.slice(0, 80) }}
            <span class="muted">{{ s.ok ? `${s.rowCount} 行 · ${s.elapsedMs}ms` : s.error }}</span>
          </div>
        </div>
      </div>
    </div>

    <div class="input-bar">
      <div class="engine-switch" title="本地 = 本机显卡上的模型，数据不出本机；云端 = 接口设置里的服务商">
        <button class="engine-btn" :class="{ active: engine === 'local' }" :disabled="isAsking" @click="setEngine('local')">
          🖥️ 本地
        </button>
        <button class="engine-btn" :class="{ active: engine === 'cloud' }" :disabled="isAsking" @click="setEngine('cloud')">
          ☁️ 云端
        </button>
      </div>
      <textarea
        v-model="question"
        class="question-input"
        rows="2"
        :disabled="!engineReady"
        :placeholder="
          engineReady
            ? `输入你的问题（${engine === 'local' ? '本地模型' : savedModelLabel}），Ctrl/⌘ + Enter 发送`
            : engine === 'local'
              ? '本地模型未配置，请到左侧「本地 AI 模型」页面设置并启动'
              : '请先在接口设置里填写 API Key'
        "
        @keydown="onKeydown"
      ></textarea>
      <button v-if="isAsking" class="btn-mini btn-danger send-btn" @click="stopAsking">停止</button>
      <button v-else class="btn-mini btn-primary send-btn" :disabled="!canAsk" @click="ask()">发送</button>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.ai-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.ai-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ai-header-actions {
  display: flex;
  gap: 6px;
}

.settings-box {
  padding: 12px 14px;
  border-bottom: 1px solid #e2e8f0;
  background: #f8fafc;
  flex-shrink: 0;
}

.settings-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 14px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-wide {
  grid-column: 1 / -1;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: #334155;
}

.req {
  color: #dc2626;
}

.provider-switch {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.provider-btn {
  border: 1px solid #cbd5e1;
  background: #ffffff;
  border-radius: 6px;
  padding: 5px 12px;
  font-size: 12.5px;
  cursor: pointer;
  color: #334155;
}

.provider-btn.active {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}

.key-dot {
  color: #10b981;
  font-size: 9px;
  margin-left: 4px;
  vertical-align: middle;
}

.export-line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  font-size: 12.5px;
}

.usage-line {
  margin-top: 8px;
  font-size: 11px;
  color: #94a3b8;
}

.field-input {
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 12.5px;
  background: #ffffff;
  resize: vertical;
}

.field-hint {
  font-size: 11px;
  color: #64748b;
  line-height: 1.4;
}

.settings-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}

.settings-msg {
  font-size: 12px;
}

.privacy-note {
  margin-top: 8px;
  font-size: 11.5px;
  color: #b45309;
}

.btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.btn-primary:disabled {
  opacity: 0.5;
}

.btn-danger {
  color: #dc2626;
  border-color: rgba(220, 38, 38, 0.45);
}

.chat-box {
  flex: 1;
  min-height: 240px;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.chat-empty {
  margin: auto;
  max-width: 640px;
  text-align: center;
}

.empty-tip {
  color: #64748b;
  font-size: 13px;
  margin-bottom: 10px;
}

.quick-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.quick-btn {
  text-align: left;
  border: 1px solid #e2e8f0;
  background: #ffffff;
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 12.5px;
  color: #1e293b;
  cursor: pointer;
}

.quick-btn:hover {
  border-color: #93c5fd;
  background: #eff6ff;
}

.msg {
  display: flex;
}

.msg.user {
  justify-content: flex-end;
}

.bubble {
  max-width: 88%;
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.6;
}

.user-bubble {
  background: #2563eb;
  color: #ffffff;
  white-space: pre-wrap;
}

.ai-bubble {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  color: #0f172a;
  min-width: 0;
}

.thinking {
  color: #475569;
}

.live-step {
  font-size: 12px;
  margin-top: 4px;
}

.muted {
  color: #94a3b8;
  margin-left: 6px;
}

.steps {
  margin-bottom: 8px;
  font-size: 12px;
}

.steps summary {
  cursor: pointer;
  color: #2563eb;
}

.step {
  margin-top: 8px;
  border-top: 1px dashed #e2e8f0;
  padding-top: 6px;
}

.step-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
}

.step-sql {
  background: #0f172a;
  color: #e2e8f0;
  border-radius: 6px;
  padding: 8px;
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-all;
  margin: 6px 0;
}

.step-table {
  max-height: 220px;
  overflow: auto;
}

.md :deep(table) {
  border-collapse: collapse;
  margin: 6px 0;
  font-size: 12px;
}

.md :deep(th),
.md :deep(td) {
  border: 1px solid #e2e8f0;
  padding: 4px 8px;
  text-align: left;
}

.md :deep(th) {
  background: #f1f5f9;
}

.md :deep(p) {
  margin: 4px 0;
}

.md :deep(ul),
.md :deep(ol) {
  margin: 4px 0;
  padding-left: 20px;
}

.md :deep(h3),
.md :deep(h4),
.md :deep(h5),
.md :deep(h6) {
  margin: 10px 0 4px;
  font-size: 13.5px;
}

.md :deep(code) {
  background: #f1f5f9;
  border-radius: 4px;
  padding: 0 4px;
  font-size: 12px;
}

.md :deep(pre) {
  background: #f1f5f9;
  border-radius: 6px;
  padding: 8px;
  overflow-x: auto;
}

.input-bar {
  display: flex;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid #e2e8f0;
  flex-shrink: 0;
}

.question-input {
  flex: 1;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 13px;
  resize: none;
}

.send-btn {
  align-self: stretch;
  min-width: 72px;
}

.engine-switch {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.engine-btn {
  flex: 1;
  border: 1px solid #cbd5e1;
  background: #ffffff;
  border-radius: 6px;
  padding: 2px 10px;
  font-size: 12px;
  cursor: pointer;
  color: #334155;
  white-space: nowrap;
}

.engine-btn.active {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}
</style>
