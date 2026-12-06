<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import type {
  Tab1SiteId,
  Tab5SyncSource,
  Tab5WarehouseState,
  Tab6DbSyncProgress,
  Tab6ReportHistories,
} from '../../types/browser'
import { formatNumberWithCommas, getUtc7DateByOffset } from '../tab3/utils/formatters'
import Tab5OverviewPanel from '../tab5/components/Tab5OverviewPanel.vue'
import Tab5RewardsPanel from '../tab5/components/Tab5RewardsPanel.vue'
import Tab5RawOrdersPanel, { type Tab5RawFilterState } from '../tab5/components/Tab5RawOrdersPanel.vue'
import Tab5FourTabComparePanel from '../tab5/components/Tab5FourTabComparePanel.vue'
import Tab5ChannelsPanel from '../tab5/components/Tab5ChannelsPanel.vue'
import Tab6RecallPanel from './Tab6RecallPanel.vue'
import { isSiteAllowed } from '../../allowedSites'
import Tab6RecallClaimsPanel from './Tab6RecallClaimsPanel.vue'
import Tab6OpsAnalysisPanel, { type OpsSubTab } from './Tab6OpsAnalysisPanel.vue'
import Tab6HomeBoard, { type HomeShortcut } from './Tab6HomeBoard.vue'

/**
 * 窗口 6：远程数据（只读）。连另一台电脑 Tab5 开启的「数据共享服务」，复用 Tab5 的 5 个页面查看对方的数据库；
 * 平时本机不存业务数据。隐藏功能（Shift+Alt+K）可把对方的库整库同步到本机 Tab5
 */

type Tab6Menu = 'overview' | 'orders' | 'compare' | 'ops' | 'channels' | 'rewards' | 'recallClaims' | 'recall'

const MENU_ITEMS: { id: Tab6Menu; icon: string; label: string; desc: string }[] = [
  { id: 'overview', icon: '📊', label: '原始数据纵览', desc: '核心 KPI 与充提、优惠概况' },
  { id: 'orders', icon: '🔎', label: '数据检索', desc: '会员、充提、优惠、养客明细查询' },
  { id: 'compare', icon: '📋', label: '运营报表统计', desc: '4-Tab 运营报表、首充养客分析' },
  { id: 'ops', icon: '🕵️', label: '运营数据分析', desc: '疑似刷子、充值分层与留存' },
  { id: 'channels', icon: '🔀', label: '渠道与来源分析', desc: '充值三方通道 & 注册来源转化' },
  { id: 'rewards', icon: '🎁', label: '优惠彩金结构', desc: '各优惠类型金额、领取率与占比' },
  { id: 'recallClaims', icon: '📬', label: '赠送领取', desc: '活动赠送配送后的领取、超级加倍和回充情况' },
  { id: 'recall', icon: '🔥', label: '活动赠送', desc: '超级加倍：筛选会员（召回 / 某几天有充值）、分档算赠送、配送' },
]

// ===== 连接设置 =====
const serverUrlInput = ref('')
const passwordInput = ref('')
const hasSavedPassword = ref(false)
const isConnecting = ref(false)
const connectError = ref('')
const remoteSites = ref<Tab5WarehouseState[]>([])
/** 对方电脑可能两个站点都有，这个包只显示能看的站点 */
const allowedRemoteSites = computed(() => remoteSites.value.filter((s) => isSiteAllowed(s.siteId)))
const activeSiteId = ref<Tab1SiteId>('201')
const showConnectForm = ref(true)
/** 已断开远程，改看本机 Tab5 的数据 */
const useLocal = ref(false)

/** 有数据可看（远程已连上，或断开后本机数据已加载） */
const isConnected = computed(() => remoteSites.value.length > 0)
const dataSideLabel = computed(() => (useLocal.value ? '本机' : '对方'))
const siteState = computed(() => remoteSites.value.find((s) => s.siteId === activeSiteId.value) || null)

