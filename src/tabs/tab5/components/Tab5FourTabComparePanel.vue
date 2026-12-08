<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import type {
  Tab3BackendDailyReportItem,
  Tab3CustomState,
  Tab3DataCategoryRow,
  Tab3RechargeChannelDayRow,
  Tab3RewardTaskCell,
  Tab6ReportHistories,
} from '../../../types/browser'
import {
  REWARD_TASK_COLUMNS,
  formatNumberWithCommas,
  formatRatioValue,
  parseRawNum,
} from '../../tab3/utils/formatters'
import {
  collectRechargeChannels,
  computeBonusTableRows,
  computeBonusTableSummary,
  computeDailyOpRows,
  computeDailyOpSummary,
  exportFourTabExcel,
  findRechargeChannel,
} from '../../tab3/utils/fourTabComputations'
import RawOpMappingPanel from '../../tab3/components/four-tab/RawOpMappingPanel.vue'
import Report1DailyOpTable from '../../tab3/components/four-tab/Report1DailyOpTable.vue'
import Report2DataCategoryTable from '../../tab3/components/four-tab/Report2DataCategoryTable.vue'
import Report3BonusTable from '../../tab3/components/four-tab/Report3BonusTable.vue'
import Report4RechargeChannelTable from '../../tab3/components/four-tab/Report4RechargeChannelTable.vue'
import Tab5FirstDepositPatronPanel from './Tab5FirstDepositPatronPanel.vue'

const props = defineProps<{
  localData: {
    dailyOps?: any[]
    dataCategories?: any[]
    rechargeChannels?: any[]
    firstDepositPatron?: any[]
    newUserGiftCohort?: any[]
  } | null
  startDate: string
  endDate: string
  /**
   * Tab6 远程查看时传入对方电脑的 Tab3 报表历史；人工填写的列（广告费等）读写 Tab6 这台电脑自己的 Tab3。
   * 不传（undefined）表示 Tab5 本机模式
   */
  remoteTab3?: Tab6ReportHistories | null
  /** 换算成 USD 展示：1 USD = 多少本币（201 印尼盾 / 106 越南盾）；不传 / null = 按本币展示 */
  usdRate?: number | null
  /** 换算 USD 时的汇率说明，导出 Excel 时写进表名 / 文件名 / 说明表 */
  usdNote?: string
}>()

// ===== 换算 USD：只换算金额，人数 / 笔数 / 比例不动 =====
const usdRate = computed(() => (props.usdRate && props.usdRate > 0 ? props.usdRate : null))
const toUsd = (v: number) => (usdRate.value ? Number((v / usdRate.value).toFixed(2)) : v)
/** 日运营报表里的金额字段（字符串，两位小数） */
const DAILY_OP_MONEY_FIELDS = [
  'accountBalance', 'balanceChange', 'firstDepositAmount', 'totalDeposit', 'transferDeposit', 'thirdPartyDeposit',
  'totalWithdraw', 'transferWithdraw', 'depositWithdrawDiff', 'manualAdd', 'manualSub', 'gameEffectiveBet',
  'gameProfitLoss', 'gameBetSettlementNo', 'gameCapital', 'commission', 'giftTotal', 'activityRewards',
  'vipBackwater', 'vipRewards', 'rechargeGift',
] as const
function dailyOpToUsd(item: Tab3BackendDailyReportItem): Tab3BackendDailyReportItem {
  if (!usdRate.value) return item
  const out: any = { ...item, currencyDesc: 'USD' }
  for (const f of DAILY_OP_MONEY_FIELDS) out[f] = toUsd(parseRawNum(String(out[f] ?? 0))).toFixed(2)
  // 人工填写的广告费 / 自媒体费用 / 手续费本来就是按 USD 填的，不换算
  return out
}
/** 首充养客：字段名带 amount 的数字都是金额（比例 / 占比除外），逐层换算 */
function moneyDeepToUsd(v: any, key = ''): any {
  if (!usdRate.value) return v
  if (Array.isArray(v)) return v.map((x) => moneyDeepToUsd(x))
  if (v && typeof v === 'object') {
    const out: any = {}
    for (const [k, x] of Object.entries(v)) out[k] = moneyDeepToUsd(x, k)
    return out
  }
  if (typeof v === 'number' && /amount/i.test(key) && !/ratio|rate|count/i.test(key)) return toUsd(v)
  return v
}
const patronItems = computed(() => moneyDeepToUsd(props.localData?.firstDepositPatron || []))
const patronGiftCohort = computed(() => moneyDeepToUsd(props.localData?.newUserGiftCohort || []))

const isRemote = computed(() => props.remoteTab3 !== undefined)

// 顶部两大菜单：① 4-Tab 运营报表 ② 首充养客统计分析
const activeTopTab = ref<'fourTab' | 'patron'>('fourTab')
// 4-Tab 运营报表默认展示与 FourTabReportCard 一致的 4 张表；点击「与 Tab3 对账对比」才切到对比视图
const isCompareMode = ref(false)
const showRawOpMapping = ref(false)
const selectedRawOpDate = ref('')

// 对账模式内部子 Tab
const activeCompareSubTab = ref<'dailyOp' | 'category' | 'channel'>('dailyOp')
const onlyCachedInTab3 = ref(true)
const selectedCategoryDate = ref('')
const localTab3State = ref<Tab3CustomState | null>(null)
// 下面只用到 tab3State 的三个报表历史字段，远程模式直接用对方电脑传来的
const tab3State = computed<Pick<Tab3CustomState, 'dailyOpHistory' | 'dataCategoryHistory' | 'rechargeChannelHistory'> | null>(() =>
  isRemote.value ? props.remoteTab3 ?? null : localTab3State.value
)
const isLoadingTab3 = ref(false)
// Tab6 本机 Tab3 里人工填写的值（按日期）
const remoteManualFields = ref<Record<string, { adCost?: number | null; otherTrafficCost?: number | null; withdrawFee?: number | null }>>({})

