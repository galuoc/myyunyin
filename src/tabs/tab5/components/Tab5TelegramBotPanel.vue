<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  Tab5AiExportFile,
  Tab5TgAttachment,
  Tab5TgBotState,
  Tab5TgChatEntry,
  Tab5TgUser,
  Tab5TgUserStatus,
} from '../../../types/browser'
import { renderSimpleMarkdown } from '../utils/simpleMarkdown'
import { formatCost } from '../utils/aiModels'

const props = defineProps<{
  siteId: '201' | '106'
}>()

const state = ref<Tab5TgBotState | null>(null)
const tokenInput = ref('')
const isSaving = ref(false)
const selectedUserId = ref<number | null>(null)
const addUserId = ref('')
const addUserNote = ref('')
const showGuide = ref(false)
const chatBox = ref<HTMLElement | null>(null)

const STATUS_LABEL: Record<Tab5TgUserStatus, string> = {
  pending: '待审核',
  approved: '已授权',
  rejected: '已拒绝',
  blocked: '已拉黑',
}

const users = computed(() => state.value?.users || [])
const pendingUsers = computed(() => users.value.filter((u) => u.status === 'pending'))
const approvedUsers = computed(() =>
  users.value
    .filter((u) => u.status === 'approved')
    .sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0))
)
const otherUsers = computed(() => users.value.filter((u) => u.status === 'rejected' || u.status === 'blocked'))
const selectedUser = computed(() => users.value.find((u) => u.id === selectedUserId.value) || null)
const selectedChat = computed(() =>
  selectedUserId.value !== null ? state.value?.chats[String(selectedUserId.value)] || [] : []
)

function displayName(u: Tab5TgUser): string {
  const name = `${u.firstName} ${u.lastName}`.trim()
  return name || (u.username ? `@${u.username}` : String(u.id))
}

function isBusy(id: number) {
  return !!state.value?.busyUserIds.includes(id)
}

function isQueued(id: number) {
  return !!state.value?.queuedUserIds.includes(id)
}

