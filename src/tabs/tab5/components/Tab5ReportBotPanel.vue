<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import type { Tab1SiteId, Tab5RbDigest, Tab5RbReport, Tab5RbState, Tab5RbStatus } from '../../../types/browser'
import { renderSimpleMarkdown } from '../utils/simpleMarkdown'

/**
 * 群报表 AI 分析：机器人专门分析群里发的表格（Excel 每个工作表 / CSV），每份都存到本机；
 * AI 按「通用规则 + 这类表格的专属规则」找异常和提升，结果发到指定的群
 */

const state = ref<Tab5RbState | null>(null)
const tokenInput = ref('')
const busy = ref(false)
const showGuide = ref(false)
const selectedId = ref('')
const keyword = ref('')
const testResult = ref('')
const summaryDate = ref(new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10))

/** 设置表单（改完点保存才生效） */
const form = reactive({
  targetChatId: '',
  sourceChatIds: '',
  autoAnalyze: true,
  autoSend: false,
  aiSiteId: '201' as '201' | '106',
  maxChars: 600,
  qaEnabled: true,
  digestEnabled: true,
  digestTime: '00:32',
  digestSites: ['201', '106'] as Tab1SiteId[],
})
const FORM_KEYS = ['targetChatId', 'sourceChatIds', 'autoAnalyze', 'autoSend', 'aiSiteId', 'maxChars', 'qaEnabled', 'digestEnabled', 'digestTime', 'digestSites'] as const
/** 表单和已保存的设置不一样 = 有改动未保存 */
function isDirtyAgainst(s: Tab5RbState | null) {
  if (!s) return false
  return FORM_KEYS.some((k) => String(form[k]) !== String(s.config[k]))
}
const formDirty = computed(() => isDirtyAgainst(state.value))

const STATUS_TEXT: Record<Tab5RbStatus, string> = {
  received: '未分析',
  queued: '排队中',
  analyzing: '分析中',
  done: '已分析',
  error: '失败',
}

const reports = computed(() => state.value?.reports || [])
const filteredReports = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  return k ? reports.value.filter((r) => `${r.fileName} ${r.chatTitle} ${r.typeKey}`.toLowerCase().includes(k)) : reports.value
})
const selected = computed<Tab5RbReport | null>(() => reports.value.find((r) => r.id === selectedId.value) || null)
const summaryBusy = computed(() => !!state.value?.busyIds.includes(`summary:${summaryDate.value}`))
const doneOnDate = computed(
  () => reports.value.filter((r) => r.status === 'done' && utc7Date(r.receivedAt) === summaryDate.value).length
)

function utc7Date(ts: number) {
  return new Date(ts + 7 * 3600_000).toISOString().slice(0, 10)
}

function fmtTime(ts?: number) {
  if (!ts) return '-'
  return new Date(ts + 7 * 3600_000).toISOString().slice(5, 16).replace('T', ' ')
}

