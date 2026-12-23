<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue'
import type {
  Tab1ScriptState,
  Tab1UserPushTaskItem,
  Tab1PushTargetType,
} from '../../types/browser'
import RichTextContentEditor from './RichTextContentEditor.vue'
import { isSiteAllowed, MULTI_SITE } from '../../allowedSites'

const state = ref<Tab1ScriptState>({
  activeSiteId: '201',
  enabled: false,
  logs: [],
  autoRefreshEnabled: false,
  autoRefreshMinutes: 10,
  lastAutoRefreshTime: '',
  lastUserActiveTimestamp: Date.now(),
  rechargePushEnabled: false,
  rechargeBaselineId: '',
  rechargePollSeconds: 10,
  rechargeSuccessTitleTemplate: '',
  rechargeSuccessContentTemplate: '',
  rechargeFailTitleTemplate: '',
  rechargeFailContentTemplate: '',
  rechargeCancelTitleTemplate: '',
  rechargeCancelContentTemplate: '',
  rechargePendingOrderIds: [],
  rechargeLastPollText: '',
  lastRechargePollTimestamp: 0,
  newUserPushEnabled: false,
  newUserPushTime: '00:00',
  newUserPushTitle: '',
  newUserPushContent: '',
  newUserPushLastRunText: '',
  batchUserPushRecipients: '',
  batchUserPushTitle: '',
  batchUserPushContent: '',
  batchUserPushLastRunText: '',
  userPushTasks: [],
  videoPoint: {
    config: {
      pageSize: 10,
      startPage: 1,
      endPage: 0,
      minEpisodeCount: 2,
      freeEpisodes: '1,2',
      episodePointPrice: 20,
      skipAlreadyConfigured: false,
    },
    isRunning: false,
    currentPage: 0,
    totalPages: 0,
    totalVideos: 0,
    scannedCount: 0,
    matchedCount: 0,
    updatedCount: 0,
    savedPageBatchCount: 0,
    statusText: '',
    lastRunText: '',
  },
})

// 卡片展开/缩小状态（全部默认缩小）
const isVipCardExpanded = ref(false)
const isUserPushCardExpanded = ref(false)
const isVideoPointCardExpanded = ref(false)
const isWithdrawCardExpanded = ref(false)
const isKeepAliveCardExpanded = ref(false)
const isThursdayCardExpanded = ref(false)
const isLogsCardExpanded = ref(false)

// 影视集数积分设置表单本地绑定
const vpPageSizeInput = ref(10)
const vpStartPageInput = ref(1)
const vpEndPageInput = ref(0)
const vpMinEpisodesInput = ref(2)
const vpFreeEpisodesInput = ref('1,2')
const vpPointPriceInput = ref(20)
const vpSkipConfiguredInput = ref(false)
const isSavingVideoPointCfg = ref(false)

// VIP 等级规则批量修改本地状态
const vipFileInputRef = ref<HTMLInputElement | null>(null)
const vipShowOnlyChanged = ref(true)
const vipImporting = ref(false)

const vipBatch = computed(() => {
  return (
    state.value.vipBatch || {
      fileName: '',
      sheetName: '',
      currency: 0,
      excelCount: 0,
      serverCount: 0,
      matchedCount: 0,
      changedCount: 0,
      unmatchedLevels: [],
      rows: [],
      isLoadingList: false,
      isRunning: false,
      currentIndex: 0,
      totalToRun: 0,
      successCount: 0,
      failCount: 0,
      statusText: '',
      lastRunText: '',
    }
  )
})

const vipFirstTestTarget = computed(() => {
  const rows = vipBatch.value.rows || []
  return (
    rows.find((r) => r.matched && r.changes.length > 0) ||
    rows.find((r) => r.matched) ||
    null
  )
})

const vipDisplayedRows = computed(() => {
  const rows = vipBatch.value.rows || []
  if (vipShowOnlyChanged.value) {
    return rows.filter((r) => r.changes.length > 0 || !r.matched)
  }
  return rows
})

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function handleTriggerVipImport() {
  if (vipBatch.value.isRunning || vipImporting.value) return
  if (vipFileInputRef.value) {
    vipFileInputRef.value.value = ''
    vipFileInputRef.value.click()
  }
}

async function handleVipFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input?.files?.[0]
  if (!file) return
  vipImporting.value = true
  try {
    const buf = await file.arrayBuffer()
    const base64Data = arrayBufferToBase64(buf)
    const updated = await window.browserAPI.tab1.vipImportExcel({
      fileName: file.name,
      base64Data,
      currency: vipBatch.value.currency || 0,
    })
    syncInputsFromState(updated, false, false)
  } finally {
    vipImporting.value = false
    if (input) input.value = ''
  }
}

async function handleRefreshVipDiff() {
  if (vipBatch.value.isRunning || vipBatch.value.isLoadingList) return
  const updated = await window.browserAPI.tab1.vipRefreshDiff(vipBatch.value.currency || 0)
  syncInputsFromState(updated, false, false)
}

async function handleRunVipUpdate(mode: 'test_first' | 'all_changed' | 'single', level?: number) {
  if (vipBatch.value.isRunning || vipBatch.value.isLoadingList) return
  const updated = await window.browserAPI.tab1.vipRunUpdate({ mode, level })
  syncInputsFromState(updated, false, false)
}

async function handleStopVipUpdate() {
  const updated = await window.browserAPI.tab1.vipStopUpdate()
  syncInputsFromState(updated, false, false)
}

async function handleClearVipBatch() {
  const updated = await window.browserAPI.tab1.vipClear()
  syncInputsFromState(updated, false, false)
}

// 用户消息推送任务列表本地状态
const pushTaskList = ref<Tab1UserPushTaskItem[]>([])
const expandedTaskIds = reactive<Record<string, boolean>>({})
const savingTaskMap = reactive<Record<string, boolean>>({})
const runningTaskMap = reactive<Record<string, boolean>>({})
const batchFileInputRef = ref<HTMLInputElement | null>(null)
const importingTaskId = ref<string>('')

// 其它卡片表单本地绑定
const baseIdInput = ref('')
const pollSecInput = ref(10)
const successTitleInput = ref('')
const successContentInput = ref('')
const failTitleInput = ref('')
const failContentInput = ref('')
const cancelTitleInput = ref('')
const cancelContentInput = ref('')
const refreshMinsInput = ref(10)

const isSavingRechargeCfg = ref(false)
const isSavingRefreshCfg = ref(false)
const isTogglingRecharge = ref(false)
const isRunningApply = ref(false)
const isRunningRestore = ref(false)
const isSwitchingSite = ref(false)

const activeSiteId = computed<'201' | '106'>(() =>
  state.value.activeSiteId === '106' ? '106' : '201'
)

async function handleSwitchSite(siteId: '201' | '106') {
  if (isSwitchingSite.value || activeSiteId.value === siteId) return
  isSwitchingSite.value = true
  try {
    await window.browserAPI.switchSite(siteId)
    const updated = await window.browserAPI.tab1.getState()
    syncInputsFromState(updated, true, true)
  } finally {
    isSwitchingSite.value = false
  }
}

function getSiteScriptSummary(siteId: '201' | '106') {
  return state.value.siteScriptStatuses?.[siteId] || { runningCount: 0, labels: [] }
}

// 隐秘备用入口：1.5 秒内连点 5 次「后台站点切换」标题唤出自动登录配置弹窗（防止系统/输入法占用快捷键）
let secretClickCount = 0
let secretClickResetTimer: number | null = null
function handleSecretTitleClick() {
  secretClickCount++
  if (secretClickResetTimer !== null) clearTimeout(secretClickResetTimer)
  if (secretClickCount >= 5) {
    secretClickCount = 0
    window.browserAPI.tab1.autoLoginRequestOpen?.()
    return
  }
  secretClickResetTimer = window.setTimeout(() => {
    secretClickCount = 0
    secretClickResetTimer = null
  }, 1500)
}

const nowTick = ref(Date.now())
let timer: number | null = null
let offListener: (() => void) | null = null

const WEEK_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function syncPushTasksFromBackend(remoteTasks: Tab1UserPushTaskItem[] = [], forceReplace = false) {
  if (forceReplace || pushTaskList.value.length === 0) {
    pushTaskList.value = remoteTasks.map((t) => ({ ...t }))
    // 若只有1条任务，默认展开子项方便直接查看
    if (pushTaskList.value.length === 1 && expandedTaskIds[pushTaskList.value[0].id] === undefined) {
      expandedTaskIds[pushTaskList.value[0].id] = true
    }
    return
  }

  // 后台轮询广播时，仅同步每条任务的 lastRunText 等运行状态，避免覆盖用户正在输入的表单内容
  const remoteMap = new Map(remoteTasks.map((t) => [t.id, t]))
  for (const localTask of pushTaskList.value) {
    const remote = remoteMap.get(localTask.id)
    if (remote) {
      localTask.lastRunText = remote.lastRunText
      localTask.lastTriggeredSlot = remote.lastTriggeredSlot
    }
  }
}