async function loadRemoteManualFields() {
  if (!isRemote.value || !window.browserAPI?.tab6) return
  remoteManualFields.value = await window.browserAPI.tab6.getManualFields()
}

// 切换站点时父组件会重新拉对方报表，顺带换成该站点的本机填写
watch(
  () => props.remoteTab3,
  () => void loadRemoteManualFields()
)

async function loadTab3Cache() {
  if (isRemote.value || !window.browserAPI?.tab3) return
  isLoadingTab3.value = true
  try {
    localTab3State.value = await window.browserAPI.tab3.getState()
  } finally {
    isLoadingTab3.value = false
  }
}

let offTab3State: (() => void) | null = null

onMounted(() => {
  void loadTab3Cache()
  void loadRemoteManualFields()
  if (!isRemote.value && window.browserAPI?.tab3?.onStateUpdated) {
    offTab3State = window.browserAPI.tab3.onStateUpdated((next) => {
      localTab3State.value = next
    })
  }
})

onUnmounted(() => {
  if (offTab3State) offTab3State()
})

function fmtDiff(diff: number): string {
  if (Math.abs(diff) < 0.005) return '0'
  return `${diff > 0 ? '+' : ''}${formatNumberWithCommas(Number(diff.toFixed(2)))}`
}

function diffClass(diff: number): string {
  if (Math.abs(diff) < 0.005) return 'text-emerald'
  return Math.abs(diff) > 100 ? 'text-red font-bold' : 'highlight-amber font-bold'
}

// ==================== 一、组装与 FourTabReportCard 同结构的 4 张报表数据（基于 Tab5 本地 SQLite） ====================
const localDailyOpItems = computed<Tab3BackendDailyReportItem[]>(() => {
  const localOps = props.localData?.dailyOps || []
  const t3DailyMap = new Map<string, Tab3BackendDailyReportItem>()
  for (const r of tab3State.value?.dailyOpHistory || []) {
    t3DailyMap.set(r.reportDate, r)
  }

  const fmt2 = (v: any) => Number(v ?? 0).toFixed(2)
  return localOps.map((r) => {
    const t3 = t3DailyMap.get(r.reportDate)
    const manual = isRemote.value ? remoteManualFields.value[r.reportDate] : undefined
    const hasLocal = Boolean(r.hasDailyOpReport)
    return {
      reportDate: r.reportDate,
      currencyDesc: (hasLocal ? r.currencyDesc : t3?.currencyDesc) || '印尼盾',
      accountBalance: hasLocal ? fmt2(r.accountBalance) : t3?.accountBalance || '0.00',
      balanceChange: hasLocal ? fmt2(r.balanceChange) : t3?.balanceChange || '0.00',
      channelLinkUniqueIpCount: hasLocal
        ? String(r.channelLinkUniqueIpCount ?? 0)
        : t3?.channelLinkUniqueIpCount || '0',
      newAgents: hasLocal ? String(r.newAgents ?? 0) : t3?.newAgents || '0',
      newMembersRegistered: String(r.registerCount ?? 0),
      firstDepositMembers: String(r.firstDepositCount ?? 0),
      loginMembers: hasLocal ? String(r.loginMembers ?? 0) : t3?.loginMembers || '0',
      depositMembers: String(r.depositUsers ?? 0),
      depositTimes: String(r.depositOrders ?? 0),
      withdrawMembers: String(r.withdrawUsers ?? 0),
      withdrawTimes: String(r.withdrawOrders ?? 0),
      bigPlayers: hasLocal ? String(r.bigPlayers ?? 0) : t3?.bigPlayers || '0',
      firstDepositAmount: fmt2(r.firstDepositAmount),
      totalDeposit: fmt2(r.totalDeposit),
      transferDeposit: hasLocal ? fmt2(r.transferDeposit) : t3?.transferDeposit || '0.00',
      thirdPartyDeposit: fmt2(r.totalDeposit),
      totalWithdraw: fmt2(r.totalWithdraw),
      transferWithdraw: hasLocal ? fmt2(r.transferWithdraw) : t3?.transferWithdraw || '0.00',
      depositWithdrawDiff: fmt2(r.depositWithdrawDiff),
      manualAdd: hasLocal ? fmt2(r.manualAdd) : t3?.manualAdd || '0.00',
      manualSub: hasLocal ? fmt2(r.manualSub) : t3?.manualSub || '0.00',
      gameBetMembers: hasLocal ? String(r.gameBetMembers ?? 0) : t3?.gameBetMembers || '0',
      gameEffectiveBet: hasLocal ? fmt2(r.gameEffectiveBet) : t3?.gameEffectiveBet || '0.00',
      gameKillRate: hasLocal ? r.gameKillRate || '0.00%' : t3?.gameKillRate || '0.00%',
      gameProfitLoss: hasLocal ? fmt2(r.gameProfitLoss) : t3?.gameProfitLoss || '0.00',
      gameBetSettlementNo: hasLocal
        ? fmt2(r.gameBetSettlementNo)
        : t3?.gameBetSettlementNo || '0.00',
      gameCapital: hasLocal ? fmt2(r.gameCapital) : t3?.gameCapital || '0.00',
      betToDepositRatio: hasLocal ? fmt2(r.betToDepositRatio) : t3?.betToDepositRatio || '0.00',
      commission: hasLocal ? fmt2(r.commission) : t3?.commission || '0.00',
      giftTotal: hasLocal ? fmt2(r.giftTotal) : t3?.giftTotal || '0.00',
      activityRewards: hasLocal ? fmt2(r.activityRewards) : t3?.activityRewards || '0.00',
      vipBackwater: hasLocal ? fmt2(r.vipBackwater) : t3?.vipBackwater || '0.00',
      vipRewards: hasLocal ? fmt2(r.vipRewards) : t3?.vipRewards || '0.00',
      rechargeGift: hasLocal ? fmt2(r.rechargeGift) : t3?.rechargeGift || '0.00',
      updateTime: (hasLocal ? r.rawUpdateTime : t3?.updateTime) || 'Tab5本地库',
      firstRechargeAndRegisterUserCount:
        hasLocal && Number(r.firstRechargeAndRegisterUserCount ?? 0) > 0
          ? Number(r.firstRechargeAndRegisterUserCount)
          : t3?.firstRechargeAndRegisterUserCount ?? 0,
      // 远程模式人工填写的列只读本机 Tab3，不用对方电脑的值
      adCost: isRemote.value ? manual?.adCost ?? null : t3?.adCost ?? null,
      otherTrafficCost: isRemote.value ? manual?.otherTrafficCost ?? null : t3?.otherTrafficCost ?? null,
      withdrawFee: isRemote.value ? manual?.withdrawFee ?? null : t3?.withdrawFee ?? null,
    }
  }).map(dailyOpToUsd)
})