// ===== 运营报表换算 USD：汇率从 ExchangeRate-API 取（勾选状态存在本机） =====
const USD_CURRENCY: Record<Tab1SiteId, { name: string; code: 'IDR' | 'VND' }> = {
  '201': { name: '印尼盾', code: 'IDR' },
  '106': { name: '越南盾', code: 'VND' },
}
const USD_KEY = 'tab6CompareUsd'
const usdEnabled = ref(
  (() => {
    try {
      return !!JSON.parse(localStorage.getItem(USD_KEY) || 'null')?.enabled
    } catch {
      return false
    }
  })()
)
const usdRates = ref<{ IDR: number; VND: number } | null>(null)
const usdUpdatedAt = ref(0)
const usdStale = ref(false)
const usdLoading = ref(false)
const usdError = ref('')
async function loadUsdRates(force = false) {
  usdLoading.value = true
  usdError.value = ''
  try {
    const res = await window.browserAPI.tab6.getUsdRates(force)
    if (!res.ok) throw new Error(res.error)
    usdRates.value = res.rates
    usdUpdatedAt.value = res.updatedAt
    usdStale.value = !!res.stale
  } catch (err: any) {
    usdError.value = err?.message || String(err)
  } finally {
    usdLoading.value = false
  }
}
watch(
  usdEnabled,
  (on) => {
    try {
      localStorage.setItem(USD_KEY, JSON.stringify({ enabled: on }))
    } catch {}
    if (on && !usdRates.value) void loadUsdRates()
  },
  { immediate: true }
)
/** 当前站点 1 USD = 多少本币 */
const siteUsdRate = computed(() => {
  const n = usdRates.value?.[USD_CURRENCY[activeSiteId.value].code] ?? 0
  return n > 0 ? n : null
})
/** 传给报表的汇率：没勾选或还没拿到汇率 = null（按本币） */
const compareUsdRate = computed(() => (usdEnabled.value ? siteUsdRate.value : null))
/** 原始数据纵览：金额字段（xxxAmount、充提差、手续费）按汇率换算，人数 / 笔数 / 比例不动 */
const OVERVIEW_MONEY_KEYS = new Set(['netDiff', 'withdrawFee'])
function overviewToUsd(v: any, rate: number, key = ''): any {
  if (Array.isArray(v)) return v.map((x) => overviewToUsd(x, rate))
  if (v && typeof v === 'object') {
    const out: any = {}
    for (const [k, x] of Object.entries(v)) out[k] = overviewToUsd(x, rate, k)
    return out
  }
  if (typeof v === 'number' && (/Amount$/.test(key) || OVERVIEW_MONEY_KEYS.has(key))) return Number((v / rate).toFixed(2))
  return v
}
const overviewData = computed(() =>
  activeMenu.value === 'overview' && compareUsdRate.value && analyticsData.value
    ? overviewToUsd(analyticsData.value, compareUsdRate.value)
    : analyticsData.value
)

/** 导出 Excel 用的汇率说明 */
const usdNoteText = computed(() =>
  siteUsdRate.value
    ? `1 USD = ${formatNumberWithCommas(Number(siteUsdRate.value.toFixed(2)))} ${USD_CURRENCY[activeSiteId.value].name}（ExchangeRate-API${usdUpdatedText.value ? `，汇率更新于 ${usdUpdatedText.value}` : ''}）`
    : ''
)
const usdUpdatedText = computed(() => {
  if (!usdUpdatedAt.value) return ''
  const d = new Date(usdUpdatedAt.value)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
})

// ===== 查询 =====
const activeMenu = ref<Tab6Menu>('overview')
/** 运营数据分析的子菜单，决定查哪个数据 */
const opsSubTab = ref<OpsSubTab>('abuse')
function handleOpsSubTab(tab: OpsSubTab) {
  opsSubTab.value = tab
  analyticsData.value = null
  void loadAnalytics()
}
const startDate = ref(getUtc7DateByOffset(-29))
const endDate = ref(getUtc7DateByOffset(0))
const activeQuickRange = ref<'today' | '7d' | '30d' | '90d' | 'custom'>('30d')
const isQuerying = ref(false)
const queryError = ref('')
const lastQueryMs = ref(0)
const analyticsData = ref<any>(null)
const remoteTab3 = ref<Tab6ReportHistories | null>(null)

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

const currentMenuMeta = computed(() => MENU_ITEMS.find((m) => m.id === activeMenu.value) || MENU_ITEMS[0])

