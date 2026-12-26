<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { Tab5AiAttachment, Tab5AiPublicConfig, Tab5AiSqlStep, Tab5AiUsage } from '../../../types/browser'
import { renderSimpleMarkdown } from '../../tab5/utils/simpleMarkdown'
import { ALL_PRESETS, EFFORT_OPTIONS, PROVIDERS, effortNoteOf, formatCost } from '../../tab5/utils/aiModels'
import { ACTIVITY_DEFS, addDays, todayUtc7, useForecastConfig, type ActivityId } from './forecastStore'
import { applyChanges, buildForecastContext, checkChange, revertChanges, showValue, type AppliedChange } from './forecastAi'

/**
 * 活动预测 AI（每个活动页最上面一个）：只把这个活动的规则说明、配置、测算结果喂给 AI（有库时 AI 自己查实际），
 * AI 只能改这个活动的配置，改动先列出来勾选应用；开了「自动应用」就收到马上应用，都能撤销。
 * 窗口 6 连远程时用对方电脑的 AI（对方的 Key / 模型 / 推理强度和库），断开远程时用本机窗口 5 的 AI 设置。
 * 提问可以带文件 / 图片（📎 选、粘贴截图、拖进来）：图片、PDF 原样给 AI，Excel 转成 CSV，文本直接读
 */

const props = defineProps<{ siteId: string; activityId: ActivityId }>()
const cfg = useForecastConfig(props.siteId)
const def = computed(() => ACTIVITY_DEFS.find((d) => d.id === props.activityId)!)

interface Proposal {
  path: string
  value: string
  reason: string
  checked: boolean
  /** 校验结果：能应用时带旧值 / 新值 */
  check: { ok: true; oldValue: unknown; newValue: unknown } | { ok: false; error: string }
  applied: AppliedChange | null
}
interface Msg {
  role: 'user' | 'assistant'
  content: string
  attachments?: Tab5AiAttachment[]
  steps?: Tab5AiSqlStep[]
  proposals?: Proposal[]
  usage?: Tab5AiUsage | null
  model?: string
  error?: string
}

// ===== AI 设置（只显示，在窗口 5 改；连远程时是对方电脑的） =====
const aiCfg = ref<(Partial<Tab5AiPublicConfig> & { remote: boolean; error?: string }) | null>(null)
const curModel = computed(() =>
  aiCfg.value?.provider === 'codex'
    ? `本机 Codex ${aiCfg.value?.codexModel || ''}`.trim()
    : (aiCfg.value?.provider === 'claude' ? aiCfg.value?.claudeModel : aiCfg.value?.model) || ''
)
const hasKey = computed(() =>
  aiCfg.value?.provider === 'codex'
    ? !!aiCfg.value?.codexLoggedIn
    : ((aiCfg.value?.provider === 'claude' ? aiCfg.value?.hasClaudeKey : aiCfg.value?.hasApiKey) ?? false)
)
const providerLabel = computed(() => PROVIDERS.find((p) => p.id === aiCfg.value?.provider)?.label ?? '')
const effortLabel = computed(() => EFFORT_OPTIONS.find((e) => e.id === aiCfg.value?.effort)?.label.replace(/（.*）/, '') ?? '高')
const modelLabel = (id?: string) => ALL_PRESETS.find((m) => m.id === id)?.label || id || ''
async function loadAiCfg() {
  try {
    aiCfg.value = await window.browserAPI.tab6.aiGetConfig()
  } catch (err: any) {
    aiCfg.value = { remote: false, error: err?.message || String(err) }
  }
}

// ===== 对话（按站点 + 活动留在内存，切页面不丢） =====
const store = ((globalThis as any).__tab6ForecastAi ??= {}) as Record<string, { messages: Msg[]; autoApply: boolean; open: boolean }>
const state = ref((store[`${props.siteId}:${props.activityId}`] ??= { messages: [], autoApply: false, open: false }))
const messages = computed(() => state.value.messages)
const question = ref('')
const busy = ref(false)
const liveSteps = ref<Tab5AiSqlStep[]>([])
const listEl = ref<HTMLElement | null>(null)
const scrollDown = () => nextTick(() => listEl.value && (listEl.value.scrollTop = listEl.value.scrollHeight))

