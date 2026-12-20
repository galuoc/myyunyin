<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted, type WritableComputedRef } from 'vue'
import { ElConfigProvider, ElDatePicker, ElMessage, ElMessageBox } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn.mjs'
import 'element-plus/es/components/date-picker/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/message/style/css'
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
import Tab6ForecastPanel from './forecast/Tab6ForecastPanel.vue'
import { isSiteAllowed } from '../../allowedSites'
import Tab6RecallClaimsPanel from './Tab6RecallClaimsPanel.vue'
import Tab6OpsAnalysisPanel, { type OpsSubTab } from './Tab6OpsAnalysisPanel.vue'
import Tab6HomeBoard from './Tab6HomeBoard.vue'

/**
 * 窗口 6：远程数据（只读）。连另一台电脑 Tab5 开启的「数据共享服务」，复用 Tab5 的 5 个页面查看对方的数据库；
 * 平时本机不存业务数据。隐藏功能（Shift+Alt+K）可把对方的库整库同步到本机 Tab5
 */

type Tab6Menu = 'overview' | 'orders' | 'compare' | 'ops' | 'channels' | 'rewards' | 'recallClaims' | 'recall' | 'forecast'

const MENU_ITEMS: { id: Tab6Menu; icon: string; label: string; desc: string }[] = [
  { id: 'overview', icon: '📊', label: '原始数据纵览', desc: '核心 KPI 与充提、优惠概况' },
  { id: 'orders', icon: '🔎', label: '数据检索', desc: '会员、充提、优惠、养客明细查询' },
  { id: 'compare', icon: '📋', label: '运营报表统计', desc: '4-Tab 运营报表、首充养客分析' },
  { id: 'ops', icon: '🕵️', label: '运营数据分析', desc: '疑似刷子、充值分层与留存、首存复存、投注充值比、存款统计、提现通道' },
  { id: 'channels', icon: '🔀', label: '渠道与来源分析', desc: '充值三方通道 & 注册来源转化' },
  { id: 'rewards', icon: '🎁', label: '优惠彩金结构', desc: '各优惠类型金额、领取率与占比' },
  { id: 'recallClaims', icon: '📬', label: '赠送领取', desc: '活动赠送配送后的领取、超级加倍和回充情况' },
  { id: 'recall', icon: '🔥', label: '活动赠送', desc: '超级加倍：筛选会员（召回 / 某几天有充值）、分档算赠送、配送' },
  { id: 'forecast', icon: '🔮', label: '活动预测', desc: '活动彩金预算、VIP 周 / 月俸禄测算与建议、预测统计' },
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
const overviewDataOf = (p: OpenPage) =>
  p.menu === 'overview' && compareUsdRate.value && p.data ? overviewToUsd(p.data, compareUsdRate.value) : p.data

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

// ===== 打开的页面（上方标签）=====
// 左边菜单 = 重新打开这个页面（重查数据、回到顶部）；上方标签 = 切回上次的样子（数据、筛选、滚动位置都不变）
// 每个页面的数据、日期、筛选单独存；隐藏的页面不卸载，里面表格自己查的结果也保留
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

interface OpenPage {
  id: number
  menu: Tab6Menu
  /** 换了就整页重建（重新打开 / 换站点） */
  nonce: number
  data: any
  remoteTab3: Tab6ReportHistories | null
  startDate: string
  endDate: string
  quickRange: 'today' | 'yesterday' | '7d' | '30d' | '90d' | 'custom'
  /** 运营数据分析的子菜单，决定查哪个数据 */
  opsSubTab: OpsSubTab
  rawSource: Tab5SyncSource
  rawKeyword: string
  rawFilters: Tab5RawFilterState
  rawPage: number
  loading: boolean
  error: string
  queryMs: number
  scrollTop: number
  /** 换站点 / 重连后没重查过，切过来时再查 */
  stale: boolean
}
let pageSeq = 0
function newPage(menu: Tab6Menu, sub?: OpsSubTab): OpenPage {
  return {
    id: ++pageSeq,
    menu,
    nonce: 0,
    data: null,
    remoteTab3: null,
    // 右上角日期默认今天
    startDate: getUtc7DateByOffset(0),
    endDate: getUtc7DateByOffset(0),
    quickRange: 'today',
    opsSubTab: sub ?? 'abuse',
    rawSource: 'recharges',
    rawKeyword: '',
    rawFilters: createDefaultRawFilters(),
    rawPage: 1,
    loading: false,
    error: '',
    queryMs: 0,
    scrollTop: 0,
    stale: false,
  }
}
const pages = ref<OpenPage[]>([newPage('overview')])
const activePageId = ref(pages.value[0].id)
const activePage = computed(() => pages.value.find((p) => p.id === activePageId.value) ?? pages.value[0])
/** 当前页面的字段，读写都落到当前页面上 */
function pageField<K extends keyof OpenPage>(k: K): WritableComputedRef<OpenPage[K]> {
  return computed({
    get: () => activePage.value[k],
    set: (v) => {
      activePage.value[k] = v
    },
  })
}

// ===== 查询 =====
const activeMenu = computed(() => activePage.value.menu)
const opsSubTab = pageField('opsSubTab')
function handleOpsSubTab(tab: OpsSubTab) {
  opsSubTab.value = tab
  analyticsData.value = null
  void loadAnalytics()
}
const startDate = pageField('startDate')
const endDate = pageField('endDate')
const activeQuickRange = pageField('quickRange')
const isQuerying = pageField('loading')
const queryError = pageField('error')
const lastQueryMs = pageField('queryMs')
const analyticsData = pageField('data')
const remoteTab3 = pageField('remoteTab3')

const rawSource = pageField('rawSource')
const rawKeyword = pageField('rawKeyword')
const rawFilters = pageField('rawFilters')
const rawPage = pageField('rawPage')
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

/** 换数据源（远程 / 本机 / 站点）：所有页面作废，当前页重建，其他页切过去时再重查 */
function resetViewData() {
  for (const p of pages.value) {
    p.data = null
    p.remoteTab3 = null
    p.error = ''
    p.rawPage = 1
    p.scrollTop = 0
    p.nonce++
    p.stale = p.id !== activePageId.value
  }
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
  resetViewData()
  await loadAnalytics()
}

const mainBodyRef = ref<HTMLElement | null>(null)
function saveScroll() {
  if (mainBodyRef.value) activePage.value.scrollTop = mainBodyRef.value.scrollTop
}
async function restoreScroll() {
  await nextTick()
  if (mainBodyRef.value) mainBodyRef.value.scrollTop = activePage.value.scrollTop
}

/** 左边菜单：重新打开（已经开着就整页重建、重查、回到顶部，日期回到默认的今天） */
function handleSwitchMenu(menu: Tab6Menu, sub?: OpsSubTab) {
  saveScroll()
  const fresh = newPage(menu, sub)
  const idx = pages.value.findIndex((p) => p.menu === menu)
  if (idx >= 0) {
    fresh.id = pages.value[idx].id
    fresh.nonce = pages.value[idx].nonce + 1
    pages.value.splice(idx, 1, fresh)
  } else {
    pages.value.push(fresh)
  }
  activePageId.value = fresh.id
  void restoreScroll()
  void loadAnalytics()
}
/** 上方标签：切回上次的样子，不重查（换过站点没重查的才查） */
function activatePage(id: number) {
  if (id === activePageId.value) return
  saveScroll()
  activePageId.value = id
  void restoreScroll()
  if (activePage.value.stale) void loadAnalytics()
}
function closePage(id: number) {
  if (pages.value.length <= 1) return
  const idx = pages.value.findIndex((p) => p.id === id)
  if (idx < 0) return
  if (id === activePageId.value) {
    const next = pages.value[idx + 1] ?? pages.value[idx - 1]
    pages.value.splice(idx, 1)
    activePageId.value = next.id
    void restoreScroll()
    if (next.stale) void loadAnalytics()
  } else {
    pages.value.splice(idx, 1)
  }
}
const menuMeta = (menu: Tab6Menu) => MENU_ITEMS.find((m) => m.id === menu) || MENU_ITEMS[0]

// ===== 首页看板的跳转 / 菜单快捷键（Alt + 数字，按左边菜单顺序） =====
const menuKey = (i: number) => `Alt+${i + 1}`
function handleHomeGo(menu: string, sub?: string) {
  handleSwitchMenu(menu as Tab6Menu, menu === 'ops' && sub ? (sub as OpsSubTab) : undefined)
}
function onMenuHotkey(e: KeyboardEvent) {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !isConnected.value) return
  const m = /^Digit([1-9])$/.exec(e.code)
  if (!m) return
  const item = MENU_ITEMS[Number(m[1]) - 1]
  if (!item) return
  e.preventDefault()
  // 快捷键 = 点上方标签：开着就切回去，没开才打开
  const open = pages.value.find((p) => p.menu === item.id)
  if (open) activatePage(open.id)
  else handleSwitchMenu(item.id)
}