const totalStoredRows = computed(() => {
  const c = siteState.value?.tableCounts
  if (!c) return 0
  return (c.users || 0) + (c.recharges || 0) + (c.withdraws || 0) + (c.rewards || 0) + (c.patrons || 0)
})

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function refreshInfo(): Promise<boolean> {
  const res = await window.browserAPI.tab6.getInfo()
  if (!res.ok) {
    connectError.value = res.error
    remoteSites.value = []
    return false
  }
  connectError.value = ''
  remoteSites.value = res.sites
  return true
}

async function handleConnect() {
  if (isConnecting.value) return
  isConnecting.value = true
  const wasLocal = useLocal.value
  try {
    const cfg = await window.browserAPI.tab6.saveConfig({
      serverUrl: serverUrlInput.value,
      password: passwordInput.value,
      useLocal: false,
    })
    serverUrlInput.value = cfg.serverUrl
    hasSavedPassword.value = cfg.hasPassword
    passwordInput.value = ''
    useLocal.value = false
    resetViewData()
    if (await refreshInfo()) {
      showConnectForm.value = false
      await loadAnalytics()
    } else if (wasLocal) {
      // 连不上远程就继续用本机数据，保留连接错误提示
      const error = connectError.value
      await switchToLocal()
      connectError.value = error
      showConnectForm.value = true
    }
  } finally {
    isConnecting.value = false
  }
}

function resetViewData() {
  analyticsData.value = null
  remoteTab3.value = null
  queryError.value = ''
  rawPage.value = 1
}

async function switchToLocal() {
  await window.browserAPI.tab6.saveConfig({ useLocal: true })
  useLocal.value = true
  showConnectForm.value = false
  confirmDbSync.value = false
  resetViewData()
  if (await refreshInfo()) await loadAnalytics()
}

/** 断开远程：之后自动改看本机 Tab5 的数据 */
async function handleDisconnect() {
  if (isConnecting.value || dbSyncing.value) return
  isConnecting.value = true
  try {
    await switchToLocal()
  } finally {
    isConnecting.value = false
  }
}

async function handleSwitchSite(siteId: Tab1SiteId) {
  if (activeSiteId.value === siteId) return
  activeSiteId.value = siteId
  await window.browserAPI.tab6.saveConfig({ siteId })
  analyticsData.value = null
  remoteTab3.value = null
  rawPage.value = 1
  await loadAnalytics()
}

function handleSwitchMenu(menu: Tab6Menu) {
  activeMenu.value = menu
  analyticsData.value = null
  rawPage.value = 1
  void loadAnalytics()
}

// ===== 首页快捷入口 / 菜单快捷键（Alt + 数字，按左边菜单顺序） =====
const menuKey = (i: number) => `Alt+${i + 1}`
const HOME_SHORTCUTS: HomeShortcut[] = [
  { menu: 'ops', sub: 'abuse', icon: '🕵️', label: '疑似刷子', desc: '按规则打分，找蹭优惠就提的会员' },
  { menu: 'ops', sub: 'rechargeTier', icon: '💰', label: '充值分层与留存', desc: '每日分层人数、活跃会员、D+1~D+7 留存' },
  { menu: 'compare', icon: '📋', label: '运营报表统计', desc: '4-Tab 运营报表、首充养客' },
  { menu: 'recall', icon: '🔥', label: '活动赠送', desc: '召回 / 按充值日期，分档算赠送并配送' },
  { menu: 'recallClaims', icon: '📬', label: '赠送领取', desc: '领取率、回充、赠送效果报表' },
  { menu: 'orders', icon: '🔎', label: '数据检索', desc: '会员、充提、优惠明细查询' },
  { menu: 'channels', icon: '🔀', label: '渠道与来源', desc: '三方通道成功率、注册来源转化' },
  { menu: 'rewards', icon: '🎁', label: '优惠彩金结构', desc: '各优惠类型金额与领取率' },
].map((s) => {
  const i = MENU_ITEMS.findIndex((m) => m.id === s.menu)
  return { ...s, key: i >= 0 ? menuKey(i) : undefined }
})
function handleHomeGo(menu: string, sub?: string) {
  if (menu === 'ops' && sub) opsSubTab.value = sub as OpsSubTab
  handleSwitchMenu(menu as Tab6Menu)
}
function onMenuHotkey(e: KeyboardEvent) {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !isConnected.value) return
  const m = /^Digit([1-9])$/.exec(e.code)
  if (!m) return
  const item = MENU_ITEMS[Number(m[1]) - 1]
  if (!item) return
  e.preventDefault()
  if (activeMenu.value !== item.id) handleSwitchMenu(item.id)
}

