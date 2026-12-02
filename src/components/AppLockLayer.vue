<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { AppLockState, TabId } from '../types/browser'

/**
 * 软件锁界面：锁屏层（输入密码解锁）+ 设置弹窗（Shift+Alt+P 打开，改密码 / 自动锁屏时间 / 顶部显示哪些标签）
 * 锁定逻辑在主进程 appLock.ts，这里只负责显示和提交
 */

const props = defineProps<{ tabTitles?: Partial<Record<TabId, string>> }>()
const emit = defineEmits<{ (e: 'blocking', value: boolean): void }>()

const state = ref<AppLockState>({
  hasPassword: false,
  timeoutMinutes: 0,
  isLocked: false,
  retryAfterMs: 0,
  hiddenTabs: [],
})

// 可以选择显示 / 隐藏的标签（打包时就去掉的标签不列出）
const ALL_TABS: TabId[] = ['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6', 'tab7']
const BUILD_HIDDEN_TABS = new Set<string>(
  typeof __HIDDEN_TABS__ !== 'undefined' && Array.isArray(__HIDDEN_TABS__) ? __HIDDEN_TABS__ : []
)
const SELECTABLE_TABS = ALL_TABS.filter((id) => !BUILD_HIDDEN_TABS.has(id))

function tabLabel(id: TabId): string {
  return `${id.replace('tab', '')}. ${props.tabTitles?.[id] || id}`
}

// ---------- 锁屏 ----------
const unlockPassword = ref('')
const unlockError = ref('')
const unlocking = ref(false)
const unlockInput = ref<HTMLInputElement | null>(null)

async function submitUnlock() {
  if (unlocking.value || !unlockPassword.value) return
  unlocking.value = true
  try {
    const res = await window.browserAPI.appLock.unlock(unlockPassword.value)
    state.value = res.state
    if (res.ok) {
      unlockPassword.value = ''
      unlockError.value = ''
    } else {
      unlockError.value = res.error || '密码错误'
      unlockPassword.value = ''
      void nextTick(() => unlockInput.value?.focus())
    }
  } finally {
    unlocking.value = false
  }
}

// ---------- 设置弹窗 ----------
const TIMEOUT_OPTIONS = [
  { value: 0, label: '不自动锁屏' },
  { value: 1, label: '1 分钟' },
  { value: 5, label: '5 分钟' },
  { value: 10, label: '10 分钟' },
  { value: 15, label: '15 分钟' },
  { value: 30, label: '30 分钟' },
  { value: 60, label: '1 小时' },
  { value: 120, label: '2 小时' },
]

const showSettings = ref(false)
const form = ref({
  currentPassword: '',
  newPassword: '',
  confirmPassword: '',
  timeoutMinutes: 0,
  visibleTabs: [...SELECTABLE_TABS] as TabId[],
})

function visibleTabsFromState(): TabId[] {
  const hidden = new Set(state.value.hiddenTabs || [])
  return SELECTABLE_TABS.filter((id) => !hidden.has(id))
}
const settingsError = ref('')
const settingsOk = ref('')
const saving = ref(false)
const firstInput = ref<HTMLInputElement | null>(null)
const newPasswordInput = ref<HTMLInputElement | null>(null)

const timeoutOptions = computed(() => {
  const cur = form.value.timeoutMinutes
  return TIMEOUT_OPTIONS.some((o) => o.value === cur) ? TIMEOUT_OPTIONS : [...TIMEOUT_OPTIONS, { value: cur, label: `${cur} 分钟` }]
})

function openSettings() {
  if (state.value.isLocked) return
  form.value = {
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
    timeoutMinutes: state.value.timeoutMinutes,
    visibleTabs: visibleTabsFromState(),
  }
  settingsError.value = ''
  settingsOk.value = ''
  showSettings.value = true
  void nextTick(() => (firstInput.value || newPasswordInput.value)?.focus())
}

function closeSettings() {
  showSettings.value = false
}

function validate(): string {
  const f = form.value
  if (state.value.hasPassword && !f.currentPassword) return '请输入当前密码'
  if (f.newPassword || f.confirmPassword) {
    if (f.newPassword.length < 4) return '新密码至少 4 位'
    if (f.newPassword !== f.confirmPassword) return '两次输入的新密码不一致'
  }
  if (!state.value.hasPassword && !f.newPassword) return '请先设置密码'
  if (f.visibleTabs.length === 0) return '至少要保留一个标签显示'
  return ''
}