function syncInputsFromState(next: Tab1ScriptState, isInitial = false, forceSyncTasks = false) {
  const siteChanged = Boolean(next.activeSiteId && next.activeSiteId !== state.value.activeSiteId)
  const shouldFullSync = isInitial || siteChanged
  state.value = { ...state.value, ...next }
  if (shouldFullSync || state.value.rechargePushEnabled) {
    baseIdInput.value = state.value.rechargeBaselineId || ''
  }
  syncPushTasksFromBackend(next.userPushTasks || [], shouldFullSync || forceSyncTasks)
  if (shouldFullSync) {
    pollSecInput.value = state.value.rechargePollSeconds || 10
    successTitleInput.value = state.value.rechargeSuccessTitleTemplate || ''
    successContentInput.value = state.value.rechargeSuccessContentTemplate || ''
    failTitleInput.value = state.value.rechargeFailTitleTemplate || ''
    failContentInput.value = state.value.rechargeFailContentTemplate || ''
    cancelTitleInput.value = state.value.rechargeCancelTitleTemplate || ''
    cancelContentInput.value = state.value.rechargeCancelContentTemplate || ''
    refreshMinsInput.value = state.value.autoRefreshMinutes || 10
    if (next.videoPoint?.config) {
      vpPageSizeInput.value = next.videoPoint.config.pageSize || 10
      vpStartPageInput.value = next.videoPoint.config.startPage || 1
      vpEndPageInput.value = next.videoPoint.config.endPage || 0
      vpMinEpisodesInput.value = next.videoPoint.config.minEpisodeCount ?? 2
      vpFreeEpisodesInput.value = next.videoPoint.config.freeEpisodes || '1,2'
      vpPointPriceInput.value = next.videoPoint.config.episodePointPrice ?? 20
      vpSkipConfiguredInput.value = Boolean(next.videoPoint.config.skipAlreadyConfigured)
    }
  }
}

const nowTimeFormatted = computed(() => {
  const d = new Date(nowTick.value)
  const dayName = WEEK_NAMES[d.getDay()]
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} (${dayName}) ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
})

