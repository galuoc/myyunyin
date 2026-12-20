<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { ElConfigProvider, ElDatePicker } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn.mjs'
import 'element-plus/es/components/date-picker/style/css'
import type {
  Tab5AnalyticsMenu,
  Tab5SyncSource,
  Tab5WarehouseState,
} from '../../types/browser'
import { formatNumberWithCommas, getUtc7DateByOffset } from '../tab3/utils/formatters'
import Tab5OverviewPanel from './components/Tab5OverviewPanel.vue'
import { MULTI_SITE } from '../../allowedSites'
import Tab5DailyTrendPanel from './components/Tab5DailyTrendPanel.vue'
import Tab5ChannelsPanel from './components/Tab5ChannelsPanel.vue'
import Tab5RewardsPanel from './components/Tab5RewardsPanel.vue'
import Tab5UsersRankPanel from './components/Tab5UsersRankPanel.vue'
import Tab5RawOrdersPanel, { type Tab5RawFilterState } from './components/Tab5RawOrdersPanel.vue'
import Tab5FourTabComparePanel from './components/Tab5FourTabComparePanel.vue'
import Tab5SqlConsolePanel from './components/Tab5SqlConsolePanel.vue'
import Tab5AiAnalystPanel from './components/Tab5AiAnalystPanel.vue'
import Tab5TelegramBotPanel from './components/Tab5TelegramBotPanel.vue'
import Tab5ReportBotPanel from './components/Tab5ReportBotPanel.vue'
import Tab5LocalAiPanel from './components/Tab5LocalAiPanel.vue'
import Tab5ShareServerDialog from './components/Tab5ShareServerDialog.vue'
import Tab5ShareLogDialog from './components/Tab5ShareLogDialog.vue'

const MENU_ITEMS: { id: Tab5AnalyticsMenu; icon: string; label: string; desc: string }[] = [
  { id: 'overview', icon: '📊', label: '数据总览 & 同步', desc: '核心 KPI、4表进度与同步日志' },
  { id: 'compare', icon: '📋', label: '运营报表统计', desc: '4-Tab 运营报表、首充养客分析与对账' },
  { id: 'daily', icon: '📈', label: '每日收支趋势', desc: '按日汇总充提、新增与彩金' },
  { id: 'channels', icon: '🔀', label: '渠道与来源分析', desc: '充值三方通道 & 注册来源转化' },
  { id: 'rewards', icon: '🎁', label: '优惠彩金结构', desc: '各优惠类型金额、领取率与占比' },
  { id: 'users', icon: '👑', label: '会员价值排行', desc: '高价值会员充提与净贡献排行' },
  { id: 'orders', icon: '🔎', label: '原始流水检索', desc: '本地 SQLite 毫秒级明细查询' },
  { id: 'sql', icon: '💻', label: 'SQL 查询控制台', desc: '自由编写只读 SQL 查本地库并导出' },
  { id: 'ai', icon: '🤖', label: 'AI 数据分析', desc: 'ChatGPT / Claude 自动查库并分析数据' },
  { id: 'local', icon: '🖥️', label: '本地 AI 模型', desc: '本机显卡运行 Qwen，启停 / 测试 / 设置' },
  { id: 'telegram', icon: '📨', label: 'Telegram AI 机器人', desc: '直接提问用本地 AI，/ai 用云端 AI' },
  { id: 'reports', icon: '📑', label: '群报表 AI 分析', desc: '机器人收各项目群报表，AI 找异常 / 提升并发群' },
]

const activeMenu = ref<Tab5AnalyticsMenu>('overview')
const startDate = ref(getUtc7DateByOffset(-30))
const endDate = ref(getUtc7DateByOffset(0))
const activeQuickRange = ref<'today' | 'yesterday' | '7d' | '30d' | '90d' | 'custom'>('30d')
// element-plus 范围选择器绑定 [开始, 结束]（YYYY-MM-DD）
const dateRange = computed({
  get: (): [string, string] => [startDate.value, endDate.value],
  set: (v: [string, string] | null) => {
    if (!v || v.length !== 2) return
    startDate.value = v[0]
    endDate.value = v[1]
  },
})
function onDateRangeChange() {
  activeQuickRange.value = 'custom'
  rawPage.value = 1
  void loadAnalytics()
}

