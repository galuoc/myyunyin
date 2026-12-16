<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { Tab5AiProvider, Tab5AiPublicConfig, Tab5AiSqlStep, Tab5AiUsage } from '../../../types/browser'
import { renderSimpleMarkdown } from '../../tab5/utils/simpleMarkdown'
import { ALL_PRESETS, CLAUDE_PRESETS, EFFORT_OPTIONS, OPENAI_PRESETS, PROVIDERS, effortNoteOf, formatCost } from '../../tab5/utils/aiModels'
import { addDays, todayUtc7, useForecastConfig } from './forecastStore'
import { applyChanges, buildForecastContext, checkChange, revertChanges, showValue, type AppliedChange } from './forecastAi'

/**
 * 活动预测 AI：把活动规则说明、当前配置、测算结果（和本机数据库，可查 SQL）喂给 AI，让它给建议或直接调配置。
 * AI 提的改动先列出来勾选应用；开了「自动应用」就收到马上应用，都能撤销。Key / 模型和窗口 5 的 AI 数据分析共用
 */

const props = defineProps<{ siteId: string }>()
const cfg = useForecastConfig(props.siteId)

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
  steps?: Tab5AiSqlStep[]
  proposals?: Proposal[]
  usage?: Tab5AiUsage
  model?: string
  error?: string
}

// ===== AI 配置（服务商 / 模型） =====
const aiCfg = ref<Tab5AiPublicConfig | null>(null)
const provider = computed<Tab5AiProvider>(() => aiCfg.value?.provider ?? 'openai')
const presets = computed(() => (provider.value === 'claude' ? CLAUDE_PRESETS : OPENAI_PRESETS))
const curModel = computed(() => (provider.value === 'claude' ? aiCfg.value?.claudeModel : aiCfg.value?.model) || '')
const effortLabel = computed(() => EFFORT_OPTIONS.find((e) => e.id === aiCfg.value?.effort)?.label.replace(/（.*）/, '') ?? '高')
const hasKey = computed(() => (provider.value === 'claude' ? aiCfg.value?.hasClaudeKey : aiCfg.value?.hasApiKey) ?? false)
async function loadAiCfg() {
  try {
    aiCfg.value = await window.browserAPI.tab6.aiGetConfig()
  } catch {}
}
async function setProvider(p: Tab5AiProvider) {
  aiCfg.value = await window.browserAPI.tab6.aiSaveConfig({ provider: p })
}
async function setModel(id: string) {
  aiCfg.value = await window.browserAPI.tab6.aiSaveConfig(provider.value === 'claude' ? { claudeModel: id } : { model: id })
}

// ===== 对话（按站点留在内存，切页面不丢） =====
const store = ((globalThis as any).__tab6ForecastAi ??= {}) as Record<string, { messages: Msg[]; autoApply: boolean }>
const state = ref((store[props.siteId] ??= { messages: [], autoApply: false }))
const messages = computed(() => state.value.messages)
const question = ref('')
const busy = ref(false)
const liveSteps = ref<Tab5AiSqlStep[]>([])
const listEl = ref<HTMLElement | null>(null)
const scrollDown = () => nextTick(() => listEl.value && (listEl.value.scrollTop = listEl.value.scrollHeight))

const QUICK = [
  { label: '🩺 全面体检', text: '逐个活动对比测算和实际（查数据库同期实际派发），找出差得多的活动和原因；再看各活动测算是否超预算、预算分配是否合理，按影响大小列出建议。' },
  { label: '🎯 校准参数', text: '查最近 14 天实际派发，把各活动的校准参数（命中率、人均次数、系数、领取率、每天领取次数等）调到让测算贴近实际，用 propose_changes 提出来。' },
  { label: '💰 控制在预算内', text: '测算超预算的活动，在不大改玩法的前提下调整规则（门槛 / 奖励金额 / 比例）让日均派发回到预算内，说明每条改动预计省多少，用 propose_changes 提出来。' },
  { label: '📊 重新分配预算', text: '按各活动最近的实际派发和测算，建议每个活动占活动彩金的比例（sharePct）怎么分，合计不超过 100%，用 propose_changes 提出来。' },
]

/** 发给 AI 的历史：助手消息带上提过的改动和用户有没有应用 */
function historyForAi() {
  return messages.value
    .filter((m) => !m.error)
    .map((m) => {
      if (m.role === 'user' || !m.proposals?.length) return { role: m.role, content: m.content }
      const lines = m.proposals.map((p) => `- ${p.path} = ${p.value}：${p.applied?.ok ? '已应用' : p.check.ok ? '未应用' : `无效（${p.check.error}）`}`)
      return { role: m.role, content: `${m.content}\n\n（你提的改动：\n${lines.join('\n')}）` }
    })
}