function formatTime(ts?: number): string {
  if (!ts) return '-'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function applyState(next: Tab5TgBotState | null) {
  if (!next || next.siteId !== props.siteId) return
  state.value = next
  if (selectedUserId.value !== null && !next.users.some((u) => u.id === selectedUserId.value)) {
    selectedUserId.value = null
  }
  if (selectedUserId.value === null) {
    selectedUserId.value = (next.users.find((u) => u.status === 'pending') || next.users.find((u) => u.status === 'approved'))?.id ?? null
  }
}

async function saveToken() {
  if (!tokenInput.value.trim()) return
  isSaving.value = true
  try {
    applyState(await window.browserAPI.tab5.tgSaveConfig({ token: tokenInput.value }))
    tokenInput.value = ''
  } finally {
    isSaving.value = false
  }
}

async function toggleEnabled() {
  if (!state.value) return
  isSaving.value = true
  try {
    applyState(await window.browserAPI.tab5.tgSaveConfig({ enabled: !state.value.enabled }))
  } finally {
    isSaving.value = false
  }
}

async function clearToken() {
  applyState(await window.browserAPI.tab5.tgSaveConfig({ token: null, enabled: false }))
}

async function setStatus(u: Tab5TgUser, status: Tab5TgUserStatus) {
  applyState(await window.browserAPI.tab5.tgSetUserStatus(u.id, status))
}

async function removeUser(u: Tab5TgUser) {
  if (!confirm(`删除用户 ${displayName(u)}（ID ${u.id}）及其全部对话记录和收到的文件？`)) return
  applyState(await window.browserAPI.tab5.tgDeleteUser(u.id))
}

async function clearChat(u: Tab5TgUser) {
  if (!confirm(`清空 ${displayName(u)} 的对话记录？AI 也会忘掉之前的上下文。`)) return
  applyState(await window.browserAPI.tab5.tgClearChat(u.id))
}

function entryAttachments(e: Tab5TgChatEntry): Tab5TgAttachment[] {
  return e.attachments ?? (e.attachment ? [e.attachment] : [])
}

function showFile(a: Tab5TgAttachment) {
  void window.browserAPI.tab5.tgShowFile(a.path)
}

function showExport(f: Tab5AiExportFile) {
  void window.browserAPI.tab5.aiShowExport(f.path)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function stopUser(u: Tab5TgUser) {
  void window.browserAPI.tab5.tgStopUser(u.id)
}

async function addUser() {
  const id = Number(addUserId.value.trim())
  if (!Number.isInteger(id) || id <= 0) return
  applyState(await window.browserAPI.tab5.tgAddUser(id, addUserNote.value))
  selectedUserId.value = id
  addUserId.value = ''
  addUserNote.value = ''
}

function scrollToBottom() {
  void nextTick(() => {
    if (chatBox.value) chatBox.value.scrollTop = chatBox.value.scrollHeight
  })
}

watch(() => [selectedUserId.value, selectedChat.value.length], scrollToBottom)

let offState: (() => void) | null = null
onMounted(async () => {
  offState = window.browserAPI?.tab5?.onTgState?.((s) => applyState(s)) || null
  applyState((await window.browserAPI?.tab5?.tgGetState?.()) ?? null)
  scrollToBottom()
})
onUnmounted(() => offState?.())
</script>

<template>
  <div class="panel-card tg-panel">
    <div class="panel-header">
      <div class="tg-title">
        <span>📨 Telegram AI 机器人 · {{ siteId }} 库</span>
        <span class="panel-note">
          这个机器人只查 {{ siteId }} 库的数据并回复（默认近 30 天）· 用的是 {{ siteId }} 的「AI 数据分析」里保存的服务商和模型 · 201 和 106 要用两个不同的 Bot Token
        </span>
      </div>
      <button class="btn-mini" @click="showGuide = !showGuide">{{ showGuide ? '收起说明' : '❓ 使用说明' }}</button>
    </div>

    <div v-if="showGuide" class="guide-box">
      <ol>
        <li>在 Telegram 里找 <b>@BotFather</b>，发送 <code>/newbot</code> 创建机器人，拿到 Bot Token（形如 <code>123456:ABC-...</code>）。</li>
        <li>把 Token 填到下面保存，点「启动机器人」。本程序需要保持打开，机器人才会回复。</li>
        <li>同事私聊机器人提问，第一次会出现在「待审核」，你点「通过」后对方会收到通知，再提问即可。</li>
        <li><b>直接发问题</b>（不带 <code>/ai</code>）用「🖥️ 本地 AI 模型」回答，数据不出本机；发 <code>/ai 问题</code> 用「AI 数据分析」里配置的云端服务商。</li>
        <li>对方可发 <code>/start</code> 查看帮助和自己的 Telegram ID。</li>
        <li>只处理私聊消息；同一个 Token 不能同时在别的程序里收消息（会报 409 冲突）。</li>
      </ol>
      <div class="privacy-note">⚠️ 回复内容（可能含会员账号、充提金额）会经过 Telegram 服务器发给对方，请只授权可信的人。</div>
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
        :placeholder="state?.hasToken ? `已保存 ${state.tokenMasked}（输入新 Token 可替换）` : '填写 Bot Token'"
        autocomplete="off"
        @keydown.enter="saveToken"
      />
      <button class="btn-mini" :disabled="isSaving || !tokenInput.trim()" @click="saveToken">保存 Token</button>
      <button
        class="btn-mini"
        :class="state?.enabled ? 'btn-danger' : 'btn-primary'"
        :disabled="isSaving || !state?.hasToken"
        @click="toggleEnabled"
      >
        {{ state?.enabled ? '停止机器人' : '启动机器人' }}
      </button>
      <button v-if="state?.hasToken" class="btn-mini" :disabled="isSaving" @click="clearToken">清除 Token</button>
    </div>

    <div class="tg-body">
      <aside class="user-list">
        <div v-if="pendingUsers.length > 0" class="group">
          <div class="group-title pending-title">🔔 待审核（{{ pendingUsers.length }}）</div>
          <div
            v-for="u in pendingUsers"
            :key="u.id"
            class="user-item"
            :class="{ active: u.id === selectedUserId }"
            @click="selectedUserId = u.id"
          >
            <div class="user-name">{{ displayName(u) }}</div>
            <div class="user-meta mono">ID {{ u.id }}<template v-if="u.username"> · @{{ u.username }}</template></div>
            <div class="user-meta">申请于 {{ formatTime(u.requestedAt) }}</div>
            <div class="user-actions">
              <button class="btn-mini btn-primary" @click.stop="setStatus(u, 'approved')">通过</button>
              <button class="btn-mini" @click.stop="setStatus(u, 'rejected')">拒绝</button>
              <button class="btn-mini btn-danger" @click.stop="setStatus(u, 'blocked')">拉黑</button>
            </div>
          </div>
        </div>

        <div class="group">
          <div class="group-title">✅ 已授权（{{ approvedUsers.length }}）</div>
          <div v-if="approvedUsers.length === 0" class="empty-small">暂无</div>
          <div
            v-for="u in approvedUsers"
            :key="u.id"
            class="user-item"
            :class="{ active: u.id === selectedUserId }"
            @click="selectedUserId = u.id"
          >
            <div class="user-name">
              {{ displayName(u) }}
              <span v-if="isBusy(u.id)" class="badge busy">分析中</span>
              <span v-else-if="isQueued(u.id)" class="badge queued">排队中</span>
            </div>
            <div class="user-meta mono">ID {{ u.id }}<template v-if="u.username"> · @{{ u.username }}</template></div>
            <div class="user-meta">
              {{ (state?.chats[String(u.id)] || []).filter((e) => e.role === 'user' && !e.fileOnly).length }} 个问题 · 最近 {{ formatTime(u.lastMessageAt) }}
            </div>
          </div>
        </div>

        <div v-if="otherUsers.length > 0" class="group">
          <div class="group-title">⛔ 已拒绝 / 拉黑（{{ otherUsers.length }}）</div>
          <div
            v-for="u in otherUsers"
            :key="u.id"
            class="user-item muted-item"
            :class="{ active: u.id === selectedUserId }"
            @click="selectedUserId = u.id"
          >
            <div class="user-name">{{ displayName(u) }} <span class="badge">{{ STATUS_LABEL[u.status] }}</span></div>
            <div class="user-meta mono">ID {{ u.id }}</div>
          </div>
        </div>

        <div class="add-user">
          <div class="group-title">➕ 手动授权用户 ID</div>
          <input v-model="addUserId" class="field-input mono" placeholder="Telegram 用户 ID（纯数字）" />
          <input v-model="addUserNote" class="field-input" placeholder="备注名（可选）" />
          <button class="btn-mini" :disabled="!/^\d+$/.test(addUserId.trim())" @click="addUser">添加并授权</button>
          <div class="empty-small">对方发 /start 可看到自己的 ID</div>
        </div>
      </aside>

      <section class="chat-pane">
        <div v-if="!selectedUser" class="chat-empty">左侧选择一个用户查看对话窗口</div>
        <template v-else>
          <div class="chat-head">
            <div>
              <b>{{ displayName(selectedUser) }}</b>
              <span class="mono user-meta"> · ID {{ selectedUser.id }}</span>
              <span class="badge">{{ STATUS_LABEL[selectedUser.status] }}</span>
            </div>
            <div class="chat-head-actions">
              <button
                v-if="isBusy(selectedUser.id)"
                class="btn-mini btn-danger"
                @click="stopUser(selectedUser)"
              >
                停止当前分析
              </button>
              <button v-if="selectedUser.status === 'approved'" class="btn-mini" @click="setStatus(selectedUser, 'blocked')">收回权限</button>
              <button
                v-else-if="selectedUser.status !== 'pending'"
                class="btn-mini btn-primary"
                @click="setStatus(selectedUser, 'approved')"
              >
                重新授权
              </button>
              <button class="btn-mini" :disabled="selectedChat.length === 0" @click="clearChat(selectedUser)">清空记录</button>
              <button class="btn-mini btn-danger" @click="removeUser(selectedUser)">删除用户</button>
            </div>
          </div>

          <div ref="chatBox" class="chat-box">
            <div v-if="selectedChat.length === 0" class="chat-empty">还没有对话</div>
            <div v-for="(e, idx) in selectedChat" :key="idx" class="msg" :class="e.role">
              <div v-if="e.role === 'user' && e.fileOnly && entryAttachments(e).length" class="bubble file-bubble">
                <div v-for="(a, ai) in entryAttachments(e)" :key="ai">
                  📎 收到文件：<b>{{ a.name }}</b>（{{ formatSize(a.size) }}）
                  <button class="link-btn" @click="showFile(a)">在文件夹中显示</button>
                </div>
                <div class="msg-time">{{ formatTime(e.at) }}</div>
              </div>
              <div v-else-if="e.role === 'user'" class="bubble user-bubble">
                {{ e.content }}
                <div v-for="(a, ai) in entryAttachments(e)" :key="ai" class="attach-line">
                  📎 附带文件：{{ a.name }}
                  <button class="link-btn light" @click="showFile(a)">打开所在文件夹</button>
                </div>
                <div class="msg-time">{{ formatTime(e.at) }}</div>
              </div>
              <div v-else class="bubble ai-bubble">
                <details v-if="e.steps && e.steps.length > 0" class="steps">
                  <summary>🔍 查询了 {{ e.steps.length }} 次数据库</summary>
                  <div v-for="(s, si) in e.steps" :key="si" class="step">
                    <div class="step-head">
                      <span>#{{ si + 1 }} {{ s.purpose || '查询' }}</span>
                      <span :class="s.ok ? 'text-emerald' : 'text-red'">
                        {{ s.ok ? `${s.rowCount} 行 · ${s.elapsedMs}ms` : s.error }}
                      </span>
                    </div>
                    <pre class="step-sql">{{ s.sql }}</pre>
                  </div>
                </details>
                <div v-if="e.error" class="text-red">❌ {{ e.error }}</div>
                <!-- renderSimpleMarkdown 先整体转义 HTML，只输出受控标签 -->
                <div v-else class="md" v-html="renderSimpleMarkdown(e.content)"></div>
                <div v-for="f in e.files || []" :key="f.path" class="export-line">
                  📥 已发送文件 <b>{{ f.name }}</b>（{{ f.rowCount.toLocaleString('en-US') }} 行）
                  <button class="link-btn" @click="showExport(f)">在文件夹中显示</button>
                </div>
                <div class="msg-time">
                  {{ formatTime(e.at) }}<template v-if="e.usage"> · {{ formatCost(e.model, e.usage) }}</template>
                </div>
              </div>
            </div>
            <div v-if="isBusy(selectedUser.id)" class="msg assistant">
              <div class="bubble ai-bubble thinking">🤔 正在分析...</div>
            </div>
          </div>
        </template>
      </section>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.tg-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.tg-title {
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
  padding: 6px 8px;
  font-size: 12.5px;
  background: #ffffff;
}

.token-input {
  width: 300px;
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

.tg-body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.user-list {
  width: 270px;
  flex-shrink: 0;
  border-right: 1px solid #e2e8f0;
  overflow-y: auto;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.group-title {
  font-size: 12px;
  font-weight: 700;
  color: #475569;
  margin-bottom: 6px;
}

.pending-title {
  color: #b45309;
}

.user-item {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 8px 10px;
  margin-bottom: 6px;
  cursor: pointer;
  background: #ffffff;
}

.user-item:hover {
  border-color: #93c5fd;
}

.user-item.active {
  border-color: #2563eb;
  background: #eff6ff;
}

.muted-item {
  opacity: 0.7;
}

.user-name {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 6px;
}

.user-meta {
  font-size: 11px;
  color: #64748b;
}

.user-actions {
  display: flex;
  gap: 4px;
  margin-top: 6px;
}

.badge {
  font-size: 10.5px;
  font-weight: 600;
  border-radius: 999px;
  padding: 1px 7px;
  background: #f1f5f9;
  color: #475569;
}

.badge.busy {
  background: #dbeafe;
  color: #1d4ed8;
}

.badge.queued {
  background: #fef3c7;
  color: #b45309;
}

.empty-small {
  font-size: 11px;
  color: #94a3b8;
}

.add-user {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: auto;
  border-top: 1px dashed #e2e8f0;
  padding-top: 10px;
}

.chat-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.chat-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid #e2e8f0;
  font-size: 13px;
}

.chat-head-actions {
  display: flex;
  gap: 6px;
}

.chat-box {
  flex: 1;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.chat-empty {
  margin: auto;
  color: #94a3b8;
  font-size: 13px;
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

.export-line {
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  font-size: 12.5px;
}

.file-bubble {
  background: #fefce8;
  border: 1px solid #fde68a;
  color: #713f12;
}

.attach-line {
  margin-top: 6px;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.9);
}

.link-btn {
  border: none;
  background: none;
  padding: 0;
  margin-left: 4px;
  font-size: 12px;
  color: #2563eb;
  cursor: pointer;
  text-decoration: underline;
}

.link-btn.light {
  color: #ffffff;
}

.user-bubble .msg-time {
  color: rgba(255, 255, 255, 0.75);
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

.msg-time {
  margin-top: 6px;
  font-size: 11px;
  color: #94a3b8;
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

.md :deep(code) {
  background: #f1f5f9;
  border-radius: 4px;
  padding: 0 4px;
  font-size: 12px;
}
</style>
