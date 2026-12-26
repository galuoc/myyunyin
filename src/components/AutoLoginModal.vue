<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { isSiteAllowed } from '../allowedSites'
import type { Tab1AutoLoginSiteState, Tab1SiteId } from '../types/browser'

const emit = defineEmits<{ (e: 'blocking', blocking: boolean): void }>()

const visible = ref(false)
const activeSite = ref<Tab1SiteId>(isSiteAllowed('201') ? '201' : '106')
const showSecretText = ref(false)
const showPasswordText = ref(false)

const siteStates = ref<Record<Tab1SiteId, Tab1AutoLoginSiteState>>({
  '201': {
    siteId: '201',
    label: '201 站点 (商户 106001)',
    enabled: false,
    username: '',
    hasPassword: false,
    hasTotpSecret: false,
    isLoggingIn: false,
    lastLoginText: '',
    lastError: '',
  },
  '106': {
    siteId: '106',
    label: '106 站点 (商户 106124)',
    enabled: false,
    username: '',
    hasPassword: false,
    hasTotpSecret: false,
    isLoggingIn: false,
    lastLoginText: '',
    lastError: '',
  },
})

const forms = reactive<
  Record<Tab1SiteId, { enabled: boolean; username: string; password: string; totpSecret: string }>
>({
  '201': { enabled: false, username: '', password: '', totpSecret: '' },
  '106': { enabled: false, username: '', password: '', totpSecret: '' },
})

const saving = ref(false)
const testing = ref(false)
const feedback = ref<{ ok: boolean; text: string } | null>(null)
const totpPreview = ref<{ code: string; remainingSec: number } | null>(null)
const totpError = ref('')
let totpTimer: number | null = null

const currentSiteState = computed(() => siteStates.value[activeSite.value])
const currentForm = computed(() => forms[activeSite.value])
const allowedSites = computed<Tab1SiteId[]>(() =>
  (['201', '106'] as Tab1SiteId[]).filter((id) => isSiteAllowed(id))
)

function syncFormsFromState(next: Record<Tab1SiteId, Tab1AutoLoginSiteState>, resetSecrets = false) {
  siteStates.value = next
  for (const id of ['201', '106'] as Tab1SiteId[]) {
    const s = next[id]
    if (!s) continue
    forms[id].enabled = s.enabled
    forms[id].username = s.username
    if (resetSecrets) {
      forms[id].password = ''
      forms[id].totpSecret = ''
    }
  }
}

async function refreshTotpPreview() {
  totpError.value = ''
  const raw = currentForm.value.totpSecret.trim()
  if (!raw && !currentSiteState.value.hasTotpSecret) {
    totpPreview.value = null
    return
  }
  const res = await window.browserAPI.tab1.autoLoginPreviewTotp({
    siteId: activeSite.value,
    rawSecret: raw || undefined,
  })
  if (res.ok && res.code) {
    totpPreview.value = { code: res.code, remainingSec: res.remainingSec ?? 30 }
  } else {
    totpPreview.value = null
    totpError.value = res.error || '密钥格式无效'
  }
}

function stopTotpTimer() {
  if (totpTimer !== null) {
    clearInterval(totpTimer)
    totpTimer = null
  }
}

function startTotpTimer() {
  stopTotpTimer()
  void refreshTotpPreview()
  totpTimer = window.setInterval(() => {
    if (!visible.value) return
    if (totpPreview.value && totpPreview.value.remainingSec > 1) {
      totpPreview.value = {
        ...totpPreview.value,
        remainingSec: totpPreview.value.remainingSec - 1,
      }
    } else {
      void refreshTotpPreview()
    }
  }, 1000)
}

async function openModal() {
  feedback.value = null
  showSecretText.value = false
  showPasswordText.value = false
  const remote = await window.browserAPI.tab1.autoLoginGetState()
  syncFormsFromState(remote, true)
  visible.value = true
  startTotpTimer()
}

function closeModal() {
  visible.value = false
  stopTotpTimer()
  feedback.value = null
  totpPreview.value = null
  totpError.value = ''
}

watch(visible, (open) => {
  emit('blocking', open)
  void window.browserAPI.tab1.autoLoginSetDialogOpen(open)
})