async function saveSettings() {
  settingsError.value = validate()
  settingsOk.value = ''
  if (settingsError.value || saving.value) return
  saving.value = true
  try {
    const res = await window.browserAPI.appLock.saveSettings({
      currentPassword: form.value.currentPassword,
      newPassword: form.value.newPassword,
      timeoutMinutes: form.value.timeoutMinutes,
      hiddenTabs: SELECTABLE_TABS.filter((id) => !form.value.visibleTabs.includes(id)),
    })
    state.value = res.state
    if (!res.ok) {
      settingsError.value = res.error || '保存失败'
      return
    }
    form.value.currentPassword = ''
    form.value.newPassword = ''
    form.value.confirmPassword = ''
    settingsOk.value = '已保存'
  } finally {
    saving.value = false
  }
}

async function clearPassword() {
  if (!form.value.currentPassword) {
    settingsError.value = '取消密码需要先输入当前密码'
    return
  }
  saving.value = true
  try {
    const res = await window.browserAPI.appLock.saveSettings({ currentPassword: form.value.currentPassword, clearPassword: true })
    state.value = res.state
    if (!res.ok) {
      settingsError.value = res.error || '操作失败'
      return
    }
    form.value = {
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
      timeoutMinutes: 0,
      visibleTabs: [...SELECTABLE_TABS],
    }
    settingsError.value = ''
    settingsOk.value = '密码已取消，软件不会再锁屏，隐藏的标签已恢复显示'
  } finally {
    saving.value = false
  }
}

async function lockNow() {
  showSettings.value = false
  state.value = await window.browserAPI.appLock.lockNow()
}

// 设置弹窗打开时通知主进程隐藏内嵌网页（否则网页会盖住弹窗）
watch(showSettings, (open) => void window.browserAPI.appLock.setDialogOpen(open))

// 锁屏或弹窗时，让底下的界面不可操作（inert）
watch(
  () => state.value.isLocked || showSettings.value,
  (v) => emit('blocking', v),
  { immediate: true }
)

watch(
  () => state.value.isLocked,
  (locked) => {
    if (locked) {
      showSettings.value = false
      unlockPassword.value = ''
      void nextTick(() => unlockInput.value?.focus())
    }
  }
)

function onKeydown(e: KeyboardEvent) {
  if (showSettings.value && e.key === 'Escape') {
    e.preventDefault()
    closeSettings()
  }
}