function applyQuickRange(range: 'today' | '7d' | '30d' | '90d') {
  activeQuickRange.value = range
  endDate.value = getUtc7DateByOffset(0)
  if (range === 'today') startDate.value = getUtc7DateByOffset(0)
  else if (range === '7d') startDate.value = getUtc7DateByOffset(-6)
  else if (range === '30d') startDate.value = getUtc7DateByOffset(-29)
  else startDate.value = getUtc7DateByOffset(-89)
  rawPage.value = 1
  void loadAnalytics()
}

async function loadAnalytics() {
  if (!isConnected.value) return
  // 召回赠送不按日期查，由面板自己按筛选条件查询
  if (activeMenu.value === 'recall' || activeMenu.value === 'recallClaims') {
    void refreshInfo()
    return
  }
  isQuerying.value = true
  try {
    const [res] = await Promise.all([
      window.browserAPI.tab6.queryAnalytics({
        // 运营数据分析按子菜单查
        menu: activeMenu.value === 'ops' ? opsSubTab.value : activeMenu.value,
        startDate: startDate.value,
        endDate: endDate.value,
        keyword: rawKeyword.value,
        source: rawSource.value,
        page: rawPage.value,
        pageSize: rawPageSize,
        filters: activeMenu.value === 'orders' ? { ...rawFilters.value } : undefined,
      }),
      // 运营报表统计要用对方电脑 Tab3 里保存的后台报表历史（回退值、人工填写的广告费等）
      activeMenu.value === 'compare' ? loadRemoteTab3() : Promise.resolve(),
      // 顺便刷新左下角库概况
      refreshInfo(),
    ])
    if (!res.ok) {
      queryError.value = res.error
      return
    }
    queryError.value = ''
    analyticsData.value = res.data
    lastQueryMs.value = res.queryMs
  } finally {
    isQuerying.value = false
  }
}

async function loadRemoteTab3() {
  const res = await window.browserAPI.tab6.getTab3Reports()
  if (res.ok) {
    remoteTab3.value = {
      dailyOpHistory: res.dailyOpHistory,
      dataCategoryHistory: res.dataCategoryHistory,
      rechargeChannelHistory: res.rechargeChannelHistory,
    }
  }
}

function handleResetRawFilters() {
  rawKeyword.value = ''
  rawFilters.value = createDefaultRawFilters()
  rawPage.value = 1
  void loadAnalytics()
}

// ===== 隐藏功能：整库同步到本机 Tab5（Shift+Alt+K 显示 / 隐藏） =====
const showHiddenTools = ref(false)
const confirmDbSync = ref(false)
const dbSyncing = ref(false)
const dbSyncProgress = ref<Tab6DbSyncProgress | null>(null)

const dbSyncPercent = computed(() => {
  const p = dbSyncProgress.value
  if (!p) return 0
  if (p.phase === 'done' || p.phase === 'verifying' || p.phase === 'replacing') return 100
  return p.total > 0 ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0
})

async function handleDbSync() {
  if (!confirmDbSync.value) {
    confirmDbSync.value = true
    return
  }
  confirmDbSync.value = false
  dbSyncing.value = true
  dbSyncProgress.value = null
  try {
    await window.browserAPI.tab6.syncDbToLocal()
  } finally {
    dbSyncing.value = false
  }
}

function handleCancelDbSync() {
  void window.browserAPI.tab6.cancelDbSync()
}

let offDbSync: (() => void) | null = null
let offToggleHidden: (() => void) | null = null
onUnmounted(() => {
  window.removeEventListener('keydown', onMenuHotkey)
  offDbSync?.()
  offToggleHidden?.()
})