const warehouseState = ref<Tab5WarehouseState>({
  isAutoSyncEnabled: false,
  isSyncing: false,
  statusText: '正在初始化本地 SQLite 数据库...',
  lastSyncTimeText: '尚未同步',
  nextSyncAt: 0,
  retentionDays: 0,
  windowStartDate: getUtc7DateByOffset(-90),
  windowEndDate: getUtc7DateByOffset(0),
  dbPath: '',
  dbSizeBytes: 0,
  tableCounts: { users: 0, recharges: 0, withdraws: 0, rewards: 0, patrons: 0 },
  windowCounts: { users: 0, recharges: 0, withdraws: 0, rewards: 0, patrons: 0 },
  syncStates: {
    users: { source: 'users', backfillDone: false, nextPage: 0, totalRemote: 0, syncedRows: 0, lastSyncAt: 0, lastError: '', windowStartDate: '' },
    recharges: { source: 'recharges', backfillDone: false, nextPage: 0, totalRemote: 0, syncedRows: 0, lastSyncAt: 0, lastError: '', windowStartDate: '' },
    withdraws: { source: 'withdraws', backfillDone: false, nextPage: 0, totalRemote: 0, syncedRows: 0, lastSyncAt: 0, lastError: '', windowStartDate: '' },
    rewards: { source: 'rewards', backfillDone: false, nextPage: 0, totalRemote: 0, syncedRows: 0, lastSyncAt: 0, lastError: '', windowStartDate: '' },
    patrons: { source: 'patrons', backfillDone: false, nextPage: 0, totalRemote: 0, syncedRows: 0, lastSyncAt: 0, lastError: '', windowStartDate: '' },
  },
  logs: [],
})

const isQuerying = ref(false)
const lastQueryMs = ref(0)
const analyticsData = ref<any>(null)
const hasPendingNewData = ref(false)

const checkingSource = ref<Tab5SyncSource | ''>('')
const missingCheckResult = ref<any>(null)
const retentionInput = ref(0)
const dailyOpTimeInput = ref('00:30')
const isImportingUsersExcel = ref(false)
const isImportingRewardsExcel = ref(false)

const userSortBy = ref<'recharge' | 'withdraw' | 'net' | 'reward'>('recharge')
const userKeyword = ref('')

const createDefaultRawFilters = (): Tab5RawFilterState => ({
  status: '',
  channel: '',
  registerChannel: '',
  firstDeposit: '',
  userTimeMode: 'register',
  userSort: 'register',
  taskType: '',
  claimed: '',
  testMode: 'normal',
  opType: '',
  patronType: '',
  minAmount: '',
  maxAmount: '',
})

const rawSource = ref<Tab5SyncSource>('recharges')
const rawKeyword = ref('')
const rawFilters = ref<Tab5RawFilterState>(createDefaultRawFilters())
const rawPage = ref(1)
const rawPageSize = 50

function handleResetRawFilters() {
  rawKeyword.value = ''
  rawFilters.value = createDefaultRawFilters()
  rawPage.value = 1
  void loadAnalytics()
}

const currentMenuMeta = computed(
  () => MENU_ITEMS.find((m) => m.id === activeMenu.value) || MENU_ITEMS[0]
)

const totalStoredRows = computed(() => {
  const c = warehouseState.value.tableCounts
  return (c.users || 0) + (c.recharges || 0) + (c.withdraws || 0) + (c.rewards || 0) + (c.patrons || 0)
})

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function applyQuickRange(range: 'today' | 'yesterday' | '7d' | '30d' | '90d') {
  activeQuickRange.value = range
  endDate.value = getUtc7DateByOffset(range === 'yesterday' ? -1 : 0)
  if (range === 'today') startDate.value = getUtc7DateByOffset(0)
  else if (range === 'yesterday') startDate.value = getUtc7DateByOffset(-1)
  else if (range === '7d') startDate.value = getUtc7DateByOffset(-6)
  else if (range === '30d') startDate.value = getUtc7DateByOffset(-29)
  else startDate.value = getUtc7DateByOffset(-89)
  rawPage.value = 1
  void loadAnalytics()
}