let offState: (() => void) | null = null
let offOpen: (() => void) | null = null
onMounted(async () => {
  if (!window.browserAPI?.appLock) return
  state.value = await window.browserAPI.appLock.getState()
  if (state.value.isLocked) void nextTick(() => unlockInput.value?.focus())
  offState = window.browserAPI.appLock.onState((s) => (state.value = s))
  offOpen = window.browserAPI.appLock.onOpenSettings(() => (showSettings.value ? closeSettings() : openSettings()))
  window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  offState?.()
  offOpen?.()
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <!-- 锁屏 -->
  <div v-if="state.isLocked" class="lock-screen">
    <form class="lock-card" @submit.prevent="submitUnlock">
      <div class="lock-icon">🔒</div>
      <div class="lock-title">软件已锁定</div>
      <div class="lock-sub">请输入密码解锁</div>
      <input
        ref="unlockInput"
        v-model="unlockPassword"
        type="password"
        class="lock-input"
        placeholder="密码"
        autocomplete="off"
        :disabled="unlocking"
      />
      <div v-if="unlockError" class="lock-error">{{ unlockError }}</div>
      <button type="submit" class="lock-btn" :disabled="unlocking || !unlockPassword">
        {{ unlocking ? '验证中...' : '解锁' }}
      </button>
    </form>
  </div>

  <!-- 设置弹窗 -->
  <div v-else-if="showSettings" class="lock-mask" @mousedown.self="closeSettings">
    <form class="settings-card" @submit.prevent="saveSettings">
      <div class="settings-head">
        <span>🔐 软件锁设置</span>
        <span class="shortcut">Shift + Alt + P</span>
      </div>

      <label v-if="state.hasPassword" class="field">
        <span class="label">当前密码</span>
        <input ref="firstInput" v-model="form.currentPassword" type="password" class="input" autocomplete="off" />
      </label>

      <label class="field">
        <span class="label">{{ state.hasPassword ? '新密码（不改留空）' : '设置密码' }}</span>
        <input
          ref="newPasswordInput"
          v-model="form.newPassword"
          type="password"
          class="input"
          placeholder="至少 4 位"
          autocomplete="new-password"
        />
      </label>
      <label class="field">
        <span class="label">确认密码</span>
        <input v-model="form.confirmPassword" type="password" class="input" autocomplete="new-password" />
      </label>

      <label class="field">
        <span class="label">无操作自动锁屏</span>
        <select v-model.number="form.timeoutMinutes" class="input">
          <option v-for="o in timeoutOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
        <span class="hint">超过这个时间没有在软件里点鼠标或按键盘就会锁住。锁住后后台同步、机器人等任务照常运行。</span>
      </label>

      <div class="field">
        <span class="label">顶部显示的标签</span>
        <div class="tab-checks">
          <label v-for="id in SELECTABLE_TABS" :key="id" class="tab-check">
            <input v-model="form.visibleTabs" type="checkbox" :value="id" />
            <span>{{ tabLabel(id) }}</span>
          </label>
        </div>
        <span class="hint">取消勾选的标签不在顶部显示，也不能用快捷键切过去；后台任务照常运行。改动需要输入当前密码后保存。</span>
      </div>

      <div v-if="settingsError" class="msg err">{{ settingsError }}</div>
      <div v-else-if="settingsOk" class="msg ok">{{ settingsOk }}</div>

      <div class="actions">
        <button type="submit" class="btn primary" :disabled="saving">{{ saving ? '保存中...' : '保存' }}</button>
        <button v-if="state.hasPassword" type="button" class="btn" :disabled="saving" @click="lockNow">立即锁定</button>
        <button v-if="state.hasPassword" type="button" class="btn danger" :disabled="saving" @click="clearPassword">
          取消密码
        </button>
        <button type="button" class="btn ghost" @click="closeSettings">关闭</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.lock-screen,
.lock-mask {
  position: fixed;
  inset: 0;
  z-index: 99999;
  display: flex;
  align-items: center;
  justify-content: center;
}

.lock-screen {
  background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
}

.lock-mask {
  background: rgba(15, 23, 42, 0.45);
}

.lock-card {
  width: 320px;
  max-width: calc(100vw - 32px);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: #e2e8f0;
}

.lock-icon {
  font-size: 44px;
}

.lock-title {
  font-size: 20px;
  font-weight: 700;
}

.lock-sub {
  font-size: 13px;
  color: #94a3b8;
  margin-bottom: 6px;
}

.lock-input {
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid #475569;
  background: #0f172a;
  color: #f8fafc;
  font-size: 15px;
  outline: none;
  text-align: center;
  letter-spacing: 2px;
}

.lock-input:focus {
  border-color: #3b82f6;
}

.lock-error {
  color: #f87171;
  font-size: 12.5px;
}

.lock-btn {
  width: 100%;
  padding: 10px 0;
  border: none;
  border-radius: 8px;
  background: #2563eb;
  color: #ffffff;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}

.lock-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.settings-card {
  width: 380px;
  max-width: calc(100vw - 32px);
  background: #ffffff;
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.3);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.settings-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 15px;
  font-weight: 700;
  color: #0f172a;
}

.shortcut {
  font-size: 11px;
  font-weight: 500;
  color: #64748b;
  background: #f1f5f9;
  border-radius: 4px;
  padding: 2px 6px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.label {
  font-size: 12px;
  font-weight: 600;
  color: #334155;
}

.input {
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  padding: 7px 9px;
  font-size: 13px;
  background: #ffffff;
}

.input:focus {
  outline: none;
  border-color: #2563eb;
}

.hint {
  font-size: 11px;
  color: #64748b;
  line-height: 1.4;
}

.tab-checks {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px 12px;
}

.tab-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: #334155;
  cursor: pointer;
}

.msg {
  font-size: 12.5px;
}

.msg.err {
  color: #dc2626;
}

.msg.ok {
  color: #059669;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.btn {
  border: 1px solid #cbd5e1;
  background: #ffffff;
  border-radius: 6px;
  padding: 6px 14px;
  font-size: 12.5px;
  cursor: pointer;
  color: #334155;
}

.btn:disabled {
  opacity: 0.5;
}

.btn.primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.btn.danger {
  color: #dc2626;
  border-color: rgba(220, 38, 38, 0.45);
}

.btn.ghost {
  margin-left: auto;
}
</style>