// 原始数据纵览：手动把会员标成测试层级（只改 Tab5 本地库，连远程时改对方电脑的库），之后优惠彩金拆解、报表二排除他
async function handleMarkTestUser() {
  let keyword = ''
  try {
    const r: any = await ElMessageBox.prompt('填会员账号或会员 ID，只改本地库，不改后台', '标为测试层级', {
      confirmButtonText: '标为测试',
      cancelButtonText: '取消',
      inputPlaceholder: '会员账号 / ID',
      inputValidator: (v: string) => (String(v || '').trim() ? true : '请填写会员账号或 ID'),
    })
    keyword = String(r?.value || '').trim()
  } catch {
    return
  }
  const res = await window.browserAPI.tab6.markTestUser(keyword)
  if (!res.ok) {
    ElMessage.error(res.error)
    return
  }
  const name = res.user.account || res.user.userId
  ElMessage.success(res.user.wasTest ? `${name} 本来就是测试层级，已记为手动标记` : `已把 ${name}（ID ${res.user.userId}）标为测试层级`)
  void loadAnalytics()
}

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
  window.browserAPI.tab6.queryAnalytics(input)
/** 优惠彩金结构「时段对比」自己查两段时间 */
const queryRewards = (input: { menu: 'rewards'; startDate: string; endDate: string }) =>
  window.browserAPI.tab6.queryAnalytics(input)