const QUICK = [
  { label: '🩺 测算对不上的原因', text: '查这个活动最近 14 天的实际派发，和测算逐项对比（按档位 / 天），找出差在哪、为什么。' },
  { label: '🎯 校准到实际', text: '查这个活动最近 14 天的实际派发，调这个活动的校准参数（命中率、人均次数、系数、领取率、每天领取次数等，没有就说明）让测算贴近实际，用 propose_changes 提出来。' },
  { label: '💰 控制在预算内', text: '这个活动测算如果超预算，在不大改玩法的前提下调整规则（门槛 / 奖励金额 / 比例）让日均派发回到预算内，说明每条改动预计省多少，用 propose_changes 提出来；没超就说明还剩多少空间。' },
  { label: '📈 规则优化建议', text: '从拉充值、拉打码的效果和成本看，这个活动的档位设置合理吗？给出具体的调整建议（门槛、奖励、档位间距），用 propose_changes 提出来。' },
]

// ===== 附件 =====
/** 单个文件最大（图片另外限 5MB，主进程检查） */
const MAX_FILE_BYTES = 20 * 1024 * 1024
/** 一次请求带的附件合计（base64 长度），超了从最早的对话开始不带 */
const MAX_SEND_CHARS = 24 * 1024 * 1024
const pending = ref<Tab5AiAttachment[]>([])
const attaching = ref(false)
const attachErr = ref('')
const dragOver = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const ACCEPT = 'image/*,.pdf,.xlsx,.csv,.tsv,.txt,.json,.md,.log,.sql,.xml,.html,.htm,.yaml,.yml'

const readBase64 = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(f)
  })
async function addFiles(files: File[]) {
  if (!files.length || busy.value) return
  attaching.value = true
  attachErr.value = ''
  const errors: string[] = []
  try {
    const list: { name: string; mime: string; data: string }[] = []
    for (const f of files.slice(0, 10)) {
      if (f.size > MAX_FILE_BYTES) {
        errors.push(`${f.name}：超过 20MB`)
        continue
      }
      // 粘贴的截图没有文件名
      const name = f.name && f.name !== 'image.png' ? f.name : `截图-${Date.now()}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`
      list.push({ name, mime: f.type, data: await readBase64(f) })
    }
    if (list.length) {
      const res = await window.browserAPI.tab6.aiPrepareFiles(list)
      pending.value.push(...res.attachments)
      errors.push(...res.errors)
    }
  } catch (err: any) {
    errors.push(err?.message || String(err))
  } finally {
    attaching.value = false
    attachErr.value = errors.join('；')
  }
}
function onPick(e: Event) {
  const input = e.target as HTMLInputElement
  void addFiles([...(input.files ?? [])])
  input.value = ''
}
function onPaste(e: ClipboardEvent) {
  const files = [...(e.clipboardData?.files ?? [])]
  if (!files.length) return
  e.preventDefault()
  void addFiles(files)
}
function onDrop(e: DragEvent) {
  dragOver.value = false
  void addFiles([...(e.dataTransfer?.files ?? [])])
}
const attIcon = (a: Tab5AiAttachment) => (a.kind === 'pdf' ? '📕' : /csv/.test(a.mediaType) ? '📊' : '📄')
const attSrc = (a: Tab5AiAttachment) => `data:${a.mediaType};base64,${a.data}`

/** 发给 AI 的历史：助手消息带上提过的改动和用户有没有应用；附件太多时只带最近的，早的写一句发过什么 */
function historyForAi() {
  let budget = MAX_SEND_CHARS
  const keep = new Set<Msg>()
  for (const m of [...messages.value].reverse()) {
    if (!m.attachments?.length) continue
    const size = m.attachments.reduce((n, a) => n + a.data.length, 0)
    if (size > budget) break
    budget -= size
    keep.add(m)
  }
  return messages.value
    .filter((m) => !m.error)
    .map((m) => {
      if (m.role === 'user') {
        if (!m.attachments?.length) return { role: m.role, content: m.content }
        if (keep.has(m)) return { role: m.role, content: m.content, attachments: m.attachments }
        return { role: m.role, content: `${m.content}\n\n（之前发过附件：${m.attachments.map((a) => a.name).join('、')}，这次没再带上）` }
      }
      if (!m.proposals?.length) return { role: m.role, content: m.content }
      const lines = m.proposals.map((p) => `- ${p.path} = ${p.value}：${p.applied?.ok ? '已应用' : p.check.ok ? '未应用' : `无效（${p.check.error}）`}`)
      return { role: m.role, content: `${m.content}\n\n（你提的改动：\n${lines.join('\n')}）` }
    })
}