/** 「按注册来源查会员」表自己查 */
const querySourceMembers = (input: { menu: 'sourceMembers'; startDate: string; endDate: string; filters: Record<string, any> }) =>
  window.browserAPI.tab5.queryAnalytics(input)
/** 优惠彩金结构「时段对比」自己查两段时间 */
const queryRewards = (input: { menu: 'rewards'; startDate: string; endDate: string }) =>
  window.browserAPI.tab5.queryAnalytics(input)

async function loadAnalytics() {
  if (!window.browserAPI?.tab5) return
  isQuerying.value = true
  try {
    const res = await window.browserAPI.tab5.queryAnalytics({
      menu: activeMenu.value,
      startDate: startDate.value,
      endDate: endDate.value,
      sortBy: userSortBy.value,
      keyword: activeMenu.value === 'users' ? userKeyword.value : rawKeyword.value,
      source: rawSource.value,
      page: rawPage.value,
      pageSize: rawPageSize,
      filters: activeMenu.value === 'orders' ? { ...rawFilters.value } : undefined,
    })
    if (res?.ok) {
      analyticsData.value = res.data
      lastQueryMs.value = res.queryMs
      hasPendingNewData.value = false
    }
  } finally {
    isQuerying.value = false
  }
}

async function handleToggleAutoSync() {
  const updated = await window.browserAPI.tab5.setAutoSync(!warehouseState.value.isAutoSyncEnabled)
  if (updated) warehouseState.value = updated
}

async function handleSyncNow() {
  const updated = await window.browserAPI.tab5.syncNow()
  if (updated) warehouseState.value = updated
  await loadAnalytics()
}

async function handleResetBackfill() {
  const updated = await window.browserAPI.tab5.resetBackfill()
  if (updated) warehouseState.value = updated
}

async function handleSaveRetentionDays() {
  const days = Math.max(0, Math.floor(Number(retentionInput.value) || 0))
  retentionInput.value = days
  const updated = await window.browserAPI.tab5.setRetentionDays(days)
  if (updated) warehouseState.value = updated
}

async function handleSaveDailyOpSyncTime() {
  const t = String(dailyOpTimeInput.value || '').trim()
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(t)) return
  const updated = await window.browserAPI.tab5.setDailyOpSyncTime(t)
  if (updated) warehouseState.value = updated
}

async function handleSyncDailyOpNow() {
  const res = await window.browserAPI.tab5.syncDailyOpNow()
  if (res?.state) warehouseState.value = res.state
  if (res?.ok) await loadAnalytics()
}

async function handleSyncUserBetsNow() {
  const updated = await window.browserAPI.tab5.syncUserBetsNow()
  if (updated) warehouseState.value = updated
}

async function handleImportUsersExcel() {
  if (isImportingUsersExcel.value) return
  isImportingUsersExcel.value = true
  try {
    const res = await window.browserAPI.tab5.importUsersExcel()
    if (res && !res.canceled) {
      const latest = await window.browserAPI.tab5.getState()
      if (latest) warehouseState.value = latest
      await loadAnalytics()
    }
  } finally {
    isImportingUsersExcel.value = false
  }
}

async function handleImportRewardsExcel() {
  if (isImportingRewardsExcel.value) return
  isImportingRewardsExcel.value = true
  try {
    const res = await window.browserAPI.tab5.importRewardsExcel()
    if (res && !res.canceled) {
      const latest = await window.browserAPI.tab5.getState()
      if (latest) warehouseState.value = latest
      await loadAnalytics()
    }
  } finally {
    isImportingRewardsExcel.value = false
  }
}

async function handleCheckMissing(payload: {
  source: Tab5SyncSource
  startDate: string
  endDate: string
}) {
  if (checkingSource.value) return
  checkingSource.value = payload.source
  missingCheckResult.value = null
  try {
    const res = await window.browserAPI.tab5.checkMissing(
      payload.source,
      true,
      payload.startDate,
      payload.endDate
    )
    missingCheckResult.value = res
    const latest = await window.browserAPI.tab5.getState()
    if (latest) warehouseState.value = latest
    await loadAnalytics()
  } finally {
    checkingSource.value = ''
  }
}