async function loadAnalytics() {
  if (!isConnected.value) return
  // 结果写回发起查询的那个页面，查询中切到别的页面也不会串
  const page = activePage.value
  page.stale = false
  // 召回赠送不按日期查，由面板自己按筛选条件查询
  if (page.menu === 'recall' || page.menu === 'recallClaims' || page.menu === 'forecast') {
    void refreshInfo()
    return
  }
  page.loading = true
  try {
    const [res, tab3] = await Promise.all([
      window.browserAPI.tab6.queryAnalytics({
        // 运营数据分析按子菜单查
        menu: page.menu === 'ops' ? page.opsSubTab : page.menu,
        startDate: page.startDate,
        endDate: page.endDate,
        keyword: page.rawKeyword,
        source: page.rawSource,
        page: page.rawPage,
        pageSize: rawPageSize,
        filters: page.menu === 'orders' ? { ...page.rawFilters } : undefined,
      }),
      // 运营报表统计要用对方电脑 Tab3 里保存的后台报表历史（回退值、人工填写的广告费等）
      page.menu === 'compare' ? loadRemoteTab3() : Promise.resolve(null),
      // 顺便刷新左下角库概况
      refreshInfo(),
    ])
    if (tab3) page.remoteTab3 = tab3
    if (!res.ok) {
      page.error = res.error
      return
    }
    page.error = ''
    page.data = res.data
    page.queryMs = res.queryMs
  } finally {
    page.loading = false
  }
}