async function send(text?: string) {
  // 快捷提问也带上已经附上的文件
  const atts = pending.value
  const q = (text ?? question.value).trim() || (atts.length ? '看一下附件，结合这个活动的配置和数据说说你的看法' : '')
  if (!q || busy.value || attaching.value) return
  question.value = ''
  if (atts.length) pending.value = []
  attachErr.value = ''
  state.value.open = true
  // 窗口 5（或对方电脑）可能改过模型 / 推理强度，每次提问前重新读一下显示
  void loadAiCfg()
  messages.value.push({ role: 'user', content: q, attachments: atts.length ? atts : undefined })
  busy.value = true
  liveSteps.value = []
  scrollDown()
  const endDate = addDays(todayUtc7(), -1)
  try {
    const res = await window.browserAPI.tab6.aiChat({
      // 对话和附件是 Vue 的响应式对象，IPC 克隆不了（An object could not be cloned），先转成普通数据
      messages: JSON.parse(JSON.stringify(historyForAi())),
      startDate: addDays(endDate, -29),
      endDate,
      forecastContext: buildForecastContext(cfg.value, `站点 ${props.siteId}`, props.activityId),
      scope: props.activityId,
    })
    const proposals: Proposal[] = (res.proposals ?? []).map((p) => {
      const check = checkChange(cfg.value, p, props.activityId)
      return { ...p, checked: check.ok, check, applied: null }
    })
    messages.value.push({ role: 'assistant', content: res.reply || '', steps: res.steps, proposals, usage: res.usage, model: res.model, error: res.ok ? undefined : res.error })
    if (state.value.autoApply && proposals.length) applySelected(messages.value[messages.value.length - 1])
  } catch (err: any) {
    messages.value.push({ role: 'assistant', content: '', error: err?.message || String(err) })
  } finally {
    busy.value = false
    liveSteps.value = []
    scrollDown()
  }
}
function stop() {
  void window.browserAPI.tab6.aiStop(props.activityId)
}
function clearChat() {
  if (busy.value || !confirm('清空这个活动的 AI 对话？（已应用的改动不会撤销）')) return
  messages.value.splice(0)
}

function applySelected(m: Msg) {
  const todo = (m.proposals ?? []).filter((p) => p.checked && !p.applied?.ok)
  const res = applyChanges(cfg.value, todo, props.activityId)
  todo.forEach((p, i) => (p.applied = res[i]))
}
function undo(m: Msg) {
  const done = (m.proposals ?? []).filter((p) => p.applied?.ok)
  revertChanges(cfg.value, done.map((p) => p.applied!))
  for (const p of done) {
    p.applied = null
    p.check = checkChange(cfg.value, p, props.activityId)
  }
}
const hasApplied = (m: Msg) => !!m.proposals?.some((p) => p.applied?.ok)
const hasPending = (m: Msg) => !!m.proposals?.some((p) => p.checked && !p.applied?.ok)

let offStep: (() => void) | null = null
onMounted(() => {
  void loadAiCfg()
  offStep = window.browserAPI.tab6.onAiStep((s) => {
    if (busy.value && s.scope === props.activityId && (!s.siteId || s.siteId === props.siteId)) {
      liveSteps.value.push(s)
      scrollDown()
    }
  })
})
onUnmounted(() => offStep?.())

function onKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    void send()
  }
}
</script>