async function handleResyncSource(payload: {
  source: Tab5SyncSource
  startDate?: string
  endDate?: string
  resumePending?: boolean
  mode?: 'unclaimed' | 'sonTypes' | 'sonTypesMissing'
  sonGroups?: ('activity' | 'daily')[]
}) {
  const updated = await window.browserAPI.tab5.resyncSource(
    payload.source,
    true,
    payload.startDate,
    payload.endDate,
    payload.resumePending === true,
    payload.mode,
    payload.sonGroups
  )
  if (updated) warehouseState.value = updated
  await loadAnalytics()
}

async function handleStopSync() {
  const updated = await window.browserAPI.tab5.stopSync()
  if (updated) warehouseState.value = updated
}

async function handleClearTable(source: Tab5SyncSource) {
  const updated = await window.browserAPI.tab5.clearTable(source)
  if (updated) warehouseState.value = updated
  await loadAnalytics()
}

async function handleResyncChannelStats(payload: { startDate: string; endDate: string }) {
  const updated = await window.browserAPI.tab5.resyncChannelStats(payload.startDate, payload.endDate)
  if (updated) warehouseState.value = updated
}

async function handleRefreshVipLevels() {
  const res = await window.browserAPI.tab5.refreshVipLevels()
  if (!res) return
  window.alert(res.ok ? `已按优惠明细的 VIP 升级奖励更新会员等级：调高了 ${res.changed} 个会员` : `更新失败：${res.error}`)
}

async function handleClearChannelStats() {
  const updated = await window.browserAPI.tab5.clearChannelStats()
  if (updated) warehouseState.value = updated
}

function handleSwitchMenu(menu: Tab5AnalyticsMenu) {
  activeMenu.value = menu
  analyticsData.value = null
  rawPage.value = 1
  void loadAnalytics()
}

function handleRawPageChange(delta: number) {
  const total = Number(analyticsData.value?.total ?? 0)
  const maxPage = Math.max(1, Math.ceil(total / rawPageSize))
  const next = Math.min(maxPage, Math.max(1, rawPage.value + delta))
  if (next !== rawPage.value) {
    rawPage.value = next
    void loadAnalytics()
  }
}

watch([userSortBy, rawSource], () => {
  rawFilters.value = createDefaultRawFilters()
  rawPage.value = 1
  void loadAnalytics()
})

let offState: (() => void) | null = null
let prevLastSync = ''
let prevSiteId = ''

const isSwitchingSite = ref(false)
const showShareDialog = ref(false)
// 别的电脑的访问记录：按钮上显示进行中的请求数（主要是对方在问 AI）
const showShareLog = ref(false)
const shareRunningIds = ref(new Set<string>())
let offShareLog: (() => void) | null = null
function trackShareLog(e: { entry?: { id: string; status: string }; cleared?: boolean }) {
  const next = new Set(e.cleared ? [] : shareRunningIds.value)
  if (e.entry) {
    if (e.entry.status === 'running') next.add(e.entry.id)
    else next.delete(e.entry.id)
  }
  shareRunningIds.value = next
}
const isSyncFloatExpanded = ref(false)
const activeSiteId = computed<'201' | '106'>(() =>
  warehouseState.value.siteId === '106' ? '106' : '201'
)

async function handleSwitchSite(siteId: '201' | '106') {
  if (isSwitchingSite.value || activeSiteId.value === siteId) return
  isSwitchingSite.value = true
  try {
    await window.browserAPI.switchSite(siteId)
  } finally {
    isSwitchingSite.value = false
  }
}

onMounted(async () => {
  if (window.browserAPI?.tab5) {
    const init = await window.browserAPI.tab5.getState()
    if (init) {
      warehouseState.value = init
      retentionInput.value = init.retentionDays ?? 0
      dailyOpTimeInput.value = init.dailyOpSyncTime || '00:30'
      prevLastSync = init.lastSyncTimeText
      prevSiteId = init.siteId || '201'
    }
    offState = window.browserAPI.tab5.onStateUpdated((next) => {
      const nextSiteId = next.siteId || '201'
      warehouseState.value = next
      if (prevSiteId && nextSiteId !== prevSiteId) {
        prevSiteId = nextSiteId
        prevLastSync = next.lastSyncTimeText
        retentionInput.value = next.retentionDays ?? 0
        dailyOpTimeInput.value = next.dailyOpSyncTime || '00:30'
        hasPendingNewData.value = false
        analyticsData.value = null
        void loadAnalytics()
        return
      }
      prevSiteId = nextSiteId
      if (next.lastSyncTimeText && next.lastSyncTimeText !== prevLastSync && !next.isSyncing) {
        prevLastSync = next.lastSyncTimeText
        // 后台同步完成后不自动刷新页面数据，避免打断当前浏览；仅标记提示由用户手动刷新
        hasPendingNewData.value = true
      }
    })
    await loadAnalytics()
  }
})