const localDataCategoryRows = computed<Tab3DataCategoryRow[]>(() => {
  const localOps = props.localData?.dailyOps || []
  const localCatMap = new Map<string, any>()
  for (const c of props.localData?.dataCategories || []) {
    localCatMap.set(c.reportDate, c)
  }
  const t3CatMap = new Map<string, Tab3DataCategoryRow>()
  for (const c of tab3State.value?.dataCategoryHistory || []) {
    t3CatMap.set(c.reportDate, c)
  }

  return localOps.map((r) => {
    const lCat = localCatMap.get(r.reportDate)
    const t3Cat = t3CatMap.get(r.reportDate)
    const tasks: Record<number, Tab3RewardTaskCell> = {}
    let totalAmount = 0
    let totalClaimedAmount = 0
    // 数据端旧版本没有领取金额：整行都不带，报表二不显示、奖金表回退用赠送金额
    const hasClaimed = lCat?.totalClaimedAmount !== undefined
    for (const col of REWARD_TASK_COLUMNS) {
      const lCell = lCat?.tasks?.[col.taskType]
      const t3Cell = t3Cat?.tasks?.[col.taskType]
      const useLocalPatron = col.taskType === 15 && Boolean(lCell)
      const prizeAmount = toUsd(
        col.taskType === 15
          ? useLocalPatron
            ? Number(lCell?.prizeAmount ?? 0)
            : Number(t3Cell?.prizeAmount ?? 0)
          : Number(lCell?.prizeAmount ?? 0)
      )
      const claimedCount =
        col.taskType === 15
          ? useLocalPatron
            ? Number(lCell?.claimedCount ?? 0)
            : Number(t3Cell?.claimedCount ?? 0)
          : Number(lCell?.claimedCount ?? 0)
      const participantCount =
        col.taskType === 15
          ? useLocalPatron
            ? Number(lCell?.participantCount ?? 0)
            : Number(t3Cell?.participantCount ?? 0)
          : Number(lCell?.participantCount ?? 0)

      // 领取金额按领取时间算（养客 = 当天关闭的实际使用金额）
      const claimedAmount = hasClaimed ? toUsd(Number(lCell?.claimedAmount ?? 0)) : undefined

      tasks[col.taskType] = {
        taskType: col.taskType,
        taskLabel: col.label,
        prizeAmount: Number(prizeAmount.toFixed(2)),
        prizeAmountText: formatNumberWithCommas(Number(prizeAmount.toFixed(2))),
        claimedCount,
        participantCount,
        claimedAmount: claimedAmount === undefined ? undefined : Number(claimedAmount.toFixed(2)),
      }
      totalAmount += prizeAmount
      totalClaimedAmount += claimedAmount ?? 0
    }
    return {
      reportDate: r.reportDate,
      tasks,
      totalAmount: Number(totalAmount.toFixed(2)),
      totalClaimedAmount: hasClaimed ? Number(totalClaimedAmount.toFixed(2)) : undefined,
    }
  })
})

const localRechargeChannelRows = computed<Tab3RechargeChannelDayRow[]>(() => {
  const localOps = props.localData?.dailyOps || []
  const localChMap = new Map<string, any>()
  for (const ch of props.localData?.rechargeChannels || []) {
    localChMap.set(ch.reportDate, ch)
  }
  // 渠道按本地库这批日期里实际有拉单的渠道动态生成
  const activeChannels = collectRechargeChannels(props.localData?.rechargeChannels || [])

  return localOps.map((r) => {
    const lCh = localChMap.get(r.reportDate)
    const rawChannels = activeChannels.map((def) => {
      const found = findRechargeChannel<any>(lCh?.channels, def)
      return {
        tripartiteId: def.tripartiteId,
        channelName: def.channelName,
        orderCount: Number(found?.orderCount ?? 0),
        orderAmount: toUsd(Number(Number(found?.orderAmount ?? 0).toFixed(2))),
        successCount: Number(found?.successCount ?? 0),
        successAmount: toUsd(Number(Number(found?.successAmount ?? 0).toFixed(2))),
      }
    })
    const totalOrderCount = rawChannels.reduce((s, c) => s + c.orderCount, 0)
    const totalOrderAmount = Number(rawChannels.reduce((s, c) => s + c.orderAmount, 0).toFixed(2))
    const totalSuccessCount = rawChannels.reduce((s, c) => s + c.successCount, 0)
    const totalSuccessAmount = Number(
      rawChannels.reduce((s, c) => s + c.successAmount, 0).toFixed(2)
    )
    const channels = rawChannels.map((c) => ({
      ...c,
      orderCountRatio: totalOrderCount > 0 ? c.orderCount / totalOrderCount : 0,
      successRate: c.orderCount > 0 ? c.successCount / c.orderCount : 0,
      amountRatio: totalSuccessAmount > 0 ? c.successAmount / totalSuccessAmount : 0,
    }))
    return {
      reportDate: r.reportDate,
      channels,
      totalOrderCount,
      totalOrderAmount,
      totalSuccessCount,
      totalSuccessAmount,
    }
  })
})