function handleRawPageChange(delta: number) {
  const total = Number(analyticsData.value?.total ?? 0)
  const maxPage = Math.max(1, Math.ceil(total / rawPageSize))
  const next = Math.min(maxPage, Math.max(1, rawPage.value + delta))
  if (next !== rawPage.value) {
    rawPage.value = next
    void loadAnalytics()
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onMenuHotkey)
  if (!window.browserAPI?.tab6) return
  offDbSync = window.browserAPI.tab6.onDbSyncProgress((p) => (dbSyncProgress.value = p))
  offToggleHidden = window.browserAPI.tab6.onToggleHiddenTools(() => {
    showHiddenTools.value = !showHiddenTools.value
    confirmDbSync.value = false
  })
  const cfg = await window.browserAPI.tab6.getConfig()
  serverUrlInput.value = cfg.serverUrl
  hasSavedPassword.value = cfg.hasPassword
  activeSiteId.value = cfg.siteId
  useLocal.value = cfg.useLocal
  if (cfg.useLocal) {
    showConnectForm.value = false
    if (await refreshInfo()) await loadAnalytics()
  } else if (cfg.serverUrl && cfg.hasPassword) {
    isConnecting.value = true
    try {
      if (await refreshInfo()) {
        showConnectForm.value = false
        await loadAnalytics()
      }
    } finally {
      isConnecting.value = false
    }
  }
})
</script>

