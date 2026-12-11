<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { Tab5ShareServerState } from '../../../types/browser'

/** 数据共享：开启后别的电脑可以用窗口 6（远程数据）只读查看本机 201 / 106 两个库 */

const emit = defineEmits<{ (e: 'close'): void }>()

const state = ref<Tab5ShareServerState | null>(null)
const portInput = ref('')
const passwordInput = ref('')
const isSaving = ref(false)
const showPassword = ref(false)

const statusText = computed(() => {
  const s = state.value
  if (!s?.enabled) return '⚪ 未开启'
  if (s.error) return `🔴 ${s.error}`
  return s.running ? '🟢 共享中' : '⏳ 启动中...'
})

function applyState(next: Tab5ShareServerState | null) {
  if (!next) return
  state.value = next
  portInput.value = String(next.port)
}

async function save(patch: { enabled?: boolean; port?: number; password?: string }) {
  isSaving.value = true
  try {
    applyState(await window.browserAPI.tab5.shareSaveConfig(patch))
  } finally {
    isSaving.value = false
  }
}

function toggleEnabled() {
  void save({ enabled: !state.value?.enabled, port: Number(portInput.value) })
}

function savePort() {
  void save({ port: Number(portInput.value) })
}

function savePassword() {
  if (!passwordInput.value.trim()) return
  void save({ password: passwordInput.value })
  passwordInput.value = ''
}

function regeneratePassword() {
  if (!confirm('重新生成密码后，已经连上的电脑需要填新密码才能继续查看。确定？')) return
  void save({ password: '' })
}

function copy(text: string) {
  void navigator.clipboard.writeText(text)
}

let off: (() => void) | null = null
onMounted(async () => {
  off = window.browserAPI.tab5.onShareState((s) => applyState(s))
  applyState(await window.browserAPI.tab5.shareGetState())
})
onUnmounted(() => off?.())
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal-panel share-panel">
      <div class="modal-header">
        <span>🌐 数据共享（给别的电脑只读查看）</span>
        <button class="modal-close" @click="emit('close')">×</button>
      </div>

      <div v-if="!state" class="share-body">此版本未启用数据仓库，无法共享。</div>

      <div v-else class="share-body">
        <div class="share-row">
          <span class="share-status">{{ statusText }}</span>
          <button class="btn-mini" :class="{ warn: state.enabled }" :disabled="isSaving" @click="toggleEnabled">
            {{ state.enabled ? '关闭共享' : '开启共享' }}
          </button>
        </div>

        <div class="share-row">
          <label>端口</label>
          <input v-model="portInput" class="share-input mono" style="width: 90px" @keydown.enter="savePort" />
          <button class="btn-mini" :disabled="isSaving || portInput === String(state.port)" @click="savePort">保存</button>
        </div>

        <template v-if="state.enabled">
          <div class="share-section-title">对方在窗口 6 里填写：</div>
          <div class="share-row">
            <label>地址</label>
            <div class="addr-list">
              <div v-for="ip in state.addresses" :key="ip" class="addr-item mono">
                {{ ip }}:{{ state.port }}
                <button class="btn-mini" @click="copy(`${ip}:${state.port}`)">复制</button>
              </div>
              <div v-if="state.addresses.length === 0" class="share-hint">没有检测到局域网 IP</div>
            </div>
          </div>
          <div class="share-row">
            <label>访问密码</label>
            <span class="mono pwd">{{ showPassword ? state.password : '••••••••••••' }}</span>
            <button class="btn-mini" @click="showPassword = !showPassword">{{ showPassword ? '隐藏' : '显示' }}</button>
            <button class="btn-mini" @click="copy(state.password)">复制</button>
            <button class="btn-mini" :disabled="isSaving" @click="regeneratePassword">重新生成</button>
          </div>
          <div class="share-row">
            <label>自定义密码</label>
            <input
              v-model="passwordInput"
              type="password"
              class="share-input mono"
              placeholder="留空则使用上面的密码"
              @keydown.enter="savePassword"
            />
            <button class="btn-mini" :disabled="isSaving || !passwordInput.trim()" @click="savePassword">保存</button>
          </div>
          <div v-if="state.lastAccessText" class="share-hint">最近一次访问：{{ state.lastAccessText }}</div>
        </template>

        <ul class="share-notes">
          <li>对方只能查看 4 个页面：原始数据纵览、数据检索、运营报表统计、优惠彩金结构；不能同步或执行 SQL，唯一能改的是在窗口 6 把会员标为测试层级（只改本地库）。</li>
          <li>本程序需要保持打开，对方才能查到数据；对方看到的是本机两个库的最新数据。</li>
          <li>同一局域网可直接连；不在同一网络时，建议两台电脑都装 Tailscale / ZeroTier 组网后用组网 IP 连接，不要把端口直接暴露到公网。</li>
          <li>第一次开启时 macOS / Windows 可能弹出防火墙提示，需要选择「允许」。</li>
          <li>⚠️ 数据里有会员账号和充提金额，密码只给可信的人。</li>
        </ul>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

<style scoped>
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 999;
}

.share-panel {
  width: 560px;
  max-width: 92vw;
  max-height: 88vh;
  overflow-y: auto;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.12);
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
  font-weight: 700;
  font-size: 13.5px;
  color: #0f172a;
}

.modal-close {
  border: none;
  background: transparent;
  color: #64748b;
  font-size: 18px;
  cursor: pointer;
  line-height: 1;
}

.btn-mini.warn {
  color: #dc2626;
  border-color: #fecaca;
}

.share-body {
  padding: 16px 20px;
  font-size: 13px;
}

.share-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}

.share-row > label {
  width: 72px;
  color: #64748b;
  flex-shrink: 0;
}

.share-status {
  font-weight: 600;
  flex: 1;
}

.share-input {
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  flex: 1;
  min-width: 0;
}

.share-section-title {
  margin: 14px 0 8px;
  font-weight: 600;
}

.addr-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.addr-item {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pwd {
  min-width: 120px;
}

.share-hint {
  color: #64748b;
  font-size: 12px;
}

.share-notes {
  margin: 14px 0 0;
  padding-left: 18px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.7;
}
</style>