const dailyOpComputedRows = computed(() => computeDailyOpRows(localDailyOpItems.value))
const dailyOpSummary = computed(() => computeDailyOpSummary(dailyOpComputedRows.value))
const bonusTableRows = computed(() =>
  computeBonusTableRows(dailyOpComputedRows.value, localDataCategoryRows.value, { useClaimed: true })
)
const bonusTableSummary = computed(() => computeBonusTableSummary(bonusTableRows.value))

const currentRawOpItem = computed<Tab3BackendDailyReportItem | null>(() => {
  const list = localDailyOpItems.value
  if (list.length === 0) return null
  if (selectedRawOpDate.value) {
    const found = list.find((r) => r.reportDate === selectedRawOpDate.value)
    if (found) return found
  }
  return list[0]
})

async function handleManualFieldBlur(payload: {
  reportDate: string
  field: 'adCost' | 'otherTrafficCost' | 'withdrawFee'
  event: Event
}) {
  const inputEl = payload.event.target as HTMLInputElement
  const rawStr = inputEl.value.trim()
  const parsed = rawStr === '' ? null : Number(rawStr.replace(/,/g, ''))
  const safeVal = parsed !== null && Number.isFinite(parsed) ? parsed : null

  const req: {
    reportDate: string
    adCost?: number | null
    otherTrafficCost?: number | null
    withdrawFee?: number | null
  } = { reportDate: payload.reportDate }
  req[payload.field] = safeVal

  if (isRemote.value) {
    if (window.browserAPI?.tab6) remoteManualFields.value = await window.browserAPI.tab6.updateManualFields(req)
    return
  }
  if (!window.browserAPI?.tab3?.updateDailyOpManual) return
  const updated = await window.browserAPI.tab3.updateDailyOpManual(req)
  if (updated) localTab3State.value = updated
}

function handleExportFourTabExcel() {
  if (dailyOpComputedRows.value.length === 0) return
  exportFourTabExcel({
    dailyOpRows: dailyOpComputedRows.value,
    dailyOpSummary: dailyOpSummary.value,
    dataCategoryHistory: localDataCategoryRows.value,
    bonusRows: bonusTableRows.value,
    bonusSummary: bonusTableSummary.value,
    rechargeChannelHistory: localRechargeChannelRows.value,
    startDate: props.startDate,
    endDate: props.endDate,
    usdNote: usdRate.value ? props.usdNote || `1 USD = ${usdRate.value}` : undefined,
  })
}

// ==================== 二、Tab5 vs Tab3 逐项对账对比数据（点击对比按钮后展示） ====================
const dailyCompareRows = computed(() => {
  const t5Map = new Map<string, any>()
  for (const r of props.localData?.dailyOps || []) {
    t5Map.set(r.reportDate, r)
  }
  const t3Map = new Map<string, any>()
  for (const r of tab3State.value?.dailyOpHistory || []) {
    if (r.reportDate >= props.startDate && r.reportDate <= props.endDate) {
      t3Map.set(r.reportDate, r)
    }
  }

  const dates = new Set<string>()
  for (const d of t3Map.keys()) dates.add(d)
  if (!onlyCachedInTab3.value) {
    for (const d of t5Map.keys()) dates.add(d)
  }

  return Array.from(dates)
    .sort((a, b) => b.localeCompare(a))
    .map((date) => {
      const t5 = t5Map.get(date)
      const t3 = t3Map.get(date)
      const t5Reg = Number(t5?.registerCount ?? 0)
      const t3Reg = t3 ? parseRawNum(t3.newMembersRegistered) : null
      const t5Fd = Number(t5?.firstDepositCount ?? 0)
      const t3Fd = t3 ? parseRawNum(t3.firstDepositMembers) : null
      const t5DepUsers = Number(t5?.depositUsers ?? 0)
      const t3DepUsers = t3 ? parseRawNum(t3.depositMembers) : null
      const t5DepAmt = Number(t5?.totalDeposit ?? 0)
      const t3DepAmt = t3 ? parseRawNum(t3.totalDeposit) : null
      const t5WdUsers = Number(t5?.withdrawUsers ?? 0)
      const t3WdUsers = t3 ? parseRawNum(t3.withdrawMembers) : null
      const t5WdAmt = Number(t5?.totalWithdraw ?? 0)
      const t3WdAmt = t3 ? parseRawNum(t3.totalWithdraw) : null
      const t5Diff = Number(t5?.depositWithdrawDiff ?? 0)
      const t3Diff = t3 ? parseRawNum(t3.depositWithdrawDiff) : null
      const t5Login = Number(t5?.loginMembers ?? 0)
      const t3Login = t3 ? parseRawNum(t3.loginMembers) : null
      const t5EffBet = Number(t5?.gameEffectiveBet ?? 0)
      const t3EffBet = t3 ? parseRawNum(t3.gameEffectiveBet) : null
      const t5GamePL = Number(t5?.gameProfitLoss ?? 0)
      const t3GamePL = t3 ? parseRawNum(t3.gameProfitLoss) : null

      return {
        date,
        hasTab3: Boolean(t3),
        hasLocalOp: Boolean(t5?.hasDailyOpReport),
        t5Reg,
        t3Reg,
        dReg: t3Reg !== null ? t5Reg - t3Reg : null,
        t5Fd,
        t3Fd,
        dFd: t3Fd !== null ? t5Fd - t3Fd : null,
        t5DepUsers,
        t3DepUsers,
        dDepUsers: t3DepUsers !== null ? t5DepUsers - t3DepUsers : null,
        t5DepAmt,
        t3DepAmt,
        dDepAmt: t3DepAmt !== null ? t5DepAmt - t3DepAmt : null,
        t5WdUsers,
        t3WdUsers,
        dWdUsers: t3WdUsers !== null ? t5WdUsers - t3WdUsers : null,
        t5WdAmt,
        t3WdAmt,
        dWdAmt: t3WdAmt !== null ? t5WdAmt - t3WdAmt : null,
        t5Diff,
        t3Diff,
        dDiff: t3Diff !== null ? t5Diff - t3Diff : null,
        t5Login,
        t3Login,
        dLogin: t3Login !== null ? t5Login - t3Login : null,
        t5EffBet,
        t3EffBet,
        dEffBet: t3EffBet !== null ? t5EffBet - t3EffBet : null,
        t5GamePL,
        t3GamePL,
        dGamePL: t3GamePL !== null ? t5GamePL - t3GamePL : null,
      }
    })
})