<template>
  <div class="tab5-shell">
    <!-- 左侧连接与菜单栏 -->
    <aside class="tab5-sidebar">
      <div class="sidebar-brand">
        <div class="brand-title">{{ useLocal ? '💻 本机数据（已断开远程）' : '🌐 远程数据（只读）' }}</div>
        <div class="brand-sub mono">{{ useLocal ? '本机 Tab5 数据仓库' : isConnected ? serverUrlInput : '未连接' }}</div>
        <div v-if="isConnected" class="site-switcher-row">
          <button
            v-for="s in allowedRemoteSites"
            :key="s.siteId"
            class="site-pill"
            :class="{ active: activeSiteId === s.siteId }"
            :disabled="isQuerying"
            @click="handleSwitchSite(s.siteId as Tab1SiteId)"
          >
            {{ s.siteId === '106' ? '106 (106124)' : '201 (106001)' }}
          </button>
        </div>
      </div>

      <div class="control-box">
        <template v-if="showConnectForm || !isConnected">
          <label class="conn-label">对方电脑地址</label>
          <input v-model="serverUrlInput" class="conn-input mono" placeholder="例如 192.168.1.20:18765" />
          <label class="conn-label">访问密码</label>
          <input
            v-model="passwordInput"
            type="password"
            class="conn-input mono"
            :placeholder="hasSavedPassword ? '已保存（不改可留空）' : '对方「数据共享」里显示的密码'"
            @keydown.enter="handleConnect"
          />
          <button class="btn-power running" :disabled="isConnecting || !serverUrlInput.trim()" @click="handleConnect">
            {{ isConnecting ? '连接中...' : useLocal ? '连接远程' : '连接' }}
          </button>
          <div class="control-sub-row form-extra">
            <button v-if="isConnected" class="btn-mini" :disabled="isConnecting" @click="showConnectForm = false">
              取消
            </button>
            <button
              v-if="!useLocal"
              class="btn-mini"
              :disabled="isConnecting || dbSyncing"
              title="断开后自动查看本机 Tab5 的数据"
              @click="handleDisconnect"
            >
              不连远程，用本机数据
            </button>
          </div>
        </template>
        <div v-else-if="useLocal" class="control-sub-row">
          <span class="conn-local">💻 使用本机数据</span>
          <button class="btn-mini" @click="showConnectForm = true">连接远程</button>
        </div>
        <div v-else class="control-sub-row">
          <span class="conn-ok">🟢 已连接</span>
          <button class="btn-mini" @click="showConnectForm = true">修改连接</button>
          <button
            class="btn-mini"
            :disabled="isConnecting || dbSyncing"
            title="断开后自动查看本机 Tab5 的数据"
            @click="handleDisconnect"
          >
            断开远程
          </button>
        </div>
        <div v-if="connectError" class="conn-error">{{ connectError }}</div>
      </div>

      <!-- 隐藏功能：Shift+Alt+K 显示 -->
      <div v-if="showHiddenTools && isConnected && !useLocal" class="control-box hidden-tools">
        <div class="hidden-title">⬇ 同步到本地</div>
        <div class="hidden-desc">
          把对方的 <b>{{ activeSiteId }}</b> 库整库下载，替换本机 Tab5 的 {{ activeSiteId }} 库，之后可以在 Tab5 直接用本地数据。本机原库会备份。
        </div>
        <button
          v-if="!dbSyncing"
          class="btn-mini sync-btn"
          :class="{ danger: confirmDbSync }"
          @click="handleDbSync"
        >
          {{ confirmDbSync ? `确认覆盖本机 ${activeSiteId} 库？再点一次` : `同步对方 ${activeSiteId} 库到本地` }}
        </button>
        <button v-if="confirmDbSync && !dbSyncing" class="btn-mini" @click="confirmDbSync = false">取消</button>
        <button v-if="dbSyncing" class="btn-mini" @click="handleCancelDbSync">取消同步</button>

        <template v-if="dbSyncProgress">
          <div v-if="dbSyncing || dbSyncProgress.phase === 'done'" class="progress-track">
            <div class="progress-bar" :style="{ width: `${dbSyncPercent}%` }"></div>
          </div>
          <div
            class="hidden-msg"
            :class="{
              'text-ok': dbSyncProgress.phase === 'done',
              'text-err': dbSyncProgress.phase === 'error',
            }"
          >
            {{ dbSyncProgress.message }}
            <template v-if="dbSyncProgress.phase === 'downloading' && dbSyncProgress.total">
              {{ formatBytes(dbSyncProgress.received) }} / {{ formatBytes(dbSyncProgress.total) }}
            </template>
          </div>
        </template>
      </div>

      <nav class="menu-list">
        <div class="menu-section-label">数据分析菜单</div>
        <button
          v-for="(item, i) in MENU_ITEMS"
          :key="item.id"
          class="menu-item"
          :class="{ active: activeMenu === item.id }"
          :disabled="!isConnected"
          :title="`快捷键 ${menuKey(i)}`"
          @click="handleSwitchMenu(item.id)"
        >
          <span class="menu-icon">{{ item.icon }}</span>
          <div class="menu-text">
            <div class="menu-title">{{ item.label }} <span class="menu-hotkey">{{ menuKey(i) }}</span></div>
            <div class="menu-desc">{{ item.desc }}</div>
          </div>
        </button>
      </nav>

      <div v-if="siteState" class="db-footer-card">
        <div class="db-footer-row">
          <span>{{ dataSideLabel }}库体积</span>
          <b class="mono">{{ formatBytes(siteState.dbSizeBytes) }}</b>
        </div>
        <div class="db-footer-row">
          <span>累计缓存条数</span>
          <b class="mono highlight-blue">{{ formatNumberWithCommas(totalStoredRows) }}</b>
        </div>
        <div class="db-footer-grid">
          <span>会员 {{ formatNumberWithCommas(siteState.tableCounts.users) }}</span>
          <span>充值 {{ formatNumberWithCommas(siteState.tableCounts.recharges) }}</span>
          <span>提现 {{ formatNumberWithCommas(siteState.tableCounts.withdraws) }}</span>
          <span>优惠 {{ formatNumberWithCommas(siteState.tableCounts.rewards) }}</span>
          <span>养客 {{ formatNumberWithCommas(siteState.tableCounts.patrons || 0) }}</span>
        </div>
        <div class="db-footer-time">{{ dataSideLabel }}上次同步：{{ siteState.lastSyncTimeText }}</div>
      </div>
    </aside>

    <!-- 右侧内容区 -->
    <section class="tab5-main">
      <header class="main-topbar">
        <div class="topbar-left">
          <h2 class="view-title">{{ currentMenuMeta.icon }} {{ currentMenuMeta.label }}</h2>
          <span
            v-if="isConnected"
            class="site-top-badge mono"
            :class="activeSiteId === '106' ? 'site-106' : 'site-201'"
          >
            {{ activeSiteId === '106' ? '106库 · 106124' : '201库 · 106001' }}
          </span>
          <span v-if="isConnected" class="query-badge mono" :title="`${dataSideLabel}电脑上的 SQLite 查询耗时`">SQL {{ lastQueryMs }}ms</span>
        </div>

        <div v-if="activeMenu !== 'recall' && activeMenu !== 'recallClaims'" class="topbar-filters">
          <div class="quick-range-group">
            <button class="range-btn" :class="{ active: activeQuickRange === 'today' }" @click="applyQuickRange('today')">
              今天
            </button>
            <button class="range-btn" :class="{ active: activeQuickRange === '7d' }" @click="applyQuickRange('7d')">
              近7天
            </button>
            <button class="range-btn" :class="{ active: activeQuickRange === '30d' }" @click="applyQuickRange('30d')">
              近30天
            </button>
            <button class="range-btn" :class="{ active: activeQuickRange === '90d' }" @click="applyQuickRange('90d')">
              近3个月
            </button>
          </div>
          <input
            v-model="startDate"
            type="date"
            class="date-input"
            @change="activeQuickRange = 'custom'; loadAnalytics()"
          />
          <span class="date-sep">~</span>
          <input
            v-model="endDate"
            type="date"
            class="date-input"
            @change="activeQuickRange = 'custom'; loadAnalytics()"
          />
          <button class="btn-refresh" :disabled="isQuerying || !isConnected" @click="loadAnalytics">
            {{ isQuerying ? '查询中...' : '刷新分析' }}
          </button>
          <template v-if="activeMenu === 'compare' || activeMenu === 'overview'">
            <label class="usd-toggle" title="金额按 ExchangeRate-API 的汇率换算成美元展示，人数 / 笔数 / 比例不变">
              <input v-model="usdEnabled" type="checkbox" /> 换算为USD
            </label>
            <span v-if="usdEnabled" class="usd-rate" :title="usdUpdatedText ? `汇率更新时间 ${usdUpdatedText}（ExchangeRate-API，每天更新）` : ''">
              <template v-if="usdLoading && !siteUsdRate">获取汇率中...</template>
              <span v-else-if="usdError && !siteUsdRate" class="usd-error">⚠️ {{ usdError }}（按本币显示）</span>
              <template v-else-if="siteUsdRate">
                1 USD = <b class="mono">{{ formatNumberWithCommas(Number(siteUsdRate.toFixed(2))) }}</b> {{ USD_CURRENCY[activeSiteId].name }}
                <span v-if="usdStale" class="usd-error">（获取最新汇率失败，用的上次的）</span>
              </template>
              <button class="usd-refresh" :disabled="usdLoading" title="重新获取汇率" @click="loadUsdRates(true)">🔄</button>
            </span>
          </template>
        </div>
      </header>

      <div v-if="queryError" class="sync-status-bar">
        <span class="status-tag">⚠️ 查询失败</span>
        <span class="status-msg">{{ queryError }}</span>
      </div>

      <div class="main-body">
        <div v-if="!isConnected && useLocal" class="connect-guide">
          <h3>已断开远程，但本机没有可用的数据</h3>
          <p class="guide-note">本机「数据仓库」（Tab5）未启用或还没有数据。可以在左边重新「连接远程」。</p>
        </div>

        <div v-else-if="!isConnected" class="connect-guide">
          <h3>连接另一台电脑的数据仓库</h3>
          <ol>
            <li>在有数据的那台电脑上打开「数据仓库」，点左下角「🌐 数据共享」开启共享。</li>
            <li>把那里显示的<b>地址</b>和<b>访问密码</b>填到左边，点「连接」。</li>
            <li>两台电脑需要网络互通：同一个局域网直接可用；不在一起时可以用 Tailscale / ZeroTier 等组网工具。</li>
          </ol>
          <p class="guide-note">这里只查看，不会同步，也不会修改对方的数据；报表一里人工填写的广告费等只保存在这台电脑。</p>
        </div>

        <template v-else>
          <div v-if="activeMenu === 'overview' && siteState">
            <Tab6HomeBoard
              :key="`home-${activeSiteId}-${useLocal}`"
              :site-id="activeSiteId"
              :site-state="siteState"
              :shortcuts="HOME_SHORTCUTS"
              @go="handleHomeGo"
            />
            <Tab5OverviewPanel
              :analytics-data="overviewData"
              :warehouse-state="siteState"
              checking-source=""
              :missing-check-result="null"
              readonly
            />
          </div>

          <Tab5FourTabComparePanel
            v-else-if="activeMenu === 'compare'"
            :local-data="analyticsData"
            :start-date="startDate"
            :end-date="endDate"
            :remote-tab3="remoteTab3"
            :usd-rate="compareUsdRate"
            :usd-note="usdNoteText"
          />

          <Tab6OpsAnalysisPanel
            v-else-if="activeMenu === 'ops'"
            :data="analyticsData"
            :sub-tab="opsSubTab"
            @update:sub-tab="handleOpsSubTab"
            :loading="isQuerying"
            :site-id="activeSiteId"
            :start-date="startDate"
            :end-date="endDate"
          />

          <Tab5ChannelsPanel v-else-if="activeMenu === 'channels'" :data="analyticsData" />

          <Tab5RewardsPanel v-else-if="activeMenu === 'rewards'" :data="analyticsData" />

          <Tab6RecallClaimsPanel
            v-else-if="activeMenu === 'recallClaims'"
            :key="`claims-${activeSiteId}-${useLocal}`"
            :site-id="activeSiteId"
            :local="useLocal"
          />
          <Tab6RecallPanel v-else-if="activeMenu === 'recall'" :key="`${activeSiteId}-${useLocal}`" :site-id="activeSiteId" />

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
        </template>
      </div>
    </section>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Layout.css"></style>