function fmtSize(b: number) {
  return b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`
}

function applyState(next: Tab5RbState | null) {
  if (!next) return
  // 没改过表单（或刚保存）就跟着后台刷新；改了一半不覆盖
  const keepForm = isDirtyAgainst(state.value)
  state.value = next
  if (!keepForm) {
    const c = next.config
    Object.assign(form, {
      targetChatId: c.targetChatId,
      sourceChatIds: c.sourceChatIds,
      autoAnalyze: c.autoAnalyze,
      autoSend: c.autoSend,
      aiSiteId: c.aiSiteId,
      maxChars: c.maxChars,
      qaEnabled: c.qaEnabled,
      digestEnabled: c.digestEnabled,
      digestTime: c.digestTime,
      digestSites: [...c.digestSites],
    })
  }
  if (!selectedId.value || !next.reports.some((r) => r.id === selectedId.value)) selectedId.value = next.reports[0]?.id || ''
}

const api = () => window.browserAPI.tab5

async function run<T>(fn: () => Promise<T>) {
  busy.value = true
  try {
    return await fn()
  } finally {
    busy.value = false
  }
}

async function saveToken() {
  if (!tokenInput.value.trim()) return
  await run(async () => applyState(await api().rbSaveConfig({ token: tokenInput.value.trim() })))
  tokenInput.value = ''
}

async function toggleEnabled() {
  if (!state.value) return
  await run(async () => applyState(await api().rbSaveConfig({ enabled: !state.value!.config.enabled })))
}

async function clearToken() {
  if (!confirm('清除 Bot Token 并停止机器人？')) return
  await run(async () => applyState(await api().rbSaveConfig({ token: null, enabled: false })))
}

async function saveSettings() {
  await run(async () => {
    let next
    try {
      next = await api().rbSaveConfig({ ...form, digestSites: [...form.digestSites], maxChars: Number(form.maxChars) || 600 })
    } catch (err: any) {
      alert(String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
      return
    }
    // 保存成功：用后台返回的设置覆盖表单
    state.value = null
    applyState(next)
  })
}

async function testSend() {
  testResult.value = '发送中...'
  if (formDirty.value) await saveSettings()
  const res = await api().rbTestSend()
  testResult.value = res.ok ? '✅ 已发送，去群里看看' : `❌ ${res.error}`
}

async function sendMenu() {
  testResult.value = '正在发送底部快捷菜单...'
  if (formDirty.value) await saveSettings()
  const res = await api().rbSendMenu()
  testResult.value = res.ok ? '✅ 底部快捷菜单已发到群里（群里随时发 /menu 也可呼出）' : `❌ ${res.error}`
}

async function useAsTarget(chatId: string) {
  form.targetChatId = chatId
  await saveSettings()
}

function toggleSource(chatId: string) {
  const list = form.sourceChatIds.split(/[\s,，;；]+/).filter(Boolean)
  form.sourceChatIds = (list.includes(chatId) ? list.filter((x) => x !== chatId) : [...list, chatId]).join(',')
}

function isSource(chatId: string) {
  const list = (state.value?.config.sourceChatIds || '').split(/[\s,，;；]+/).filter(Boolean)
  return list.length === 0 || list.includes(chatId)
}

/** 分析规则：通用规则 + 选中表格那一类的专属规则（都是本机文件，改完下次分析就用） */
const generalRules = reactive({ text: '', saved: '', path: '', msg: '' })
const typeRules = reactive({ typeKey: '', text: '', saved: '', path: '', msg: '' })

async function loadGeneralRules() {
  const r = await api().rbGetRules('')
  if (r) Object.assign(generalRules, { text: r.text, saved: r.text, path: r.path, msg: '' })
}

async function saveGeneralRules() {
  const r = await api().rbSaveRules('', generalRules.text)
  if (r) Object.assign(generalRules, { text: r.text, saved: r.text, path: r.path, msg: '✅ 已保存，下次分析生效' })
}

async function loadTypeRules(typeKey: string) {
  if (!typeKey) return
  const r = await api().rbGetRules(typeKey)
  if (r) Object.assign(typeRules, { typeKey, text: r.text, saved: r.text, path: r.path, msg: '' })
}

async function saveTypeRules() {
  const r = await api().rbSaveRules(typeRules.typeKey, typeRules.text)
  if (r) Object.assign(typeRules, { text: r.text, saved: r.text, path: r.path, msg: '✅ 已保存，这类表格下次分析生效' })
}

watch(
  () => selected.value?.typeKey,
  (k) => {
    if (k && k !== typeRules.typeKey) void loadTypeRules(k)
  },
  { immediate: true }
)

/** 每日 AI 日报 */
const digestList = computed(() => state.value?.digests || [])
const digestRunning = computed(() => digestList.value.some((d) => d.status === 'running'))
const openDigestId = ref('')
const digestDate = ref(new Date(Date.now() + 7 * 3600_000 - 86400_000).toISOString().slice(0, 10))
const digestRules = reactive({ text: '', saved: '', path: '', msg: '' })
const DIGEST_RULES = '_每日日报'

function toggleDigestSite(id: Tab1SiteId) {
  form.digestSites = form.digestSites.includes(id) ? form.digestSites.filter((x) => x !== id) : ([...form.digestSites, id].sort() as Tab1SiteId[])
}

async function runDigest(siteId?: Tab1SiteId) {
  try {
    applyState(await api().rbRunDigest({ siteId, date: digestDate.value }))
  } catch (err: any) {
    alert(err?.message || String(err))
  }
}

async function sendDigest(d: Tab5RbDigest) {
  await run(async () => applyState(await api().rbSendDigest(d.id)))
}

async function deleteDigest(d: Tab5RbDigest) {
  if (!confirm(`删除 ${d.siteId} ${d.date} 的日报？`)) return
  applyState(await api().rbDeleteDigest(d.id))
}

async function loadDigestRules() {
  const r = await api().rbGetRules(DIGEST_RULES)
  if (r) Object.assign(digestRules, { text: r.text, saved: r.text, path: r.path, msg: '' })
}

async function saveDigestRules() {
  const r = await api().rbSaveRules(DIGEST_RULES, digestRules.text)
  if (r) Object.assign(digestRules, { text: r.text, saved: r.text, path: r.path, msg: '✅ 已保存，下次日报生效' })
}

/** 群提问记录：展开看回答 */
const openQaId = ref('')
const qaList = computed(() => state.value?.qa || [])
const qaChatSet = computed(() => new Set(state.value?.qaChatIds || []))
async function deleteQa(id: string) {
  applyState(await api().rbDeleteQa(id))
}

async function removeChat(chatId: string) {
  if (!confirm('从列表里移除这个群？（不会退群，群里再有消息会重新出现）')) return
  applyState(await api().rbRemoveChat(chatId))
}

async function analyze(r: Tab5RbReport) {
  applyState(await api().rbAnalyze(r.id))
}

async function stop(r: Tab5RbReport) {
  await api().rbStop(r.id)
}

async function sendReport(r: Tab5RbReport) {
  await run(async () => applyState(await api().rbSend(r.id)))
}

async function removeReport(r: Tab5RbReport) {
  if (!confirm(`删除报表 ${r.fileName}（连同本机保存的文件和分析结果）？`)) return
  applyState(await api().rbDelete(r.id))
}

async function summarize(send: boolean) {
  applyState(await api().rbSummarize(summaryDate.value, send))
}

async function sendSummary(id: string) {
  await run(async () => applyState(await api().rbSendSummary(id)))
}

async function deleteSummary(id: string) {
  if (!confirm('删除这条汇总？')) return
  applyState(await api().rbDeleteSummary(id))
}

let off: (() => void) | null = null
onMounted(async () => {
  off = window.browserAPI?.tab5?.onRbState?.((s) => applyState(s)) || null
  applyState((await window.browserAPI?.tab5?.rbGetState?.()) ?? null)
  await loadGeneralRules()
  await loadDigestRules()
})
onUnmounted(() => off?.())
</script>

<template>
  <div class="panel-card rb-panel">
    <div class="panel-header">
      <div class="rb-title">
        <span>📑 群报表 AI 分析</span>
        <span class="panel-note">机器人专门分析群里发的表格（Excel 每个工作表都分析、CSV），每份都完整存到本机；AI 按分析规则找异常和明显提升，精简结论发到指定的群</span>
      </div>
      <button class="btn-mini" @click="showGuide = !showGuide">{{ showGuide ? '收起说明' : '❓ 使用说明' }}</button>
    </div>

    <div v-if="showGuide" class="guide-box">
      <ol>
        <li>在 Telegram 找 <b>@BotFather</b> 发 <code>/newbot</code> 建一个<b>新的</b>机器人（不要和 201 / 106 问答机器人共用 Token，否则会 409 冲突）。</li>
        <li>在 BotFather 发 <code>/setprivacy</code> → 选这个机器人 → <b>Disable</b>（关掉隐私模式），否则机器人收不到群里别人发的文件；或者把机器人设为群管理员。</li>
        <li>把机器人拉进发表格的群，和要接收分析结果的群。在群里发 <code>/chatid</code> 能看到群 ID，下面「机器人所在的群」里也会列出来。</li>
        <li>在「发送到群」填接收结果的群 ID（一般是 -100 开头），点「测试发送」确认。</li>
        <li>群里发 .xlsx / .csv 表格后自动保存到本机并分析；有同类（文件名去掉日期数字后相同）的上一期表格时，会一起给 AI 对比。</li>
        <li>「📏 分析规则」= 通用规则 + 每类表格的专属规则，都存成本机文件，每次分析读最新的；以后要加强分析某处、加规则，改这里或直接改文件就行。</li>
        <li>AI 用 Tab5「🤖 AI 数据分析」里配好的云端服务商（ChatGPT / Claude），可选用 201 还是 106 那套设置。本程序要保持打开。</li>
      </ol>
      <div class="privacy-note">⚠️ 表格内容会发给 AI 服务商分析，结论经 Telegram 发到群里。</div>
    </div>

    <div class="bot-bar">
      <div class="bot-status">
        <span class="dot" :class="state?.running ? (state.lastError ? 'warn' : 'on') : 'off'"></span>
        <b>{{ state?.statusText || '加载中...' }}</b>
        <span v-if="state?.lastError" class="text-red err-text">{{ state.lastError }}</span>
      </div>
      <input
        v-model="tokenInput"
        type="password"
        class="field-input mono token-input"
        :placeholder="state?.config.hasToken ? `已保存 ${state.config.tokenMasked}（输入新 Token 可替换）` : '填写报表机器人的 Bot Token'"
        autocomplete="off"
        @keydown.enter="saveToken"
      />
      <button class="btn-mini" :disabled="busy || !tokenInput.trim()" @click="saveToken">保存 Token</button>
      <button
        class="btn-mini"
        :class="state?.config.enabled ? 'btn-danger' : 'btn-primary'"
        :disabled="busy || !state?.config.hasToken"
        @click="toggleEnabled"
      >
        {{ state?.config.enabled ? '停止机器人' : '启动机器人' }}
      </button>
      <button v-if="state?.config.hasToken" class="btn-mini" :disabled="busy" @click="clearToken">清除 Token</button>
    </div>

    <div v-if="state?.running && state.canReadAllGroupMessages === false" class="warn-bar">
      ⚠️ 这个机器人还开着隐私模式，收不到群里别人发的文件：在 @BotFather 发 /setprivacy → 选 @{{ state.botUsername }} → Disable，然后把机器人移出群再重新拉进来（或设为群管理员）。
    </div>
    <div v-if="state && !state.aiReady" class="warn-bar">
      ⚠️ {{ state.config.aiSiteId }} 的「🤖 AI 数据分析」还没填 API Key，表格收得到但分析不了。
    </div>

    <div class="rb-scroll">
      <!-- 设置 -->
      <section class="rb-section">
        <div class="sec-title">⚙️ 设置</div>
        <div class="set-grid">
          <label>发送到群 ID</label>
          <div class="set-row">
            <input v-model="form.targetChatId" class="field-input mono w-220" placeholder="如 -1001234567890" />
            <button class="btn-mini" :disabled="busy || !form.targetChatId.trim() || !state?.running" @click="testSend">测试发送</button>
            <button
              class="btn-mini btn-primary"
              :disabled="busy || !form.targetChatId.trim() || !state?.running"
              title="向目标群发送底部常驻快捷菜单按钮（群里发 /menu 也可呼出）"
              @click="sendMenu"
            >
              📱 发送底部快捷菜单
            </button>
            <span class="hint">{{ testResult }}</span>
          </div>

          <label>只监听这些群</label>
          <div class="set-row">
            <input v-model="form.sourceChatIds" class="field-input mono w-420" placeholder="群 ID，多个用逗号隔开；留空 = 机器人所在的群都监听" />
          </div>

          <label>自动处理</label>
          <div class="set-row">
            <label class="chk"><input v-model="form.autoAnalyze" type="checkbox" /> 收到表格自动分析</label>
            <label class="chk"><input v-model="form.autoSend" type="checkbox" /> 分析完自动发到群</label>
          </div>

          <label>AI 设置</label>
          <div class="set-row">
            <select v-model="form.aiSiteId" class="field-input">
              <option value="201">用 201 的 AI 设置</option>
              <option value="106">用 106 的 AI 设置</option>
            </select>
            <span class="hint">每条结论不超过</span>
            <input v-model.number="form.maxChars" type="number" min="200" max="3000" step="100" class="field-input w-80" />
            <span class="hint">字</span>
          </div>

          <label>群里提问</label>
          <div class="set-row">
            <label class="chk"><input v-model="form.qaEnabled" type="checkbox" /> 允许在配置的群里 @机器人 提问（能查 201 / 106 两个站点的库）</label>
            <span class="hint">只有「发送到群」和「只监听这些群」里填了的群能用，其他群和私聊都不回复</span>
          </div>

          <label>每日 AI 日报</label>
          <div class="set-row">
            <label class="chk"><input v-model="form.digestEnabled" type="checkbox" /> 每天</label>
            <input v-model="form.digestTime" class="field-input mono w-80" placeholder="00:32" />
            <span class="hint">（UTC+7）分析前一天的</span>
            <label class="chk"><input type="checkbox" :checked="form.digestSites.includes('201')" @change="toggleDigestSite('201')" /> 201</label>
            <label class="chk"><input type="checkbox" :checked="form.digestSites.includes('106')" @change="toggleDigestSite('106')" /> 106</label>
            <span class="hint">每个站点单独一条发到「发送到群」</span>
          </div>

          <label>本机数据</label>
          <div class="set-row">
            <span class="hint mono">{{ state?.dataDir }}</span>
            <span class="hint">共 {{ state?.totalReports ?? 0 }} 份表格</span>
            <button class="btn-mini" @click="api().rbOpenDir('root')">打开数据文件夹</button>
          </div>
        </div>
        <div class="set-actions">
          <button class="btn-mini btn-primary" :disabled="busy || !formDirty" @click="saveSettings">保存设置</button>
          <span v-if="formDirty" class="hint">有改动未保存</span>
        </div>
      </section>

      <!-- 每日 AI 日报 -->
      <section class="rb-section">
        <div class="sec-title">
          ⏰ 每日 AI 日报
          <span class="hint">
            {{ state?.config.digestEnabled ? `每天 ${state.config.digestTime}（UTC+7）分析 ${state.config.digestSites.join(' / ') || '-'} 前一天的数据` : '已关闭' }}
            <template v-if="state?.config.digestLastRun"> · 最近定时：{{ state.config.digestLastRun }}</template>
          </span>
        </div>
        <div class="set-row">
          <span class="hint">手动生成</span>
          <input v-model="digestDate" type="date" class="field-input" />
          <button class="btn-mini btn-primary" :disabled="digestRunning || !state?.running" @click="runDigest()">生成并发到群（{{ (state?.config.digestSites.length ? state.config.digestSites : ['201', '106']).join(' + ') }}）</button>
          <button class="btn-mini" :disabled="digestRunning || !state?.running" @click="runDigest('201')">只 201</button>
          <button class="btn-mini" :disabled="digestRunning || !state?.running" @click="runDigest('106')">只 106</button>
          <span v-if="!state?.config.targetChatId" class="hint text-red">还没填「发送到群 ID」，生成了也发不出去</span>
        </div>
        <div class="empty-small">
          流程：先让 Tab5 重新同步该站点的日运营报表和会员当日投注 → 程序按固定口径算好指标（总盘对比前一天 / 前 7 天均值 / 上周同日、充值渠道、提现、会员输赢、彩金按活动、首充按渠道）→ AI 挑重点写结论（不超过「每条结论」字数）→ 发到群。群里回复日报再 @机器人 可以追问。
        </div>
        <div v-for="d in digestList" :key="d.id" class="qa-item">
          <div class="qa-head" @click="openDigestId = openDigestId === d.id ? '' : d.id">
            <span class="st" :class="d.status === 'running' ? 'st-analyzing' : d.status === 'done' ? 'st-done' : 'st-error'">
              {{ d.status === 'running' ? d.stage || '生成中' : d.status === 'done' ? '已生成' : '失败' }}
            </span>
            <b>{{ d.siteId }}</b>
            <span>{{ d.date }}</span>
            <span class="hint">{{ d.trigger === 'schedule' ? '定时' : '手动' }}</span>
            <span v-if="d.sentAt" class="hint">✅ 已发 {{ fmtTime(d.sentAt) }}</span>
            <span v-else-if="d.sendError" class="hint text-red">发送失败：{{ d.sendError }}</span>
            <span v-if="d.error" class="qa-q text-red">{{ d.error }}</span>
            <span class="flex-1"></span>
            <span class="hint">{{ fmtTime(d.at) }}</span>
            <button v-if="d.text" class="btn-mini" :disabled="busy || !state?.running" @click.stop="sendDigest(d)">{{ d.sentAt ? '再发一次' : '发到群' }}</button>
            <button class="btn-mini" @click.stop="deleteDigest(d)">删除</button>
          </div>
          <div v-if="openDigestId === d.id" class="qa-body">
            <div v-if="d.text" class="md" v-html="renderSimpleMarkdown(d.text)"></div>
            <div class="hint">
              后台数据更新于 {{ d.dataUpdateTime || '-' }}
              <template v-if="d.sqlCount"> · AI 补查 {{ d.sqlCount }} 次</template>
              <template v-if="d.model"> · {{ d.model }}</template>
              <template v-if="d.usage"> · 输入 {{ d.usage.inputTokens.toLocaleString() }} / 输出 {{ d.usage.outputTokens.toLocaleString() }} tokens</template>
            </div>
          </div>
        </div>
        <div class="sec-sub">日报规则（AI 写日报时按这里挑重点）</div>
        <textarea v-model="digestRules.text" class="field-input w-full rules-box" rows="7"></textarea>
        <div class="set-row rules-foot">
          <button class="btn-mini btn-primary" :disabled="digestRules.text === digestRules.saved" @click="saveDigestRules">保存日报规则</button>
          <span v-if="digestRules.text !== digestRules.saved" class="hint">有改动未保存</span>
          <span class="hint">{{ digestRules.msg }}</span>
          <span class="hint mono">{{ digestRules.path }}</span>
        </div>
      </section>

      <!-- 分析规则 -->
      <section class="rb-section">
        <div class="sec-title">
          📏 分析规则（所有表格通用）
          <button class="btn-mini" @click="api().rbOpenDir('rules')">打开规则文件夹</button>
        </div>
        <textarea v-model="generalRules.text" class="field-input w-full rules-box" rows="7"></textarea>
        <div class="set-row rules-foot">
          <button class="btn-mini btn-primary" :disabled="generalRules.text === generalRules.saved" @click="saveGeneralRules">保存通用规则</button>
          <span v-if="generalRules.text !== generalRules.saved" class="hint">有改动未保存</span>
          <span class="hint">{{ generalRules.msg }}</span>
          <span class="hint mono">{{ generalRules.path }}</span>
        </div>
        <div class="empty-small">每行一条；# 开头是注释不发给 AI。某一类表格的专属规则在下面选中表格后填写。</div>
      </section>

      <!-- 群里提问 -->
      <section class="rb-section">
        <div class="sec-title">
          💬 群里 @机器人 的提问（{{ qaList.length }}）
          <span class="hint">可提问的群：{{ state?.qaChatIds.length ? state.qaChatIds.join('、') : '还没有（在上面填「发送到群」或「只监听这些群」）' }}</span>
        </div>
        <div v-if="!qaList.length" class="empty-small">
          还没有提问。在可提问的群里 @{{ state?.botUsername || '机器人' }} + 问题即可，可以一起发多张图片 / 多个文件，或回复某条文件消息再 @机器人。
        </div>
        <div v-for="q in qaList" :key="q.id" class="qa-item" :class="`qa-${q.status}`">
          <div class="qa-head" @click="openQaId = openQaId === q.id ? '' : q.id">
            <span class="st" :class="q.status === 'running' ? 'st-analyzing' : q.status === 'done' ? 'st-done' : 'st-error'">
              {{ q.status === 'running' ? '回答中' : q.status === 'done' ? '已回答' : '失败' }}
            </span>
            <b>{{ q.fromName }}</b>
            <span class="qa-q">{{ q.question }}</span>
            <span v-if="q.files.length" class="hint">📎 {{ q.files.length }} 个文件</span>
            <span v-if="q.reportFile" class="hint" :title="q.reportFile">📑 用了报表</span>
            <span class="flex-1"></span>
            <span class="hint">{{ q.chatTitle }} · {{ fmtTime(q.at) }}</span>
            <button v-if="q.status === 'running'" class="btn-mini btn-danger" @click.stop="api().rbStopQa(q.chatId)">停止</button>
            <button v-else class="btn-mini" @click.stop="deleteQa(q.id)">删除</button>
          </div>
          <div v-if="openQaId === q.id" class="qa-body">
            <div v-if="q.reportFile" class="hint">用到的报表：{{ q.reportFile }}</div>
            <div v-if="q.files.length" class="hint">文件：{{ q.files.map((f) => `${f.name}（${fmtSize(f.size)}）`).join('、') }}</div>
            <div v-if="q.error" class="text-red err-text">❌ {{ q.error }}</div>
            <div v-if="q.answer" class="md" v-html="renderSimpleMarkdown(q.answer)"></div>
            <div class="hint">
              <template v-if="q.sqlCount">查库 {{ q.sqlCount }} 次（{{ q.sqlSites?.join(' / ') || '-' }}）· </template>
              <template v-if="q.exports?.length">导出 {{ q.exports.join('、') }} · </template>
              {{ q.model || '' }}
              <template v-if="q.usage"> · 输入 {{ q.usage.inputTokens.toLocaleString() }} / 输出 {{ q.usage.outputTokens.toLocaleString() }} tokens</template>
            </div>
          </div>
        </div>
      </section>

      <!-- 群 -->
      <section class="rb-section">
        <div class="sec-title">👥 机器人所在的群（{{ state?.chats.length || 0 }}）</div>
        <div v-if="!state?.chats.length" class="empty-small">还没有。把机器人拉进群，或在群里发 /chatid，这里就会出现。</div>
        <table v-else class="data-table chat-table">
          <thead>
            <tr>
              <th>群名</th>
              <th>群 ID</th>
              <th>监听</th>
              <th>最近消息</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in state.chats" :key="c.id">
              <td>
                {{ c.title }}
                <span v-if="c.id === state.config.targetChatId" class="badge target">接收结果</span>
                <span v-if="qaChatSet.has(c.id) && state.config.qaEnabled" class="badge qa-badge">可提问</span>
              </td>
              <td class="mono">{{ c.id }}</td>
              <td>
                <label class="chk" :title="state.config.sourceChatIds ? '' : '「只监听这些群」留空时所有群都监听'">
                  <input type="checkbox" :checked="isSource(c.id)" @change="toggleSource(c.id)" />
                  {{ isSource(c.id) ? '监听' : '不监听' }}
                </label>
              </td>
              <td>{{ fmtTime(c.lastSeenAt) }}</td>
              <td class="nowrap">
                <button class="btn-mini" :disabled="c.id === state.config.targetChatId" @click="useAsTarget(c.id)">设为接收群</button>
                <button class="btn-mini" @click="removeChat(c.id)">移除</button>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="formDirty" class="empty-small">改了监听的群，记得点上面的「保存设置」。</div>
      </section>

      <!-- 全部项目汇总 -->
      <section class="rb-section">
        <div class="sec-title">🗂 当天汇总（把某天所有表格的结论汇成一条）</div>
        <div class="set-row">
          <input v-model="summaryDate" type="date" class="field-input" />
          <span class="hint">这天已分析 {{ doneOnDate }} 份表格</span>
          <button class="btn-mini" :disabled="summaryBusy || !doneOnDate" @click="summarize(false)">{{ summaryBusy ? '汇总中...' : '生成汇总' }}</button>
          <button class="btn-mini btn-primary" :disabled="summaryBusy || !doneOnDate || !state?.config.targetChatId" @click="summarize(true)">生成并发到群</button>
        </div>
        <div v-for="s in (state?.summaries || []).slice(0, 5)" :key="s.id" class="summary-card">
          <div class="summary-head">
            <b>{{ s.date }}</b>
            <span class="hint">{{ s.reportIds.length }} 份表格 · {{ fmtTime(s.createdAt) }} · {{ s.model }}</span>
            <span v-if="s.sentAt" class="badge sent">已发群 {{ fmtTime(s.sentAt) }}</span>
            <span v-if="s.sendError" class="text-red err-text">发送失败：{{ s.sendError }}</span>
            <span class="flex-1"></span>
            <button class="btn-mini" :disabled="busy || !state?.config.targetChatId" @click="sendSummary(s.id)">{{ s.sentAt ? '再发一次' : '发到群' }}</button>
            <button class="btn-mini" @click="deleteSummary(s.id)">删除</button>
          </div>
          <div class="md" v-html="renderSimpleMarkdown(s.text)"></div>
        </div>
      </section>

      <!-- 报表 -->
      <section class="rb-section rb-reports">
        <div class="sec-title">
          📥 收到的表格（{{ state?.totalReports ?? 0 }}<template v-if="(state?.totalReports ?? 0) > reports.length">，显示最近 {{ reports.length }}</template>）
          <input v-model="keyword" class="field-input w-220" placeholder="搜文件名 / 群名" />
        </div>
        <div v-if="!reports.length" class="empty-small">还没有收到表格。群里有人发 .xlsx / .csv 文件后会出现在这里。</div>
        <div v-else class="rb-body">
          <aside class="rep-list">
            <div
              v-for="r in filteredReports"
              :key="r.id"
              class="rep-item"
              :class="{ active: r.id === selectedId }"
              @click="selectedId = r.id"
            >
              <div class="rep-name">{{ r.fileName }}</div>
              <div class="rep-meta">
                <span class="st" :class="`st-${r.status}`">{{ STATUS_TEXT[r.status] }}</span>
                <span v-if="r.sentAt" class="st st-sent">已发群</span>
                {{ fmtTime(r.receivedAt) }} · {{ r.sheets.length }} 个工作表 · {{ r.chatTitle }}
              </div>
            </div>
          </aside>

          <div class="rep-detail">
            <div v-if="!selected" class="empty-small">左边选一份表格</div>
            <template v-else>
              <div class="det-head">
                <div>
                  <b>{{ selected.fileName }}</b>
                  <div class="hint">
                    群「{{ selected.chatTitle }}」 · {{ selected.fromName || '未知' }} 发送于 {{ fmtTime(selected.receivedAt) }}（UTC+7）· {{ fmtSize(selected.size) }}
                  </div>
                  <div v-if="selected.caption" class="hint">说明：{{ selected.caption }}</div>
                  <div class="hint">本机目录：<span class="mono">{{ selected.dir }}</span></div>
                </div>
                <div class="det-actions">
                  <button
                    v-if="selected.status === 'analyzing' || selected.status === 'queued'"
                    class="btn-mini btn-danger"
                    @click="stop(selected)"
                  >
                    停止
                  </button>
                  <button v-else class="btn-mini btn-primary" :disabled="!state?.aiReady" @click="analyze(selected)">
                    {{ selected.analysis ? '重新分析' : '分析' }}
                  </button>
                  <button
                    class="btn-mini"
                    :disabled="busy || !selected.analysis || !state?.config.targetChatId"
                    :title="state?.config.targetChatId ? '' : '先在设置里填发送到群 ID'"
                    @click="sendReport(selected)"
                  >
                    {{ selected.sentAt ? '再发一次' : '发到群' }}
                  </button>
                  <button class="btn-mini" @click="api().rbShowFile(selected.id)">打开文件夹</button>
                  <button class="btn-mini btn-danger" @click="removeReport(selected)">删除</button>
                </div>
              </div>

              <div class="sheets">
                <span v-for="s in selected.sheets" :key="s.name" class="sheet-chip">{{ s.name }} <em>{{ s.rows }} 行 × {{ s.cols }} 列</em></span>
              </div>
              <div class="hint">
                {{ selected.compareWithName ? `对比上一期：${selected.compareWithName}` : selected.status === 'done' ? '没有找到上一期同类表格，只按本期分析' : '' }}
              </div>

              <div v-if="selected.status === 'analyzing'" class="status-box">🤖 AI 正在分析...</div>
              <div v-else-if="selected.status === 'queued'" class="status-box">⏳ 排队中，前面的报表分析完就轮到它</div>
              <div v-if="selected.error" class="status-box err">❌ {{ selected.error }}</div>
              <div v-if="selected.sendError" class="status-box err">发群失败：{{ selected.sendError }}</div>
              <div v-if="selected.analysis" class="analysis">
                <div class="md" v-html="renderSimpleMarkdown(selected.analysis)"></div>
                <div class="hint">
                  {{ selected.model }} · 分析于 {{ fmtTime(selected.analyzedAt) }}
                  <template v-if="selected.usage"> · 输入 {{ selected.usage.inputTokens.toLocaleString() }} / 输出 {{ selected.usage.outputTokens.toLocaleString() }} tokens</template>
                  <template v-if="selected.sentAt"> · 已发群 {{ fmtTime(selected.sentAt) }}</template>
                </div>
              </div>

              <div class="type-rules">
                <div class="sec-title">
                  📐 这类表格的专属规则
                  <span class="badge">类型：{{ selected.typeKey }}</span>
                  <span class="hint">文件名去掉日期数字后相同的表格都算这一类，共用这些规则</span>
                </div>
                <textarea
                  v-model="typeRules.text"
                  class="field-input w-full rules-box"
                  rows="5"
                  placeholder="例如：&#10;- 第二个工作表是渠道明细，重点看首充人数和首充率&#10;- 提现/充值超过 80% 算异常&#10;- 杀率低于 3% 要提醒"
                ></textarea>
                <div class="set-row rules-foot">
                  <button class="btn-mini btn-primary" :disabled="typeRules.text === typeRules.saved" @click="saveTypeRules">保存专属规则</button>
                  <span v-if="typeRules.text !== typeRules.saved" class="hint">有改动未保存</span>
                  <span class="hint">{{ typeRules.msg }}</span>
                  <span v-if="typeRules.saved" class="hint mono">{{ typeRules.path }}</span>
                </div>
              </div>
            </template>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

<style scoped>
.rb-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.rb-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.guide-box {
  padding: 10px 16px;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
  font-size: 12.5px;
  line-height: 1.7;
}
.guide-box ol {
  margin: 0;
  padding-left: 18px;
}
.guide-box code {
  background: #e2e8f0;
  border-radius: 4px;
  padding: 0 4px;
}
.privacy-note {
  margin-top: 6px;
  font-size: 11.5px;
  color: #b45309;
}
.bot-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid #e2e8f0;
}
.bot-status {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  flex: 1;
  min-width: 220px;
}
.err-text {
  font-size: 11.5px;
}
.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}
.dot.on {
  background: #10b981;
}
.dot.warn {
  background: #f59e0b;
}
.dot.off {
  background: #94a3b8;
}
.field-input {
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 12.5px;
  background: #fff;
}
.token-input {
  width: 300px;
}
.w-80 {
  width: 80px;
}
.w-120 {
  width: 120px;
}
.w-220 {
  width: 220px;
}
.w-420 {
  width: 420px;
}
.w-full {
  width: 100%;
  resize: vertical;
  font-family: inherit;
}
.btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
}
.btn-primary:disabled {
  opacity: 0.5;
}
.btn-danger {
  color: #dc2626;
  border-color: rgba(220, 38, 38, 0.45);
}
.warn-bar {
  padding: 8px 14px;
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
  color: #92400e;
  font-size: 12.5px;
}
.rb-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.rb-section {
  padding: 12px 14px;
  border-bottom: 1px solid #e2e8f0;
}
.sec-title {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 600;
  font-size: 13px;
  color: #1e293b;
  margin-bottom: 8px;
}
.set-grid {
  display: grid;
  grid-template-columns: 110px 1fr;
  gap: 8px 12px;
  align-items: center;
  font-size: 12.5px;
}
.set-grid > label {
  color: #475569;
  text-align: right;
}
.set-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.set-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding-left: 122px;
}
.chk {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12.5px;
  cursor: pointer;
}
.hint {
  font-size: 12px;
  color: #64748b;
}
.empty-small {
  font-size: 12px;
  color: #94a3b8;
  padding: 4px 0;
}
.chat-table td {
  font-size: 12.5px;
  vertical-align: middle;
}
.nowrap {
  white-space: nowrap;
}
.badge {
  display: inline-block;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  background: #e2e8f0;
  color: #334155;
}
.badge.target {
  background: #dcfce7;
  color: #166534;
}
.badge.sent {
  background: #dbeafe;
  color: #1e40af;
}
.badge.proj {
  background: #ede9fe;
  color: #5b21b6;
  font-weight: 600;
}
.flex-1 {
  flex: 1;
}
.summary-card {
  margin-top: 10px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 8px 12px;
  background: #fafafa;
}
.summary-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 4px;
}
.rb-body {
  display: flex;
  gap: 12px;
  min-height: 420px;
}
.rep-list {
  width: 300px;
  flex-shrink: 0;
  max-height: 640px;
  overflow: auto;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
}
.rep-item {
  padding: 8px 10px;
  border-bottom: 1px solid #f1f5f9;
  cursor: pointer;
}
.rep-item:hover {
  background: #f8fafc;
}
.rep-item.active {
  background: #eff6ff;
}
.rep-name {
  font-size: 12.5px;
  color: #0f172a;
  word-break: break-all;
}
.rep-meta {
  margin-top: 3px;
  font-size: 11.5px;
  color: #64748b;
}
.st {
  display: inline-block;
  padding: 0 5px;
  border-radius: 4px;
  margin-right: 4px;
  font-size: 11px;
  background: #f1f5f9;
}
.st-done {
  background: #dcfce7;
  color: #166534;
}
.st-error {
  background: #fee2e2;
  color: #b91c1c;
}
.st-analyzing,
.st-queued {
  background: #fef3c7;
  color: #92400e;
}
.st-sent {
  background: #dbeafe;
  color: #1e40af;
}
.rep-detail {
  flex: 1;
  min-width: 0;
}
.det-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.det-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: flex-start;
}
.sheets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 8px 0 4px;
}
.sheet-chip {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 6px;
  background: #f1f5f9;
  color: #334155;
}
.sheet-chip em {
  font-style: normal;
  color: #94a3b8;
}
.status-box {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  background: #fef3c7;
  color: #92400e;
  font-size: 12.5px;
}
.status-box.err {
  background: #fee2e2;
  color: #b91c1c;
}
.analysis {
  margin-top: 8px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #fff;
}
.qa-item {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  margin-top: 6px;
  background: #fff;
}
.qa-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  cursor: pointer;
  font-size: 12.5px;
}
.qa-q {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 520px;
  color: #334155;
}
.qa-body {
  padding: 6px 12px 10px;
  border-top: 1px dashed #e2e8f0;
}
.sec-sub {
  margin: 10px 0 4px;
  font-size: 12.5px;
  font-weight: 600;
  color: #334155;
}
.qa-badge {
  background: #ecfdf5;
  color: #047857;
}
.rules-box {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.6;
}
.rules-foot {
  margin-top: 6px;
}
.type-rules {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px dashed #e2e8f0;
}
.md {
  font-size: 13px;
  line-height: 1.7;
  color: #0f172a;
  white-space: normal;
}
</style>