const availableCategoryDates = computed(() => {
  const s = new Set<string>()
  for (const r of tab3State.value?.dataCategoryHistory || []) {
    if (r.reportDate >= props.startDate && r.reportDate <= props.endDate) s.add(r.reportDate)
  }
  for (const r of props.localData?.dataCategories || []) s.add(r.reportDate)
  return Array.from(s).sort((a, b) => b.localeCompare(a))
})

const effectiveCategoryDate = computed(() => {
  if (selectedCategoryDate.value && availableCategoryDates.value.includes(selectedCategoryDate.value)) {
    return selectedCategoryDate.value
  }
  const t3Latest = (tab3State.value?.dataCategoryHistory || []).find(
    (r) => r.reportDate >= props.startDate && r.reportDate <= props.endDate
  )
  return t3Latest?.reportDate || availableCategoryDates.value[0] || ''
})

const categoryCompareRows = computed(() => {
  const d = effectiveCategoryDate.value
  if (!d) return []
  const t5Day = (props.localData?.dataCategories || []).find((r: any) => r.reportDate === d)
  const t3Day = (tab3State.value?.dataCategoryHistory || []).find((r) => r.reportDate === d)

  return REWARD_TASK_COLUMNS.map((col) => {
    const t5Cell = t5Day?.tasks?.[col.taskType]
    const t3Cell = t3Day?.tasks?.[col.taskType]
    const t5Amt = Number(t5Cell?.prizeAmount ?? 0)
    const t3Amt = t3Cell ? Number(t3Cell.prizeAmount ?? 0) : null
    const t5Claimed = Number(t5Cell?.claimedCount ?? 0)
    const t3Claimed = t3Cell ? Number(t3Cell.claimedCount ?? 0) : null
    const t5Part = Number(t5Cell?.participantCount ?? 0)
    const t3Part = t3Cell ? Number(t3Cell.participantCount ?? 0) : null
    return {
      taskType: col.taskType,
      label: col.headerTag ? `${col.label} (${col.headerTag})` : col.label,
      t5Amt,
      t3Amt,
      dAmt: t3Amt !== null ? t5Amt - t3Amt : null,
      t5Claimed,
      t3Claimed,
      dClaimed: t3Claimed !== null ? t5Claimed - t3Claimed : null,
      t5Part,
      t3Part,
      dPart: t3Part !== null ? t5Part - t3Part : null,
    }
  })
})

const channelCompareRows = computed(() => {
  const t5Map = new Map<string, any>()
  for (const r of props.localData?.rechargeChannels || []) t5Map.set(r.reportDate, r)
  const t3Map = new Map<string, any>()
  for (const r of tab3State.value?.rechargeChannelHistory || []) {
    if (r.reportDate >= props.startDate && r.reportDate <= props.endDate) {
      t3Map.set(r.reportDate, r)
    }
  }

  const dates = new Set<string>()
  for (const d of t3Map.keys()) dates.add(d)
  if (!onlyCachedInTab3.value) {
    for (const d of t5Map.keys()) dates.add(d)
  }

  const sortedDates = Array.from(dates).sort((a, b) => b.localeCompare(a))
  // 对比的渠道 = Tab5 与 Tab3 两边这些日期里有拉单的渠道并集
  const activeChannels = collectRechargeChannels(
    sortedDates.flatMap((d) => [t5Map.get(d), t3Map.get(d)].filter(Boolean))
  )

  const out: any[] = []
  for (const date of sortedDates) {
    const t5Channels = t5Map.get(date)?.channels || []
    const t3Channels = t3Map.get(date)?.channels || []
    for (const def of activeChannels) {
      const chName = def.channelName
      const c5 = findRechargeChannel<any>(t5Channels, def)
      const c3 = findRechargeChannel<any>(t3Channels, def)
      const t5Orders = Number(c5?.orderCount ?? 0)
      const t3Orders = c3 ? Number(c3.orderCount ?? 0) : null
      const t5Succ = Number(c5?.successCount ?? 0)
      const t3Succ = c3 ? Number(c3.successCount ?? 0) : null
      const t5Amt = Number(c5?.successAmount ?? 0)
      const t3Amt = c3 ? Number(c3.successAmount ?? 0) : null
      out.push({
        key: `${date}-${chName}`,
        date,
        channelName: chName,
        t5Orders,
        t3Orders,
        dOrders: t3Orders !== null ? t5Orders - t3Orders : null,
        t5Succ,
        t3Succ,
        dSucc: t3Succ !== null ? t5Succ - t3Succ : null,
        t5Rate: t5Orders > 0 ? t5Succ / t5Orders : 0,
        t3Rate: t3Orders && t3Orders > 0 && t3Succ !== null ? t3Succ / t3Orders : null,
        t5Amt,
        t3Amt,
        dAmt: t3Amt !== null ? t5Amt - t3Amt : null,
      })
    }
  }
  return out
})
</script>