<template>
  <div class="panel-card ai-card">
    <div class="panel-header ai-head" @click="state.open = !state.open">
      <span>
        {{ state.open ? '▾' : '▸' }} 🤖 AI 调整 · {{ def.icon }} {{ def.label }}
        <span class="fc-hint">（只看、只改这个活动；{{ messages.length ? `${Math.ceil(messages.length / 2)} 轮对话` : '点开提问' }}）</span>
      </span>
      <div class="header-tools" @click.stop>
        <label class="ai-auto" title="AI 提出的改动收到就直接应用（可以撤销）">
          <input v-model="state.autoApply" type="checkbox" />
          自动应用
        </label>
        <button class="btn-mini" :disabled="busy || !messages.length" @click="clearChat">清空</button>
      </div>
    </div>
    <template v-if="state.open">
      <div class="fc-bar">
        <template v-if="aiCfg?.error">
          <span class="fc-hint fc-bad">⚠️ {{ aiCfg.error }}</span>
        </template>
        <template v-else-if="aiCfg">
          <span class="fc-hint">
            {{ aiCfg.remote ? '用对方电脑的 AI' : '用本机窗口 5 的 AI' }}：{{ providerLabel }} · <b>{{ modelLabel(curModel) }}</b> · 推理强度
            <b :title="effortNoteOf(curModel)">{{ effortLabel }}</b>
            （{{ aiCfg.remote ? '在对方电脑' : '在' }}窗口 5「AI 数据分析」接口设置里改）
          </span>
          <span v-if="!hasKey" class="fc-hint fc-bad">{{ aiCfg.remote ? '对方电脑' : '本机' }}{{ aiCfg.provider === 'codex' ? ' Codex 还没登录' : `还没填 ${aiCfg.provider === 'claude' ? 'Claude' : 'OpenAI'} API Key` }}</span>
        </template>
      </div>
      <div class="fc-bar">
        <button v-for="q in QUICK" :key="q.label" class="btn-mini" :disabled="busy" :title="q.text" @click="send(q.text)">{{ q.label }}</button>
      </div>
      <div v-if="messages.length || busy" ref="listEl" class="ai-list">
        <div v-for="(m, i) in messages" :key="i" class="ai-msg" :class="m.role">
          <template v-if="m.role === 'user'">
            <div v-if="m.attachments?.length" class="ai-atts end">
              <template v-for="(a, j) in m.attachments" :key="j">
                <img v-if="a.kind === 'image'" :src="attSrc(a)" :title="a.name" class="ai-thumb" />
                <span v-else class="ai-chip" :title="a.name">{{ attIcon(a) }} {{ a.name }}</span>
              </template>
            </div>
            <div class="ai-bubble">{{ m.content }}</div>
          </template>
          <template v-else>
            <details v-if="m.steps?.length" class="ai-steps">
              <summary>查了 {{ m.steps.length }} 步</summary>
              <div v-for="(s, j) in m.steps" :key="j" class="ai-step" :class="{ bad: !s.ok }">
                <div>{{ s.ok ? '✓' : '✗' }} {{ s.purpose }} <span class="fc-hint">{{ s.sql ? `${s.rowCount} 行 · ${s.elapsedMs}ms` : '' }}</span></div>
                <pre v-if="s.sql" class="mono">{{ s.sql }}</pre>
                <div v-if="s.error" class="fc-bad">{{ s.error }}</div>
              </div>
            </details>
            <div v-if="m.error" class="fc-warn fc-bad">⚠️ {{ m.error }}</div>
            <div v-if="m.content" class="md ai-reply" v-html="renderSimpleMarkdown(m.content)"></div>
            <div v-if="m.proposals?.length" class="ai-props">
              <div class="ai-props-head">
                <b>💡 AI 提的改动（{{ m.proposals.length }} 条）</b>
                <button class="btn-mini btn-primary" :disabled="!hasPending(m)" @click="applySelected(m)">应用勾选的</button>
                <button class="btn-mini" :disabled="!hasApplied(m)" @click="undo(m)">撤销</button>
              </div>
              <table class="data-table">
                <thead>
                  <tr>
                    <th></th>
                    <th>参数</th>
                    <th class="text-right">原来</th>
                    <th class="text-right">改成</th>
                    <th>原因</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(p, j) in m.proposals" :key="j" :class="{ 'ai-done': p.applied?.ok }">
                    <td><input v-model="p.checked" type="checkbox" :disabled="!p.check.ok || !!p.applied?.ok" /></td>
                    <td class="mono">{{ p.path.replace(`activities.${activityId}.`, '') }}</td>
                    <td class="text-right mono">{{ p.check.ok ? showValue(p.check.oldValue) : '-' }}</td>
                    <td class="text-right mono font-bold">{{ showValue(p.value) }}</td>
                    <td>
                      {{ p.reason }}
                      <span v-if="!p.check.ok" class="fc-bad">（不能应用：{{ p.check.error }}）</span>
                      <span v-else-if="p.applied?.ok" class="ai-ok">✓ 已应用</span>
                      <span v-else-if="p.applied && !p.applied.ok" class="fc-bad">（失败：{{ p.applied.error }}）</span>
                    </td>
                  </tr>
                </tbody>
              </table>
              <div class="fc-hint">应用后在下面点「计算」看新结果。</div>
            </div>
            <div v-if="m.usage" class="fc-hint">{{ formatCost(m.model, m.usage) || modelLabel(m.model) }}</div>
          </template>
        </div>
        <div v-if="busy" class="ai-msg assistant">
          <div class="fc-hint">🤔 {{ modelLabel(curModel) }} 分析中…{{ aiCfg?.remote ? '（对方电脑算完一起返回）' : '' }}</div>
          <div v-for="(s, j) in liveSteps" :key="j" class="ai-step" :class="{ bad: !s.ok }">{{ s.ok ? '✓' : '✗' }} {{ s.purpose }}</div>
        </div>
      </div>
      <div v-if="pending.length || attaching || attachErr" class="ai-atts ai-pending">
        <span v-for="(a, j) in pending" :key="j" class="ai-chip" :title="a.name">
          <img v-if="a.kind === 'image'" :src="attSrc(a)" class="ai-thumb-sm" />
          <template v-else>{{ attIcon(a) }}</template>
          {{ a.name }}
          <button class="ai-x" title="去掉" @click="pending.splice(j, 1)">×</button>
        </span>
        <span v-if="attaching" class="fc-hint">⏳ 读取文件…</span>
        <span v-if="attachErr" class="fc-hint fc-bad">⚠️ {{ attachErr }}</span>
      </div>
      <div class="ai-input" :class="{ drag: dragOver }" @dragover.prevent="dragOver = true" @dragleave="dragOver = false" @drop.prevent="onDrop">
        <input ref="fileInput" type="file" multiple :accept="ACCEPT" hidden @change="onPick" />
        <button class="btn-mini" :disabled="busy || attaching" title="附上图片、PDF、Excel(.xlsx)、CSV、TXT、JSON；也可以直接粘贴截图或把文件拖进来" @click="fileInput?.click()">📎</button>
        <textarea
          v-model="question"
          rows="2"
          class="fc-input ai-text"
          :placeholder="`问 AI 关于「${def.label}」的问题，比如为什么测算比实际高、怎么调能省 20%；可以粘贴截图或拖文件进来（⌘ / Ctrl + Enter 发送）`"
          :disabled="busy"
          @keydown="onKey"
          @paste="onPaste"
        ></textarea>
        <button v-if="!busy" class="btn-mini btn-primary" :disabled="(!question.trim() && !pending.length) || attaching" @click="send()">发送</button>
        <button v-else class="btn-mini" @click="stop">停止</button>
      </div>
    </template>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