async function loadRemoteTab3(): Promise<Tab6ReportHistories | null> {
  const res = await window.browserAPI.tab6.getTab3Reports()
  if (!res.ok) return null
  return {
    dailyOpHistory: res.dailyOpHistory,
    dataCategoryHistory: res.dataCategoryHistory,
    rechargeChannelHistory: res.rechargeChannelHistory,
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
      <div v-if="isConnected" class="page-tabs">
        <div
          v-for="p in pages"
          :key="p.id"
          class="page-tab"
          :class="{ active: p.id === activePageId }"
          :title="p.id === activePageId ? '' : '切回上次的页面（不重新查询）'"
          @click="activatePage(p.id)"
        >
          <span>{{ menuMeta(p.menu).icon }} {{ menuMeta(p.menu).label }}</span>
          <span v-if="p.loading" class="page-tab-dot" />
          <button v-if="pages.length > 1" class="page-tab-close" title="关闭" @click.stop="closePage(p.id)">×</button>
        </div>
      </div>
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

        <div v-if="activeMenu !== 'recall' && activeMenu !== 'recallClaims' && activeMenu !== 'forecast'" class="topbar-filters">
          <div class="quick-range-group">
            <button class="range-btn" :class="{ active: activeQuickRange === 'today' }" @click="applyQuickRange('today')">
              今天
            </button>
            <button class="range-btn" :class="{ active: activeQuickRange === 'yesterday' }" @click="applyQuickRange('yesterday')">
              昨天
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
          <button class="btn-refresh" :disabled="isQuerying || !isConnected" @click="loadAnalytics">
            {{ isQuerying ? '查询中...' : '刷新分析' }}
          </button>
          <button
            v-if="activeMenu === 'overview'"
            class="btn-mark-test"
            :disabled="!isConnected"
            title="把某个会员标成测试层级（只改本地库，不改后台）；之后优惠彩金类型拆解、报表二都不算他"
            @click="handleMarkTestUser"
          >
            🧪 标为测试层级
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

      <div ref="mainBodyRef" class="main-body">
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
          <!-- 每个打开的页面各自一份，切走的不卸载（挪到可视区上方藏起来，里面的滚动位置也保留） -->
          <div v-for="p in pages" :key="`${p.id}-${p.nonce}`" class="page-pane" :class="{ 'page-hidden': p.id !== activePageId }">
            <Tab5OverviewPanel
              v-if="p.menu === 'overview' && siteState"
              :analytics-data="overviewDataOf(p)"
              :warehouse-state="siteState"
              checking-source=""
              :missing-check-result="null"
              readonly
            >
              <template #after-kpi>
                <Tab6HomeBoard
                  :key="`home-${activeSiteId}-${useLocal}`"
                  :site-id="activeSiteId"
                  :site-state="siteState"
                  @go="handleHomeGo"
                />
              </template>
            </Tab5OverviewPanel>

            <Tab5FourTabComparePanel
              v-else-if="p.menu === 'compare'"
              :local-data="p.data"
              :start-date="p.startDate"
              :end-date="p.endDate"
              :remote-tab3="p.remoteTab3"
              :usd-rate="compareUsdRate"
              :usd-note="usdNoteText"
            />

            <Tab6OpsAnalysisPanel
              v-else-if="p.menu === 'ops'"
              :data="p.data"
              :sub-tab="p.opsSubTab"
              @update:sub-tab="handleOpsSubTab"
              :loading="p.loading"
              :site-id="activeSiteId"
              :start-date="p.startDate"
              :end-date="p.endDate"
            />

            <Tab5ChannelsPanel
              v-else-if="p.menu === 'channels'"
              :data="p.data"
              :start-date="p.startDate"
              :end-date="p.endDate"
              :site-id="activeSiteId"
              :query="querySourceMembers"
            />

            <Tab5RewardsPanel
              v-else-if="p.menu === 'rewards'"
              :data="p.data"
              :start-date="p.startDate"
              :end-date="p.endDate"
              :query="queryRewards"
            />

            <Tab6RecallClaimsPanel
              v-else-if="p.menu === 'recallClaims'"
              :key="`claims-${activeSiteId}-${useLocal}`"
              :site-id="activeSiteId"
              :local="useLocal"
            />
            <Tab6RecallPanel v-else-if="p.menu === 'recall'" :key="`${activeSiteId}-${useLocal}`" :site-id="activeSiteId" />
            <Tab6ForecastPanel v-else-if="p.menu === 'forecast'" :key="`forecast-${activeSiteId}-${useLocal}`" :site-id="activeSiteId" />

            <Tab5RawOrdersPanel
              v-else-if="p.menu === 'orders'"
              :source="p.rawSource"
              :keyword="p.rawKeyword"
              :filters="p.rawFilters"
              :page="p.rawPage"
              :page-size="rawPageSize"
              :data="p.data"
              @update:source="rawSource = $event"
              @update:keyword="rawKeyword = $event"
              @update:filters="rawFilters = $event"
              @search="rawPage = 1; loadAnalytics()"
              @reset-filters="handleResetRawFilters"
              @page-change="handleRawPageChange"
            />
          </div>
        </template>
      </div>
    </section>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Layout.css"></style>

<style scoped>
.btn-mark-test {
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.btn-mark-test:hover:not(:disabled) {
  background: #f1f5f9;
}
.btn-mark-test:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.page-tabs {
  display: flex;
  gap: 4px;
  padding: 6px 12px 0;
  background: #f1f5f9;
  border-bottom: 1px solid #e2e8f0;
  overflow-x: auto;
  flex-shrink: 0;
}
.page-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border: 1px solid #e2e8f0;
  border-bottom: none;
  border-radius: 8px 8px 0 0;
  background: #e2e8f0;
  color: #475569;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.page-tab:hover {
  background: #f8fafc;
}
.page-tab.active {
  background: #ffffff;
  color: #0f172a;
  font-weight: 600;
}
.page-tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #2563eb;
}
.page-tab-close {
  border: none;
  background: transparent;
  color: #94a3b8;
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}
.page-tab-close:hover {
  color: #dc2626;
}
.main-body {
  position: relative;
}
.page-pane {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
/* 藏到可视区上方：不占滚动高度，但还在排版里，里面表格的滚动位置不会丢 */
.page-hidden {
  position: absolute;
  left: 18px;
  right: 18px;
  bottom: 100%;
  visibility: hidden;
  pointer-events: none;
}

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