watch(activeSite, () => {
  feedback.value = null
  totpPreview.value = null
  totpError.value = ''
  if (visible.value) void refreshTotpPreview()
})

async function handleSave() {
  if (saving.value) return
  saving.value = true
  feedback.value = null
  try {
    const id = activeSite.value
    const f = forms[id]
    const res = await window.browserAPI.tab1.autoLoginSave({
      siteId: id,
      enabled: f.enabled,
      username: f.username.trim(),
      password: f.password || undefined,
      totpSecret: f.totpSecret.trim() || undefined,
    })
    if (res.state) {
      syncFormsFromState(res.state, res.ok)
    }
    if (res.ok) {
      feedback.value = { ok: true, text: `站点 ${id} 自动登录配置已加密保存` }
      await refreshTotpPreview()
    } else {
      feedback.value = { ok: false, text: res.error || '保存失败' }
    }
  } finally {
    saving.value = false
  }
}

async function handleTestLogin(forceReload: boolean) {
  if (testing.value) return
  // 先保存当前表单改动（如果用户刚填了还没点保存）
  const id = activeSite.value
  const f = forms[id]
  if (f.password || f.totpSecret.trim() || f.username.trim() !== currentSiteState.value.username || f.enabled !== currentSiteState.value.enabled) {
    const saveRes = await window.browserAPI.tab1.autoLoginSave({
      siteId: id,
      enabled: f.enabled,
      username: f.username.trim(),
      password: f.password || undefined,
      totpSecret: f.totpSecret.trim() || undefined,
    })
    if (saveRes.state) syncFormsFromState(saveRes.state, saveRes.ok)
    if (!saveRes.ok) {
      feedback.value = { ok: false, text: saveRes.error || '保存失败' }
      return
    }
  }

  testing.value = true
  feedback.value = { ok: true, text: `正在执行站点 ${id} 自动登录，请稍候...` }
  try {
    const res = await window.browserAPI.tab1.autoLoginTest({ siteId: id, forceReload })
    feedback.value = { ok: res.ok, text: res.message }
    const remote = await window.browserAPI.tab1.autoLoginGetState()
    syncFormsFromState(remote, false)
  } finally {
    testing.value = false
  }
}

async function handleClearSite() {
  const id = activeSite.value
  const res = await window.browserAPI.tab1.autoLoginSave({ siteId: id, clearAll: true })
  if (res.state) syncFormsFromState(res.state, true)
  totpPreview.value = null
  totpError.value = ''
  feedback.value = { ok: true, text: `已清空站点 ${id} 的自动登录凭据` }
}

function onKeydown(e: KeyboardEvent) {
  if (visible.value && e.key === 'Escape') {
    e.preventDefault()
    closeModal()
  }
}

let offOpen: (() => void) | null = null
let offState: (() => void) | null = null
let offLockState: (() => void) | null = null