const nextTriggerFormatted = computed(() => {
  if (!state.value.enabled) {
    return '已停止 (不会自动触发)'
  }
  const now = new Date(nowTick.value)
  const candidates = [
    { label: '周四 00:00 [修改]', day: 4, hour: 0, minute: 0 },
    { label: '周四 23:59 [恢复]', day: 4, hour: 23, minute: 59 },
  ]
  let nearest: { label: string; diffMs: number } | null = null
  for (const c of candidates) {
    const target = new Date(now)
    const dayDiff = (c.day - now.getDay() + 7) % 7
    target.setDate(now.getDate() + dayDiff)
    target.setHours(c.hour, c.minute, 0, 0)
    if (target <= now) {
      target.setDate(target.getDate() + 7)
    }
    const diffMs = target.getTime() - now.getTime()
    if (!nearest || diffMs < nearest.diffMs) {
      nearest = { label: c.label, diffMs }
    }
  }
  if (!nearest) return '--'
  const totalMinutes = Math.floor(nearest.diffMs / 60000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const mins = totalMinutes % 60
  let countdown = ''
  if (days > 0) countdown += `${days}天`
  if (hours > 0 || days > 0) countdown += `${hours}小时`
  countdown += `${mins}分后`
  return `${nearest.label} (${countdown})`
})

const withdrawPollCountdown = computed(() => {
  if (!state.value.rechargePushEnabled) {
    return '已停止 (不会自动轮询)'
  }
  const pollSec = Math.max(2, Number(state.value.rechargePollSeconds) || 10)
  if (!state.value.lastRechargePollTimestamp) {
    return `即将开始首次拉取 (每 ${pollSec}s)`
  }
  const elapsedSec = Math.max(
    0,
    Math.floor((nowTick.value - state.value.lastRechargePollTimestamp) / 1000)
  )
  const remainSec = Math.max(0, pollSec - elapsedSec)
  if (remainSec === 0) {
    return `正在检测拉取中... (每 ${pollSec}s)`
  }
  return `${remainSec} 秒后拉取提现列表 (每 ${pollSec}s)`
})

const keepAliveCountdown = computed(() => {
  if (!state.value.autoRefreshEnabled) {
    return '已停止 (不会自动请求)'
  }
  const totalSec = Math.max(1, Number(state.value.autoRefreshMinutes) || 10) * 60
  const idleSec = Math.max(
    0,
    Math.floor((nowTick.value - (state.value.lastUserActiveTimestamp || nowTick.value)) / 1000)
  )
  const remainSec = Math.max(0, totalSec - idleSec)
  const m = Math.floor(remainSec / 60)
  const s = remainSec % 60
  return `无操作 ${pad(m)}分${pad(s)}秒 后请求保活`
})

const pendingOrderSummary = computed(() => {
  const arr = state.value.rechargePendingOrderIds || []
  return arr.length > 0 ? `${arr.length} 条 (${arr.join(', ')})` : '0 条'
})

function parseRecipientUsers(text: string): string[] {
  const parts = String(text || '')
    .split(/[,\r\n，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return Array.from(new Set(parts))
}

function countRecipientUsers(text: string): number {
  return parseRecipientUsers(text).length
}

const scheduledPushTaskCount = computed(
  () => pushTaskList.value.filter((t) => t.scheduleEnabled).length
)

const userPushCardBadgeText = computed(() => {
  const total = pushTaskList.value.length
  if (total === 0) return '暂无任务'
  if (scheduledPushTaskCount.value > 0) {
    return `${scheduledPushTaskCount.value} 条定时中 / 共 ${total} 条`
  }
  return `共 ${total} 条 (手动)`
})

function togglePushTaskExpand(taskId: string) {
  expandedTaskIds[taskId] = !expandedTaskIds[taskId]
}

async function handleAddPushTask(targetType: Tab1PushTargetType = 'new_users') {
  const idx = pushTaskList.value.length + 1
  const newTask: Tab1UserPushTaskItem = {
    id: `push_task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: targetType === 'new_users' ? `所有新用户推送 #${idx}` : `自定义多用户推送 #${idx}`,
    targetType,
    recipients: '',
    title: '',
    content: '',
    scheduleEnabled: false,
    scheduleTime: '00:00',
    lastTriggeredSlot: '',
    lastRunText: '',
  }
  pushTaskList.value.push(newTask)
  expandedTaskIds[newTask.id] = true
  const updated = await window.browserAPI.tab1.upsertUserPushTask({ ...newTask })
  syncInputsFromState(updated, false, false)
}

async function handleSavePushTaskItem(task: Tab1UserPushTaskItem) {
  savingTaskMap[task.id] = true
  try {
    const updated = await window.browserAPI.tab1.upsertUserPushTask({ ...task })
    syncInputsFromState(updated, false, false)
  } finally {
    setTimeout(() => {
      savingTaskMap[task.id] = false
    }, 900)
  }
}

async function handleSwitchTaskTargetType(
  task: Tab1UserPushTaskItem,
  targetType: Tab1PushTargetType
) {
  if (task.targetType === targetType) return
  task.targetType = targetType
  if (
    targetType === 'new_users' &&
    (!task.name || task.name.startsWith('自定义多用户推送'))
  ) {
    task.name = task.name.replace('自定义多用户推送', '所有新用户推送')
  } else if (
    targetType === 'batch_users' &&
    (!task.name || task.name.startsWith('所有新用户推送'))
  ) {
    task.name = task.name.replace('所有新用户推送', '自定义多用户推送')
  }
  const updated = await window.browserAPI.tab1.upsertUserPushTask({ ...task })
  syncInputsFromState(updated, false, false)
}

async function handleToggleTaskSchedule(task: Tab1UserPushTaskItem) {
  task.scheduleEnabled = !task.scheduleEnabled
  const updated = await window.browserAPI.tab1.upsertUserPushTask({ ...task })
  syncInputsFromState(updated, false, false)
}

async function handleRunPushTaskNow(task: Tab1UserPushTaskItem) {
  runningTaskMap[task.id] = true
  try {
    const updated = await window.browserAPI.tab1.runUserPushTask({ ...task })
    syncInputsFromState(updated, false, false)
  } finally {
    runningTaskMap[task.id] = false
  }
}

async function handleDeletePushTask(taskId: string) {
  pushTaskList.value = pushTaskList.value.filter((t) => t.id !== taskId)
  delete expandedTaskIds[taskId]
  const updated = await window.browserAPI.tab1.deleteUserPushTask(taskId)
  syncInputsFromState(updated, false, true)
}

function triggerImportBatchFileForTask(taskId: string) {
  importingTaskId.value = taskId
  batchFileInputRef.value?.click()
}

function handleBatchFileSelected(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input?.files?.[0]
  const targetId = importingTaskId.value
  if (!file || !targetId) return
  const reader = new FileReader()
  reader.onload = () => {
    const text = String(reader.result || '').trim()
    const targetTask = pushTaskList.value.find((t) => t.id === targetId)
    if (text && targetTask) {
      targetTask.recipients = targetTask.recipients
        ? `${targetTask.recipients}\n${text}`
        : text
    }
    input.value = ''
  }
  reader.readAsText(file, 'utf-8')
}

function collectWithdrawPayload(extra: Record<string, any> = {}) {
  const pollSec = Math.max(2, Math.min(3600, Number(pollSecInput.value) || 10))
  pollSecInput.value = pollSec
  const payload: Record<string, any> = {
    pollSeconds: pollSec,
    successTitleTemplate: successTitleInput.value || '',
    successContentTemplate: successContentInput.value || '',
    failTitleTemplate: failTitleInput.value || '',
    failContentTemplate: failContentInput.value || '',
    cancelTitleTemplate: cancelTitleInput.value || '',
    cancelContentTemplate: cancelContentInput.value || '',
    ...extra,
  }
  if (!state.value.rechargePushEnabled) {
    payload.baselineId = (baseIdInput.value || '').trim()
  }
  return payload
}

async function handleSaveWithdrawCfg() {
  isSavingRechargeCfg.value = true
  try {
    const updated = await window.browserAPI.tab1.setRechargePushConfig(collectWithdrawPayload())
    syncInputsFromState(updated)
  } finally {
    setTimeout(() => {
      isSavingRechargeCfg.value = false
    }, 900)
  }
}

async function handleToggleWithdrawPush() {
  const nextEnabled = !state.value.rechargePushEnabled
  isTogglingRecharge.value = true
  try {
    const updated = await window.browserAPI.tab1.setRechargePushConfig(
      collectWithdrawPayload({ enabled: nextEnabled, pollNow: nextEnabled })
    )
    syncInputsFromState(updated)
  } finally {
    isTogglingRecharge.value = false
  }
}

async function handleSaveRefreshMins() {
  isSavingRefreshCfg.value = true
  const mins = Math.max(1, Math.min(1440, Number(refreshMinsInput.value) || 10))
  refreshMinsInput.value = mins
  try {
    const updated = await window.browserAPI.tab1.setAutoRefreshConfig({ minutes: mins })
    syncInputsFromState(updated)
  } finally {
    setTimeout(() => {
      isSavingRefreshCfg.value = false
    }, 900)
  }
}

async function handleToggleKeepAlive() {
  const nextEnabled = !state.value.autoRefreshEnabled
  const mins = Math.max(1, Math.min(1440, Number(refreshMinsInput.value) || 10))
  const updated = await window.browserAPI.tab1.setAutoRefreshConfig({
    enabled: nextEnabled,
    minutes: mins,
  })
  syncInputsFromState(updated)
}

async function handleToggleThursday() {
  const updated = await window.browserAPI.tab1.setEnabled(!state.value.enabled)
  syncInputsFromState(updated)
}

async function handleRunNow(mode: 'apply' | 'restore') {
  if (mode === 'apply') isRunningApply.value = true
  else isRunningRestore.value = true
  try {
    const updated = await window.browserAPI.tab1.runTaskNow(mode)
    syncInputsFromState(updated)
  } finally {
    if (mode === 'apply') isRunningApply.value = false
    else isRunningRestore.value = false
  }
}

async function handleClearLogs() {
  const updated = await window.browserAPI.tab1.clearLogs()
  syncInputsFromState(updated)
}

function collectVideoPointConfig() {
  const pageSize = Math.max(1, Math.min(500, Math.floor(Number(vpPageSizeInput.value) || 10)))
  const startPage = Math.max(1, Math.floor(Number(vpStartPageInput.value) || 1))
  const endPage = Math.max(0, Math.floor(Number(vpEndPageInput.value) || 0))
  const minEpisodeCount = Math.max(0, Math.floor(Number(vpMinEpisodesInput.value) ?? 2))
  const freeEpisodes = String(vpFreeEpisodesInput.value || '1,2').trim() || '1,2'
  const episodePointPrice = Math.max(0, Math.floor(Number(vpPointPriceInput.value) ?? 20))

  vpPageSizeInput.value = pageSize
  vpStartPageInput.value = startPage
  vpEndPageInput.value = endPage
  vpMinEpisodesInput.value = minEpisodeCount
  vpFreeEpisodesInput.value = freeEpisodes
  vpPointPriceInput.value = episodePointPrice

  return {
    pageSize,
    startPage,
    endPage,
    minEpisodeCount,
    freeEpisodes,
    episodePointPrice,
    skipAlreadyConfigured: Boolean(vpSkipConfiguredInput.value),
  }
}

const videoPointProgressPercent = computed(() => {
  const vp = state.value.videoPoint
  if (!vp || !vp.totalPages) return 0
  const cfg = vp.config
  const targetEnd = cfg.endPage > 0 ? Math.min(cfg.endPage, vp.totalPages) : vp.totalPages
  const totalSpan = Math.max(1, targetEnd - cfg.startPage + 1)
  const doneSpan = Math.max(0, vp.currentPage - cfg.startPage + (vp.isRunning ? 0 : 1))
  return Math.min(100, Math.round((doneSpan / totalSpan) * 100))
})

async function handleSaveVideoPointConfig() {
  isSavingVideoPointCfg.value = true
  try {
    const updated = await window.browserAPI.tab1.setVideoPointConfig(collectVideoPointConfig())
    syncInputsFromState(updated, false, false)
  } finally {
    setTimeout(() => {
      isSavingVideoPointCfg.value = false
    }, 900)
  }
}

async function handleRunVideoPointBatch(actionMode: 'point' | 'free_all' = 'point') {
  const updated = await window.browserAPI.tab1.runVideoPointBatch({
    ...collectVideoPointConfig(),
    actionMode,
  })
  syncInputsFromState(updated, false, false)
}

async function handleStopVideoPointBatch() {
  const updated = await window.browserAPI.tab1.stopVideoPointBatch()
  syncInputsFromState(updated, false, false)
}

function getLogModeLabel(mode: string): string {
  if (mode === 'vip_update') return '👑 VIP 修改'
  if (mode === 'video_point_setting') return '🎬 影视积分设置'
  if (mode === 'new_user_push') return '📣 新用户推送'
  if (mode === 'batch_user_push') return '👥 多用户推送'
  if (mode === 'recharge_push') return '📨 提现推送'
  if (mode === 'apply') return '🔧 周四修改'
  if (mode === 'restoreOrder') return '♻️ 周四恢复排序'
  if (mode === 'restoreRate') return '♻️ 周五恢复比例'
  return '♻️ 周四恢复'
}

onMounted(async () => {
  const initial = await window.browserAPI.tab1.getState()
  syncInputsFromState(initial, true)
  offListener = window.browserAPI.tab1.onStateUpdated((next) => {
    syncInputsFromState(next, false)
  })
  timer = window.setInterval(() => {
    nowTick.value = Date.now()
  }, 1000)
})

onUnmounted(() => {
  if (offListener) offListener()
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="tab-panel-list">
    <div class="scope-banner tab1">
      <span>🔒 当前配置仅作用于【{{ activeSiteId }} 站点】（201 / 106 脚本独立启停）</span>
    </div>

    <!-- 站点环境切换（201 / 106 独立脚本、独立账号、独立库） -->
    <div class="site-switch-card">
      <div class="site-switch-header">
        <span class="site-switch-title" @click="handleSecretTitleClick">🌐 后台站点切换</span>
        <span class="site-switch-badge" :class="activeSiteId === '106' ? 'site-106' : 'site-201'">
          {{ activeSiteId === '106' ? '当前: 106 (106124)' : '当前: 201 (106001)' }}
        </span>
      </div>
      <div v-if="MULTI_SITE" class="site-switch-btns">
        <button
          v-if="isSiteAllowed('201')"
          class="site-btn"
          :class="{ active: activeSiteId === '201' }"
          :disabled="isSwitchingSite"
          @click="handleSwitchSite('201')"
        >
          <span class="site-btn-title">201 站点</span>
          <span class="site-btn-sub">agentId: 106001 · 主库</span>
          <span
            class="site-btn-script"
            :class="getSiteScriptSummary('201').runningCount > 0 ? 'on' : 'off'"
            :title="getSiteScriptSummary('201').labels.join('、') || '脚本未启动'"
          >
            {{
              getSiteScriptSummary('201').runningCount > 0
                ? `● 运行中: ${getSiteScriptSummary('201').labels.join('/')}`
                : '○ 脚本未启动'
            }}
          </span>
        </button>
        <button
          v-if="isSiteAllowed('106')"
          class="site-btn"
          :class="{ active: activeSiteId === '106' }"
          :disabled="isSwitchingSite"
          @click="handleSwitchSite('106')"
        >
          <span class="site-btn-title">106 站点</span>
          <span class="site-btn-sub">agentId: 106124 · 2号库</span>
          <span
            class="site-btn-script"
            :class="getSiteScriptSummary('106').runningCount > 0 ? 'on' : 'off'"
            :title="getSiteScriptSummary('106').labels.join('、') || '脚本未启动'"
          >
            {{
              getSiteScriptSummary('106').runningCount > 0
                ? `● 运行中: ${getSiteScriptSummary('106').labels.join('/')}`
                : '○ 脚本未启动'
            }}
          </span>
        </button>
      </div>
      <div class="site-switch-tip">
        201 与 106 的脚本开关、模板、任务和日志完全分开保存；可只开启 201 不开启 106，切换页面后已开启的站点仍在后台独立运行。
      </div>
    </div>

    <!-- 脚本卡片 0：VIP 等级规则批量修改（导入活动预测表 → 对比差异 → 测试修改1条 / 批量更新） -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isVipCardExpanded = !isVipCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isVipCardExpanded }">▶</span>
          <div>
            <div class="script-name">VIP 等级规则批量修改</div>
            <div class="script-file">导入活动预测表 → 显示改动对比 → 测试改第1级 / 批量提交</div>
          </div>
        </div>
        <span
          class="status-badge"
          :class="
            vipBatch.isRunning
              ? 'running'
              : vipBatch.changedCount > 0
                ? 'warn-badge'
                : 'stopped'
          "
        >
          <span class="dot"></span>
          <span>{{
            vipBatch.isRunning
              ? `修改中 (${vipBatch.currentIndex}/${vipBatch.totalToRun})`
              : vipBatch.excelCount > 0
                ? `待改 ${vipBatch.changedCount} 级`
                : '未导入'
          }}</span>
        </span>
      </div>

      <div v-show="isVipCardExpanded" class="card-body">
        <input
          ref="vipFileInputRef"
          type="file"
          accept=".xlsx"
          style="display: none"
          @change="handleVipFileChange"
        />

        <!-- 导入与刷新按钮 -->
        <div class="vip-top-actions">
          <button
            type="button"
            class="btn btn-apply"
            :disabled="vipBatch.isRunning || vipImporting"
            @click="handleTriggerVipImport"
          >
            {{ vipImporting ? '解析中...' : '📥 导入活动预测表 (.xlsx)' }}
          </button>
          <button
            type="button"
            class="btn btn-restore"
            :disabled="vipBatch.isRunning || vipBatch.isLoadingList || vipBatch.excelCount === 0"
            @click="handleRefreshVipDiff"
          >
            {{ vipBatch.isLoadingList ? '拉取中...' : '🔄 刷新后台对比' }}
          </button>
          <button
            v-if="vipBatch.excelCount > 0"
            type="button"
            class="vip-clear-btn"
            :disabled="vipBatch.isRunning"
            title="清空已导入表格"
            @click="handleClearVipBatch"
          >
            清空
          </button>
        </div>

        <!-- 摘要与状态 -->
        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">导入文件</span>
            <span class="clock-val ellipsis" :title="vipBatch.fileName">
              {{ vipBatch.fileName || '未导入（请选择 活动预测_xxx.xlsx）' }}
            </span>
          </div>
          <div v-if="vipBatch.excelCount > 0" class="clock-row">
            <span class="clock-label">对比统计</span>
            <span class="clock-val">
              表格 {{ vipBatch.excelCount }} 级 ｜ 后台 {{ vipBatch.serverCount }} 级 ｜
              匹配 {{ vipBatch.matchedCount }} 级 ｜
              <b :style="{ color: vipBatch.changedCount > 0 ? '#fbbf24' : '#34d399' }">
                有改动 {{ vipBatch.changedCount }} 级
              </b>
            </span>
          </div>
          <div v-if="vipBatch.unmatchedLevels.length > 0" class="clock-row">
            <span class="clock-label">后台未匹配</span>
            <span class="clock-val" style="color: #f87171">
              {{ vipBatch.unmatchedLevels.map((l) => `VIP${l}`).join('、') }}
            </span>
          </div>
          <div class="clock-row">
            <span class="clock-label">当前状态</span>
            <span class="clock-val ellipsis" :title="vipBatch.statusText">
              {{ vipBatch.statusText || '就绪' }}
            </span>
          </div>
          <div v-if="vipBatch.lastRunText" class="clock-row">
            <span class="clock-label">上次执行</span>
            <span class="clock-val ellipsis" :title="vipBatch.lastRunText">
              {{ vipBatch.lastRunText }}
            </span>
          </div>
        </div>

        <!-- 执行控制按钮 -->
        <div v-if="vipBatch.rows.length > 0" class="control-row">
          <template v-if="!vipBatch.isRunning">
            <button
              type="button"
              class="btn btn-restore"
              :disabled="!vipFirstTestTarget || vipBatch.isLoadingList"
              @click="handleRunVipUpdate('test_first')"
            >
              🧪 测试修改第1条 ({{
                vipFirstTestTarget ? `VIP${vipFirstTestTarget.level}` : '无'
              }})
            </button>
            <button
              type="button"
              class="btn btn-start"
              :disabled="vipBatch.changedCount === 0 || vipBatch.isLoadingList"
              @click="handleRunVipUpdate('all_changed')"
            >
              🚀 批量修改全部 ({{ vipBatch.changedCount }} 级)
            </button>
          </template>
          <button
            v-else
            type="button"
            class="btn btn-stop"
            @click="handleStopVipUpdate"
          >
            停止修改 ({{ vipBatch.currentIndex }}/{{ vipBatch.totalToRun }} · 完成后停止)
          </button>
        </div>

        <!-- 差异明细列表 -->
        <div v-if="vipBatch.rows.length > 0" class="vip-diff-section">
          <div class="vip-diff-toolbar">
            <span class="vip-diff-title">改动对比明细</span>
            <label class="vip-filter-toggle">
              <input v-model="vipShowOnlyChanged" type="checkbox" />
              <span>仅显示有改动 ({{ vipBatch.changedCount }})</span>
            </label>
          </div>

          <div v-if="vipDisplayedRows.length === 0" class="vip-diff-empty">
            所有已匹配 VIP 等级均与表格一致，无需要修改的字段。
          </div>

          <div v-else class="vip-diff-list">
            <div
              v-for="row in vipDisplayedRows"
              :key="row.level"
              class="vip-diff-item"
              :class="{
                changed: row.matched && row.changes.length > 0,
                unmatched: !row.matched,
                same: row.matched && row.changes.length === 0,
              }"
            >
              <div class="vip-diff-item-head">
                <div class="vip-diff-item-left">
                  <span class="vip-lv-tag">VIP{{ row.level }}</span>
                  <span v-if="row.vipAwardId !== null" class="vip-id-tag">
                    ID:{{ row.vipAwardId }}
                  </span>
                  <span v-if="!row.matched" class="vip-badge-err">后台无此等级</span>
                  <span v-else-if="row.changes.length > 0" class="vip-badge-chg">
                    改 {{ row.changes.length }} 项
                  </span>
                  <span v-else class="vip-badge-ok">已一致</span>
                  <span
                    v-if="row.lastResult"
                    class="vip-res-tag"
                    :class="row.lastResult.ok ? 'ok' : 'fail'"
                    :title="`${row.lastResult.timeText} ${row.lastResult.message}`"
                  >
                    {{ row.lastResult.ok ? '✓ 已提交' : '✗ 失败' }}
                  </span>
                </div>
                <button
                  v-if="row.matched && row.changes.length > 0 && !vipBatch.isRunning"
                  type="button"
                  class="vip-single-btn"
                  @click="handleRunVipUpdate('single', row.level)"
                >
                  仅改此级
                </button>
              </div>

              <div v-if="row.changes.length > 0" class="vip-field-grid">
                <div
                  v-for="chg in row.changes"
                  :key="chg.field"
                  class="vip-field-row"
                >
                  <span class="vip-field-label">{{ chg.label }}</span>
                  <span class="vip-field-old">{{ chg.oldVal }}</span>
                  <span class="vip-field-arrow">→</span>
                  <span class="vip-field-new">{{ chg.newVal }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 脚本卡片 1：用户消息推送任务列表（所有新用户 / 自定义多用户，默认缩小） -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isUserPushCardExpanded = !isUserPushCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isUserPushCardExpanded }">▶</span>
          <div>
            <div class="script-name">用户消息推送 (所有新用户 / 自定义多用户)</div>
            <div class="script-file">列表添加多条推送任务 · 支持每日定时推送 / 手动立即推送</div>
          </div>
        </div>
        <span
          class="status-badge"
          :class="scheduledPushTaskCount > 0 ? 'running' : 'stopped'"
        >
          <span class="dot"></span>
          <span>{{ userPushCardBadgeText }}</span>
        </span>
      </div>

      <div v-show="isUserPushCardExpanded" class="card-body">
        <!-- 隐藏的批量用户名文件导入选择器 -->
        <input
          ref="batchFileInputRef"
          type="file"
          accept=".txt,.csv"
          style="display: none"
          @change="handleBatchFileSelected"
        />

        <!-- 顶部添加任务按钮栏 -->
        <div class="push-add-bar">
          <button class="add-task-btn new-user" @click="handleAddPushTask('new_users')">
            + 添加【所有新用户】推送
          </button>
          <button class="add-task-btn batch-user" @click="handleAddPushTask('batch_users')">
            + 添加【自定义多用户】推送
          </button>
        </div>

        <!-- 空列表提示 -->
        <div v-if="pushTaskList.length === 0" class="push-empty-box">
          暂无推送任务，请点击上方按钮添加【所有新用户】或【自定义多用户】消息推送
        </div>

        <!-- 推送任务列表 -->
        <div v-else class="push-task-list">
          <div
            v-for="(task, index) in pushTaskList"
            :key="task.id"
            class="push-task-item"
            :class="[
              task.targetType === 'batch_users' ? 'type-batch' : 'type-new',
              { 'is-scheduled': task.scheduleEnabled },
            ]"
          >
            <!-- 列表项头部：点击展开/收起 -->
            <div class="push-task-header" @click="togglePushTaskExpand(task.id)">
              <div class="push-task-header-left">
                <span class="collapse-icon" :class="{ open: expandedTaskIds[task.id] }">▶</span>
                <span class="task-seq-badge">#{{ index + 1 }}</span>
                <span
                  class="task-type-tag"
                  :class="task.targetType === 'batch_users' ? 'batch' : 'new'"
                >
                  {{
                    task.targetType === 'batch_users'
                      ? `多用户(${countRecipientUsers(task.recipients)}人)`
                      : '所有新用户'
                  }}
                </span>
                <span class="task-title-preview" :title="task.title || task.name">
                  {{ task.title || task.name || `未命名推送 #${index + 1}` }}
                </span>
              </div>

              <div class="push-task-header-right" @click.stop>
                <span
                  class="task-schedule-pill"
                  :class="task.scheduleEnabled ? 'on' : 'off'"
                  @click="handleToggleTaskSchedule(task)"
                  title="点击快速切换定时开关"
                >
                  {{
                    task.scheduleEnabled
                      ? `⏰ 每日 ${task.scheduleTime || '00:00'}`
                      : '手动模式'
                  }}
                </span>
                <button
                  class="task-del-btn"
                  title="删除此条推送任务"
                  @click="handleDeletePushTask(task.id)"
                >
                  删除
                </button>
              </div>
            </div>

            <!-- 列表项展开详情 -->
            <div v-show="expandedTaskIds[task.id]" class="push-task-body">
              <!-- 推送对象类型切换 & 任务备注名 -->
              <div class="task-row-split">
                <div class="type-switch-group">
                  <button
                    type="button"
                    class="type-switch-btn"
                    :class="{ active: task.targetType === 'new_users' }"
                    @click="handleSwitchTaskTargetType(task, 'new_users')"
                  >
                    📣 所有新用户
                  </button>
                  <button
                    type="button"
                    class="type-switch-btn batch"
                    :class="{ active: task.targetType === 'batch_users' }"
                    @click="handleSwitchTaskTargetType(task, 'batch_users')"
                  >
                    👥 自定义多用户
                  </button>
                </div>
                <input
                  v-model="task.name"
                  class="text-input task-name-input"
                  type="text"
                  placeholder="任务备注名称..."
                />
              </div>

              <!-- 每日定时推送时间设置 -->
              <div class="config-input-row">
                <span>每日定时推送</span>
                <input v-model="task.scheduleTime" class="time-input" type="time" />
                <button
                  type="button"
                  class="mini-save-btn"
                  :class="{ 'schedule-active-btn': task.scheduleEnabled }"
                  @click="handleToggleTaskSchedule(task)"
                >
                  {{ task.scheduleEnabled ? '定时已开启' : '开启定时' }}
                </button>
                <button
                  type="button"
                  class="mini-save-btn"
                  @click="handleSavePushTaskItem(task)"
                >
                  {{ savingTaskMap[task.id] ? '已保存' : '保存配置' }}
                </button>
              </div>

              <!-- 自定义多用户专属：接收用户名列表 -->
              <div
                v-if="task.targetType === 'batch_users'"
                class="form-group"
                style="border-color: rgba(168, 85, 247, 0.35)"
              >
                <div class="form-label">
                  <span style="color: #c084fc; font-weight: 600">
                    接收用户名列表 (共 {{ countRecipientUsers(task.recipients) }} 人)
                  </span>
                  <div style="display: flex; gap: 6px; align-items: center">
                    <button
                      type="button"
                      class="mini-save-btn"
                      @click="triggerImportBatchFileForTask(task.id)"
                    >
                      导入文件
                    </button>
                    <button
                      v-if="task.recipients"
                      type="button"
                      class="mini-save-btn"
                      @click="task.recipients = ''"
                    >
                      清空
                    </button>
                  </div>
                </div>
                <textarea
                  v-model="task.recipients"
                  class="textarea-input"
                  style="min-height: 64px"
                  placeholder="可输入或粘贴多个用户名，用英文逗号 &quot;,&quot; 或换行隔开，例如：&#10;galuo,galuo8&#10;或每行一个用户名"
                ></textarea>
              </div>

              <!-- 推送标题 & 内容 (支持加粗与换行) -->
              <div
                class="form-group"
                :style="{
                  borderColor:
                    task.targetType === 'batch_users'
                      ? 'rgba(168, 85, 247, 0.35)'
                      : 'rgba(56, 189, 248, 0.35)',
                }"
              >
                <div class="form-label">
                  <span
                    :style="{
                      color: task.targetType === 'batch_users' ? '#c084fc' : '#38bdf8',
                      fontWeight: 600,
                    }"
                  >
                    {{
                      task.targetType === 'batch_users'
                        ? '多用户推送标题 & 内容'
                        : '所有新用户推送标题 & 内容'
                    }}
                  </span>
                  <span class="form-hint">支持粘贴加粗 & 换行 (HTML)</span>
                </div>
                <input
                  v-model="task.title"
                  class="text-input"
                  type="text"
                  :placeholder="
                    task.targetType === 'batch_users'
                      ? '请输入推送给多用户的标题...'
                      : '请输入推送给所有新用户的标题...'
                  "
                />
                <RichTextContentEditor
                  v-model="task.content"
                  :placeholder="
                    task.targetType === 'batch_users'
                      ? '请输入或粘贴推送给多用户的消息内容（自动保留加粗与换行）...'
                      : '请输入或粘贴推送给所有新用户的消息内容（自动保留加粗与换行）...'
                  "
                />
              </div>

              <!-- 上次执行结果 -->
              <div class="clock-box">
                <div class="clock-row">
                  <span class="clock-label">上次推送结果</span>
                  <span class="clock-val ellipsis" :title="task.lastRunText">{{
                    task.lastRunText || '暂无'
                  }}</span>
                </div>
              </div>

              <!-- 手动立即推送 / 定时开关按钮 -->
              <div class="control-row">
                <button
                  type="button"
                  class="btn btn-start"
                  :disabled="
                    Boolean(runningTaskMap[task.id]) ||
                    (task.targetType === 'batch_users' &&
                      countRecipientUsers(task.recipients) === 0)
                  "
                  @click="handleRunPushTaskNow(task)"
                >
                  {{
                    runningTaskMap[task.id]
                      ? '推送并审核中...'
                      : task.targetType === 'batch_users'
                        ? `手动推送给 ${countRecipientUsers(task.recipients)} 位用户`
                        : '手动推送给所有新用户'
                  }}
                </button>
                <button
                  type="button"
                  class="btn"
                  :class="task.scheduleEnabled ? 'btn-stop' : 'btn-restore'"
                  @click="handleToggleTaskSchedule(task)"
                >
                  {{
                    task.scheduleEnabled
                      ? `关闭每日 ${task.scheduleTime || '00:00'} 定时`
                      : `开启每日 ${task.scheduleTime || '00:00'} 定时`
                  }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 脚本卡片 2：影视集数积分观看批量设置（默认缩小） -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isVideoPointCardExpanded = !isVideoPointCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isVideoPointCardExpanded }">▶</span>
          <div>
            <div class="script-name">影视集数积分观看批量设置</div>
            <div class="script-file">
              集数 &gt; {{ vpMinEpisodesInput }} 集 → 前 ({{ vpFreeEpisodesInput }}) 集免费，后续 {{ vpPointPriceInput }} 积分/集
            </div>
          </div>
        </div>
        <span
          class="status-badge"
          :class="state.videoPoint?.isRunning ? 'running' : 'stopped'"
        >
          <span class="dot"></span>
          <span>{{
            state.videoPoint?.isRunning
              ? `处理中 (${state.videoPoint.currentPage}/${state.videoPoint.totalPages || '?'})`
              : state.videoPoint?.updatedCount
                ? `已设 ${state.videoPoint.updatedCount} 部`
                : '手动执行'
          }}</span>
        </span>
      </div>

      <div v-show="isVideoPointCardExpanded" class="card-body">
        <!-- 集数与积分规则设置 -->
        <div class="form-group" style="border-color: rgba(56, 189, 248, 0.35)">
          <div class="form-label">
            <span style="color: #38bdf8; font-weight: 600">集数条件与积分规则</span>
            <button
              type="button"
              class="mini-save-btn"
              :disabled="state.videoPoint?.isRunning"
              @click="handleSaveVideoPointConfig"
            >
              {{ isSavingVideoPointCfg ? '已保存' : '保存设置' }}
            </button>
          </div>

          <div class="vp-grid-row">
            <div class="vp-field">
              <span class="vp-field-label">当总集数 &gt;</span>
              <div class="vp-field-input-wrap">
                <input
                  v-model.number="vpMinEpisodesInput"
                  class="num-input"
                  type="number"
                  min="0"
                  max="9999"
                  :disabled="state.videoPoint?.isRunning"
                />
                <span>集</span>
              </div>
            </div>

            <div class="vp-field">
              <span class="vp-field-label">免费集数 (freeEpisodes)</span>
              <input
                v-model="vpFreeEpisodesInput"
                class="text-input vp-small-text"
                type="text"
                placeholder="如 1,2"
                :disabled="state.videoPoint?.isRunning"
              />
            </div>

            <div class="vp-field">
              <span class="vp-field-label">单集积分 (episodePointPrice)</span>
              <div class="vp-field-input-wrap">
                <input
                  v-model.number="vpPointPriceInput"
                  class="num-input"
                  type="number"
                  min="0"
                  max="999999"
                  :disabled="state.videoPoint?.isRunning"
                />
                <span>分</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 分页拉取与处理范围 -->
        <div class="form-group" style="border-color: rgba(16, 185, 129, 0.35)">
          <div class="form-label">
            <span style="color: #34d399; font-weight: 600">按页拉取与批量保存范围</span>
            <span class="form-hint">每拉取一页自动提交该页符合条件的 vodIds</span>
          </div>

          <div class="vp-grid-row">
            <div class="vp-field">
              <span class="vp-field-label">每页条数 (pageSize)</span>
              <input
                v-model.number="vpPageSizeInput"
                class="num-input"
                type="number"
                min="1"
                max="500"
                :disabled="state.videoPoint?.isRunning"
              />
            </div>

            <div class="vp-field">
              <span class="vp-field-label">起始页码</span>
              <input
                v-model.number="vpStartPageInput"
                class="num-input"
                type="number"
                min="1"
                max="999999"
                :disabled="state.videoPoint?.isRunning"
              />
            </div>

            <div class="vp-field">
              <span class="vp-field-label">结束页码 (0=全部)</span>
              <input
                v-model.number="vpEndPageInput"
                class="num-input"
                type="number"
                min="0"
                max="999999"
                placeholder="0表示全部"
                :disabled="state.videoPoint?.isRunning"
              />
            </div>
          </div>

          <label class="vp-checkbox-row">
            <input
              v-model="vpSkipConfiguredInput"
              type="checkbox"
              :disabled="state.videoPoint?.isRunning"
            />
            <span>跳过已配置相同状态的视频（积分模式跳过已设相同集数/积分；全部观看跳过已设 accessType=0）</span>
          </label>
        </div>

        <!-- 实时执行进度面板 -->
        <div class="clock-box">
          <div v-if="state.videoPoint?.totalPages > 0" class="vp-progress-wrap">
            <div class="vp-progress-bar">
              <div
                class="vp-progress-fill"
                :style="{ width: `${videoPointProgressPercent}%` }"
              ></div>
            </div>
            <span class="vp-progress-num">{{ videoPointProgressPercent }}%</span>
          </div>

          <div class="clock-row">
            <span class="clock-label">页码进度</span>
            <span class="clock-val">
              {{
                state.videoPoint?.totalPages
                  ? `第 ${state.videoPoint.currentPage} / ${state.videoPoint.totalPages} 页 (总计 ${state.videoPoint.totalVideos} 部)`
                  : '等待执行'
              }}
            </span>
          </div>
          <div class="clock-row">
            <span class="clock-label">已扫描 / 已处理</span>
            <span class="clock-val">
              已扫描 {{ state.videoPoint?.scannedCount || 0 }} 部 ｜ 符合(&gt;{{ vpMinEpisodesInput }}集) {{ state.videoPoint?.matchedCount || 0 }} 部 ｜
              <b style="color: #34d399">已提交 {{ state.videoPoint?.updatedCount || 0 }} 部</b>
            </span>
          </div>
          <div class="clock-row">
            <span class="clock-label">当前状态</span>
            <span class="clock-val ellipsis" :title="state.videoPoint?.statusText">
              {{ state.videoPoint?.statusText || '就绪' }}
            </span>
          </div>
          <div class="clock-row">
            <span class="clock-label">上次执行结果</span>
            <span class="clock-val ellipsis" :title="state.videoPoint?.lastRunText">
              {{ state.videoPoint?.lastRunText || '暂无' }}
            </span>
          </div>
        </div>

        <!-- 启动 / 停止控制按钮 -->
        <div class="control-row">
          <template v-if="!state.videoPoint?.isRunning">
            <button
              type="button"
              class="btn btn-start"
              @click="handleRunVideoPointBatch('point')"
            >
              设置积分观看 (&gt;{{ vpMinEpisodesInput }}集)
            </button>
            <button
              type="button"
              class="btn btn-restore"
              @click="handleRunVideoPointBatch('free_all')"
            >
              恢复全部可观看 (&gt;{{ vpMinEpisodesInput }}集)
            </button>
          </template>
          <button
            v-else
            type="button"
            class="btn btn-stop"
            @click="handleStopVideoPointBatch"
          >
            停止执行 ({{
              state.videoPoint?.runningMode === 'free_all' ? '恢复全部可观看' : '设置积分观看'
            }} · 完成当前页后停止)
          </button>
        </div>
      </div>
    </div>

    <!-- 脚本卡片 3：提现列表轮询自动消息推送与审核（默认缩小） -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isWithdrawCardExpanded = !isWithdrawCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isWithdrawCardExpanded }">▶</span>
          <div>
            <div class="script-name">提现状态监听自动消息推送</div>
            <div class="script-file">匹配 支付成功 / 支付失败 → 推送并自动审核</div>
          </div>
        </div>
        <span class="status-badge" :class="state.rechargePushEnabled ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{
            state.rechargePushEnabled ? `运行中 (${state.rechargePollSeconds}s)` : '已停止'
          }}</span>
        </span>
      </div>

      <div v-show="isWithdrawCardExpanded" class="card-body">
        <div class="form-group">
          <div class="form-label">
            <span>初始提现列表 ID</span>
            <span class="form-hint">{{
              state.rechargePushEnabled
                ? '运行中已锁定 (每次拉取自动更新最新ID)'
                : '不填启动则自动拉取最新ID'
            }}</span>
          </div>
          <input
            v-model="baseIdInput"
            class="text-input"
            type="text"
            :disabled="state.rechargePushEnabled"
            placeholder="留空则启动时自动取最新提现ID"
          />
        </div>

        <div class="config-input-row">
          <span>轮询间隔</span>
          <input v-model.number="pollSecInput" class="num-input" type="number" min="2" max="3600" />
          <span>秒 (如 10 / 20)</span>
          <button class="mini-save-btn" @click="handleSaveWithdrawCfg">
            {{ isSavingRechargeCfg ? '已保存' : '保存设置' }}
          </button>
        </div>

        <div class="form-group" style="border-color: rgba(16, 185, 129, 0.35)">
          <div class="form-label">
            <span style="color: #34d399; font-weight: 600">模版一：【支付成功】推送模版</span>
            <span class="form-hint">每次拉到的同状态用户合并成一条消息推送；{字段} 只有这批订单都相同时才替换，{userAccount} 等每人不同的会留空</span>
          </div>
          <input
            v-model="successTitleInput"
            class="text-input"
            type="text"
            placeholder="成功标题，如：提现成功通知"
          />
          <RichTextContentEditor
            v-model="successContentInput"
            placeholder="成功内容（支持粘贴加粗与换行），如：尊敬的会员，您的提现已到账！"
          />
        </div>

        <div class="form-group" style="border-color: rgba(245, 158, 11, 0.35)">
          <div class="form-label">
            <span style="color: #fbbf24; font-weight: 600">模版二：【支付失败】推送模版</span>
            <span class="form-hint">每次拉到的同状态用户合并成一条消息推送；{字段} 只有这批订单都相同时才替换，{userAccount} 等每人不同的会留空</span>
          </div>
          <input
            v-model="failTitleInput"
            class="text-input"
            type="text"
            placeholder="失败标题，如：提现失败提醒"
          />
          <RichTextContentEditor
            v-model="failContentInput"
            placeholder="失败内容（支持粘贴加粗与换行），如：尊敬的会员，您的提现订单未完成（{orderStatusFormatter}），请重新发起。"
          />
        </div>

        <div class="form-group" style="border-color: rgba(148, 163, 184, 0.45)">
          <div class="form-label">
            <span style="color: #cbd5e1; font-weight: 600">模版三：【取消】推送模版</span>
            <span class="form-hint">风控审核取消 / 风控审核拒绝 / 财务审核取消 / 财务审核拒绝 / 超时关闭 都用这个；标题留空 = 这些状态不推送</span>
          </div>
          <input
            v-model="cancelTitleInput"
            class="text-input"
            type="text"
            placeholder="取消标题，如：提现取消通知"
          />
          <RichTextContentEditor
            v-model="cancelContentInput"
            placeholder="取消内容（支持粘贴加粗与换行），如：尊敬的会员，您的提现申请已取消，金额已退回账户余额。"
          />
        </div>

        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">当前最大提现ID</span>
            <span class="clock-val">{{
              state.rechargeBaselineId || '未设置 (启动自动取最新)'
            }}</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">待推送缓存订单</span>
            <span class="clock-val ellipsis" :title="pendingOrderSummary">{{
              pendingOrderSummary
            }}</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">下次轮询倒计时</span>
            <span class="clock-val">{{ withdrawPollCountdown }}</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">上次检测结果</span>
            <span class="clock-val ellipsis" :title="state.rechargeLastPollText">{{
              state.rechargeLastPollText || '暂无'
            }}</span>
          </div>
        </div>

        <div class="control-row">
          <button
            class="btn"
            :class="state.rechargePushEnabled ? 'btn-stop' : 'btn-start'"
            :disabled="isTogglingRecharge"
            @click="handleToggleWithdrawPush"
          >
            {{ state.rechargePushEnabled ? '停止提现推送' : '启动提现推送' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 脚本卡片 3：无操作接口静默保活脚本（默认缩小） -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isKeepAliveCardExpanded = !isKeepAliveCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isKeepAliveCardExpanded }">▶</span>
          <div>
            <div class="script-name">无操作接口保活 (防 Token 过期)</div>
            <div class="script-file">静默请求有效接口保活，不刷新页面</div>
          </div>
        </div>
        <span class="status-badge" :class="state.autoRefreshEnabled ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{
            state.autoRefreshEnabled ? `运行中 (${state.autoRefreshMinutes}分钟)` : '已停止'
          }}</span>
        </span>
      </div>

      <div v-show="isKeepAliveCardExpanded" class="card-body">
        <div class="config-input-row">
          <span>无操作</span>
          <input
            v-model.number="refreshMinsInput"
            class="num-input"
            type="number"
            min="1"
            max="1440"
          />
          <span>分钟请求一次</span>
          <button class="mini-save-btn" @click="handleSaveRefreshMins">
            {{ isSavingRefreshCfg ? '已保存' : '保存设置' }}
          </button>
        </div>

        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">下次保活倒计时</span>
            <span class="clock-val">{{ keepAliveCountdown }}</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">上次保活请求</span>
            <span class="clock-val">{{ state.lastAutoRefreshTime || '暂无' }}</span>
          </div>
        </div>

        <div class="control-row">
          <button
            class="btn"
            :class="state.autoRefreshEnabled ? 'btn-stop' : 'btn-start'"
            @click="handleToggleKeepAlive"
          >
            {{ state.autoRefreshEnabled ? '停止自动保活' : '启动自动保活' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 脚本卡片 4：周四运维自动排期任务（默认缩小） -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isThursdayCardExpanded = !isThursdayCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isThursdayCardExpanded }">▶</span>
          <div>
            <div class="script-name">周四运维自动排期任务</div>
            <div class="script-file">tabs/tab1/injectedScript.ts</div>
          </div>
        </div>
        <span class="status-badge" :class="state.enabled ? 'running' : 'stopped'">
          <span class="dot"></span>
          <span>{{ state.enabled ? '运行中 (定时已开启)' : '已停止 (定时已关闭)' }}</span>
        </span>
      </div>

      <div v-show="isThursdayCardExpanded" class="card-body">
        <div class="clock-box">
          <div class="clock-row">
            <span class="clock-label">当前时间</span>
            <span class="clock-val">{{ nowTimeFormatted }}</span>
          </div>
          <div class="clock-row">
            <span class="clock-label">下次自动触发</span>
            <span class="clock-val">{{ nextTriggerFormatted }}</span>
          </div>
        </div>

        <div class="control-row">
          <button
            class="btn"
            :class="state.enabled ? 'btn-stop' : 'btn-start'"
            @click="handleToggleThursday"
          >
            {{ state.enabled ? '停止脚本' : '启动脚本' }}
          </button>
        </div>

        <div class="rule-list">
          <div class="rule-item">
            <div class="rule-title apply">
              <span>① 周四 00:00 自动执行修改</span>
              <span>每周四 00:00</span>
            </div>
            <ul class="rule-desc">
              <li>活动管理：将 ID <b>227</b> 置顶</li>
              <li>轮播图管理：将 ID <b>50</b> 置顶</li>
              <li>充值通道规则 3 的 <b>QRIS</b>、规则 1 的 <b>203001</b>：赠送比例 giveRate 改为 <b>0.04</b></li>
            </ul>
          </div>

          <div class="rule-item">
            <div class="rule-title restore">
              <span>② 周四 23:59 自动执行恢复</span>
              <span>每周四 23:59</span>
            </div>
            <ul class="rule-desc">
              <li>活动管理：将 ID <b>227</b> 恢复至 <b>215</b> 之后</li>
              <li>轮播图管理：将 ID <b>50</b> 恢复至 <b>49</b> 之后</li>
            </ul>
          </div>

          <div class="rule-item">
            <div class="rule-title restore">
              <span>③ 周五 00:00 自动恢复赠送比例</span>
              <span>每周五 00:00</span>
            </div>
            <ul class="rule-desc">
              <li>充值通道规则 3 的 <b>QRIS</b>、规则 1 的 <b>203001</b>：赠送比例 giveRate 改回 <b>0.02</b></li>
              <li>「立即执行恢复」会同时恢复活动、轮播图和赠送比例</li>
            </ul>
          </div>
        </div>

        <div class="section-title">
          <span>手动立即执行 (不等待定时)</span>
        </div>
        <div class="control-row">
          <button class="btn btn-apply" :disabled="isRunningApply" @click="handleRunNow('apply')">
            {{ isRunningApply ? '执行中...' : '立即执行修改' }}
          </button>
          <button
            class="btn btn-restore"
            :disabled="isRunningRestore"
            @click="handleRunNow('restore')"
          >
            {{ isRunningRestore ? '执行中...' : '立即执行恢复' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 脚本卡片 5：执行日志卡片（默认缩小） -->
    <div class="card">
      <div
        class="card-header clickable-header"
        @click="isLogsCardExpanded = !isLogsCardExpanded"
      >
        <div class="header-title-wrap">
          <span class="collapse-icon" :class="{ open: isLogsCardExpanded }">▶</span>
          <div>
            <div class="script-name">窗口 1 执行日志</div>
            <div class="script-file">共 {{ state.logs.length }} 条记录</div>
          </div>
        </div>
        <button class="link-btn" @click.stop="handleClearLogs">清空记录</button>
      </div>

      <div v-show="isLogsCardExpanded" class="card-body">
        <div class="log-list">
          <div v-if="!state.logs.length" class="log-empty">暂无执行记录</div>
          <div
            v-for="(item, idx) in state.logs"
            :key="idx"
            class="log-item"
            :class="{ fail: !item.ok }"
          >
            <div class="log-meta">
              <span>
                {{ getLogModeLabel(item.mode) }}
                ({{ item.source || '定时' }})
              </span>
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
.clickable-header {
  cursor: pointer;
  user-select: none;
}

.header-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.collapse-icon {
  font-size: 10px;
  color: #94a3b8;
  transition: transform 0.18s ease;
  display: inline-block;
  flex-shrink: 0;
}

.collapse-icon.open {
  transform: rotate(90deg);
  color: #38bdf8;
}

.card-body {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding-top: 8px;
  border-top: 1px solid #334155;
}

.time-input {
  background: #0f172a;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  outline: none;
  color-scheme: dark;
}

.time-input:focus {
  border-color: #38bdf8;
}

.push-add-bar {
  display: flex;
  gap: 8px;
}

.add-task-btn {
  flex: 1;
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.16s ease;
  border: 1px dashed #475569;
  background: rgba(15, 23, 42, 0.7);
  color: #e2e8f0;
}

.add-task-btn.new-user {
  border-color: rgba(56, 189, 248, 0.45);
  color: #38bdf8;
}

.add-task-btn.new-user:hover {
  background: rgba(56, 189, 248, 0.12);
  border-style: solid;
}

.add-task-btn.batch-user {
  border-color: rgba(192, 132, 252, 0.45);
  color: #c084fc;
}

.add-task-btn.batch-user:hover {
  background: rgba(192, 132, 252, 0.12);
  border-style: solid;
}

.push-empty-box {
  padding: 16px 12px;
  text-align: center;
  font-size: 12px;
  color: #64748b;
  background: rgba(15, 23, 42, 0.45);
  border: 1px dashed #334155;
  border-radius: 8px;
}

.push-task-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.push-task-item {
  background: rgba(15, 23, 42, 0.65);
  border: 1px solid #334155;
  border-radius: 8px;
  overflow: hidden;
  transition: border-color 0.16s ease;
}

.push-task-item.type-new {
  border-left: 3px solid #38bdf8;
}

.push-task-item.type-batch {
  border-left: 3px solid #c084fc;
}

.push-task-item.is-scheduled {
  border-color: rgba(16, 185, 129, 0.45);
}

.push-task-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  cursor: pointer;
  user-select: none;
  background: rgba(30, 41, 59, 0.45);
}

.push-task-header:hover {
  background: rgba(30, 41, 59, 0.75);
}

.push-task-header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.task-seq-badge {
  font-size: 11px;
  font-weight: 700;
  color: #94a3b8;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  flex-shrink: 0;
}

.task-type-tag {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 4px;
  flex-shrink: 0;
}

.task-type-tag.new {
  background: rgba(56, 189, 248, 0.15);
  color: #38bdf8;
  border: 1px solid rgba(56, 189, 248, 0.3);
}

.task-type-tag.batch {
  background: rgba(192, 132, 252, 0.15);
  color: #c084fc;
  border: 1px solid rgba(192, 132, 252, 0.3);
}

.task-title-preview {
  font-size: 12px;
  font-weight: 500;
  color: #f1f5f9;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.push-task-header-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.task-schedule-pill {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.task-schedule-pill.on {
  background: rgba(16, 185, 129, 0.16);
  color: #34d399;
  border: 1px solid rgba(16, 185, 129, 0.35);
}

.task-schedule-pill.off {
  background: rgba(100, 116, 139, 0.18);
  color: #94a3b8;
  border: 1px solid rgba(100, 116, 139, 0.3);
}

.task-del-btn {
  background: rgba(239, 68, 68, 0.12);
  color: #f87171;
  border: 1px solid rgba(239, 68, 68, 0.28);
  border-radius: 5px;
  padding: 2px 7px;
  font-size: 11px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.task-del-btn:hover {
  background: rgba(239, 68, 68, 0.25);
  color: #fecaca;
}

.push-task-body {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 10px;
  border-top: 1px solid rgba(51, 65, 85, 0.7);
}

.task-row-split {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.type-switch-group {
  display: flex;
  background: #0f172a;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 2px;
  gap: 2px;
  flex-shrink: 0;
}

.type-switch-btn {
  background: transparent;
  color: #94a3b8;
  border: none;
  border-radius: 4px;
  padding: 4px 8px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}

.type-switch-btn.active {
  background: rgba(56, 189, 248, 0.18);
  color: #38bdf8;
}

.type-switch-btn.batch.active {
  background: rgba(192, 132, 252, 0.18);
  color: #c084fc;
}

.task-name-input {
  flex: 1;
  min-width: 110px;
  padding: 5px 8px !important;
  font-size: 12px !important;
}

.schedule-active-btn {
  background: rgba(16, 185, 129, 0.2) !important;
  color: #34d399 !important;
  border-color: rgba(16, 185, 129, 0.4) !important;
}

.vp-grid-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.vp-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.vp-field-label {
  font-size: 11px;
  color: #94a3b8;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.vp-field-input-wrap {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: #cbd5e1;
}

.vp-field .num-input,
.vp-small-text {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 7px !important;
  font-size: 12px !important;
}

.vp-checkbox-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: #cbd5e1;
  cursor: pointer;
  user-select: none;
  margin-top: 2px;
}

.vp-checkbox-row input[type='checkbox'] {
  accent-color: #38bdf8;
  cursor: pointer;
}

.vp-progress-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.vp-progress-bar {
  flex: 1;
  height: 7px;
  background: #1e293b;
  border-radius: 999px;
  overflow: hidden;
  border: 1px solid #334155;
}

.vp-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, #38bdf8, #10b981);
  transition: width 0.2s ease;
}

.vp-progress-num {
  font-size: 11px;
  font-weight: 700;
  color: #38bdf8;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  min-width: 34px;
  text-align: right;
}

.site-switch-card {
  background: linear-gradient(180deg, #162033 0%, #111827 100%);
  border: 1px solid #293852;
  border-radius: 10px;
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.site-switch-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.site-switch-title {
  font-size: 12px;
  font-weight: 700;
  color: #e2e8f0;
}

.site-switch-badge {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
}

.site-switch-badge.site-201 {
  background: rgba(56, 189, 248, 0.16);
  color: #7dd3fc;
  border: 1px solid rgba(56, 189, 248, 0.35);
}

.site-switch-badge.site-106 {
  background: rgba(168, 85, 247, 0.18);
  color: #d8b4fe;
  border: 1px solid rgba(168, 85, 247, 0.4);
}

.site-switch-btns {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
}

.site-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid #334155;
  background: #0f172a;
  color: #94a3b8;
  cursor: pointer;
  transition: all 0.15s ease;
  text-align: left;
}

.site-btn:hover:not(:disabled) {
  border-color: #60a5fa;
  color: #e2e8f0;
}

.site-btn.active {
  background: rgba(37, 99, 235, 0.22);
  border-color: #3b82f6;
  color: #f8fafc;
  box-shadow: 0 0 0 1px rgba(59, 130, 246, 0.25);
}

.site-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

.site-btn-title {
  font-size: 12px;
  font-weight: 700;
}

.site-btn-sub {
  font-size: 10px;
  opacity: 0.8;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.site-btn-script {
  margin-top: 2px;
  font-size: 10px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.site-btn-script.on {
  color: #34d399;
  font-weight: 600;
}

.site-btn-script.off {
  color: #64748b;
}

.site-switch-tip {
  font-size: 10.5px;
  line-height: 1.4;
  color: #94a3b8;
}

/* VIP 批量修改卡片 */
.status-badge.warn-badge {
  background: rgba(245, 158, 11, 0.16);
  color: #fbbf24;
  border: 1px solid rgba(245, 158, 11, 0.35);
}

.status-badge.warn-badge .dot {
  background: #fbbf24;
}

.vip-top-actions {
  display: flex;
  gap: 6px;
  align-items: center;
}

.vip-top-actions .btn {
  flex: 1;
  min-width: 0;
  padding: 6px 8px;
  font-size: 11.5px;
}

.vip-clear-btn {
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid #334155;
  background: #0f172a;
  color: #94a3b8;
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}

.vip-clear-btn:hover:not(:disabled) {
  border-color: #f87171;
  color: #fca5a5;
}

.vip-diff-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 2px;
}

.vip-diff-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: #cbd5e1;
}

.vip-diff-title {
  font-weight: 600;
}

.vip-filter-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: #94a3b8;
  cursor: pointer;
  user-select: none;
}

.vip-diff-empty {
  padding: 10px;
  border-radius: 6px;
  border: 1px dashed #334155;
  background: rgba(15, 23, 42, 0.55);
  color: #34d399;
  font-size: 11.5px;
  text-align: center;
}

.vip-diff-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 2px;
}

.vip-diff-item {
  border-radius: 7px;
  border: 1px solid #334155;
  background: #0f172a;
  padding: 7px 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.vip-diff-item.changed {
  border-color: rgba(245, 158, 11, 0.4);
}

.vip-diff-item.unmatched {
  border-color: rgba(248, 113, 113, 0.45);
}

.vip-diff-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.vip-diff-item-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.vip-lv-tag {
  font-size: 12px;
  font-weight: 700;
  color: #f8fafc;
}

.vip-id-tag {
  font-size: 10px;
  color: #64748b;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.vip-badge-chg {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.16);
  color: #fbbf24;
  border: 1px solid rgba(245, 158, 11, 0.35);
}

.vip-badge-ok {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #34d399;
}

.vip-badge-err {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(239, 68, 68, 0.16);
  color: #f87171;
}

.vip-res-tag {
  font-size: 10px;
  font-weight: 600;
}

.vip-res-tag.ok {
  color: #34d399;
}

.vip-res-tag.fail {
  color: #f87171;
}

.vip-single-btn {
  padding: 2px 7px;
  border-radius: 5px;
  border: 1px solid rgba(59, 130, 246, 0.45);
  background: rgba(37, 99, 235, 0.18);
  color: #93c5fd;
  font-size: 10.5px;
  cursor: pointer;
  flex-shrink: 0;
}

.vip-single-btn:hover {
  background: rgba(37, 99, 235, 0.32);
  color: #e0f2fe;
}

.vip-field-grid {
  display: flex;
  flex-direction: column;
  gap: 3px;
  border-top: 1px solid rgba(51, 65, 85, 0.65);
  padding-top: 5px;
}

.vip-field-row {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.vip-field-label {
  color: #94a3b8;
  min-width: 58px;
  font-family: inherit;
  flex-shrink: 0;
}

.vip-field-old {
  color: #64748b;
  text-decoration: line-through;
}

.vip-field-arrow {
  color: #475569;
}

.vip-field-new {
  color: #34d399;
  font-weight: 600;
}
</style>
