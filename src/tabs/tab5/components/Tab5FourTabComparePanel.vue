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
import type { Tab5OpAdjustment } from '../../../vite-env'
import {
  REWARD_TASK_COLUMNS,
  buildTab5RewardTaskColumns,
  formatNumberWithCommas,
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
    /** 养客 vs 非养客 留存对比（实时）；旧版本数据端没有 */
    patronRetention?: any[]
    /** 「活动领取」列里剩下没拆的活动名；旧版本数据端没有这个字段，也没按 taskSonType 拆 */
    otherActivityNames?: string[]
    /** 每日任务拆出来的列实际的任务名（列键 1029 等）；旧版本数据端没有 */
    splitColNames?: Record<number, string[]>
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
/** 报表二 / 奖金表的列：数据端是新版本时活动领取按 taskSonType 拆开，旧版本还用原来的列 */
const rewardColumns = computed(() =>
  Array.isArray(props.localData?.otherActivityNames)
    ? buildTab5RewardTaskColumns(props.localData.otherActivityNames, props.localData.splitColNames)
    : REWARD_TASK_COLUMNS
)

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
/** undefined = 数据端是旧版本，没有这张对比表 */
const patronRetention = computed(() =>
  Array.isArray(props.localData?.patronRetention) ? moneyDeepToUsd(props.localData!.patronRetention) : undefined
)

const isRemote = computed(() => props.remoteTab3 !== undefined)

const emit = defineEmits<{ (e: 'adjusted'): void }>()

// ===== 游戏输赢人工调整（剔除异常会员输赢）：存本地库单独的表，同步不覆盖；数据端已经按它改好了 =====
/** 所选范围内被调整过的日子（远程查看时也有，来自对方电脑） */
const adjustedDays = computed(() =>
  (props.localData?.dailyOps || [])
    .filter((r: any) => r?.opAdjustment)
    .map((r: any) => ({ reportDate: String(r.reportDate), adj: r.opAdjustment, profit: Number(r.gameProfitLoss ?? 0), bet: Number(r.gameEffectiveBet ?? 0), killRate: String(r.gameKillRate || '') }))
    .sort((a, b) => a.reportDate.localeCompare(b.reportDate))
)
const fmtMoney = (v: number) => formatNumberWithCommas(Number(Number(v).toFixed(2)))
const showAdjust = ref(false)
const adjList = ref<Tab5OpAdjustment[]>([])
const adjForm = ref({ reportDate: '', memberWin: '', effectiveBet: '', note: '' })
const adjMsg = ref('')
const adjSaving = ref(false)
async function openAdjust() {
  showAdjust.value = !showAdjust.value
  if (!showAdjust.value || !window.browserAPI?.tab5?.listOpAdjustments) return
  adjList.value = await window.browserAPI.tab5.listOpAdjustments()
  if (!adjForm.value.reportDate) adjForm.value.reportDate = props.endDate
}
const parseAmount = (s: string) => {
  const t = String(s ?? '').replace(/[,\s]/g, '')
  if (t === '') return 0
  const n = Number(t)
  return Number.isFinite(n) ? n : NaN
}
async function saveAdjust(input?: { reportDate: string; memberWin: number; effectiveBet: number; note: string }) {
  if (!window.browserAPI?.tab5?.setOpAdjustment) return
  const req = input ?? {
    reportDate: adjForm.value.reportDate,
    memberWin: parseAmount(adjForm.value.memberWin),
    effectiveBet: parseAmount(adjForm.value.effectiveBet),
    note: adjForm.value.note,
  }
  if (!req.reportDate) return void (adjMsg.value = '先选日期')
  if (Number.isNaN(req.memberWin) || Number.isNaN(req.effectiveBet)) return void (adjMsg.value = '金额只能填数字')
  adjSaving.value = true
  try {
    const res = await window.browserAPI.tab5.setOpAdjustment(req)
    if (!res) return
    adjList.value = res.list
    adjMsg.value = res.ok ? (input ? `已删除 ${req.reportDate} 的调整` : `已保存 ${req.reportDate}`) : res.error || '保存失败'
    if (res.ok) {
      if (!input) adjForm.value = { reportDate: req.reportDate, memberWin: '', effectiveBet: '', note: '' }
      emit('adjusted')
    }
  } finally {
    adjSaving.value = false
  }
}
function editAdjust(a: Tab5OpAdjustment) {
  adjForm.value = { reportDate: a.reportDate, memberWin: String(a.memberWin), effectiveBet: a.effectiveBet ? String(a.effectiveBet) : '', note: a.note }
}
function removeAdjust(a: Tab5OpAdjustment) {
  void saveAdjust({ reportDate: a.reportDate, memberWin: 0, effectiveBet: 0, note: '' })
}

// 顶部两大菜单：① 4-Tab 运营报表 ② 首充养客统计分析
const activeTopTab = ref<'fourTab' | 'patron'>('fourTab')
const showRawOpMapping = ref(false)
const selectedRawOpDate = ref('')

const localTab3State = ref<Tab3CustomState | null>(null)
// 下面只用到 tab3State 的三个报表历史字段，远程模式直接用对方电脑传来的
const tab3State = computed<Pick<Tab3CustomState, 'dailyOpHistory' | 'dataCategoryHistory' | 'rechargeChannelHistory'> | null>(() =>
  isRemote.value ? props.remoteTab3 ?? null : localTab3State.value
)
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
  localTab3State.value = await window.browserAPI.tab3.getState()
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

/** 报表二的比例分母：每天的充值人数（和报表一同一个数） */
const depositMembersByDate = computed<Record<string, number>>(() => {
  const m: Record<string, number> = {}
  for (const r of props.localData?.dailyOps || []) m[r.reportDate] = Number(r.depositUsers ?? 0)
  return m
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
    for (const col of rewardColumns.value) {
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
  computeBonusTableRows(dailyOpComputedRows.value, localDataCategoryRows.value, {
    useClaimed: true,
    columns: rewardColumns.value,
  })
)
const bonusTableSummary = computed(() => computeBonusTableSummary(bonusTableRows.value, rewardColumns.value))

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
    columns: rewardColumns.value,
    depositMembers: depositMembersByDate.value,
  })
}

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

  <!-- ==================== 菜单 1：4-Tab 运营报表 ==================== -->
  <template v-if="activeTopTab === 'fourTab'">
    <!-- 与 FourTabReportCard 一致的 4 张报表 -->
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
              v-if="!isRemote"
              class="btn-mini"
              title="剔除个别异常会员的游戏输赢（如某会员一天赢了几亿），存本地库单独的表，以后同步也不会冲掉"
              @click="openAdjust"
            >
              {{ showAdjust ? '🔼 收起输赢调整' : '🎮 游戏输赢调整' }}
            </button>
            <button
              v-if="currentRawOpItem"
              class="btn-mini"
              @click="showRawOpMapping = !showRawOpMapping"
            >
              {{ showRawOpMapping ? '🔼 收起原始36项映射' : '📋 查看原始36项映射' }}
            </button>
          </div>
        </div>

        <div class="four-tab-body">
          <!-- 游戏输赢人工调整：录入 / 列表 -->
          <div v-if="showAdjust && !isRemote" class="adj-box">
            <div class="adj-form">
              <input v-model="adjForm.reportDate" type="date" class="adj-input" />
              <input
                v-model="adjForm.memberWin"
                class="adj-input adj-num"
                placeholder="剔除会员输赢（会员赢填正数）"
                title="要剔除的会员输赢：会员赢填正数（如 400000000），会员输填负数；平台游戏输赢 = 后台值 + 它"
              />
              <input
                v-model="adjForm.effectiveBet"
                class="adj-input adj-num"
                placeholder="剔除有效投注（可不填）"
                title="这个会员当天的有效投注，填了会一起从有效投注里减掉，杀率按调整后重算"
              />
              <input v-model="adjForm.note" class="adj-input adj-note" placeholder="备注（如会员账号）" />
              <button class="btn-mini" :disabled="adjSaving" @click="saveAdjust()">保存</button>
              <span class="adj-hint">{{ adjMsg || '同一天再保存会覆盖；金额都填 0 = 删除' }}</span>
            </div>
            <table v-if="adjList.length" class="data-table adj-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th class="text-right">剔除会员输赢</th>
                  <th class="text-right">剔除有效投注</th>
                  <th>备注</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="a in adjList" :key="a.reportDate">
                  <td class="mono">{{ a.reportDate }}</td>
                  <td class="text-right mono">{{ fmtMoney(a.memberWin) }}</td>
                  <td class="text-right mono">{{ fmtMoney(a.effectiveBet) }}</td>
                  <td>{{ a.note }}</td>
                  <td class="text-right">
                    <button class="btn-mini" @click="editAdjust(a)">改</button>
                    <button class="btn-mini" :disabled="adjSaving" @click="removeAdjust(a)">删</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 被调整过的日子：表里已是调整后的数，这里列出后台原值 -->
          <div v-if="adjustedDays.length" class="adj-notice">
            <div v-for="d in adjustedDays" :key="d.reportDate">
              ⚠️ {{ d.reportDate }} 游戏输赢已人工调整：后台 {{ fmtMoney(d.adj.rawGameProfitLoss) }} → 表里 {{ fmtMoney(d.profit) }}
              （剔除会员输赢 {{ fmtMoney(d.adj.memberWin) }}<template v-if="d.adj.effectiveBet">；有效投注 {{ fmtMoney(d.adj.rawGameEffectiveBet) }} → {{ fmtMoney(d.bet) }}</template>；杀率 {{ d.adj.rawGameKillRate }} → {{ d.killRate }}）<template v-if="d.adj.note">　备注：{{ d.adj.note }}</template>
            </div>
          </div>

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
            :columns="rewardColumns"
            show-claimed
            :deposit-members="depositMembersByDate"
            :selected-date="selectedRawOpDate"
            @update:selected-date="selectedRawOpDate = $event"
          />

          <!-- 报表三：奖金表 -->
          <Report3BonusTable
            :rows="bonusTableRows"
            :columns="rewardColumns"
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

  <!-- ==================== 菜单 2：首充养客统计分析（纯 Tab5 本地 SQLite 计算） ==================== -->
  <Tab5FirstDepositPatronPanel
    v-else
    :items="patronItems"
    :gift-cohort="patronGiftCohort"
    :retention="patronRetention"
    :usd-note="usdRate ? usdNote || `1 USD = ${usdRate}` : undefined"
    :remote="isRemote"
    :start-date="startDate"
    :end-date="endDate"
  />
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.adj-box {
  padding: 10px 12px;
  margin-bottom: 10px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
}
.adj-form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.adj-input {
  height: 26px;
  padding: 0 6px;
  font-size: 12.5px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  background: #fff;
}
.adj-num {
  width: 200px;
}
.adj-note {
  width: 180px;
}
.adj-hint {
  font-size: 12px;
  color: #64748b;
}
.adj-table {
  margin-top: 8px;
}
.adj-notice {
  padding: 8px 12px;
  margin-bottom: 10px;
  font-size: 12.5px;
  line-height: 1.7;
  color: #92400e;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 8px;
}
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
</style>