onMounted(() => {
  if (!window.browserAPI?.tab1) return
  offOpen = window.browserAPI.tab1.onOpenAutoLoginSettings(() => {
    if (visible.value) closeModal()
    else void openModal()
  })
  offState = window.browserAPI.tab1.onAutoLoginState((next) => {
    if (next) syncFormsFromState(next, false)
  })
  if (window.browserAPI.appLock?.onState) {
    offLockState = window.browserAPI.appLock.onState((lockState) => {
      if (lockState?.isLocked && visible.value) {
        closeModal()
      }
    })
  }
  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  stopTotpTimer()
  offOpen?.()
  offState?.()
  offLockState?.()
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div v-if="visible" class="al-backdrop" @click.self="closeModal">
    <div class="al-modal">
      <div class="al-header">
        <div>
          <div class="al-title">🔐 后台自动登录凭据（独立隔离存储）</div>
          <div class="al-sub">
            201 与 106 分别加密保存账号、密码与谷歌验证器密钥；Tab1 检测到登录页或 Tab5 同步遇 401 时自动重新登录
          </div>
        </div>
        <button type="button" class="al-close" title="关闭 (Esc)" @click="closeModal">✕</button>
      </div>

      <!-- 201 / 106 站点切换 -->
      <div class="al-tabs">
        <button
          v-for="id in allowedSites"
          :key="id"
          type="button"
          class="al-tab"
          :class="{ active: activeSite === id }"
          @click="activeSite = id"
        >
          <span>{{ id === '201' ? '201 站点 (x-site-id: 201)' : '106 站点 (x-site-id: 202)' }}</span>
          <span
            class="al-dot"
            :class="siteStates[id].enabled && siteStates[id].hasPassword ? 'on' : 'off'"
          ></span>
        </button>
      </div>

      <div class="al-body">
        <label class="al-switch-row">
          <input v-model="currentForm.enabled" type="checkbox" />
          <span>启用【{{ activeSite }} 站点】自动登录（页面掉线 / 同步 401 时自动重登）</span>
        </label>

        <div class="al-field">
          <label class="al-label">用户名</label>
          <input
            v-model="currentForm.username"
            type="text"
            class="al-input"
            autocomplete="off"
            placeholder="请输入后台管理员账号，如 galuo"
          />
        </div>

        <div class="al-field">
          <div class="al-label-row">
            <label class="al-label">密码</label>
            <span class="al-hint">
              {{ currentSiteState.hasPassword ? '✓ 已加密保存（留空则保持原密码）' : '未保存' }}
            </span>
          </div>
          <div class="al-input-wrap">
            <input
              v-model="currentForm.password"
              :type="showPasswordText ? 'text' : 'password'"
              class="al-input"
              autocomplete="new-password"
              :placeholder="currentSiteState.hasPassword ? '留空不修改，输入则覆盖保存' : '请输入登录密码'"
            />
            <button
              type="button"
              class="al-eye-btn"
              @click="showPasswordText = !showPasswordText"
            >
              {{ showPasswordText ? '隐藏' : '显示' }}
            </button>
          </div>
        </div>

        <div class="al-field">
          <div class="al-label-row">
            <label class="al-label">谷歌验证码密钥 (TOTP Secret)</label>
            <span class="al-hint">
              {{ currentSiteState.hasTotpSecret ? '✓ 已加密保存（留空则保持原密钥）' : '未绑定可留空' }}
            </span>
          </div>
          <div class="al-input-wrap">
            <input
              v-model="currentForm.totpSecret"
              :type="showSecretText ? 'text' : 'password'"
              class="al-input mono"
              autocomplete="off"
              :placeholder="
                currentSiteState.hasTotpSecret
                  ? '留空不修改；支持 Base32 或 otpauth://...'
                  : '粘贴 Base32 密钥（如 JBSWY3DP...）或 otpauth://...'
              "
              @input="refreshTotpPreview"
            />
            <button
              type="button"
              class="al-eye-btn"
              @click="showSecretText = !showSecretText"
            >
              {{ showSecretText ? '隐藏' : '显示' }}
            </button>
          </div>
          <div v-if="totpPreview" class="al-totp-bar">
            <span>当前 6 位动态码（请与手机验证器核对）：</span>
            <b class="al-totp-code">{{ totpPreview.code }}</b>
            <span class="al-totp-sec">{{ totpPreview.remainingSec }}s</span>
          </div>
          <div v-else-if="totpError" class="al-totp-err">{{ totpError }}</div>
        </div>

        <div class="al-status-box">
          <div class="al-status-row">
            <span class="al-status-k">最近登录</span>
            <span class="al-status-v">{{ currentSiteState.lastLoginText || '暂无记录' }}</span>
          </div>
          <div v-if="currentSiteState.lastError" class="al-status-row">
            <span class="al-status-k">最近异常</span>
            <span class="al-status-v err">{{ currentSiteState.lastError }}</span>
          </div>
        </div>

        <div v-if="feedback" class="al-feedback" :class="feedback.ok ? 'ok' : 'err'">
          {{ feedback.text }}
        </div>
      </div>

      <div class="al-footer">
        <button
          type="button"
          class="al-btn danger"
          :disabled="saving || testing"
          @click="handleClearSite"
        >
          清空此站点凭据
        </button>
        <div class="al-footer-right">
          <button
            type="button"
            class="al-btn secondary"
            :disabled="saving || testing || currentSiteState.isLoggingIn"
            title="清掉当前失效 Cookie 后直连登录接口重新登录并同步刷新后台页"
            @click="handleTestLogin(true)"
          >
            {{ testing || currentSiteState.isLoggingIn ? '登录中...' : '强制重登测试' }}
          </button>
          <button
            type="button"
            class="al-btn primary"
            :disabled="saving || testing"
            @click="handleSave"
          >
            {{ saving ? '保存中...' : '保存配置' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.al-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9500;
  background: rgba(2, 6, 23, 0.72);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.al-modal {
  width: min(520px, 100%);
  background: #0f172a;
  border: 1px solid #334155;
  border-radius: 12px;
  color: #e2e8f0;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.al-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid #1e293b;
  background: #111c33;
}

.al-title {
  font-size: 14px;
  font-weight: 700;
  color: #f8fafc;
}

.al-sub {
  margin-top: 3px;
  font-size: 11px;
  line-height: 1.45;
  color: #94a3b8;
}

.al-close {
  border: none;
  background: transparent;
  color: #94a3b8;
  font-size: 16px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
}

.al-close:hover {
  background: #1e293b;
  color: #f8fafc;
}

.al-tabs {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 8px;
  padding: 12px 16px 0;
}

.al-tab {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid #334155;
  background: #0b1220;
  color: #94a3b8;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.al-tab.active {
  border-color: #3b82f6;
  background: rgba(37, 99, 235, 0.2);
  color: #f8fafc;
}

.al-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.al-dot.on {
  background: #10b981;
  box-shadow: 0 0 8px rgba(16, 185, 129, 0.7);
}

.al-dot.off {
  background: #475569;
}

.al-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.al-switch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: #f1f5f9;
  cursor: pointer;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(30, 41, 59, 0.55);
  border: 1px solid #1e293b;
}

.al-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.al-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.al-label {
  font-size: 12px;
  font-weight: 600;
  color: #cbd5e1;
}

.al-hint {
  font-size: 11px;
  color: #34d399;
}

.al-input-wrap {
  display: flex;
  gap: 6px;
}

.al-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid #334155;
  background: #020617;
  color: #f8fafc;
  font-size: 12.5px;
  outline: none;
}

.al-input:focus {
  border-color: #3b82f6;
}

.al-input.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.al-eye-btn {
  flex-shrink: 0;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid #334155;
  background: #1e293b;
  color: #cbd5e1;
  font-size: 11.5px;
  cursor: pointer;
}

.al-eye-btn:hover {
  background: #334155;
}

.al-totp-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(16, 185, 129, 0.12);
  border: 1px solid rgba(16, 185, 129, 0.3);
  font-size: 11.5px;
  color: #a7f3d0;
}

.al-totp-code {
  font-size: 15px;
  letter-spacing: 2px;
  color: #34d399;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.al-totp-sec {
  margin-left: auto;
  font-size: 11px;
  color: #6ee7b7;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.al-totp-err {
  font-size: 11.5px;
  color: #f87171;
}

.al-status-box {
  padding: 8px 10px;
  border-radius: 8px;
  background: #0b1220;
  border: 1px solid #1e293b;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
}

.al-status-row {
  display: flex;
  gap: 8px;
}

.al-status-k {
  color: #64748b;
  flex-shrink: 0;
}

.al-status-v {
  color: #cbd5e1;
  word-break: break-all;
}

.al-status-v.err {
  color: #f87171;
}

.al-feedback {
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 12px;
}

.al-feedback.ok {
  background: rgba(16, 185, 129, 0.15);
  border: 1px solid rgba(16, 185, 129, 0.35);
  color: #6ee7b7;
}

.al-feedback.err {
  background: rgba(239, 68, 68, 0.15);
  border: 1px solid rgba(239, 68, 68, 0.35);
  color: #fca5a5;
}

.al-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid #1e293b;
  background: #0b1220;
}

.al-footer-right {
  display: flex;
  gap: 8px;
}

.al-btn {
  padding: 7px 12px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
}

.al-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.al-btn.primary {
  background: #2563eb;
  color: #fff;
}

.al-btn.primary:hover:not(:disabled) {
  background: #1d4ed8;
}

.al-btn.secondary {
  background: #1e293b;
  border-color: #334155;
  color: #e2e8f0;
}

.al-btn.secondary:hover:not(:disabled) {
  background: #334155;
}

.al-btn.danger {
  background: transparent;
  border-color: rgba(239, 68, 68, 0.4);
  color: #f87171;
}

.al-btn.danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.14);
}
</style>