<style scoped>
.ai-card {
  border-color: #c7d2fe;
}
.ai-head {
  cursor: pointer;
  user-select: none;
  background: #eef2ff;
}
.ai-auto {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: #334155;
  cursor: pointer;
}
.ai-list {
  max-height: 45vh;
  overflow-y: auto;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  border-bottom: 1px solid #e2e8f0;
}
.ai-msg.user {
  align-self: flex-end;
  max-width: 75%;
}
.ai-bubble {
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 13px;
  color: #0f172a;
  white-space: pre-wrap;
}
.ai-msg.assistant {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ai-reply {
  font-size: 13px;
  color: #0f172a;
  line-height: 1.7;
}
.ai-steps {
  font-size: 12px;
  color: #475569;
}
.ai-steps summary {
  cursor: pointer;
}
.ai-step {
  font-size: 12px;
  color: #475569;
  margin: 4px 0;
}
.ai-step.bad {
  color: #b91c1c;
}
.ai-step pre {
  margin: 2px 0 0;
  padding: 6px 8px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 5px;
  white-space: pre-wrap;
  font-size: 11.5px;
}
.ai-props {
  border: 1px solid #fde68a;
  background: #fffbeb;
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ai-props-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}
.ai-done td {
  background: #f0fdf4;
}
.ai-ok {
  color: #15803d;
  font-weight: 700;
}
.ai-input {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 10px 14px;
}
.ai-input.drag {
  background: #eef2ff;
  outline: 2px dashed #818cf8;
  outline-offset: -4px;
}
.ai-atts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.ai-atts.end {
  justify-content: flex-end;
  margin-bottom: 4px;
}
.ai-pending {
  padding: 8px 14px 0;
}
.ai-thumb {
  max-width: 160px;
  max-height: 110px;
  border-radius: 6px;
  border: 1px solid #e2e8f0;
}
.ai-thumb-sm {
  width: 22px;
  height: 22px;
  object-fit: cover;
  border-radius: 3px;
}
.ai-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 260px;
  padding: 2px 8px;
  font-size: 12px;
  color: #334155;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ai-x {
  border: none;
  background: none;
  color: #94a3b8;
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
}
.ai-x:hover {
  color: #b91c1c;
}
.ai-text {
  flex: 1;
  height: auto;
  padding: 6px 8px;
  resize: vertical;
}
.md :deep(table) {
  border-collapse: collapse;
  font-size: 12px;
  margin: 6px 0;
}
.md :deep(th),
.md :deep(td) {
  border: 1px solid #e2e8f0;
  padding: 3px 8px;
}
.md :deep(th) {
  background: #f8fafc;
}
</style>