onMounted(async () => {
  if (!window.browserAPI?.tab5?.onShareLog) return
  offShareLog = window.browserAPI.tab5.onShareLog(trackShareLog)
  for (const e of (await window.browserAPI.tab5.shareGetLog()) || []) if (e.status === 'running') trackShareLog({ entry: e })
})

onUnmounted(() => {
  if (offState) offState()
  offShareLog?.()
})
</script>

<template>
  <div class="tab5-shell">
    <!-- 左侧控制与菜单栏 -->
    <aside class="tab5-sidebar">
      <div class="sidebar-brand">
        <div class="brand-title">🗄️ 数据仓库 & 分析</div>
        <div v-if="MULTI_SITE" class="site-switcher-row">
          <button
            class="site-pill"
            :class="{ active: activeSiteId === '201' }"
            :disabled="isSwitchingSite"
            @click="handleSwitchSite('201')"
          >
            201 (106001)
          </button>
          <button
            class="site-pill"
            :class="{ active: activeSiteId === '106' }"
            :disabled="isSwitchingSite"
            @click="handleSwitchSite('106')"
          >
            106 (106124)
          </button>
        </div>
        <div v-if="MULTI_SITE && warehouseState.otherSiteSummary" class="other-site-status">
          <span
            class="other-dot"
            :class="
              warehouseState.otherSiteSummary.isSyncing
                ? 'syncing'
                : warehouseState.otherSiteSummary.isAutoSyncEnabled
                  ? 'on'
                  : 'off'
            "
          ></span>
          <span>
            后台 {{ warehouseState.otherSiteSummary.siteId }}：
            {{
              warehouseState.otherSiteSummary.isSyncing
                ? '同步中'
                : warehouseState.otherSiteSummary.isAutoSyncEnabled
                  ? '自动同步中'
                  : '未开启定时'
            }}
            · {{ formatNumberWithCommas(warehouseState.otherSiteSummary.totalRows) }} 条
          </span>
        </div>
        <div class="brand-sub">
          {{
            warehouseState.retentionDays === 0
              ? '全部数据永久保存（不自动删除）'
              : `会员永久 · 充提/优惠保留 ${warehouseState.retentionDays} 天`
          }}
        </div>
      </div>

      <nav class="menu-list">
        <div class="menu-section-label">数据分析菜单</div>
        <button
          v-for="item in MENU_ITEMS"
          :key="item.id"
          class="menu-item"
          :class="{ active: activeMenu === item.id }"
          @click="handleSwitchMenu(item.id)"
        >
          <span class="menu-icon">{{ item.icon }}</span>
          <div class="menu-text">
            <div class="menu-title">{{ item.label }}</div>
            <div class="menu-desc">{{ item.desc }}</div>
          </div>
        </button>
      </nav>

      <div class="db-footer-card">
        <div class="db-footer-row">
          <span>本地库体积</span>
          <b class="mono">{{ formatBytes(warehouseState.dbSizeBytes) }}</b>
        </div>
        <div class="db-footer-row">
          <span>累计缓存条数</span>
          <b class="mono highlight-blue">{{ formatNumberWithCommas(totalStoredRows) }}</b>
        </div>
        <div class="db-footer-grid">
          <span>会员 {{ formatNumberWithCommas(warehouseState.tableCounts.users) }}</span>
          <span>充值 {{ formatNumberWithCommas(warehouseState.tableCounts.recharges) }}</span>
          <span>提现 {{ formatNumberWithCommas(warehouseState.tableCounts.withdraws) }}</span>
          <span>优惠 {{ formatNumberWithCommas(warehouseState.tableCounts.rewards) }}</span>
          <span>养客 {{ formatNumberWithCommas(warehouseState.tableCounts.patrons || 0) }}</span>
        </div>
        <div class="db-footer-time">上次同步：{{ warehouseState.lastSyncTimeText }}</div>
        <button class="btn-mini share-entry-btn" title="让别的电脑用窗口 6 只读查看本机数据" @click="showShareDialog = true">
          🌐 数据共享
        </button>
        <button class="btn-mini share-entry-btn" title="别的电脑通过数据共享查了什么、问了 AI 什么" @click="showShareLog = true">
          👀 访问记录<template v-if="shareRunningIds.size">（⏳ {{ shareRunningIds.size }}）</template>
        </button>
      </div>
    </aside>

    <Tab5ShareServerDialog v-if="showShareDialog" @close="showShareDialog = false" />
    <Tab5ShareLogDialog v-if="showShareLog" @close="showShareLog = false" />

    <!-- 右侧内容区 -->
    <section class="tab5-main">
      <header class="main-topbar">
        <div class="topbar-left">
          <h2 class="view-title">{{ currentMenuMeta.icon }} {{ currentMenuMeta.label }}</h2>
          <span
            class="site-top-badge mono"
            :class="activeSiteId === '106' ? 'site-106' : 'site-201'"
            :title="warehouseState.dbPath || ''"
          >
            {{ activeSiteId === '106' ? '106库 · 106124' : '201库 · 106001' }}
          </span>
          <span class="query-badge mono" title="SQLite 本地查询耗时">SQL {{ lastQueryMs }}ms</span>
        </div>

        <div class="topbar-filters">
          <div class="quick-range-group">
            <button
              class="range-btn"
              :class="{ active: activeQuickRange === 'today' }"
              @click="applyQuickRange('today')"
            >
              今天
            </button>
            <button
              class="range-btn"
              :class="{ active: activeQuickRange === 'yesterday' }"
              @click="applyQuickRange('yesterday')"
            >
              昨天
            </button>
            <button
              class="range-btn"
              :class="{ active: activeQuickRange === '7d' }"
              @click="applyQuickRange('7d')"
            >
              近7天
            </button>
            <button
              class="range-btn"
              :class="{ active: activeQuickRange === '30d' }"
              @click="applyQuickRange('30d')"
            >
              近30天
            </button>
            <button
              class="range-btn"
              :class="{ active: activeQuickRange === '90d' }"
              @click="applyQuickRange('90d')"
            >
              近3个月
            </button>
          </div>
          <el-config-provider :locale="zhCn">
            <el-date-picker
              v-model="dateRange"
              type="daterange"
              value-format="YYYY-MM-DD"
              format="YYYY-MM-DD"
              range-separator="~"
              start-placeholder="开始日期"
              end-placeholder="结束日期"
              :clearable="false"
              :editable="false"
              size="small"
              class="tab5-date-range"
              @change="onDateRangeChange"
            />
          </el-config-provider>
          <button
            class="btn-refresh"
            :class="{ 'has-new': hasPendingNewData }"
            :disabled="isQuerying"
            :title="hasPendingNewData ? '后台已有新同步数据，点击刷新当前页面' : '刷新当前分析数据'"
            @click="loadAnalytics"
          >
            {{ isQuerying ? '查询中...' : hasPendingNewData ? '● 有新数据 · 刷新' : '刷新分析' }}
          </button>
        </div>
      </header>

      <div class="sync-status-bar" :class="{ syncing: warehouseState.isSyncing }">
        <span class="status-tag">
          {{
            warehouseState.isSyncing
              ? '⏳ 正在拉取'
              : warehouseState.isAutoSyncEnabled
                ? '🟢 定时运行中'
                : '⚪ 未启动'
          }}
        </span>
        <span class="status-msg">{{ warehouseState.statusText }}</span>
        <span class="window-hint mono">
          窗口: {{ warehouseState.windowStartDate }} ~ {{ warehouseState.windowEndDate }}
        </span>
      </div>

      <div class="main-body">
        <Tab5OverviewPanel
          v-if="activeMenu === 'overview'"
          :analytics-data="analyticsData"
          :warehouse-state="warehouseState"
          :checking-source="checkingSource"
          :missing-check-result="missingCheckResult"
          @check-missing="handleCheckMissing"
          @resync-source="handleResyncSource"
          @stop-sync="handleStopSync"
          @clear-table="handleClearTable"
          @resync-channel-stats="handleResyncChannelStats"
          @clear-channel-stats="handleClearChannelStats"
          @refresh-vip-levels="handleRefreshVipLevels"
          @close-missing="missingCheckResult = null"
        />

        <Tab5FourTabComparePanel
          v-else-if="activeMenu === 'compare'"
          :local-data="analyticsData"
          @adjusted="loadAnalytics"
          :start-date="startDate"
          :end-date="endDate"
        />

        <Tab5DailyTrendPanel
          v-else-if="activeMenu === 'daily'"
          :rows="analyticsData || []"
          :start-date="startDate"
          :end-date="endDate"
        />

        <Tab5ChannelsPanel
          v-else-if="activeMenu === 'channels'"
          :data="analyticsData"
          :start-date="startDate"
          :end-date="endDate"
          :query="querySourceMembers"
        />

        <Tab5RewardsPanel
          v-else-if="activeMenu === 'rewards'"
          :data="analyticsData"
          :start-date="startDate"
          :end-date="endDate"
          :query="queryRewards"
        />

        <Tab5UsersRankPanel
          v-else-if="activeMenu === 'users'"
          :rows="analyticsData || []"
          :keyword="userKeyword"
          :sort-by="userSortBy"
          @update:keyword="userKeyword = $event"
          @update:sort-by="userSortBy = $event"
          @search="loadAnalytics"
        />

        <Tab5RawOrdersPanel
          v-else-if="activeMenu === 'orders'"
          :source="rawSource"
          :keyword="rawKeyword"
          :filters="rawFilters"
          :page="rawPage"
          :page-size="rawPageSize"
          :data="analyticsData"
          @update:source="rawSource = $event"
          @update:keyword="rawKeyword = $event"
          @update:filters="rawFilters = $event"
          @search="rawPage = 1; loadAnalytics()"
          @reset-filters="handleResetRawFilters"
          @page-change="handleRawPageChange"
        />

        <Tab5SqlConsolePanel
          v-else-if="activeMenu === 'sql'"
          :schema="analyticsData?.schema || []"
          :start-date="startDate"
          :end-date="endDate"
        />

        <!-- 201 / 106 的 AI 配置、对话和机器人各自独立，切换站点时按站点重新挂载 -->
        <Tab5AiAnalystPanel
          v-else-if="activeMenu === 'ai'"
          :key="`ai-${activeSiteId}`"
          :site-id="activeSiteId"
          :start-date="startDate"
          :end-date="endDate"
        />

        <Tab5LocalAiPanel v-else-if="activeMenu === 'local'" />

        <Tab5TelegramBotPanel
          v-else-if="activeMenu === 'telegram'"
          :key="`tg-${activeSiteId}`"
          :site-id="activeSiteId"
        />

        <Tab5ReportBotPanel v-else-if="activeMenu === 'reports'" />
      </div>
    </section>

    <!-- 右上角悬浮定时拉取控制面板（可缩小为状态小点） -->
    <div class="sync-float-anchor">
      <button
        v-if="!isSyncFloatExpanded"
        class="sync-float-dot-btn"
        :class="
          warehouseState.isSyncing
            ? 'syncing'
            : warehouseState.isAutoSyncEnabled
              ? 'running'
              : 'stopped'
        "
        :title="
          warehouseState.isSyncing
            ? `正在同步中 (${activeSiteId}) · 点击展开定时拉取面板`
            : warehouseState.isAutoSyncEnabled
              ? `定时拉取运行中 (${activeSiteId}) · 点击展开定时拉取面板`
              : `定时拉取已停止 (${activeSiteId}) · 点击展开定时拉取面板`
        "
        @click="isSyncFloatExpanded = true"
      >
        <span class="float-dot-core"></span>
      </button>

      <div v-else class="control-box sync-float-panel">
        <div class="sync-float-header">
          <span class="sync-float-title">⏱ 定时拉取控制 ({{ activeSiteId }})</span>
          <button
            class="sync-float-min-btn"
            title="缩小为小点"
            @click="isSyncFloatExpanded = false"
          >
            −
          </button>
        </div>

        <button
          class="btn-power"
          :class="warehouseState.isAutoSyncEnabled ? 'running' : 'stopped'"
          @click="handleToggleAutoSync"
        >
          <span class="power-dot" :class="{ pulse: warehouseState.isAutoSyncEnabled }"></span>
          {{ warehouseState.isAutoSyncEnabled ? '停止定时拉取' : '启动定时拉取 (1分钟)' }}
        </button>

        <div class="control-sub-row">
          <button
            class="btn-mini"
            :disabled="warehouseState.isSyncing"
            title="立即执行一轮同步"
            @click="handleSyncNow"
          >
            {{ warehouseState.isSyncing ? '同步中...' : '↻ 立即拉取' }}
          </button>
          <button
            class="btn-mini warn"
            :disabled="warehouseState.isSyncing"
            title="重置回溯进度"
            @click="handleResetBackfill"
          >
            ⟲ 重置回溯
          </button>
        </div>

        <button
          class="btn-mini import-btn"
          :disabled="isImportingUsersExcel"
          title="支持一次多选多个会员报表 .xlsx 文件，导入后自动补全首充时间并完成历史回溯"
          @click="handleImportUsersExcel"
        >
          {{ isImportingUsersExcel ? '⏳ 正在导入会员报表...' : '📥 导入会员 Excel (.xlsx)' }}
        </button>
        <button
          class="btn-mini import-btn"
          :disabled="isImportingRewardsExcel"
          title="后台「优惠明细」导出的 .xlsx，可多选；本地没有的补进来、领取状态有变化的刷新，本地已领取的不会被表格里的未领取覆盖"
          @click="handleImportRewardsExcel"
        >
          {{ isImportingRewardsExcel ? '⏳ 正在导入优惠明细...' : '📥 导入优惠明细 Excel (.xlsx)' }}
        </button>

        <div
          class="retention-row"
          title="0 表示永久保存不删除；大于 0 则自动清理超过指定天数的充提/优惠数据（会员始终永久保存）"
        >
          <span class="retention-label">保留天数</span>
          <input
            v-model.number="retentionInput"
            type="number"
            min="0"
            max="3650"
            class="retention-input mono"
            @keyup.enter="handleSaveRetentionDays"
          />
          <button class="btn-mini" @click="handleSaveRetentionDays">保存</button>
        </div>
        <div class="retention-hint">
          {{
            warehouseState.retentionDays === 0
              ? '当前：0 (永久保存)'
              : `当前：保留近 ${warehouseState.retentionDays} 天`
          }}
        </div>

        <div
          class="retention-row"
          title="每天在指定时间 (UTC+7) 自动拉取一次后台日运营报表与留存报表（活跃/有效投注/盈亏/留存）存入本地"
        >
          <span class="retention-label">日运营定时</span>
          <input
            v-model="dailyOpTimeInput"
            type="time"
            class="retention-input mono"
            @keyup.enter="handleSaveDailyOpSyncTime"
          />
          <button class="btn-mini" @click="handleSaveDailyOpSyncTime">保存</button>
        </div>
        <button
          class="btn-mini"
          style="width: 100%"
          :disabled="warehouseState.isSyncingDailyOp"
          title="立即拉取日运营报表与留存报表存入本地 SQLite（首次自动回溯近 90 天）"
          @click="handleSyncDailyOpNow"
        >
          {{
            warehouseState.isSyncingDailyOp
              ? '⏳ 正在同步日运营报表...'
              : `↻ 立即同步日运营 (${warehouseState.dailyOpCount || 0}天)`
          }}
        </button>
        <div class="retention-hint">
          每日 {{ warehouseState.dailyOpSyncTime || '00:30' }} · {{ warehouseState.dailyOpLastSyncText || '尚未同步' }}
        </div>
        <button
          class="btn-mini"
          style="width: 100%; margin-top: 6px"
          :disabled="Boolean(warehouseState.userBetSyncText)"
          title="按天拉后台会员综合报表，存每个会员当天的打码量 / 有效投注（窗口 6 活动预测用）：近 62 天没拉过的天 + 最近 3 天重拉；同步日运营报表时也会自动拉"
          @click="handleSyncUserBetsNow"
        >
          {{ warehouseState.userBetSyncText ? `⏳ ${warehouseState.userBetSyncText}` : `↻ 立即同步会员当日投注 (${warehouseState.userBetDays || 0}天)` }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped src="./styles/tab5Layout.css"></style>