async function send(text?: string) {
  const q = (text ?? question.value).trim()
  if (!q || busy.value) return
  question.value = ''
  // 窗口 5 可能改过推理强度 / 模型，每次提问前重新读一下显示
  void loadAiCfg()
  messages.value.push({ role: 'user', content: q })
  busy.value = true
  liveSteps.value = []
  scrollDown()
  const endDate = addDays(todayUtc7(), -1)
  try {
    const res = await window.browserAPI.tab6.aiChat({
      messages: historyForAi(),
      startDate: addDays(endDate, -29),
      endDate,
      forecastContext: buildForecastContext(cfg.value, `站点 ${props.siteId}`),
    })
    const proposals: Proposal[] = (res.proposals ?? []).map((p) => ({ ...p, checked: true, check: checkChange(cfg.value, p), applied: null }))
    for (const p of proposals) if (!p.check.ok) p.checked = false
    const msg: Msg = { role: 'assistant', content: res.reply || '', steps: res.steps, proposals, usage: res.usage, model: res.model, error: res.ok ? undefined : res.error }
    messages.value.push(msg)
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
  void window.browserAPI.tab6.aiStop()
}
function clearChat() {
  if (busy.value || !confirm('清空对话？（已应用的改动不会撤销）')) return
  messages.value.splice(0)
}

function applySelected(m: Msg) {
  const todo = (m.proposals ?? []).filter((p) => p.checked && !p.applied?.ok)
  const res = applyChanges(cfg.value, todo)
  todo.forEach((p, i) => (p.applied = res[i]))
}
function undo(m: Msg) {
  const done = (m.proposals ?? []).filter((p) => p.applied?.ok)
  revertChanges(cfg.value, done.map((p) => p.applied!))
  for (const p of done) {
    p.applied = null
    p.check = checkChange(cfg.value, p)
  }
}
const hasApplied = (m: Msg) => !!m.proposals?.some((p) => p.applied?.ok)
const hasPending = (m: Msg) => !!m.proposals?.some((p) => p.checked && !p.applied?.ok)

let offStep: (() => void) | null = null
onMounted(() => {
  void loadAiCfg()
  offStep = window.browserAPI.tab6.onAiStep((s) => {
    if (busy.value && (!s.siteId || s.siteId === props.siteId)) {
      liveSteps.value.push(s)
      scrollDown()
    }
  })
  scrollDown()
})
onUnmounted(() => offStep?.())

const modelLabel = (id?: string) => ALL_PRESETS.find((m) => m.id === id)?.label || id || ''
function onKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    void send()
  }
}
</script>

<template>
  <div class="fc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🤖 AI 建议 / 自动调整 · 活动规则说明、当前配置、测算结果和本机数据库都会给 AI</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="busy || !messages.length" @click="clearChat">清空对话</button>
        </div>
      </div>
      <div class="fc-bar">
        <span class="fc-label">服务商</span>
        <select class="fc-input" :value="provider" :disabled="busy" @change="setProvider(($event.target as HTMLSelectElement).value as Tab5AiProvider)">
          <option v-for="p in PROVIDERS" :key="p.id" :value="p.id">{{ p.label }}</option>
        </select>
        <span class="fc-label">模型</span>
        <select class="fc-input" :value="curModel" :disabled="busy" @change="setModel(($event.target as HTMLSelectElement).value)">
          <option v-if="curModel && !presets.some((m) => m.id === curModel)" :value="curModel">{{ curModel }}</option>
          <option v-for="m in presets" :key="m.id" :value="m.id">{{ m.label }}</option>
        </select>
        <span class="fc-label">推理强度</span>
        <span class="fc-hint" :title="effortNoteOf(curModel)"><b>{{ effortLabel }}</b>（跟窗口 5「AI 数据分析」接口设置走，在那里改）</span>
        <span v-if="aiCfg && !hasKey" class="fc-hint fc-bad">还没填 {{ provider === 'claude' ? 'Claude' : 'OpenAI' }} API Key，先到窗口 5「AI 数据分析」的接口设置里填</span>
        <label class="ai-auto fc-right" title="AI 提出的改动收到就直接应用（可以撤销）">
          <input v-model="state.autoApply" type="checkbox" />
          自动应用 AI 的改动
        </label>
      </div>
      <div class="fc-bar">
        <span class="fc-label">快捷提问</span>
        <button v-for="q in QUICK" :key="q.label" class="btn-mini" :disabled="busy" :title="q.text" @click="send(q.text)">{{ q.label }}</button>
      </div>
    </div>

    <div class="panel-card">
      <div ref="listEl" class="ai-list">
        <div v-if="!messages.length && !busy" class="ai-empty">
          问 AI 关于活动预测的任何问题，比如「天降宝箱为什么测算比实际高？」「签到第 3 天奖励改多少能省 20%？」。<br />
          AI 会看各活动的规则说明、你现在的配置和测算结果，需要时自己写 SQL 查本机数据库；要改配置会列在回答下面，勾选后应用（或打开「自动应用」）。
        </div>
        <div v-for="(m, i) in messages" :key="i" class="ai-msg" :class="m.role">
          <div v-if="m.role === 'user'" class="ai-bubble">{{ m.content }}</div>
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
                <b>💡 AI 提的配置改动（{{ m.proposals.length }} 条）</b>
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
                    <td class="mono">{{ p.path }}</td>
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
              <div class="fc-hint">应用后到对应活动页点「计算」看新结果（预测统计会自动按新规则重算）。</div>
            </div>
            <div v-if="m.usage" class="fc-hint">{{ formatCost(m.model, m.usage) || modelLabel(m.model) }}</div>
          </template>
        </div>
        <div v-if="busy" class="ai-msg assistant">
          <div class="fc-hint">🤔 {{ modelLabel(curModel) }} 分析中…</div>
          <div v-for="(s, j) in liveSteps" :key="j" class="ai-step" :class="{ bad: !s.ok }">{{ s.ok ? '✓' : '✗' }} {{ s.purpose }}</div>
        </div>
      </div>
      <div class="ai-input">
        <textarea v-model="question" rows="3" class="fc-input ai-text" placeholder="问 AI（⌘ / Ctrl + Enter 发送）" :disabled="busy" @keydown="onKey"></textarea>
        <button v-if="!busy" class="btn-mini btn-primary" :disabled="!question.trim()" @click="send()">发送</button>
        <button v-else class="btn-mini" @click="stop">停止</button>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
<style scoped>
.ai-auto {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: #334155;
  cursor: pointer;
}
.ai-list {
  max-height: 62vh;
  min-height: 240px;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ai-empty {
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.8;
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
  border-top: 1px solid #e2e8f0;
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