<style scoped>
.conn-label {
  display: block;
  font-size: 12px;
  color: #64748b;
  margin: 6px 0 4px;
}

.conn-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  margin-bottom: 4px;
}

.conn-input:focus {
  outline: none;
  border-color: #0d9488;
}

.control-box .btn-power {
  margin-top: 8px;
}

.conn-ok {
  font-size: 12px;
  color: #059669;
  font-weight: 600;
}

.conn-local {
  font-size: 12px;
  color: #2563eb;
  font-weight: 600;
}

.form-extra {
  margin-top: 6px;
}

.conn-error {
  margin-top: 8px;
  font-size: 12px;
  color: #dc2626;
  line-height: 1.5;
  word-break: break-all;
}

.hidden-tools {
  border: 1px dashed #f59e0b;
  background: #fffbeb;
}

.hidden-title {
  font-size: 12.5px;
  font-weight: 700;
  color: #92400e;
  margin-bottom: 4px;
}

.hidden-desc {
  font-size: 11.5px;
  color: #78716c;
  line-height: 1.5;
  margin-bottom: 8px;
}

.sync-btn {
  width: 100%;
  margin-bottom: 6px;
}

.sync-btn.danger {
  color: #dc2626;
  border-color: rgba(220, 38, 38, 0.6);
  font-weight: 600;
}