<template>
  <!-- 顶部二级导航栏 -->
  <div class="subtab-bar">
    <button
      class="subtab-btn"
      :class="{ active: activeTopTab === 'fourTab' }"
      @click="activeTopTab = 'fourTab'"
    >
      📊 4-Tab 运营报表
    </button>
    <button
      class="subtab-btn"
      :class="{ active: activeTopTab === 'patron' }"
      @click="activeTopTab = 'patron'"
    >
      🎯 首充养客统计分析
    </button>
  </div>

  <!-- ==================== 菜单 1：4-Tab 运营报表（默认报表视图，可切换对账模式） ==================== -->
  <template v-if="activeTopTab === 'fourTab'">
    <!-- 默认视图：与 FourTabReportCard 一致的 4 张报表 -->
    <template v-if="!isCompareMode">
      <div class="panel-card">
        <div class="panel-header filter-header">
          <div class="inline-filters">
            <span>📊 本地 SQLite 4-Tab 运营报表</span>
            <span class="panel-note">
              当前展示 {{ dailyOpComputedRows.length }} 天（{{ startDate }} ~ {{ endDate }}）
            </span>
          </div>

          <div class="inline-filters">
            <button
              class="btn-mini export-btn"
              :disabled="dailyOpComputedRows.length === 0"
              title="导出与 Tab3 完全一致格式的 4-Tab Excel（后台日运营报表 / 数据分类 / 奖金表 / 充值渠道数据）"
              @click="handleExportFourTabExcel"
            >
              📥 导出 4-Tab Excel (.xlsx)
            </button>
            <button
              v-if="currentRawOpItem"
              class="btn-mini"
              @click="showRawOpMapping = !showRawOpMapping"
            >
              {{ showRawOpMapping ? '🔼 收起原始36项映射' : '📋 查看原始36项映射' }}
            </button>
            <button
              class="btn-mini compare-toggle-btn"
              title="切换到 Tab5 本地 SQLite 与 Tab3 缓存的逐项差值对账表"
              @click="isCompareMode = true; loadTab3Cache()"
            >
              ⚖️ 与 Tab3 对比
            </button>
          </div>
        </div>

        <div class="four-tab-body">
          <!-- 接口原始 36 项字段对应核对面板 -->
          <RawOpMappingPanel
            v-if="showRawOpMapping && currentRawOpItem"
            :item="currentRawOpItem"
            :history="localDailyOpItems"
            :selected-date="selectedRawOpDate || currentRawOpItem.reportDate"
            @update:selected-date="selectedRawOpDate = $event"
          />

          <!-- 报表一：后台日运营报表 -->
          <Report1DailyOpTable
            :rows="dailyOpComputedRows"
            :summary="dailyOpSummary"
            :selected-date="selectedRawOpDate"
            @update:selected-date="selectedRawOpDate = $event"
            @manual-blur="handleManualFieldBlur"
          />

          <!-- 报表二：数据分类 -->
          <Report2DataCategoryTable
            :history="localDataCategoryRows"
            show-claimed
            :selected-date="selectedRawOpDate"
            @update:selected-date="selectedRawOpDate = $event"
          />

          <!-- 报表三：奖金表 -->
          <Report3BonusTable
            :rows="bonusTableRows"
            :claimed="localDataCategoryRows.some((r) => r.totalClaimedAmount !== undefined)"
            :summary="bonusTableSummary"
            :selected-date="selectedRawOpDate"
            @update:selected-date="selectedRawOpDate = $event"
          />

          <!-- 报表四：充值渠道数据 -->
          <Report4RechargeChannelTable
            :rows="localRechargeChannelRows"
            :selected-date="selectedRawOpDate"
            @update:selected-date="selectedRawOpDate = $event"
          />
        </div>
      </div>
    </template>

    <!-- 对比视图：点击「⚖️ 与 Tab3 对比」后才展示 -->
    <div v-else class="panel-card">
      <div class="panel-header filter-header">
        <div class="inline-filters">
          <button
            class="btn-mini"
            @click="isCompareMode = false"
          >
            ← 返回 4-Tab 报表
          </button>
          <button
            class="tab-pill"
            :class="{ active: activeCompareSubTab === 'dailyOp' }"
            @click="activeCompareSubTab = 'dailyOp'"
          >
            ① 日运营报表对比
          </button>
          <button
            class="tab-pill"
            :class="{ active: activeCompareSubTab === 'category' }"
            @click="activeCompareSubTab = 'category'"
          >
            ② 数据分类(优惠)对比
          </button>
          <button
            class="tab-pill"
            :class="{ active: activeCompareSubTab === 'channel' }"
            @click="activeCompareSubTab = 'channel'"
          >
            ③ 充值渠道对比
          </button>
        </div>

        <div class="inline-filters">
          <label v-if="activeCompareSubTab !== 'category'" class="check-label">
            <input v-model="onlyCachedInTab3" type="checkbox" />
            仅看 Tab3 已缓存日期
          </label>
          <select
            v-else
            :value="effectiveCategoryDate"
            class="select-input"
            @change="selectedCategoryDate = ($event.target as HTMLSelectElement).value"
          >
            <option v-for="d in availableCategoryDates" :key="d" :value="d">
              {{ d }}
            </option>
          </select>
          <button v-if="!isRemote" class="btn-mini" :disabled="isLoadingTab3" @click="loadTab3Cache">
            {{ isLoadingTab3 ? '读取中...' : '↻ 刷新 Tab3 缓存' }}
          </button>
          <button
            class="btn-mini export-btn"
            :disabled="dailyOpComputedRows.length === 0"
            @click="handleExportFourTabExcel"
          >
            📥 导出 4-Tab Excel
          </button>
        </div>
      </div>

      <div class="compare-note">
        差值 Δ = <b>Tab5 本地 SQLite − Tab3 接口缓存</b>（绿色 0 表示完全一致；Tab3 缓存共
        {{ (tab3State?.dailyOpHistory || []).length }} 天日运营 /
        {{ (tab3State?.dataCategoryHistory || []).length }} 天数据分类 /
        {{ (tab3State?.rechargeChannelHistory || []).length }} 天渠道数据）
      </div>

      <!-- ① 日运营核心对比 -->
      <div v-if="activeCompareSubTab === 'dailyOp'" class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right">注册 (T5 / T3 / Δ)</th>
              <th class="text-right">首充 (T5 / T3 / Δ)</th>
              <th class="text-right">充值人数 (T5 / T3 / Δ)</th>
              <th class="text-right">充值总额 (T5 / T3 / Δ)</th>
              <th class="text-right">提现人数 (T5 / T3 / Δ)</th>
              <th class="text-right">提现总额 (T5 / T3 / Δ)</th>
              <th class="text-right">充提差 (T5 / T3 / Δ)</th>
              <th class="text-right">日活跃 (T5 / T3 / Δ)</th>
              <th class="text-right">有效投注 (T5 / T3 / Δ)</th>
              <th class="text-right">游戏盈亏 (T5 / T3 / Δ)</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="dailyCompareRows.length === 0">
              <td colspan="11" class="empty-cell">
                当前区间无对比数据（可取消勾选「仅看 Tab3 已缓存日期」或先在窗口 3 拉取对应日期）
              </td>
            </tr>
            <tr v-for="r in dailyCompareRows" :key="r.date">
              <td class="mono font-bold">{{ r.date }}</td>
              <td class="text-right mono">
                <div>{{ formatNumberWithCommas(r.t5Reg) }} / {{ r.t3Reg !== null ? formatNumberWithCommas(r.t3Reg) : '-' }}</div>
                <div v-if="r.dReg !== null" class="text-xs" :class="diffClass(r.dReg)">Δ {{ fmtDiff(r.dReg) }}</div>
              </td>
              <td class="text-right mono">
                <div>{{ formatNumberWithCommas(r.t5Fd) }} / {{ r.t3Fd !== null ? formatNumberWithCommas(r.t3Fd) : '-' }}</div>
                <div v-if="r.dFd !== null" class="text-xs" :class="diffClass(r.dFd)">Δ {{ fmtDiff(r.dFd) }}</div>
              </td>
              <td class="text-right mono">
                <div>{{ formatNumberWithCommas(r.t5DepUsers) }} / {{ r.t3DepUsers !== null ? formatNumberWithCommas(r.t3DepUsers) : '-' }}</div>
                <div v-if="r.dDepUsers !== null" class="text-xs" :class="diffClass(r.dDepUsers)">Δ {{ fmtDiff(r.dDepUsers) }}</div>
              </td>
              <td class="text-right mono">
                <div class="highlight-blue">{{ formatNumberWithCommas(r.t5DepAmt) }}</div>
                <div class="text-xs text-muted">T3: {{ r.t3DepAmt !== null ? formatNumberWithCommas(r.t3DepAmt) : '-' }}</div>
                <div v-if="r.dDepAmt !== null" class="text-xs" :class="diffClass(r.dDepAmt)">Δ {{ fmtDiff(r.dDepAmt) }}</div>
              </td>
              <td class="text-right mono">
                <div>{{ formatNumberWithCommas(r.t5WdUsers) }} / {{ r.t3WdUsers !== null ? formatNumberWithCommas(r.t3WdUsers) : '-' }}</div>
                <div v-if="r.dWdUsers !== null" class="text-xs" :class="diffClass(r.dWdUsers)">Δ {{ fmtDiff(r.dWdUsers) }}</div>
              </td>
              <td class="text-right mono">
                <div class="highlight-amber">{{ formatNumberWithCommas(r.t5WdAmt) }}</div>
                <div class="text-xs text-muted">T3: {{ r.t3WdAmt !== null ? formatNumberWithCommas(r.t3WdAmt) : '-' }}</div>
                <div v-if="r.dWdAmt !== null" class="text-xs" :class="diffClass(r.dWdAmt)">Δ {{ fmtDiff(r.dWdAmt) }}</div>
              </td>
              <td class="text-right mono">
                <div class="font-bold">{{ formatNumberWithCommas(r.t5Diff) }}</div>
                <div class="text-xs text-muted">T3: {{ r.t3Diff !== null ? formatNumberWithCommas(r.t3Diff) : '-' }}</div>
                <div v-if="r.dDiff !== null" class="text-xs" :class="diffClass(r.dDiff)">Δ {{ fmtDiff(r.dDiff) }}</div>
              </td>
              <td class="text-right mono">
                <div>{{ formatNumberWithCommas(r.t5Login) }} / {{ r.t3Login !== null ? formatNumberWithCommas(r.t3Login) : '-' }}</div>
                <div v-if="r.dLogin !== null" class="text-xs" :class="diffClass(r.dLogin)">Δ {{ fmtDiff(r.dLogin) }}</div>
              </td>
              <td class="text-right mono">
                <div class="highlight-purple">{{ formatNumberWithCommas(r.t5EffBet) }}</div>
                <div class="text-xs text-muted">T3: {{ r.t3EffBet !== null ? formatNumberWithCommas(r.t3EffBet) : '-' }}</div>
                <div v-if="r.dEffBet !== null" class="text-xs" :class="diffClass(r.dEffBet)">Δ {{ fmtDiff(r.dEffBet) }}</div>
              </td>
              <td class="text-right mono">
                <div :class="r.t5GamePL >= 0 ? 'text-emerald' : 'text-red'">{{ formatNumberWithCommas(r.t5GamePL) }}</div>
                <div class="text-xs text-muted">T3: {{ r.t3GamePL !== null ? formatNumberWithCommas(r.t3GamePL) : '-' }}</div>
                <div v-if="r.dGamePL !== null" class="text-xs" :class="diffClass(r.dGamePL)">Δ {{ fmtDiff(r.dGamePL) }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- ② 数据分类(优惠)对比 -->
      <div v-else-if="activeCompareSubTab === 'category'" class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>优惠分类 ({{ effectiveCategoryDate || '-' }})</th>
              <th class="text-right">Tab5 赠送金额</th>
              <th class="text-right">Tab3 赠送金额</th>
              <th class="text-right">金额差 Δ</th>
              <th class="text-right">Tab5 领取数</th>
              <th class="text-right">Tab3 领取数</th>
              <th class="text-right">领取差 Δ</th>
              <th class="text-right">Tab5 参与数</th>
              <th class="text-right">Tab3 参与数</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="categoryCompareRows.length === 0">
              <td colspan="9" class="empty-cell">暂无数据分类记录</td>
            </tr>
            <tr v-for="c in categoryCompareRows" :key="c.taskType">
              <td class="font-bold">{{ c.label }}</td>
              <td class="text-right mono highlight-purple">{{ formatNumberWithCommas(c.t5Amt) }}</td>
              <td class="text-right mono">{{ c.t3Amt !== null ? formatNumberWithCommas(c.t3Amt) : '-' }}</td>
              <td class="text-right mono" :class="c.dAmt !== null ? diffClass(c.dAmt) : 'text-muted'">
                {{ c.dAmt !== null ? fmtDiff(c.dAmt) : '-' }}
              </td>
              <td class="text-right mono">{{ formatNumberWithCommas(c.t5Claimed) }}</td>
              <td class="text-right mono">{{ c.t3Claimed !== null ? formatNumberWithCommas(c.t3Claimed) : '-' }}</td>
              <td class="text-right mono" :class="c.dClaimed !== null ? diffClass(c.dClaimed) : 'text-muted'">
                {{ c.dClaimed !== null ? fmtDiff(c.dClaimed) : '-' }}
              </td>
              <td class="text-right mono">{{ formatNumberWithCommas(c.t5Part) }}</td>
              <td class="text-right mono">{{ c.t3Part !== null ? formatNumberWithCommas(c.t3Part) : '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- ③ 充值渠道对比 -->
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th>充值渠道</th>
              <th class="text-right">拉单数 (T5 / T3 / Δ)</th>
              <th class="text-right">成功数 (T5 / T3 / Δ)</th>
              <th class="text-right">成功率 (T5 / T3)</th>
              <th class="text-right">成功金额 (T5 / T3 / Δ)</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="channelCompareRows.length === 0">
              <td colspan="6" class="empty-cell">当前区间无渠道对比数据</td>
            </tr>
            <tr v-for="ch in channelCompareRows" :key="ch.key">
              <td class="mono">{{ ch.date }}</td>
              <td class="font-bold">{{ ch.channelName }}</td>
              <td class="text-right mono">
                {{ formatNumberWithCommas(ch.t5Orders) }} / {{ ch.t3Orders !== null ? formatNumberWithCommas(ch.t3Orders) : '-' }}
                <span v-if="ch.dOrders !== null" class="text-xs" :class="diffClass(ch.dOrders)"> (Δ {{ fmtDiff(ch.dOrders) }})</span>
              </td>
              <td class="text-right mono">
                {{ formatNumberWithCommas(ch.t5Succ) }} / {{ ch.t3Succ !== null ? formatNumberWithCommas(ch.t3Succ) : '-' }}
                <span v-if="ch.dSucc !== null" class="text-xs" :class="diffClass(ch.dSucc)"> (Δ {{ fmtDiff(ch.dSucc) }})</span>
              </td>
              <td class="text-right mono text-emerald">
                {{ formatRatioValue(ch.t5Rate) }} / {{ ch.t3Rate !== null ? formatRatioValue(ch.t3Rate) : '-' }}
              </td>
              <td class="text-right mono">
                <span class="highlight-blue">{{ formatNumberWithCommas(ch.t5Amt) }}</span>
                <span class="text-xs text-muted"> / {{ ch.t3Amt !== null ? formatNumberWithCommas(ch.t3Amt) : '-' }}</span>
                <span v-if="ch.dAmt !== null" class="text-xs" :class="diffClass(ch.dAmt)"> (Δ {{ fmtDiff(ch.dAmt) }})</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </template>

  <!-- ==================== 菜单 2：首充养客统计分析（纯 Tab5 本地 SQLite 计算） ==================== -->
  <Tab5FirstDepositPatronPanel
    v-else
    :items="patronItems"
    :gift-cohort="patronGiftCohort"
    :usd-note="usdRate ? usdNote || `1 USD = ${usdRate}` : undefined"
    :remote="isRemote"
    :start-date="startDate"
    :end-date="endDate"
  />
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.subtab-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  flex-shrink: 0;
}
.patron-wrap {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
}
.subtab-btn {
  border: 1px solid transparent;
  background: transparent;
  color: #64748b;
  font-size: 12.5px;
  font-weight: 600;
  padding: 7px 14px;
  border-radius: 7px;
  cursor: pointer;
}
.subtab-btn:hover {
  background: #f1f5f9;
  color: #1e293b;
}
.subtab-btn.active {
  background: rgba(37, 99, 235, 0.22);
  border-color: rgba(59, 130, 246, 0.55);
  color: #0f172a;
}
.four-tab-body {
  padding: 12px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.check-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #334155;
  cursor: pointer;
}
.compare-note {
  padding: 8px 14px;
  font-size: 11.5px;
  color: #64748b;
  background: #ffffff;
  border-bottom: 1px solid #e2e8f0;
}
.export-btn {
  background: rgba(16, 185, 129, 0.16);
  border-color: rgba(16, 185, 129, 0.45);
  color: #059669;
  font-weight: 600;
}
.export-btn:hover:not(:disabled) {
  background: rgba(16, 185, 129, 0.28);
  color: #0f172a;
}
.compare-toggle-btn {
  background: rgba(245, 158, 11, 0.14);
  border-color: rgba(245, 158, 11, 0.45);
  color: #d97706;
  font-weight: 600;
}
.compare-toggle-btn:hover:not(:disabled) {
  background: rgba(245, 158, 11, 0.28);
  color: #0f172a;
}
</style>