.progress-track {
  height: 6px;
  border-radius: 3px;
  background: #fde68a;
  overflow: hidden;
  margin-top: 8px;
}

.progress-bar {
  height: 100%;
  background: #d97706;
  transition: width 0.3s;
}

.hidden-msg {
  margin-top: 6px;
  font-size: 11.5px;
  color: #57534e;
  line-height: 1.5;
  word-break: break-all;
}

.text-ok {
  color: #059669;
}

.text-err {
  color: #dc2626;
}

.menu-item:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.connect-guide {
  max-width: 640px;
  margin: 40px auto;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 24px 28px;
  line-height: 1.8;
}

.connect-guide h3 {
  margin: 0 0 12px;
  font-size: 16px;
}

.connect-guide ol {
  margin: 0;
  padding-left: 20px;
}

.guide-note {
  margin: 12px 0 0;
  color: #64748b;
  font-size: 12px;
}

.usd-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12.5px;
  font-weight: 600;
  color: #334155;
  white-space: nowrap;
  cursor: pointer;
}

.usd-rate {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: #475569;
  white-space: nowrap;
}

.usd-error {
  color: #dc2626;
}

.usd-refresh {
  padding: 1px 6px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  font-size: 11px;
  cursor: pointer;
}

.usd-refresh:disabled {
  opacity: 0.5;
  cursor: default;
}

.menu-hotkey {
  margin-left: 4px;
  padding: 0 4px;
  border: 1px solid rgba(148, 163, 184, 0.5);
  border-radius: 3px;
  font-size: 10px;
  font-weight: 400;
  opacity: 0.7;
  font-family: ui-monospace, monospace;
}
</style>
