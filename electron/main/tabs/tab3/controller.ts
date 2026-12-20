import { ipcMain, session, type WebContentsView } from 'electron'
import {
  formatNowTimeText,
  readConfig,
  writeConfig,
  type Tab3SitePersistedCache,
} from '../../core/configStore'
import { PARTITION_NAME } from '../../core/cookieStore'
import { getTab1SiteProfile, type Tab1SiteId, type Tab1SiteProfile } from '../tab1/config'
import { executeTab2EncryptedRequest, TAB2_SAMPLE_TOKEN } from '../tab2/transportCrypto'

export type PatronStatusFilter = 'both' | 'condition_close' | 'manual_open' | 'all'

export interface Tab3PatronQueryConfig {
  startDate: string // UTC+7 YYYY-MM-DD (默认昨天)
  endDate: string // UTC+7 YYYY-MM-DD (默认昨天)
  agentId: string // 商户ID，如 106001 (md_idr)，留空表示全部商户
  pageSize: number // 每页拉取条数 (20 / 50 / 100)
  statusFilter: PatronStatusFilter // both=达成条件关闭+手动开启
}

export interface Tab3PatronLogRow {
  seq: number
  id: string
  opType: number
  opTypeText: string
  saveTimeStamp: number
  operationTimeUtc7: string
  operationTimeUtc7Full: string
  operationTimeUtc0: string
  agentId: number
  merchant: string
  platformId: string
  platformNickname: string
  playerId: string
  patronType: number
  patronSpeed: string
  presetAmount: string
  actualAmount: string
  betCount: string
  successBetCount: string
}

export interface Tab3DailyOperationRow {
  reportDate: string
  currencyDesc: string
  accountBalance: string
  channelLinkUniqueIpCount: string
  newAgents: string
  newMembersRegistered: string
  firstDepositMembers: string
  loginMembers: string
  depositMembers: string
  depositTimes: string
  withdrawMembers: string
  withdrawTimes: string
  bigPlayers: string
  firstDepositAmount: string
  totalDeposit: string
  transferDeposit: string
  totalWithdraw: string
  gameEffectiveBet?: string
  giftTotal?: string
}

export interface Tab3ProfitSummary {
  targetDate: string
  totalDepositAmount: number
  totalBetAmount: number
  turnoverMultiple: number
  activityPrizeAmount: number
  patronQuotaAmount: number
  secondPatronQuotaAmount?: number
  gameProfitAmount: number
  actualProfitAmount: number
  profitRate: number
}

export interface Tab3MatchedMemberDetail {
  seq: number
  userId: string
  account: string
  regTime: string
  firstRechargeTime: string
  firstRechargeMoney: string
  rechargeTimes: number
  withdrawTimes: number
  totalRecharge: string
  totalWithdraw: string
  patronSpeed: string
  presetAmount: number
  actualGiftAmount: number
  opTimeUtc7: string
  matchedScope: 'register' | 'firstRecharge' | 'lookup' | 'unmatched'
}

export interface Tab3UnmatchedFirstDepositUser {
  seq: number
  userId: string
  account: string
  registerSource: string
  registerChannelName: string
  regTime: string
  firstRechargeTime: string
  firstRechargeMoney: string
  rechargeTimes: number
  withdrawTimes: number
  totalRecharge: string
  totalWithdraw: string
  totalRechargeSubWithdraw: string
  totalBet: string
  totalBalance: string
  userTierName: string
  lastActiveTime: string
}

export interface Tab3Deposit2ThenWithdrawUser {
  seq: number
  userId: string
  account: string
  channelSource: string
  registerChannelName: string
  regTime: string
  firstRechargeTime: string
  firstRechargeMoney: string
  secondRechargeTime: string
  secondRechargeMoney: string
  firstWithdrawTime: string
  firstWithdrawMoney: string
  rechargeTimes: number
  withdrawTimes: number
  totalRecharge: string
  totalWithdraw: string
  patronSpeed: string
}

export interface Tab3MetricsGroup {
  matchedMemberCount: number
  withdrawCount: number
  withdrawRatio: number
  withdrawRedepositCount: number
  withdrawRedepositRatio: number
  deposit2Count: number
  deposit2Ratio: number
  deposit3Count: number
  deposit3Ratio: number
  deposit2ThenFirstWithdrawCount?: number
  deposit2ThenFirstWithdrawRatio?: number
}

export interface Tab3ReportAnalysisResult {
  targetDate: string
  agentId: string
  firstDepositCount: number
  patronManualOpenCount: number
  patronUniqueUserCount: number
  actualGiftAmountTotal: number
  presetGiftAmountTotal: number
  secondDepositPatronAmountTotal?: number
  conditionCloseAllGiftTotal: number
  registerTotalCount: number
  byRegisterOnly: Tab3MetricsGroup
  byFirstAndRegister: Tab3MetricsGroup
  byAllManualOpen: Tab3MetricsGroup
  profitSummary: Tab3ProfitSummary
  dailyReportRow: Tab3DailyOperationRow | null
  memberDetails: Tab3MatchedMemberDetail[]
  unmatchedFirstDepositUsers?: Tab3UnmatchedFirstDepositUser[]
  deposit2ThenFirstWithdrawCount?: number
  deposit2ThenFirstWithdrawRatio?: number
  deposit2ThenWithdrawUsers?: Tab3Deposit2ThenWithdrawUser[]
}

export interface Tab3BackendDailyReportItem {
  reportDate: string
  currencyDesc: string
  accountBalance: string
  balanceChange: string
  channelLinkUniqueIpCount: string
  newAgents: string
  newMembersRegistered: string
  firstDepositMembers: string
  loginMembers: string
  depositMembers: string
  depositTimes: string
  withdrawMembers: string
  withdrawTimes: string
  bigPlayers: string
  firstDepositAmount: string
  totalDeposit: string
  transferDeposit: string
  thirdPartyDeposit: string
  totalWithdraw: string
  transferWithdraw: string
  depositWithdrawDiff: string
  manualAdd: string
  manualSub: string
  gameBetMembers: string
  gameEffectiveBet: string
  gameKillRate: string
  gameProfitLoss: string
  gameBetSettlementNo: string
  gameCapital: string
  betToDepositRatio: string
  commission: string
  giftTotal: string
  activityRewards: string
  vipBackwater: string
  vipRewards: string
  rechargeGift: string
  updateTime: string
  firstRechargeAndRegisterUserCount: number
  adCost: number | null
  otherTrafficCost: number | null
  withdrawFee: number | null
}

/** 只有人工填写列的空报表行（其余数字为 0，等 Tab3 拉报表时补齐） */
function emptyDailyOpItem(reportDate: string): Tab3BackendDailyReportItem {
  const zero = '0.00'
  return {
    reportDate,
    currencyDesc: '印尼盾',
    accountBalance: zero,
    balanceChange: zero,
    channelLinkUniqueIpCount: '0',
    newAgents: '0',
    newMembersRegistered: '0',
    firstDepositMembers: '0',
    loginMembers: '0',
    depositMembers: '0',
    depositTimes: '0',
    withdrawMembers: '0',
    withdrawTimes: '0',
    bigPlayers: '0',
    firstDepositAmount: zero,
    totalDeposit: zero,
    transferDeposit: zero,
    thirdPartyDeposit: zero,
    totalWithdraw: zero,
    transferWithdraw: zero,
    depositWithdrawDiff: zero,
    manualAdd: zero,
    manualSub: zero,
    gameBetMembers: '0',
    gameEffectiveBet: zero,
    gameKillRate: '0.00%',
    gameProfitLoss: zero,
    gameBetSettlementNo: zero,
    gameCapital: zero,
    betToDepositRatio: zero,
    commission: zero,
    giftTotal: zero,
    activityRewards: zero,
    vipBackwater: zero,
    vipRewards: zero,
    rechargeGift: zero,
    updateTime: '-',
    firstRechargeAndRegisterUserCount: 0,
    adCost: null,
    otherTrafficCost: null,
    withdrawFee: null,
  }
}

export interface Tab3RewardTaskCell {
  taskType: number
  taskLabel: string
  prizeAmount: number
  prizeAmountText: string
  claimedCount: number
  participantCount: number
}

export interface Tab3DataCategoryRow {
  reportDate: string
  totalAmount: number
  tasks: Record<number, Tab3RewardTaskCell>
}

export interface Tab3ChannelRechargeItem {
  tripartiteId: string
  channelName: string
  orderCount: number
  orderAmount: number
  successCount: number
  successAmount: number
}

export interface Tab3RechargeChannelDayRow {
  reportDate: string
  channels: Tab3ChannelRechargeItem[]
}

export const RECHARGE_CHANNELS: { tripartiteId: string; channelName: string }[] = [
  { tripartiteId: '1000017', channelName: 'BANKPAY' },
  { tripartiteId: '1000016', channelName: 'TARSPAY' },
  { tripartiteId: '1000015', channelName: 'YPAY' },
  { tripartiteId: '1000013', channelName: 'Cas9' },
]

export interface RewardTaskTypeDef {
  /** 存储在 tasks map 中的唯一键（普通类型即 taskType，子类型如 6-53 用 653） */
  key: number
  /** 请求 /rewardRecord/list 时的 taskType */
  taskType: number
  /** 请求 /rewardRecord/list 时的 taskSonType（可选） */
  taskSonType?: number
  /** 是否需要从父 taskType（如活动领取 6）中扣减金额 */
  deductFromKey?: number
  /** 统计领取/参与人数时跳过这些子类型的记录（子项单独成列，按人去重不能直接相减） */
  excludeSonTypes?: number[]
  label: string
}

/** 奖励记录的子类型：优先用数字 taskSonType，后台有时只返回名称 */
function parseRewardSonType(item: any): number {
  const n = Number(item?.taskSonType)
  if (n > 0) return n
  const name = String(item?.taskSonType ?? item?.taskSonTypeName ?? '')
  if (name.includes('天降宝箱') || name.includes('神秘彩金宝箱')) return 53
  if (name.includes('超级加倍')) return 52
  return 0
}

export const REWARD_TASK_TYPES: RewardTaskTypeDef[] = [
  { key: 2, taskType: 2, label: 'VIP领取' },
  { key: 6, taskType: 6, excludeSonTypes: [53, 52], label: '活动领取' },
  { key: 653, taskType: 6, taskSonType: 53, deductFromKey: 6, label: '天降宝箱' },
  { key: 652, taskType: 6, taskSonType: 52, deductFromKey: 6, label: '超级加倍' },
  { key: 7, taskType: 7, label: '代理佣金' },
  { key: 8, taskType: 8, label: '返水领取' },
  { key: 9, taskType: 9, label: '任务中心-新人' },
  { key: 10, taskType: 10, label: '任务中心-每日' },
  { key: 11, taskType: 11, label: '任务中心-每周' },
  { key: 12, taskType: 12, label: '利息宝' },
  { key: 13, taskType: 13, label: '公告' },
  { key: 14, taskType: 14, label: 'APP下载奖励' },
]

const OP_TYPE_TEXT_MAP: Record<number, string> = {
  0: '自动开启',
  1: '手动开启',
  2: '手动关闭',
  3: '达成条件关闭',
  4: '超时关闭',
}

const PATRON_SPEED_TEXT_MAP: Record<number, string> = {
  0: '快速养客',
  1: '慢速养客',
  2: '极速养客',
}

const TAB1_FALLBACK_COOKIE =
  'cookiename=cookievalue; CF_AppSession=77fa780184db6038; CF_Authorization=eyJhbGciOiJSUzI1NiIsImtpZCI6Ijk5MDViNTI0MGU0NDk1Y2ZjMjc4YjJhYjg2NTU3MTdhNmZkMGNkMzRjZmFlODQ0NGJhN2Y4MzJkNGZmMWE3YTcifQ.eyJhdWQiOlsiMzExNmZmZmY1NTc0MWRlZDk1ZWE0OGViMzZhYTZmNTgxMmE5Y2NkNmU2MjMwNjA2ZDlkMTcwNzM1OWVkNGU5YSJdLCJlbWFpbCI6Im5jYzM5MTA2QGdtYWlsLmNvbSIsImV4cCI6MTc5NzA5MjA4NCwiaWF0IjoxNzk0NDY0MDg0LCJuYmYiOjE3OTQ0NjQwODQsImlzcyI6Imh0dHBzOi8vbWRnYXRlLmNsb3VkZmxhcmVhY2Nlc3MuY29tIiwidHlwZSI6ImFwcCIsImlkZW50aXR5X25vbmNlIjoiaFM4bnRvZ0JHcWo0eDJMRyIsInN1YiI6IjBlMjQ2NDg3LTI1ZjMtNTJhMS1iZDhhLTlkNjlmMDJmNGQzNCIsImhfSU5URVJOQUxfRE9fTk9UX1VTRSI6IjIwMS1wcm9kLXN5cy01ZmZnMmJwaG5iM2kwd204LnhtN2hlanJxZWYuY29tIiwiY291bnRyeSI6IktIIiwicG9saWN5X2lkIjoiNGRjOTgxNTUtNGUyOC00MTgyLWFmZTAtN2FkNTM0MjkzNWZiIn0.SsYTMaCRYEzlTEy2h_tvlVkyJx-2aNcYsqObgJ6frVl50RJPCz1U3LXb97PEzD-MJarJ4fERU4Uvp1j6fzGgS4On7qLStIplrcJnV0jeWo2JO-gO7W1kqG5mLrZdniNLUp7BePHrNis9Lal-jBGG8vY40VX-UQqR3kYdwIlDpO9OF7EoZqny3r5zVBW3Bx2IplamAemngSoN2Otp4KPCE2l1y3Ep8qqJ3pE7QIuAdWnqZ5KjCCQtjizIjvGnDTzQ4Hql845U_czMpvn4gmcutkB1C2AswmbNDOD7sv3Fhxzchwy15RuubHukSvjhxZec8V9og1Offwxd8GjifLMufg; lang=zh-CN; JSESSIONID=f7084b46-af9b-4c67-93ba-88f7d0fd1837'

/**
 * 获取当前 UTC+7 下的日期字符串 (YYYY-MM-DD)，offsetDays=-1 表示昨天
 */
export function getUtc7DateString(offsetDays = -1): string {
  const utc7Ms = Date.now() + 7 * 3600 * 1000 + offsetDays * 86400 * 1000
  const d = new Date(utc7Ms)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

/**
 * 将 Unix 秒级时间戳格式化为指定时区偏移 (如 UTC+7 或 UTC+0) 的时间文本
 */
export function formatTimestampWithOffset(
  tsSec: number,
  offsetHours: number,
  withSeconds = false
): string {
  if (!tsSec || !Number.isFinite(tsSec)) return '-'
  const d = new Date((tsSec + offsetHours * 3600) * 1000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  return withSeconds ? `${yyyy}/${mm}/${dd} ${hh}:${mi}:${ss}` : `${yyyy}/${mm}/${dd} ${hh}:${mi}`
}

/**
 * 格式化金额字段 (接口原始数值除以 10000，保留两位小数并附带币种，如 "50,000.00 IDR")
 */
export function formatPatronCurrencyAmount(
  rawAmount: number | string | null | undefined,
  currencyName: string | undefined,
  dashForZero: boolean
): string {
  const num = Number(rawAmount ?? 0)
  if (!Number.isFinite(num) || (dashForZero && num === 0)) {
    return '-'
  }
  const formatted = (num / 10000).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return currencyName ? `${formatted} ${currencyName}` : formatted
}

/**
 * 解析 UTC+7 日期 (YYYY-MM-DD) 的 00:00:00 与 23:59:59 对应的秒级 Unix 时间戳
 */
export function parseUtc7DayBounds(startDateStr: string, endDateStr: string): {
  utc7StartTs: number
  utc7EndTs: number
  utc7RangeText: string
  utc0RangeText: string
} {
  const cleanStart = /^\d{4}-\d{2}-\d{2}$/.test(startDateStr)
    ? startDateStr
    : getUtc7DateString(-1)
  const cleanEnd = /^\d{4}-\d{2}-\d{2}$/.test(endDateStr) ? endDateStr : cleanStart

  const startMs = Date.parse(`${cleanStart}T00:00:00+07:00`)
  const endMs = Date.parse(`${cleanEnd}T23:59:59+07:00`)

  const utc7StartTs = Math.floor(startMs / 1000)
  const utc7EndTs = Math.floor(endMs / 1000)

  return {
    utc7StartTs,
    utc7EndTs,
    utc7RangeText: `${formatTimestampWithOffset(utc7StartTs, 7, true)} ~ ${formatTimestampWithOffset(utc7EndTs, 7, true)} (UTC+7)`,
    utc0RangeText: `${formatTimestampWithOffset(utc7StartTs, 0, true)} ~ ${formatTimestampWithOffset(utc7EndTs, 0, true)} (UTC+0)`,
  }
}

function computeMetricsGroup(users: any[], denominatorCount: number): Tab3MetricsGroup {
  const base = denominatorCount > 0 ? denominatorCount : 1
  const withdrawUsers = users.filter((u) => Number(u?.withdrawTimes ?? 0) >= 1)
  const withdrawRedepositUsers = withdrawUsers.filter((u) => Number(u?.rechargeTimes ?? 0) >= 2)
  const deposit2Users = users.filter((u) => Number(u?.rechargeTimes ?? 0) >= 2)
  const deposit3Users = users.filter((u) => Number(u?.rechargeTimes ?? 0) >= 3)

  const withdrawCount = withdrawUsers.length
  const withdrawRedepositCount = withdrawRedepositUsers.length
  const deposit2Count = deposit2Users.length
  const deposit3Count = deposit3Users.length

  return {
    matchedMemberCount: users.length,
    withdrawCount,
    withdrawRatio: denominatorCount > 0 ? Number((withdrawCount / base).toFixed(4)) : 0,
    withdrawRedepositCount,
    withdrawRedepositRatio:
      withdrawCount > 0 ? Number((withdrawRedepositCount / withdrawCount).toFixed(4)) : 0,
    deposit2Count,
    deposit2Ratio: denominatorCount > 0 ? Number((deposit2Count / base).toFixed(4)) : 0,
    deposit3Count,
    deposit3Ratio: denominatorCount > 0 ? Number((deposit3Count / base).toFixed(4)) : 0,
  }
}

export class Tab3Controller {
  private notifyRenderer: (channel: string, payload: any) => void
  private tokenResolver: () => Promise<string>
  private tab1ViewGetter: () => WebContentsView | null
  private siteProfileGetter: () => Tab1SiteProfile
  private currentSiteId: Tab1SiteId = '201'
  private abortCurrentFetch = false
  private abortCurrentAnalysis = false

  public state = {
    notes: '',
    lastActionText: '待查询 (展开面板点击搜索后拉取)',
    queryConfig: {
      startDate: getUtc7DateString(-1),
      endDate: getUtc7DateString(-1),
      agentId: '106001',
      pageSize: 50,
      statusFilter: 'both' as PatronStatusFilter,
    },
    isFetching: false,
    currentPage: 0,
    totalPages: 0,
    apiTotalCount: 0,
    fetchedRawCount: 0,
    matchedCount: 0,
    conditionCloseCount: 0,
    manualOpenCount: 0,
    utc7RangeText: '',
    utc0RangeText: '',
    lastFetchTimeText: '',
    errorMessage: '',
    rows: [] as Tab3PatronLogRow[],

    // 2.xlsx 综合报表分析状态
    isAnalyzingReport: false,
    analysisStepText: '待查询 (点击搜索后拉取 Tab 1 与 Tab 2 数据)',
    analysisProgressPercent: 0,
    analysisError: '',
    analysisResult: null as Tab3ReportAnalysisResult | null,
    analysisHistory: [] as Tab3ReportAnalysisResult[],

    // 4-Tab 综合运营报表 - Tab 1: 后台日运营报表, Tab 2: 数据分类, Tab 4: 充值渠道数据
    isFetchingDailyOpReport: false,
    dailyOpStepText: '待查询 (选择日期范围点击搜索拉取运营报表、留存报表、数据分类与充值渠道数据)',
    dailyOpError: '',
    dailyOpHistory: [] as Tab3BackendDailyReportItem[],
    dataCategoryHistory: [] as Tab3DataCategoryRow[],
    rechargeChannelHistory: [] as Tab3RechargeChannelDayRow[],
  }

  constructor(
    notifyRenderer: (channel: string, payload: any) => void,
    tokenResolver?: () => Promise<string>,
    tab1ViewGetter?: () => WebContentsView | null,
    siteProfileGetter?: () => Tab1SiteProfile
  ) {
    this.notifyRenderer = notifyRenderer
    this.tokenResolver = tokenResolver || (async () => TAB2_SAMPLE_TOKEN)
    this.tab1ViewGetter = tab1ViewGetter || (() => null)
    this.siteProfileGetter = siteProfileGetter || (() => getTab1SiteProfile('201'))
    const initialProfile = this.siteProfileGetter()
    this.currentSiteId = initialProfile.id
    this.loadPersistedState(initialProfile)
    const bounds = parseUtc7DayBounds(
      this.state.queryConfig.startDate,
      this.state.queryConfig.endDate
    )
    this.state.utc7RangeText = bounds.utc7RangeText
    this.state.utc0RangeText = bounds.utc0RangeText
    this.registerIpcHandlers()
  }

  private readSiteCache(siteId: Tab1SiteId): Tab3SitePersistedCache {
    const data = readConfig()
    if (siteId === '201') {
      return {
        notes: data.tab3Notes,
        queryConfig: data.tab3QueryConfig,
        analysisCacheVersion: data.tab3AnalysisCacheVersion,
        analysisHistory: data.tab3AnalysisHistory,
        dailyOpHistory: data.tab3DailyOpHistory,
        dataCategoryHistory: data.tab3DataCategoryHistory,
        rechargeChannelHistory: data.tab3RechargeChannelHistory,
      }
    }
    return data.tab3SiteCaches?.[siteId] || {}
  }

  private writeSiteCache(siteId: Tab1SiteId, cache: Tab3SitePersistedCache): void {
    if (siteId === '201') {
      writeConfig({
        tab3Notes: cache.notes,
        tab3QueryConfig: cache.queryConfig,
        tab3AnalysisCacheVersion: cache.analysisCacheVersion,
        tab3AnalysisHistory: cache.analysisHistory,
        tab3DailyOpHistory: cache.dailyOpHistory,
        tab3DataCategoryHistory: cache.dataCategoryHistory,
        tab3RechargeChannelHistory: cache.rechargeChannelHistory,
      })
      return
    }
    const data = readConfig()
    const nextCaches = { ...(data.tab3SiteCaches || {}) }
    nextCaches[siteId] = cache
    writeConfig({ tab3SiteCaches: nextCaches })
  }

  /** 某个站点保存的后台报表历史；当前站点直接取内存里的最新值，另一个站点读持久化缓存 */
  public getReportHistories(siteId: Tab1SiteId) {
    const src = siteId === this.currentSiteId ? this.state : this.readSiteCache(siteId)
    return {
      dailyOpHistory: src.dailyOpHistory || [],
      dataCategoryHistory: src.dataCategoryHistory || [],
      rechargeChannelHistory: src.rechargeChannelHistory || [],
    }
  }

  public onSiteChanged(profile: Tab1SiteProfile): void {
    if (this.currentSiteId !== profile.id) {
      this.saveState(this.currentSiteId)
    }
    this.abortCurrentFetch = true
    this.abortCurrentAnalysis = true
    this.currentSiteId = profile.id
    this.loadPersistedState(profile)
    this.broadcastState()
  }

  public loadPersistedState(profileOverride?: Tab1SiteProfile): void {
    const activeProfile = profileOverride || this.siteProfileGetter()
    this.currentSiteId = activeProfile.id
    const siteData = this.readSiteCache(activeProfile.id)

    // 先重置内存态，确保切换站点时不会残留上一个站的缓存数据
    this.state.notes = typeof siteData.notes === 'string' ? siteData.notes : ''
    this.state.lastActionText = '待查询 (展开面板点击搜索后拉取)'
    this.state.isFetching = false
    this.state.currentPage = 0
    this.state.totalPages = 0
    this.state.apiTotalCount = 0
    this.state.fetchedRawCount = 0
    this.state.matchedCount = 0
    this.state.conditionCloseCount = 0
    this.state.manualOpenCount = 0
    this.state.lastFetchTimeText = ''
    this.state.errorMessage = ''
    this.state.rows = []

    this.state.isAnalyzingReport = false
    this.state.analysisStepText = `待查询 (${activeProfile.shortLabel} · 点击搜索后拉取 Tab 1 与 Tab 2 数据)`
    this.state.analysisProgressPercent = 0
    this.state.analysisError = ''
    this.state.analysisResult = null
    this.state.analysisHistory = []

    this.state.isFetchingDailyOpReport = false
    this.state.dailyOpStepText = `待查询 (${activeProfile.shortLabel} · 选择日期范围点击搜索拉取运营报表、留存报表、数据分类与充值渠道数据)`
    this.state.dailyOpError = ''
    this.state.dailyOpHistory = []
    this.state.dataCategoryHistory = []
    this.state.rechargeChannelHistory = []

    if (siteData.queryConfig && typeof siteData.queryConfig === 'object') {
      const saved = siteData.queryConfig
      this.state.queryConfig = {
        startDate: getUtc7DateString(-1),
        endDate: getUtc7DateString(-1),
        agentId: activeProfile.agentIdText,
        pageSize: Number(saved.pageSize) || 50,
        statusFilter: (saved.statusFilter as PatronStatusFilter) || 'both',
      }
    } else {
      this.state.queryConfig = {
        startDate: getUtc7DateString(-1),
        endDate: getUtc7DateString(-1),
        agentId: activeProfile.agentIdText,
        pageSize: 50,
        statusFilter: 'both',
      }
    }
    // 一次性清理旧版 (/v2/user/getUserPatronControlLogList) 的核心报表缓存数据，切换至 /v2/user/rtpControl V2 版本
    if (siteData.analysisCacheVersion && siteData.analysisCacheVersion !== 'rtpControl_v2') {
      this.state.analysisHistory = []
      this.state.analysisResult = null
      this.writeSiteCache(activeProfile.id, {
        ...siteData,
        analysisCacheVersion: 'rtpControl_v2',
        analysisHistory: [],
      })
    } else if (Array.isArray(siteData.analysisHistory) && siteData.analysisHistory.length > 0) {
      // 按日期倒序排列并去重
      const seen = new Set<string>()
      const validHistory: Tab3ReportAnalysisResult[] = []
      for (const item of siteData.analysisHistory) {
        if (item && typeof item.targetDate === 'string' && !seen.has(item.targetDate)) {
          seen.add(item.targetDate)
          validHistory.push(item)
        }
      }
      validHistory.sort((a, b) => b.targetDate.localeCompare(a.targetDate))
      this.state.analysisHistory = validHistory
      const yesterday = getUtc7DateString(-1)
      this.state.analysisResult =
        validHistory.find((h) => h.targetDate === yesterday) || validHistory[0] || null
      if (this.state.analysisResult) {
        this.state.analysisStepText = `已加载 ${activeProfile.id} 站点缓存数据 (共缓存 ${validHistory.length} 天，点击搜索可重新分析覆盖)`
      }
    }
    if (Array.isArray(siteData.dailyOpHistory) && siteData.dailyOpHistory.length > 0) {
      const seenDates = new Set<string>()
      const validOpHistory: Tab3BackendDailyReportItem[] = []
      for (const item of siteData.dailyOpHistory) {
        if (item && typeof item.reportDate === 'string' && !seenDates.has(item.reportDate)) {
          seenDates.add(item.reportDate)
          validOpHistory.push(item)
        }
      }
      validOpHistory.sort((a, b) => b.reportDate.localeCompare(a.reportDate))
      this.state.dailyOpHistory = validOpHistory
      if (validOpHistory.length > 0) {
        this.state.dailyOpStepText = `已加载 ${activeProfile.id} 站点本地缓存 (共缓存 ${validOpHistory.length} 天数据，点击搜索可拉取或覆盖最新数据)`
      }
    }
    if (Array.isArray(siteData.dataCategoryHistory) && siteData.dataCategoryHistory.length > 0) {
      const seenCatDates = new Set<string>()
      const validCatHistory: Tab3DataCategoryRow[] = []
      for (const item of siteData.dataCategoryHistory) {
        if (item && typeof item.reportDate === 'string' && !seenCatDates.has(item.reportDate)) {
          seenCatDates.add(item.reportDate)
          validCatHistory.push(item)
        }
      }
      validCatHistory.sort((a, b) => b.reportDate.localeCompare(a.reportDate))
      this.state.dataCategoryHistory = validCatHistory
    }
    if (
      Array.isArray(siteData.rechargeChannelHistory) &&
      siteData.rechargeChannelHistory.length > 0
    ) {
      const seenChDates = new Set<string>()
      const validChHistory: Tab3RechargeChannelDayRow[] = []
      for (const item of siteData.rechargeChannelHistory) {
        if (item && typeof item.reportDate === 'string' && !seenChDates.has(item.reportDate)) {
          seenChDates.add(item.reportDate)
          validChHistory.push(item)
        }
      }
      validChHistory.sort((a, b) => b.reportDate.localeCompare(a.reportDate))
      this.state.rechargeChannelHistory = validChHistory
    }
  }

  public saveState(siteIdOverride?: Tab1SiteId): void {
    const targetSiteId = siteIdOverride || this.currentSiteId
    // 缓存统计表与盈利表数据时剥离庞大的 memberDetails 明细数组，保证本地缓存体积小、读写快
    const compactHistory = this.state.analysisHistory.slice(0, 365).map((item) => ({
      ...item,
      memberDetails: [],
    }))
    this.writeSiteCache(targetSiteId, {
      notes: this.state.notes,
      queryConfig: this.state.queryConfig,
      analysisCacheVersion: 'rtpControl_v2',
      analysisHistory: compactHistory,
      dailyOpHistory: this.state.dailyOpHistory.slice(0, 365),
      dataCategoryHistory: this.state.dataCategoryHistory.slice(0, 365),
      rechargeChannelHistory: this.state.rechargeChannelHistory.slice(0, 365),
    })
  }

  public getPayload() {
    return {
      notes: this.state.notes,
      lastActionText: this.state.lastActionText,
      queryConfig: this.state.queryConfig,
      isFetching: this.state.isFetching,
      currentPage: this.state.currentPage,
      totalPages: this.state.totalPages,
      apiTotalCount: this.state.apiTotalCount,
      fetchedRawCount: this.state.fetchedRawCount,
      matchedCount: this.state.matchedCount,
      conditionCloseCount: this.state.conditionCloseCount,
      manualOpenCount: this.state.manualOpenCount,
      utc7RangeText: this.state.utc7RangeText,
      utc0RangeText: this.state.utc0RangeText,
      lastFetchTimeText: this.state.lastFetchTimeText,
      errorMessage: this.state.errorMessage,
      rows: this.state.rows,
      isAnalyzingReport: this.state.isAnalyzingReport,
      analysisStepText: this.state.analysisStepText,
      analysisProgressPercent: this.state.analysisProgressPercent,
      analysisError: this.state.analysisError,
      analysisResult: this.state.analysisResult,
      analysisHistory: this.state.analysisHistory,
      isFetchingDailyOpReport: this.state.isFetchingDailyOpReport,
      dailyOpStepText: this.state.dailyOpStepText,
      dailyOpError: this.state.dailyOpError,
      dailyOpHistory: this.state.dailyOpHistory,
      dataCategoryHistory: this.state.dataCategoryHistory,
      rechargeChannelHistory: this.state.rechargeChannelHistory,
    }
  }

  public broadcastState(): void {
    this.notifyRenderer('tab3:state-updated', this.getPayload())
  }

  private matchesStatusFilter(opType: number, filter: PatronStatusFilter): boolean {
    if (filter === 'both') return opType === 3 || opType === 1
    if (filter === 'condition_close') return opType === 3
    if (filter === 'manual_open') return opType === 1
    return true
  }

  /**
   * 调用窗口 1 (201后台管理) 的接口：
   * 优先在窗口 1 的同源页面上下文中执行 fetch (自动携带最新 CF_Authorization / JSESSIONID)，
   * 若窗口 1 尚未加载完毕，则自动读取 persist:main-browser 分区 Cookie 发起请求。
   */
  private async requestTab1Json(options: {
    pathnameAndSearch: string
    method: 'GET' | 'POST'
    body?: any
  }): Promise<any> {
    const profile = this.siteProfileGetter()
    const allowedOrigin = profile.allowedOrigin
    const apiUrl = profile.apiBase + options.pathnameAndSearch
    const apiHeaders = profile.apiHeaders
    const view = this.tab1ViewGetter()
    const wc = view && !view.webContents.isDestroyed() ? view.webContents : null
    const currentUrl = wc?.getURL() || ''

    if (wc && currentUrl.startsWith(allowedOrigin)) {
      try {
        const res = await wc.executeJavaScript(
          `(async function() {
            const resp = await fetch(${JSON.stringify(apiUrl)}, {
              method: ${JSON.stringify(options.method)},
              credentials: 'include',
              headers: {
                'accept': 'application/json, text/javascript, */*; q=0.01',
                'accept-language': 'zh-CN',
                'content-type': ${JSON.stringify(
            options.method === 'POST'
              ? 'application/json'
              : 'application/x-www-form-urlencoded'
          )},
                'lang': 'zh-CN',
                'x-requested-with': 'XMLHttpRequest',
                ...${JSON.stringify(apiHeaders)}
              },
              body: ${options.method === 'POST' && options.body !== undefined
            ? JSON.stringify(JSON.stringify(options.body))
            : 'undefined'
          }
            });
            return await resp.json();
          })()`,
          true
        )
        if (res && typeof res === 'object') {
          return res
        }
      } catch { }
    }

    // 备用：从 Electron 持久化分区读取 Cookie 或使用默认 Cookie
    let cookieHeader = TAB1_FALLBACK_COOKIE
    try {
      const ses = session.fromPartition(PARTITION_NAME)
      const cookies = await ses.cookies.get({ url: allowedOrigin })
      if (cookies && cookies.length > 0) {
        const hasSession = cookies.some(
          (c) => c.name === 'JSESSIONID' || c.name === 'CF_Authorization' || c.name === 'IAM-ACCESS'
        )
        if (hasSession) {
          cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
        }
      }
    } catch { }

    const fullUrl = apiUrl
    const resp = await fetch(fullUrl, {
      method: options.method,
      headers: {
        accept: 'application/json, text/javascript, */*; q=0.01',
        'accept-language': 'zh-CN',
        'content-type':
          options.method === 'POST' ? 'application/json' : 'application/x-www-form-urlencoded',
        cookie: cookieHeader,
        lang: 'zh-CN',
        origin: allowedOrigin,
        referer: `${allowedOrigin}/user`,
        'x-requested-with': 'XMLHttpRequest',
        ...apiHeaders,
      },
      body:
        options.method === 'POST' && options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined,
    })

    return await resp.json()
  }

  /**
   * 综合分析 Tab 1 与 Tab 2 数据，生成 2.xlsx 所需的 12 列报表数据
   */
  public async analyzeDailyPatronReport(input: {
    targetDate: string
    agentId?: string
    lookupMissingUsers?: boolean
  }) {
    if (this.state.isAnalyzingReport) {
      return this.getPayload()
    }

    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(input?.targetDate || '')
      ? input.targetDate
      : getUtc7DateString(-1)
    const agentId =
      input?.agentId !== undefined ? String(input.agentId).trim() : this.siteProfileGetter().agentIdText
    const lookupMissingUsers = input?.lookupMissingUsers !== false

    this.abortCurrentAnalysis = false
    this.state.isAnalyzingReport = true
    this.state.analysisError = ''
    this.state.analysisProgressPercent = 5
    this.state.analysisStepText = `步骤 1/3：正在从窗口 1 拉取 ${targetDate} 每日运营统计报表...`
    this.broadcastState()

    try {
      // ==================== 步骤 1：拉取 Tab 1 每日运营统计报表 + 测试层级彩金 (testTierFilter=1) ====================
      const tsNow = Date.now()
      const reportSearch = `/report/operationalStatic/dailyOperationReport/list?offset=0&limit=30&currencyType=&startTime=${encodeURIComponent(
        targetDate
      )}&endTime=${encodeURIComponent(targetDate)}&_=${tsNow}`
      const testRewardSearch = `/rewardRecord/list?offset=0&limit=1&startTime=${encodeURIComponent(
        targetDate
      )}&endTime=${encodeURIComponent(
        targetDate
      )}&searchType=2&searchValue=&taskType=&currency=&taskSonType=&isGet=&timeType=2&testTierFilter=1&_=${tsNow + 1}`

      const [dailyReportResp, testRewardResp] = await Promise.all([
        this.requestTab1Json({ pathnameAndSearch: reportSearch, method: 'GET' }),
        this.requestTab1Json({ pathnameAndSearch: testRewardSearch, method: 'GET' }).catch(() => null),
      ])

      if (!dailyReportResp || dailyReportResp.code !== 200) {
        throw new Error(
          dailyReportResp?.msg || '窗口 1 每日运营统计报表请求失败，请确认窗口 1 已登录'
        )
      }

      const reportList: any[] = Array.isArray(dailyReportResp.data?.list)
        ? dailyReportResp.data.list
        : []
      const matchedDailyRow =
        reportList.find((r) => String(r.reportDate) === targetDate) || reportList[0] || null

      const firstDepositCount = matchedDailyRow
        ? Number(String(matchedDailyRow.firstDepositMembers || '0').replace(/,/g, '')) || 0
        : 0

      const totalDepositAmount = matchedDailyRow
        ? Number(String(matchedDailyRow.totalDeposit || '0').replace(/,/g, '')) || 0
        : 0

      const totalBetAmount = matchedDailyRow
        ? Number(String(matchedDailyRow.gameEffectiveBet || '0').replace(/,/g, '')) || 0
        : 0

      const rawGiftTotal = matchedDailyRow
        ? Number(String(matchedDailyRow.giftTotal || '0').replace(/,/g, '')) || 0
        : 0

      const testUserPrize =
        testRewardResp && testRewardResp.code === 200
          ? Number(String(testRewardResp.data?.totalPrizeNumFormat ?? '0').replace(/,/g, '')) || 0
          : 0

      const activityPrizeAmount = Math.max(
        0,
        Number((rawGiftTotal - testUserPrize).toFixed(2))
      )

      const dailyReportRow: Tab3DailyOperationRow | null = matchedDailyRow
        ? {
          reportDate: String(matchedDailyRow.reportDate || targetDate),
          currencyDesc: String(matchedDailyRow.currencyDesc || '印尼盾'),
          accountBalance: String(matchedDailyRow.accountBalance || '0.00'),
          channelLinkUniqueIpCount: String(matchedDailyRow.channelLinkUniqueIpCount || '0'),
          newAgents: String(matchedDailyRow.newAgents || '0'),
          newMembersRegistered: String(matchedDailyRow.newMembersRegistered || '0'),
          firstDepositMembers: String(matchedDailyRow.firstDepositMembers || '0'),
          loginMembers: String(matchedDailyRow.loginMembers || '0'),
          depositMembers: String(matchedDailyRow.depositMembers || '0'),
          depositTimes: String(matchedDailyRow.depositTimes || '0'),
          withdrawMembers: String(matchedDailyRow.withdrawMembers || '0'),
          withdrawTimes: String(matchedDailyRow.withdrawTimes || '0'),
          bigPlayers: String(matchedDailyRow.bigPlayers || '0'),
          firstDepositAmount: String(matchedDailyRow.firstDepositAmount || '0.00'),
          totalDeposit: String(matchedDailyRow.totalDeposit || '0.00'),
          transferDeposit: String(matchedDailyRow.transferDeposit || '0.00'),
          totalWithdraw: String(matchedDailyRow.totalWithdraw || '0.00'),
          gameEffectiveBet: String(matchedDailyRow.gameEffectiveBet || '0.00'),
          giftTotal: String(matchedDailyRow.giftTotal || '0.00'),
        }
        : null

      if (this.abortCurrentAnalysis) throw new Error('已手动停止分析')

      // ==================== 步骤 2：从 Tab 1 分页拉取全部当日首充的会员列表 (/user/list, firstRechargeStartTime/EndTime)，并筛选 channelSource="Facebook"/"Instagram" 用于交叉对比 ====================
      this.state.analysisProgressPercent = 25
      this.state.analysisStepText = `步骤 2/4：正在从窗口 1 分页拉取 ${targetDate} 当日首充会员列表 (/user/list)...`
      this.broadcastState()

      const allRegisterFirstUsersMap = new Map<string, any>()
      const registerUserMap = new Map<string, any>()
      const uPageSize = 100
      const MAX_CONCURRENT_PAGES = 3
      // 窗口 2 养客接口走加密会话，多页并发时后几页容易被网关拒掉（返回非加密的错误页），与 Tab5 同步一样逐页拉取
      const PATRON_CONCURRENT_PAGES = 1
      let registerTotalCount = 0

      const fetchUserListPage = async (pageNum: number) => {
        const uResp = await this.requestTab1Json({
          pathnameAndSearch: '/user/list',
          method: 'POST',
          body: {
            offset: (pageNum - 1) * uPageSize,
            limit: uPageSize,
            firstRechargeStartTime: targetDate,
            firstRechargeEndTime: targetDate,
            account: '',
            currency: '',
            registerSource: '',
            channelSource: '',
            firstRecharge: '',
            rechargeDaysType: -1,
            registerChannel: '',
            videoBuy: null,
            pageSize: uPageSize,
            pageNumber: pageNum,
          },
        })
        if (!uResp || uResp.code !== 200) {
          throw new Error(uResp?.msg || `窗口 1 会员列表 (/user/list) 第 ${pageNum} 页请求失败`)
        }
        return uResp
      }

      const consumeUserList = (list: any[]) => {
        for (const u of list) {
          const uid = String(u.userId ?? '').trim()
          if (!uid) continue
          allRegisterFirstUsersMap.set(uid, u)
          // 筛选列表中 channelSource="Facebook" 或 "Instagram" 的用户去与养客表交叉对比
          const chSrc = String(u.channelSource ?? '').trim()
          const chLower = chSrc.toLowerCase()
          if (
            chLower === 'facebook' ||
            chLower === 'fb' ||
            chLower === 'instagram' ||
            chLower === 'ig' ||
            chLower === 'ins'
          ) {
            registerUserMap.set(uid, u)
          }
        }
      }

      const firstUserResp = await fetchUserListPage(1)
      registerTotalCount = Number(firstUserResp.data?.total ?? 0)
      const uTotalPages = Math.min(100, Math.max(1, Math.ceil(registerTotalCount / uPageSize)))
      const firstUserList: any[] = Array.isArray(firstUserResp.data?.result)
        ? firstUserResp.data.result
        : []
      consumeUserList(firstUserList)

      for (
        let batchStart = 2;
        batchStart <= uTotalPages && !this.abortCurrentAnalysis;
        batchStart += MAX_CONCURRENT_PAGES
      ) {
        const batchPages: number[] = []
        for (
          let p = batchStart;
          p < batchStart + MAX_CONCURRENT_PAGES && p <= uTotalPages;
          p++
        ) {
          batchPages.push(p)
        }
        const batchLabel =
          batchPages.length > 1
            ? `${batchPages[0]}~${batchPages[batchPages.length - 1]}`
            : `${batchPages[0]}`
        this.state.analysisProgressPercent = Math.min(
          60,
          25 + Math.round((batchPages[batchPages.length - 1] / Math.max(1, uTotalPages)) * 35)
        )
        this.state.analysisStepText = `步骤 2/4：正在并发拉取窗口 1 当日首充会员 第 ${batchLabel}/${uTotalPages} 页 (已获取 ${allRegisterFirstUsersMap.size} 人，FB+Instagram ${registerUserMap.size} 人)...`
        this.broadcastState()

        const batchResponses = await Promise.all(batchPages.map((p) => fetchUserListPage(p)))
        for (const uResp of batchResponses) {
          const resultList: any[] = Array.isArray(uResp.data?.result) ? uResp.data.result : []
          consumeUserList(resultList)
        }
      }

      if (this.abortCurrentAnalysis) throw new Error('已手动停止分析')

      // ==================== 步骤 3：按 UTC+7 时区 (utc7StartTs ~ utc7EndTs) 拉取 /v2/user/getUserPatronControlLogList 全量养客记录 ====================
      // 直接拉取当日全量养客操作记录列表，与当日注册首充会员列表交叉对比是否存在于列表中（无需按用户逐个查询），同时汇总预设养客额度
      const { utc7StartTs, utc7EndTs } = parseUtc7DayBounds(targetDate, targetDate)

      this.state.analysisProgressPercent = 65
      this.state.analysisStepText = `步骤 3/4：正在按 UTC+7 时区拉取窗口 2 全量养客记录 (/v2/user/getUserPatronControlLogList)...`
      this.broadcastState()

      const token = await this.tokenResolver()
      const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms))

      const allPatronLogs: any[] = []
      const pSize = 20 // 养客接口每页 20 行，大页容易 504 超时
      const fetchPatronLogPage = async (pageNum: number) => {
        const queryParams: Record<string, any> = {
          page: pageNum,
          size: pSize,
          start_time: utc7StartTs,
          end_time: utc7EndTs,
          type: 14,
        }
        if (agentId && Number(agentId) > 0) {
          queryParams.agent_id = Number(agentId)
        }
        let res = await executeTab2EncryptedRequest({
          url: '/v2/user/getUserPatronControlLogList',
          method: 'GET',
          params: queryParams,
          token,
        })
        for (
          let retry = 1;
          !res.ok && (res.status === 403 || res.status === 429 || res.status >= 500 || res.status === 0) && retry <= 3;
          retry++
        ) {
          await sleepMs(600 * retry)
          res = await executeTab2EncryptedRequest({
            url: '/v2/user/getUserPatronControlLogList',
            method: 'GET',
            params: queryParams,
            token,
          })
        }
        if (!res.ok) {
          throw new Error(`窗口 2 养客记录第 ${pageNum} 页 HTTP ${res.status}：${res.error || '请求失败'}`)
        }
        const body = res.decryptedData
        if (!body || (body.code !== 1 && body.code !== 200 && body.code !== 0)) {
          throw new Error(body?.msg || '窗口 2 养客记录接口返回异常或 Token 已过期')
        }
        return body
      }

      const consumePatronLogList = (list: any[]) => {
        for (const item of list) {
          const ts = Number(item?.save_time_stamp || 0)
          if (ts >= utc7StartTs && ts <= utc7EndTs) {
            allPatronLogs.push(item)
          }
        }
      }

      const firstPatronLogBody = await fetchPatronLogPage(1)
      const patronLogTotal = Number(firstPatronLogBody?.data?.total ?? 0)
      const pTotalPages = Math.min(500, Math.max(1, Math.ceil(patronLogTotal / pSize)))
      const firstPatronLogList: any[] = Array.isArray(firstPatronLogBody?.data?.list)
        ? firstPatronLogBody.data.list
        : []
      consumePatronLogList(firstPatronLogList)

      for (
        let batchStart = 2;
        batchStart <= pTotalPages && !this.abortCurrentAnalysis;
        batchStart += PATRON_CONCURRENT_PAGES
      ) {
        const batchPages: number[] = []
        for (
          let p = batchStart;
          p < batchStart + PATRON_CONCURRENT_PAGES && p <= pTotalPages;
          p++
        ) {
          batchPages.push(p)
        }
        const batchLabel =
          batchPages.length > 1
            ? `${batchPages[0]}~${batchPages[batchPages.length - 1]}`
            : `${batchPages[0]}`
        this.state.analysisProgressPercent = Math.min(
          94,
          65 + Math.round((batchPages[batchPages.length - 1] / Math.max(1, pTotalPages)) * 29)
        )
        this.state.analysisStepText = `步骤 3/4：正在按 UTC+7 并发拉取窗口 2 全量养客记录 第 ${batchLabel}/${pTotalPages} 页 (已拉取 ${allPatronLogs.length} 条)...`
        this.broadcastState()

        const batchBodies = await Promise.all(batchPages.map((p) => fetchPatronLogPage(p)))
        for (const body of batchBodies) {
          const list: any[] = Array.isArray(body?.data?.list) ? body.data.list : []
          consumePatronLogList(list)
        }
      }

      if (this.abortCurrentAnalysis) throw new Error('已手动停止分析')

      // 建立全量养客用户索引 (account3d_id -> 养客记录，优先保留手动开启 op_type === 1 记录)
      const patronUserMap = new Map<string, any>()
      for (const item of allPatronLogs) {
        const uid = String(item?.account3d_id ?? '').trim()
        if (!uid) continue
        const existing = patronUserMap.get(uid)
        if (!existing || (Number(existing?.op_type) !== 1 && Number(item?.op_type) === 1)) {
          patronUserMap.set(uid, item)
        }
      }

      // 筛选手动开启 (op_type === 1) 与达成条件关闭 (op_type === 3)，按规则汇总预设养客额度 (amount / 10000)
      // 按时间从早到晚排序手动开启记录：每个ID第1次出现计入「首存养客彩金」，同ID第2次(及以后)出现计入「二存养客金额」
      const manualOpenLogs = allPatronLogs
        .filter((item) => Number(item?.op_type) === 1)
        .sort(
          (a, b) =>
            (Number(a?.save_time_stamp) || 0) - (Number(b?.save_time_stamp) || 0) ||
            (Number(a?.id) || 0) - (Number(b?.id) || 0)
        )
      const conditionCloseLogs = allPatronLogs.filter((item) => Number(item?.op_type) === 3)

      let conditionCloseAllGiftTotal = 0
      for (const item of conditionCloseLogs) {
        conditionCloseAllGiftTotal += Number(item?.amount || 0) / 10000
      }

      let presetGiftAmountTotal = 0
      let secondDepositPatronAmountTotal = 0
      const manualOpenByUser = new Map<string, any>()
      const manualOpenCountByUser = new Map<string, number>()

      for (const item of manualOpenLogs) {
        const uid = String(item?.account3d_id ?? '').trim()
        const preset = Number(item?.amount || 0) / 10000
        if (!uid) {
          presetGiftAmountTotal += preset
          continue
        }
        const occurrence = (manualOpenCountByUser.get(uid) || 0) + 1
        manualOpenCountByUser.set(uid, occurrence)

        if (occurrence === 1) {
          presetGiftAmountTotal += preset
          manualOpenByUser.set(uid, item)
        } else {
          // 同ID第二次出现手动开启视为二存养客金额
          secondDepositPatronAmountTotal += preset
        }
      }
      const actualGiftAmountTotal = presetGiftAmountTotal

      // 从 /v2/user/getUserPatronControlLogList 全量列表中交叉对比当日注册首充(FB+IG)用户在养客里有多少人，以及哪些没进到养客表
      const matchedRegisterUsers: any[] = []
      const memberDetails: Tab3MatchedMemberDetail[] = []
      const unmatchedFirstDepositUsers: Tab3UnmatchedFirstDepositUser[] = []

      for (const [uid, regUser] of registerUserMap.entries()) {
        const patronItem = patronUserMap.get(uid)
        if (patronItem) {
          matchedRegisterUsers.push(regUser)
          const manualItem = manualOpenByUser.get(uid) || patronItem
          const presetVal = Number(manualItem?.amount || 0) / 10000
          const patronTypeNum = Number(patronItem?.patron_type ?? -1)
          memberDetails.push({
            seq: memberDetails.length + 1,
            userId: uid,
            account: String(regUser?.account || patronItem?.account3d || '-'),
            regTime: String(regUser?.regTime || '-'),
            firstRechargeTime: String(regUser?.firstRechargeTime || '-'),
            firstRechargeMoney: String(regUser?.firstRechargeMoney || '-'),
            rechargeTimes: Number(regUser?.rechargeTimes ?? 0),
            withdrawTimes: Number(regUser?.withdrawTimes ?? 0),
            totalRecharge: String(regUser?.totalRecharge || '0.00'),
            totalWithdraw: String(regUser?.totalWithdraw || '0.00'),
            patronSpeed: PATRON_SPEED_TEXT_MAP[patronTypeNum] || '-',
            presetAmount: Number(presetVal.toFixed(2)),
            actualGiftAmount: Number(presetVal.toFixed(2)),
            opTimeUtc7: formatTimestampWithOffset(Number(patronItem?.save_time_stamp || 0), 7, false),
            matchedScope: 'register',
          })
        } else {
          unmatchedFirstDepositUsers.push({
            seq: unmatchedFirstDepositUsers.length + 1,
            userId: uid,
            account: String(regUser?.account || '-'),
            registerSource: String(regUser?.channelSource || regUser?.registerSource || '-'),
            registerChannelName: String(regUser?.registerChannelName || regUser?.channelSource || '-'),
            regTime: String(regUser?.regTime || '-'),
            firstRechargeTime: String(regUser?.firstRechargeTime || '-'),
            firstRechargeMoney: String(regUser?.firstRechargeMoney || '0.00'),
            rechargeTimes: Number(regUser?.rechargeTimes ?? 0),
            withdrawTimes: Number(regUser?.withdrawTimes ?? 0),
            totalRecharge: String(regUser?.totalRecharge || '0.00'),
            totalWithdraw: String(regUser?.totalWithdraw || '0.00'),
            totalRechargeSubWithdraw: String(regUser?.totalRechargeSubWithdraw || '0.00'),
            totalBet: String(regUser?.totalBet || '0.00'),
            totalBalance: String(regUser?.totalBalance || '0.00'),
            userTierName: String(regUser?.userTierName || '-'),
            lastActiveTime: String(regUser?.lastActiveTime || '-'),
          })
        }
      }

      // 今日注册用户在 /v2/user/getUserPatronControlLogList 养客列表中的人数
      const patronMatchedCount = matchedRegisterUsers.length
      const patronUniqueUserCount = patronUserMap.size
      const metricsGroup = computeMetricsGroup(matchedRegisterUsers, patronMatchedCount)

      // 组装 养客盈利统计表 数据 (表二养客额度不区分首存或二存，直接使用当日全部手动开启预设养客额度总计)
      // D列(流水倍数) = C(投注总额) / B(充值总额)
      // E列(活动彩金) = 每日运营统计报表 giftTotal
      // F列(养客额度) = 当日全部手动开启预设养客额度总计 (presetGiftAmountTotal + secondDepositPatronAmountTotal)
      // G列(游戏盈利) = C(投注总额) * 0.04
      // H列(实际盈利) = G(游戏盈利) - E(活动彩金) - F(养客额度)
      // I列(利润点)   = H(实际盈利) / B(充值总额)
      const patronQuotaAmount = Number(
        (presetGiftAmountTotal + secondDepositPatronAmountTotal).toFixed(2)
      )
      const secondPatronQuotaAmount = Number(secondDepositPatronAmountTotal.toFixed(2))
      const turnoverMultiple = totalDepositAmount > 0 ? totalBetAmount / totalDepositAmount : 0
      const gameProfitAmount = totalBetAmount * 0.04
      const actualProfitAmount = gameProfitAmount - activityPrizeAmount - patronQuotaAmount
      const profitRate = totalDepositAmount > 0 ? actualProfitAmount / totalDepositAmount : 0

      const profitSummary: Tab3ProfitSummary = {
        targetDate,
        totalDepositAmount: Number(totalDepositAmount.toFixed(2)),
        totalBetAmount: Number(totalBetAmount.toFixed(2)),
        turnoverMultiple: Number(turnoverMultiple.toFixed(2)),
        activityPrizeAmount: Number(activityPrizeAmount.toFixed(2)),
        patronQuotaAmount,
        secondPatronQuotaAmount,
        gameProfitAmount: Number(gameProfitAmount.toFixed(2)),
        actualProfitAmount: Number(actualProfitAmount.toFixed(2)),
        profitRate,
      }

      // 今日注册且首充总人数 (全渠道，来自 /user/list 列表总数)
      const registerFirstDepositCount = allRegisterFirstUsersMap.size || registerTotalCount

      // ==================== 步骤 4：筛查「今日注册且充值≥2次且属于养客」的用户中，在二存或二存以上后才首次提现的用户 ====================
      const parseOrderTimestampMs = (raw: any): number => {
        if (raw === null || raw === undefined || raw === '') return 0
        if (typeof raw === 'number' && Number.isFinite(raw)) {
          if (raw > 1e12) return raw
          if (raw > 1e9) return raw * 1000
        }
        const str = String(raw).trim()
        if (!str) return 0
        if (/^\d{13}$/.test(str)) return Number(str)
        if (/^\d{10}$/.test(str)) return Number(str) * 1000
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
          const parsed = Date.parse(str.replace(' ', 'T') + '+07:00')
          if (Number.isFinite(parsed)) return parsed
        }
        const fallback = Date.parse(str)
        return Number.isFinite(fallback) ? fallback : 0
      }

      // 候选用户：今日注册 + 属于养客 + 充值次数 >= 2 + 提现次数 >= 1
      const deposit2WithdrawnCandidates = matchedRegisterUsers.filter(
        (u) => Number(u?.rechargeTimes ?? 0) >= 2 && Number(u?.withdrawTimes ?? 0) >= 1
      )

      const deposit2ThenWithdrawUsers: Tab3Deposit2ThenWithdrawUser[] = []
      const ORDER_CHECK_CONCURRENCY = 3

      const checkSingleUserDeposit2ThenWithdraw = async (regUser: any) => {
        const uid = String(regUser?.userId ?? '').trim()
        const account = String(regUser?.account ?? '').trim()
        if (!account) return null

        const [rechargeResp, withdrawResp] = await Promise.all([
          this.requestTab1Json({
            pathnameAndSearch: '/transferMoney/list',
            method: 'POST',
            body: {
              offset: 0,
              limit: 50,
              userAccount: account,
              orderStatus: '',
              startTime: '',
              endTime: '',
              timeSearchType: '2',
              tripartiteId: null,
              orderIndex: '',
              rechargeOrderMoney: '',
              testTierFilter: '2',
              pageNumber: 1,
              pageSize: 50,
            },
          }),
          this.requestTab1Json({
            pathnameAndSearch: `/withdraw/list?offset=0&limit=50&userAccount=${encodeURIComponent(
              account
            )}&orderStatus=&startTime=&endTime=&timeSearchType=2&tripartiteId=&financeAuditWithdrawType=&withdrawOrderMoney=&testTierFilter=2&pageNumber=1&pageSize=50&_=${Date.now()}`,
            method: 'GET',
          }),
        ])

        const rechargeList: any[] = Array.isArray(rechargeResp?.data?.result)
          ? rechargeResp.data.result
          : []
        const withdrawList: any[] = Array.isArray(withdrawResp?.data?.result)
          ? withdrawResp.data.result
          : []

        const acctLower = account.toLowerCase()

        // 1. 筛选该用户成功的充值记录，并按时间从早到晚排序，取第 2 笔即为「成功二存」
        const successRecharges = rechargeList
          .filter((item) => {
            const itemAcct = String(item?.userAccount ?? '').trim().toLowerCase()
            const itemUid = String(item?.userId ?? '').trim()
            if (itemAcct !== acctLower && itemUid !== uid) return false
            const st = Number(item?.orderStatus)
            const stText = String(item?.orderStatusFormatter ?? '').trim()
            return st === 2 || st === 13 || stText.includes('成功')
          })
          .map((item) => {
            const timeText = String(
              item?.completeTime ||
                item?.completeTimeFormatter ||
                item?.createTime ||
                item?.createTimeFormatter ||
                ''
            ).trim()
            const timeMs =
              parseOrderTimestampMs(item?.completeTime) ||
              parseOrderTimestampMs(item?.callbackTime) ||
              parseOrderTimestampMs(item?.completeTimeFormatter) ||
              parseOrderTimestampMs(item?.createTime) ||
              parseOrderTimestampMs(item?.placeTime) ||
              0
            const moneyText = String(
              item?.rechargeMoneyFormatter ??
                item?.rechargeOrderMoneyFormatter ??
                item?.rechargeMoney ??
                item?.rechargeOrderMoney ??
                '-'
            )
            return { raw: item, timeText, timeMs, moneyText }
          })
          .sort((a, b) => {
            if (a.timeMs && b.timeMs && a.timeMs !== b.timeMs) {
              return a.timeMs - b.timeMs
            }
            return (Number(a.raw?.id) || 0) - (Number(b.raw?.id) || 0)
          })

        if (successRecharges.length < 2) {
          return null
        }

        const firstDepositOrder = successRecharges[0]
        const secondDepositOrder = successRecharges[1]

        // 2. 筛选该用户成功的提现记录，并按时间从早到晚排序，取第 1 笔即为「首次提现成功」
        const successWithdraws = withdrawList
          .filter((item) => {
            const itemAcct = String(item?.userAccount ?? '').trim().toLowerCase()
            const itemUid = String(item?.userId ?? '').trim()
            if (itemAcct !== acctLower && itemUid !== uid) return false
            const st = Number(item?.orderStatus)
            const stText = String(item?.orderStatusFormatter ?? '').trim()
            return st === 9 || stText.includes('成功')
          })
          .map((item) => {
            const timeText = String(
              item?.completeTimeFormatter ||
                item?.completeTime ||
                item?.callbackTimeFormatter ||
                item?.createTimeFormatter ||
                item?.createTime ||
                item?.updateTimeFormatter ||
                ''
            ).trim()
            const timeMs =
              parseOrderTimestampMs(item?.completeTimeFormatter) ||
              parseOrderTimestampMs(item?.completeTime) ||
              parseOrderTimestampMs(item?.callbackTimeFormatter) ||
              parseOrderTimestampMs(item?.callbackTime) ||
              parseOrderTimestampMs(item?.createTimeFormatter) ||
              parseOrderTimestampMs(item?.createTime) ||
              parseOrderTimestampMs(item?.placeTimeFormatter) ||
              parseOrderTimestampMs(item?.placeTime) ||
              0
            const moneyText = String(
              item?.withdrawOrderMoneyFormatter ??
                item?.withdrawMoneyFormatter ??
                item?.actuallyReceivedMoneyFormatter ??
                item?.withdrawOrderMoney ??
                '-'
            )
            return { raw: item, timeText, timeMs, moneyText }
          })
          .sort((a, b) => {
            if (a.timeMs && b.timeMs && a.timeMs !== b.timeMs) {
              return a.timeMs - b.timeMs
            }
            return (Number(a.raw?.id) || 0) - (Number(b.raw?.id) || 0)
          })

        if (successWithdraws.length === 0) {
          return null
        }

        const firstWithdrawOrder = successWithdraws[0]

        // 3. 判定首次提现成功时间是否在成功二存时间之后 (firstWithdrawOrder.timeMs >= secondDepositOrder.timeMs)
        if (
          !secondDepositOrder.timeMs ||
          !firstWithdrawOrder.timeMs ||
          firstWithdrawOrder.timeMs < secondDepositOrder.timeMs
        ) {
          return null
        }

        const patronItem = patronUserMap.get(uid)
        const patronTypeNum = Number(patronItem?.patron_type ?? -1)
        return {
          userId: uid,
          account,
          channelSource: String(regUser?.channelSource || regUser?.registerSource || '-'),
          registerChannelName: String(
            regUser?.registerChannelName || regUser?.channelSource || '-'
          ),
          regTime: String(regUser?.regTime || '-'),
          firstRechargeTime: String(
            regUser?.firstRechargeTime || firstDepositOrder.timeText || '-'
          ),
          firstRechargeMoney: String(
            regUser?.firstRechargeMoney || firstDepositOrder.moneyText || '-'
          ),
          secondRechargeTime: secondDepositOrder.timeText || '-',
          secondRechargeMoney: secondDepositOrder.moneyText || '-',
          firstWithdrawTime: firstWithdrawOrder.timeText || '-',
          firstWithdrawMoney: firstWithdrawOrder.moneyText || '-',
          rechargeTimes: Number(regUser?.rechargeTimes ?? successRecharges.length),
          withdrawTimes: Number(regUser?.withdrawTimes ?? successWithdraws.length),
          totalRecharge: String(regUser?.totalRecharge || '0.00'),
          totalWithdraw: String(regUser?.totalWithdraw || '0.00'),
          patronSpeed: PATRON_SPEED_TEXT_MAP[patronTypeNum] || '-',
        }
      }

      for (
        let i = 0;
        i < deposit2WithdrawnCandidates.length && !this.abortCurrentAnalysis;
        i += ORDER_CHECK_CONCURRENCY
      ) {
        const batchUsers = deposit2WithdrawnCandidates.slice(i, i + ORDER_CHECK_CONCURRENCY)
        const doneCount = Math.min(deposit2WithdrawnCandidates.length, i + batchUsers.length)
        this.state.analysisProgressPercent = Math.min(
          99,
          95 + Math.round((doneCount / Math.max(1, deposit2WithdrawnCandidates.length)) * 4)
        )
        this.state.analysisStepText = `正在比对养客二存用户的成功二存时间与首次提现成功时间 (${doneCount}/${deposit2WithdrawnCandidates.length}，已命中 ${deposit2ThenWithdrawUsers.length} 人)...`
        this.broadcastState()

        const batchResults = await Promise.all(
          batchUsers.map((u) => checkSingleUserDeposit2ThenWithdraw(u).catch(() => null))
        )
        for (const item of batchResults) {
          if (item) {
            deposit2ThenWithdrawUsers.push({
              seq: deposit2ThenWithdrawUsers.length + 1,
              ...item,
            })
          }
        }
      }

      if (this.abortCurrentAnalysis) throw new Error('已手动停止分析')

      const deposit2ThenFirstWithdrawCount = deposit2ThenWithdrawUsers.length
      const deposit2ThenFirstWithdrawRatio =
        registerFirstDepositCount > 0
          ? Number((deposit2ThenFirstWithdrawCount / registerFirstDepositCount).toFixed(4))
          : 0

      metricsGroup.deposit2ThenFirstWithdrawCount = deposit2ThenFirstWithdrawCount
      metricsGroup.deposit2ThenFirstWithdrawRatio = deposit2ThenFirstWithdrawRatio

      const result: Tab3ReportAnalysisResult = {
        targetDate,
        agentId,
        firstDepositCount: registerFirstDepositCount,
        patronManualOpenCount: patronMatchedCount,
        patronUniqueUserCount,
        actualGiftAmountTotal: Number(actualGiftAmountTotal.toFixed(2)),
        presetGiftAmountTotal: Number(presetGiftAmountTotal.toFixed(2)),
        secondDepositPatronAmountTotal: Number(secondDepositPatronAmountTotal.toFixed(2)),
        conditionCloseAllGiftTotal: Number(conditionCloseAllGiftTotal.toFixed(2)),
        registerTotalCount: registerFirstDepositCount,
        byRegisterOnly: metricsGroup,
        byFirstAndRegister: metricsGroup,
        byAllManualOpen: metricsGroup,
        profitSummary,
        dailyReportRow,
        memberDetails,
        unmatchedFirstDepositUsers,
        deposit2ThenFirstWithdrawCount,
        deposit2ThenFirstWithdrawRatio,
        deposit2ThenWithdrawUsers,
      }

      this.state.analysisResult = result
      // 更新历史缓存列表（同一天重新分析则覆盖该天缓存，未重新分析的日期永久保留，按日期倒序排列）
      const nextHistory = [
        result,
        ...this.state.analysisHistory.filter((h) => h.targetDate !== targetDate),
      ].sort((a, b) => b.targetDate.localeCompare(a.targetDate))
      this.state.analysisHistory = nextHistory.slice(0, 365)

      this.state.isAnalyzingReport = false
      this.state.analysisProgressPercent = 100
      this.state.analysisStepText = `分析完成并已缓存 (${targetDate} | 当日首充:${registerFirstDepositCount} | FB+IG首充:${registerUserMap.size} | 命中养客:${patronMatchedCount} | 二存后首提:${deposit2ThenFirstWithdrawCount} | 累计缓存 ${this.state.analysisHistory.length} 天)`
      this.saveState()
      this.broadcastState()
    } catch (err: any) {
      this.state.isAnalyzingReport = false
      this.state.analysisError = err?.message || '综合报表分析失败'
      this.state.analysisStepText = `分析中断: ${this.state.analysisError}`
      this.broadcastState()
    }

    return this.getPayload()
  }

  public clearAnalysisHistory() {
    this.state.analysisHistory = []
    this.state.analysisResult = null
    this.state.analysisError = ''
    this.state.analysisProgressPercent = 0
    this.state.analysisStepText = '已清空历史缓存数据 (点击搜索后拉取 Tab 1 与 Tab 2 数据)'
    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public stopAnalysis() {
    if (this.state.isAnalyzingReport) {
      this.abortCurrentAnalysis = true
      this.state.analysisStepText = '正在停止分析...'
      this.broadcastState()
    }
    return this.getPayload()
  }

  /**
   * 按 UTC+7 日期范围 (00:00:00 ~ 23:59:59) 一页页拉取 /v2/user/getUserPatronControlLogList
   * 并将操作时间转换为 UTC+7 展示在窗口 3
   */
  public async fetchPatronLogsByUtc7(partialConfig?: Partial<Tab3PatronQueryConfig>) {
    if (this.state.isFetching) {
      return this.getPayload()
    }

    if (partialConfig) {
      this.state.queryConfig = {
        ...this.state.queryConfig,
        ...partialConfig,
      }
    }

    const { startDate, endDate, agentId, pageSize, statusFilter } = this.state.queryConfig
    const safePageSize = Math.min(20, Math.max(10, Number(pageSize) || 20))
    this.state.queryConfig.pageSize = safePageSize
    this.saveState()

    const { utc7StartTs, utc7EndTs, utc7RangeText, utc0RangeText } = parseUtc7DayBounds(
      startDate,
      endDate
    )

    this.abortCurrentFetch = false
    this.state.isFetching = true
    this.state.currentPage = 0
    this.state.totalPages = 1
    this.state.apiTotalCount = 0
    this.state.fetchedRawCount = 0
    this.state.matchedCount = 0
    this.state.conditionCloseCount = 0
    this.state.manualOpenCount = 0
    this.state.utc7RangeText = utc7RangeText
    this.state.utc0RangeText = utc0RangeText
    this.state.errorMessage = ''
    this.state.rows = []
    this.state.lastActionText = '正在准备拉取数据...'
    this.broadcastState()

    try {
      const token = await this.tokenResolver()
      const collectedRows: Tab3PatronLogRow[] = []
      let page = 1
      let totalPages = 1
      const maxSafetyPages = 200

      while (page <= totalPages && page <= maxSafetyPages && !this.abortCurrentFetch) {
        this.state.currentPage = page
        this.state.lastActionText = `正在拉取第 ${page}${totalPages > 1 ? ` / ${totalPages}` : ''} 页...`
        this.broadcastState()

        const queryParams: Record<string, any> = {
          page,
          size: safePageSize,
          start_time: utc7StartTs,
          end_time: utc7EndTs,
          type: 14,
        }

        const trimmedAgentId = String(agentId || '').trim()
        if (trimmedAgentId && Number(trimmedAgentId) > 0) {
          queryParams.agent_id = Number(trimmedAgentId)
        }

        const res = await executeTab2EncryptedRequest({
          url: '/v2/user/getUserPatronControlLogList',
          method: 'GET',
          params: queryParams,
          token,
        })

        if (!res.ok) {
          throw new Error(res.error || `HTTP ${res.status} 请求失败`)
        }

        const body = res.decryptedData
        if (!body || (body.code !== 1 && body.code !== 200 && body.code !== 0)) {
          throw new Error(body?.msg || '接口返回异常或登录 Token 已过期，请在窗口2重新登录')
        }

        const total = Number(body.data?.total ?? 0)
        const list: any[] = Array.isArray(body.data?.list) ? body.data.list : []

        this.state.apiTotalCount = total
        totalPages = Math.max(1, Math.ceil(total / safePageSize))
        this.state.totalPages = totalPages
        this.state.fetchedRawCount += list.length

        for (const item of list) {
          const ts = Number(item.save_time_stamp || 0)
          if (ts < utc7StartTs || ts > utc7EndTs) {
            continue
          }

          const opType = Number(item.op_type ?? -1)
          if (!this.matchesStatusFilter(opType, statusFilter)) {
            continue
          }

          if (opType === 3) this.state.conditionCloseCount++
          if (opType === 1) this.state.manualOpenCount++

          const patronType = Number(item.patron_type ?? -1)
          const betCountNum = Number(item.patron_bet_count ?? 0)
          const successBetCountNum = Number(item.patron_success_bet_count ?? 0)

          collectedRows.push({
            seq: collectedRows.length + 1,
            id: String(item.id ?? `${ts}_${collectedRows.length}`),
            opType,
            opTypeText: OP_TYPE_TEXT_MAP[opType] || `未知(${opType})`,
            saveTimeStamp: ts,
            operationTimeUtc7: formatTimestampWithOffset(ts, 7, false),
            operationTimeUtc7Full: formatTimestampWithOffset(ts, 7, true),
            operationTimeUtc0: formatTimestampWithOffset(ts, 0, false),
            agentId: Number(item.agent_id ?? 0),
            merchant: String(item.agent_name || '-'),
            platformId: String(item.account3d_id ?? '-'),
            platformNickname: String(item.account3d ?? '-'),
            playerId: String(item.user_id ?? '-'),
            patronType,
            patronSpeed: PATRON_SPEED_TEXT_MAP[patronType] || '-',
            presetAmount: formatPatronCurrencyAmount(item.amount, item.currency_name, false),
            actualAmount: formatPatronCurrencyAmount(
              item.patron_gift_amount,
              item.currency_name,
              true
            ),
            betCount: betCountNum > 0 ? betCountNum.toLocaleString('en-US') : '-',
            successBetCount:
              successBetCountNum > 0 ? successBetCountNum.toLocaleString('en-US') : '-',
          })
        }

        this.state.rows = collectedRows
        this.state.matchedCount = collectedRows.length
        this.broadcastState()

        if (list.length === 0 || list.length < safePageSize) {
          break
        }

        const lastTs = Number(list[list.length - 1]?.save_time_stamp || 0)
        if (lastTs > 0 && lastTs < utc7StartTs) {
          break
        }

        page++
      }

      this.state.isFetching = false
      this.state.lastFetchTimeText = formatNowTimeText()
      if (this.abortCurrentFetch) {
        this.state.lastActionText = `已手动停止 (共拉取 ${this.state.currentPage} 页，匹配 ${this.state.matchedCount} 条)`
      } else {
        this.state.lastActionText = `拉取完成：共 ${this.state.currentPage} 页，符合条件 ${this.state.matchedCount} 条 (${this.state.lastFetchTimeText})`
      }
      this.broadcastState()
    } catch (err: any) {
      this.state.isFetching = false
      this.state.errorMessage = err?.message || '拉取数据失败'
      this.state.lastActionText = `拉取失败: ${this.state.errorMessage}`
      this.broadcastState()
    }

    return this.getPayload()
  }

  public stopFetching() {
    if (this.state.isFetching) {
      this.abortCurrentFetch = true
      this.state.lastActionText = '正在停止分页拉取...'
      this.broadcastState()
    }
    return this.getPayload()
  }

  /**
   * 循环分页拉取某一天某个 taskType 的全部 /rewardRecord/list 记录并统计：
   * - 赠送金额 = totalPrizeNumFormat
   * - 领取人数 = getTime 为 true 的记录按 userId 去重统计
   * - 参与人数 = 全部记录按 userId 去重统计
   */
  private async fetchSingleTaskTypeFullDay(
    reportDate: string,
    taskType: number,
    taskLabel: string,
    taskSonType?: number,
    storageKey?: number,
    excludeSonTypes?: number[]
  ): Promise<Tab3RewardTaskCell> {
    const sonTypeParam =
      taskSonType !== undefined && taskSonType !== null ? String(taskSonType) : ''
    const buildUrl = (offset: number) =>
      `/rewardRecord/list?offset=${offset}&limit=500&startTime=${encodeURIComponent(
        reportDate
      )}&endTime=${encodeURIComponent(
        reportDate
      )}&searchType=2&searchValue=&taskType=${taskType}&currency=&taskSonType=${encodeURIComponent(
        sonTypeParam
      )}&isGet=&timeType=2&testTierFilter=2&_=${Date.now()}`

    const firstResp = await this.requestTab1Json({
      pathnameAndSearch: buildUrl(0),
      method: 'GET',
    })

    const total = Number(firstResp?.data?.total ?? 0)
    const prizeAmountText = String(firstResp?.data?.totalPrizeNumFormat ?? '0.00')
    const prizeAmount = Number(prizeAmountText.replace(/,/g, '')) || 0
    const firstList: any[] = Array.isArray(firstResp?.data?.list) ? firstResp.data.list : []

    const claimedUserIds = new Set<string>()
    const participantUserIds = new Set<string>()
    const consumeRows = (rows: any[]) => {
      for (const item of rows) {
        const uid = String(item?.userId ?? item?.userAccount ?? item?.id ?? '').trim()
        if (!uid) continue
        if (excludeSonTypes?.includes(parseRewardSonType(item))) continue
        participantUserIds.add(uid)
        if (item?.getTime) {
          claimedUserIds.add(uid)
        }
      }
    }

    consumeRows(firstList)
    let fetchedRows = firstList.length

    if (total > fetchedRows && firstList.length > 0) {
      const pageStep = firstList.length
      const offsets: number[] = []
      for (let off = fetchedRows; off < total; off += pageStep) {
        offsets.push(off)
      }

      const batchSize = 6
      for (let i = 0; i < offsets.length; i += batchSize) {
        const chunk = offsets.slice(i, i + batchSize)
        const pages = await Promise.all(
          chunk.map((off) =>
            this.requestTab1Json({
              pathnameAndSearch: buildUrl(off),
              method: 'GET',
            })
          )
        )
        for (const p of pages) {
          const pList: any[] = Array.isArray(p?.data?.list) ? p.data.list : []
          consumeRows(pList)
          fetchedRows += pList.length
        }
        this.state.dailyOpStepText = `正在拉取 ${reportDate} 报表二[数据分类] - ${taskLabel} (${fetchedRows}/${total})...`
        this.broadcastState()
      }
    }

    return {
      taskType: storageKey ?? taskType,
      taskLabel,
      prizeAmount: Number(prizeAmount.toFixed(2)),
      prizeAmountText,
      claimedCount: claimedUserIds.size,
      participantCount: participantUserIds.size,
    }
  }

  /**
   * 按 UTC+7 日期拉取窗口 2 /v2/user/getUserPatronControlLogList 的当日全量手动开启养客记录：
   * - 赠送金额 = 当日所有手动开启 (op_type === 1) 的预设养客总额 (amount / 10000)，与首存养客报表二「养客总额度」口径一致
   * - 领取人数 / 参与人数 = 当日手动开启养客的会员数（按 account3d_id 去重，同一人开启两次只算 1 人）
   */
  private async fetchSingleDayPatronCategoryCell(
    reportDate: string,
    token: string
  ): Promise<Tab3RewardTaskCell> {
    const { utc7StartTs, utc7EndTs } = parseUtc7DayBounds(reportDate, reportDate)
    const agentId = String(
      this.state.queryConfig.agentId || this.siteProfileGetter().agentIdText
    ).trim()
    const pSize = 20 // 养客接口每页 20 行，大页容易 504 超时
    // 窗口 2 养客接口走加密会话，多页并发时后几页容易被网关拒掉（返回非加密的错误页），与 Tab5 同步一样逐页拉取
    const MAX_CONCURRENT_PAGES = 1
    const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const manualOpenLogs: any[] = []

    const fetchPage = async (pageNum: number) => {
      const queryParams: Record<string, any> = {
        page: pageNum,
        size: pSize,
        start_time: utc7StartTs,
        end_time: utc7EndTs,
        type: 14,
      }
      if (agentId && Number(agentId) > 0) {
        queryParams.agent_id = Number(agentId)
      }
      let res = await executeTab2EncryptedRequest({
        url: '/v2/user/getUserPatronControlLogList',
        method: 'GET',
        params: queryParams,
        token,
      })
      for (
        let retry = 1;
        !res.ok && (res.status === 403 || res.status === 429 || res.status >= 500 || res.status === 0) && retry <= 3;
        retry++
      ) {
        await sleepMs(600 * retry)
        res = await executeTab2EncryptedRequest({
          url: '/v2/user/getUserPatronControlLogList',
          method: 'GET',
          params: queryParams,
          token,
        })
      }
      if (!res.ok) {
        throw new Error(`窗口 2 养客记录第 ${pageNum} 页 HTTP ${res.status}：${res.error || '请求失败'}`)
      }
      const body = res.decryptedData
      if (!body || (body.code !== 1 && body.code !== 200 && body.code !== 0)) {
        throw new Error(body?.msg || '窗口 2 养客记录接口返回异常或 Token 已过期')
      }
      return body
    }

    const consumeList = (list: any[]) => {
      for (const item of list) {
        const ts = Number(item?.save_time_stamp || 0)
        if (ts >= utc7StartTs && ts <= utc7EndTs && Number(item?.op_type) === 1) {
          manualOpenLogs.push(item)
        }
      }
    }

    const firstBody = await fetchPage(1)
    const total = Number(firstBody?.data?.total ?? 0)
    const totalPages = Math.min(500, Math.max(1, Math.ceil(total / pSize)))
    const firstList: any[] = Array.isArray(firstBody?.data?.list) ? firstBody.data.list : []
    consumeList(firstList)

    for (let batchStart = 2; batchStart <= totalPages; batchStart += MAX_CONCURRENT_PAGES) {
      const batchPages: number[] = []
      for (let p = batchStart; p < batchStart + MAX_CONCURRENT_PAGES && p <= totalPages; p++) {
        batchPages.push(p)
      }
      this.state.dailyOpStepText = `正在拉取 ${reportDate} 报表二[数据分类] - 养客金额 (第 ${batchPages[0]}~${batchPages[batchPages.length - 1]}/${totalPages} 页)...`
      this.broadcastState()

      const bodies = await Promise.all(batchPages.map((p) => fetchPage(p)))
      for (const body of bodies) {
        const list: any[] = Array.isArray(body?.data?.list) ? body.data.list : []
        consumeList(list)
      }
    }

    let totalPatronAmount = 0
    for (const item of manualOpenLogs) {
      totalPatronAmount += Number(item?.amount || 0) / 10000
    }
    const roundedAmount = Number(totalPatronAmount.toFixed(2))
    const patronUserIds = new Set<string>()
    for (const item of manualOpenLogs) {
      const uid = String(item?.account3d_id ?? item?.user_id ?? '').trim()
      if (uid) patronUserIds.add(uid)
    }
    const patronUserCount = patronUserIds.size

    return {
      taskType: 15,
      taskLabel: '养客',
      prizeAmount: roundedAmount,
      prizeAmountText: roundedAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      claimedCount: patronUserCount,
      participantCount: patronUserCount,
    }
  }

  /**
   * 拉取某一天某个渠道的充值拉单数、拉单金额、成功单数(状态2+13)、成功金额(状态2+13)
   */
  private async fetchSingleChannelRechargeStats(
    reportDate: string,
    tripartiteId: string,
    channelName: string
  ): Promise<Tab3ChannelRechargeItem> {
    const startTime = `${reportDate} 00:00:00`
    const endTime = `${reportDate} 23:59:59`
    const parseMoney = (val: any): number => {
      if (val === null || val === undefined || val === '') return 0
      const n = Number(String(val).replace(/,/g, ''))
      return Number.isFinite(n) ? Number(n.toFixed(2)) : 0
    }

    const queryByOrderStatus = async (orderStatus: string) => {
      return await this.requestTab1Json({
        pathnameAndSearch: '/transferMoney/list',
        method: 'POST',
        body: {
          offset: 0,
          limit: 10,
          userAccount: '',
          orderStatus,
          startTime,
          endTime,
          timeSearchType: '2',
          tripartiteId: [tripartiteId],
          orderIndex: '',
          rechargeOrderMoney: '',
          testTierFilter: '2',
          pageNumber: 1,
          pageSize: 10,
        },
      })
    }

    const allResp = await queryByOrderStatus('')
    const orderCount = Number(allResp?.data?.total ?? 0)
    const orderAmount = parseMoney(
      allResp?.data?.summaryRechargeMoney ?? allResp?.data?.summaryRechargeOrderMoney ?? 0
    )

    if (orderCount <= 0) {
      return {
        tripartiteId,
        channelName,
        orderCount: 0,
        orderAmount: 0,
        successCount: 0,
        successAmount: 0,
      }
    }

    const [status2Resp, status13Resp] = await Promise.all([
      queryByOrderStatus('2'),
      queryByOrderStatus('13'),
    ])

    const count2 = Number(status2Resp?.data?.total ?? 0)
    const amount2 = parseMoney(
      status2Resp?.data?.summaryRechargeMoney ?? status2Resp?.data?.summaryRechargeOrderMoney ?? 0
    )
    const count13 = Number(status13Resp?.data?.total ?? 0)
    const amount13 = parseMoney(
      status13Resp?.data?.summaryRechargeMoney ?? status13Resp?.data?.summaryRechargeOrderMoney ?? 0
    )

    return {
      tripartiteId,
      channelName,
      orderCount,
      orderAmount,
      successCount: count2 + count13,
      successAmount: Number((amount2 + amount13).toFixed(2)),
    }
  }

  /**
   * 拉取 4-Tab 综合运营报表：
   * - 第1个Tab (后台日运营报表): /report/operationalStatic/dailyOperationReport/list + /report/retentionStatic/rechargeRetention/list
   * - 第2个Tab (数据分类): /rewardRecord/list (taskType = 2..14 循环拉取全天数据)
   * - 第4个Tab (充值渠道数据): /transferMoney/list (拉取 4 个渠道拉单与成功数据)
   * 并按日期自动缓存与合并历史数据
   */
  public async fetchBackendDailyOpReport(input: { startDate: string; endDate: string }) {
    if (this.state.isFetchingDailyOpReport) {
      return this.getPayload()
    }

    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(input?.startDate || '')
      ? input.startDate
      : getUtc7DateString(-1)
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(input?.endDate || '')
      ? input.endDate
      : startDate

    this.state.isFetchingDailyOpReport = true
    this.state.dailyOpError = ''
    this.state.dailyOpStepText = `步骤 1/3：正在从窗口 1 拉取 ${startDate} ~ ${endDate} 运营报表与留存报表...`
    this.broadcastState()

    try {
      const ts = Date.now()
      const opUrl = `/report/operationalStatic/dailyOperationReport/list?offset=0&limit=100&currencyType=&startTime=${encodeURIComponent(
        startDate
      )}&endTime=${encodeURIComponent(endDate)}&_=${ts}`
      const retUrl = `/report/retentionStatic/rechargeRetention/list?offset=0&limit=100&currencyType=0&startTime=${encodeURIComponent(
        startDate
      )}&endTime=${encodeURIComponent(endDate)}&_=${ts + 1}`

      const [opResp, retResp] = await Promise.all([
        this.requestTab1Json({ pathnameAndSearch: opUrl, method: 'GET' }),
        this.requestTab1Json({ pathnameAndSearch: retUrl, method: 'GET' }),
      ])

      if (!opResp || opResp.code !== 200) {
        throw new Error(opResp?.msg || '窗口 1 每日运营统计报表请求失败，请确认窗口 1 已登录')
      }

      const opList: any[] = Array.isArray(opResp.data?.list) ? opResp.data.list : []
      const retList: any[] =
        retResp && retResp.code === 200 && Array.isArray(retResp.data?.list)
          ? retResp.data.list
          : []

      // 建立留存报表 statisticDate -> firstRechargeAndRegisterUserCount 映射
      const retentionMap = new Map<string, number>()
      for (const r of retList) {
        const d = String(r?.statisticDate || '').trim()
        if (d) {
          const count =
            Number(String(r?.firstRechargeAndRegisterUserCount ?? '0').replace(/,/g, '')) || 0
          retentionMap.set(d, count)
        }
      }

      // 将已有历史数据按日期建索引，保留人工填写字段 (广告消耗、自媒体费用、提现手续费)
      const existingMap = new Map<string, Tab3BackendDailyReportItem>()
      for (const item of this.state.dailyOpHistory) {
        if (item && item.reportDate) {
          existingMap.set(item.reportDate, item)
        }
      }

      const fetchedDates: string[] = []
      let updatedCount = 0
      for (const row of opList) {
        const reportDate = String(row?.reportDate || '').trim()
        if (!reportDate) continue
        fetchedDates.push(reportDate)

        const prev = existingMap.get(reportDate)
        const firstRechargeAndReg = retentionMap.has(reportDate)
          ? retentionMap.get(reportDate)!
          : prev?.firstRechargeAndRegisterUserCount ?? 0

        const newItem: Tab3BackendDailyReportItem = {
          reportDate,
          currencyDesc: String(row.currencyDesc ?? '印尼盾'),
          accountBalance: String(row.accountBalance ?? '0.00'),
          balanceChange: String(row.balanceChange ?? '0.00'),
          channelLinkUniqueIpCount: String(row.channelLinkUniqueIpCount ?? '0'),
          newAgents: String(row.newAgents ?? '0'),
          newMembersRegistered: String(row.newMembersRegistered ?? '0'),
          firstDepositMembers: String(row.firstDepositMembers ?? '0'),
          loginMembers: String(row.loginMembers ?? '0'),
          depositMembers: String(row.depositMembers ?? '0'),
          depositTimes: String(row.depositTimes ?? '0'),
          withdrawMembers: String(row.withdrawMembers ?? '0'),
          withdrawTimes: String(row.withdrawTimes ?? '0'),
          bigPlayers: String(row.bigPlayers ?? '0'),
          firstDepositAmount: String(row.firstDepositAmount ?? '0.00'),
          totalDeposit: String(row.totalDeposit ?? '0.00'),
          transferDeposit: String(row.transferDeposit ?? '0.00'),
          thirdPartyDeposit: String(row.thirdPartyDeposit ?? '0.00'),
          totalWithdraw: String(row.totalWithdraw ?? '0.00'),
          transferWithdraw: String(row.transferWithdraw ?? '0.00'),
          depositWithdrawDiff: String(row.depositWithdrawDiff ?? '0.00'),
          manualAdd: String(row.manualAdd ?? '0.00'),
          manualSub: String(row.manualSub ?? '0.00'),
          gameBetMembers: String(row.gameBetMembers ?? '0'),
          gameEffectiveBet: String(row.gameEffectiveBet ?? '0.00'),
          gameKillRate: String(row.gameKillRate ?? '0.00%'),
          gameProfitLoss: String(row.gameProfitLoss ?? '0.00'),
          gameBetSettlementNo: String(row.gameBetSettlementNo ?? '0.00'),
          gameCapital: String(row.gameCapital ?? '0.00'),
          betToDepositRatio: String(row.betToDepositRatio ?? '0.00'),
          commission: String(row.commission ?? '0.00'),
          giftTotal: String(row.giftTotal ?? '0.00'),
          activityRewards: String(row.activityRewards ?? '0.00'),
          vipBackwater: String(row.vipBackwater ?? '0.00'),
          vipRewards: String(row.vipRewards ?? '0.00'),
          rechargeGift: String(row.rechargeGift ?? '0.00'),
          updateTime: String(row.updateTime ?? '-'),
          firstRechargeAndRegisterUserCount: firstRechargeAndReg,
          adCost: prev?.adCost ?? null,
          otherTrafficCost: prev?.otherTrafficCost ?? null,
          withdrawFee: prev?.withdrawFee ?? null,
        }

        existingMap.set(reportDate, newItem)
        updatedCount++
      }

      const merged = Array.from(existingMap.values()).sort((a, b) =>
        b.reportDate.localeCompare(a.reportDate)
      )
      this.state.dailyOpHistory = merged
      this.broadcastState()

      // ==================== 步骤 2/3：拉取报表二「数据分类」(/rewardRecord/list taskType=2..14 + 窗口2养客总额) ====================
      const datesToFetchCategory =
        fetchedDates.length > 0 ? fetchedDates : [startDate]
      const catMap = new Map<string, Tab3DataCategoryRow>()
      for (const c of this.state.dataCategoryHistory) {
        if (c && c.reportDate) {
          catMap.set(c.reportDate, c)
        }
      }

      let tab2Token = ''
      try {
        tab2Token = await this.tokenResolver()
      } catch {
        tab2Token = ''
      }

      const patronFailures: string[] = []
      for (const dStr of datesToFetchCategory) {
        this.state.dailyOpStepText = `步骤 2/3：正在循环拉取 ${dStr} 报表二[数据分类] ${REWARD_TASK_TYPES.length} 类奖励记录 + 养客金额...`
        this.broadcastState()

        const tasksRecord: Record<number, Tab3RewardTaskCell> = {}

        for (const tDef of REWARD_TASK_TYPES) {
          const cell = await this.fetchSingleTaskTypeFullDay(
            dStr,
            tDef.taskType,
            tDef.label,
            tDef.taskSonType,
            tDef.key,
            tDef.excludeSonTypes
          )
          tasksRecord[tDef.key] = cell
        }

        // 将从「活动领取 (taskType=6)」剥离出的子项（天降宝箱 6-53、超级加倍 6-52）金额从父项中扣减，避免重复统计；
        // 人数已在拉取时跳过子项记录按人去重，不能直接相减（同一人既领普通活动又领宝箱会被多减）
        for (const tDef of REWARD_TASK_TYPES) {
          if (tDef.deductFromKey === undefined) continue
          const parentCell = tasksRecord[tDef.deductFromKey]
          const childCell = tasksRecord[tDef.key]
          if (!parentCell || !childCell) continue

          const nextPrize = Math.max(
            0,
            Number((parentCell.prizeAmount - childCell.prizeAmount).toFixed(2))
          )
          parentCell.prizeAmount = nextPrize
          parentCell.prizeAmountText = nextPrize.toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })
        }

        let totalAmount = 0
        for (const tDef of REWARD_TASK_TYPES) {
          totalAmount += tasksRecord[tDef.key]?.prizeAmount ?? 0
        }

        // 拉取窗口 2 当日(UTC+7)养客总额，作为第 14 项「养客」(taskType=15) 并计入总金额；若接口或 Token 异常则兜底为 0，不中断报表拉取
        this.state.dailyOpStepText = `步骤 2/3：正在拉取 ${dStr} 报表二[数据分类] - 养客总额...`
        this.broadcastState()
        let patronCell: Tab3RewardTaskCell = {
          taskType: 15,
          taskLabel: '养客',
          prizeAmount: 0,
          prizeAmountText: '0.00',
          claimedCount: 0,
          participantCount: 0,
        }
        let patronError = tab2Token ? '' : '窗口 2 未登录或未获取到 Token'
        if (tab2Token) {
          try {
            patronCell = await this.fetchSingleDayPatronCategoryCell(dStr, tab2Token)
          } catch (patronErr: any) {
            patronError = patronErr?.message || String(patronErr)
          }
        }
        if (patronError) {
          // 拉取失败不能悄悄记成 0：有上次缓存就沿用，并在报表上提示
          const prevPatron = catMap.get(dStr)?.tasks?.[15]
          if (prevPatron) patronCell = prevPatron
          patronFailures.push(`${dStr}（${patronError}${prevPatron ? '，已沿用上次结果' : '，暂记为 0'}）`)
          console.warn(`[Tab3Controller] 拉取 ${dStr} 养客金额失败:`, patronError)
        }
        tasksRecord[15] = patronCell
        totalAmount += patronCell.prizeAmount

        catMap.set(dStr, {
          reportDate: dStr,
          totalAmount: Number(totalAmount.toFixed(2)),
          tasks: tasksRecord,
        })

        this.state.dataCategoryHistory = Array.from(catMap.values()).sort((a, b) =>
          b.reportDate.localeCompare(a.reportDate)
        )
        this.broadcastState()
      }

      // ==================== 步骤 3/3：拉取报表四「充值渠道数据」(/transferMoney/list, 4大渠道) ====================
      const chMap = new Map<string, Tab3RechargeChannelDayRow>()
      for (const chRow of this.state.rechargeChannelHistory) {
        if (chRow && chRow.reportDate) {
          chMap.set(chRow.reportDate, chRow)
        }
      }

      for (const dStr of datesToFetchCategory) {
        this.state.dailyOpStepText = `步骤 3/3：正在拉取 ${dStr} 报表四[充值渠道数据] 4大渠道成功率...`
        this.broadcastState()

        const channelsData = await Promise.all(
          RECHARGE_CHANNELS.map((ch) =>
            this.fetchSingleChannelRechargeStats(dStr, ch.tripartiteId, ch.channelName)
          )
        )

        chMap.set(dStr, {
          reportDate: dStr,
          channels: channelsData,
        })

        this.state.rechargeChannelHistory = Array.from(chMap.values()).sort((a, b) =>
          b.reportDate.localeCompare(a.reportDate)
        )
        this.broadcastState()
      }

      this.state.isFetchingDailyOpReport = false
      this.state.dailyOpStepText = `拉取完成：本次更新 ${updatedCount} 天运营报表、数据分类与充值渠道数据，累计已缓存 ${merged.length} 天 (${formatNowTimeText()})`
      if (patronFailures.length > 0) {
        this.state.dailyOpError = `养客数据拉取失败：${patronFailures.join('；')}。请在窗口 2 重新登录后再搜索一次`
      }
      this.saveState()
      this.broadcastState()
    } catch (err: any) {
      this.state.isFetchingDailyOpReport = false
      this.state.dailyOpError = err?.message || '拉取后台日运营与数据分类报表失败'
      this.state.dailyOpStepText = `拉取失败：${this.state.dailyOpError}`
      this.broadcastState()
    }

    return this.getPayload()
  }

  public updateDailyOpManualFields(input: {
    reportDate: string
    adCost?: number | null
    otherTrafficCost?: number | null
    withdrawFee?: number | null
  }) {
    const target = this.state.dailyOpHistory.find((r) => r.reportDate === input?.reportDate)
    if (target) {
      if (input.adCost !== undefined) target.adCost = input.adCost
      if (input.otherTrafficCost !== undefined) target.otherTrafficCost = input.otherTrafficCost
      if (input.withdrawFee !== undefined) target.withdrawFee = input.withdrawFee
      this.saveState()
      this.broadcastState()
    }
    return this.getPayload()
  }

  /**
   * 按站点更新报表一人工填写的列（窗口 6 远程查看时用本机 Tab3 保存）：
   * 本机 Tab3 可能还没拉过这天的报表，没有这一行就先建一条空行，之后 Tab3 拉报表时会保留这里填的值
   */
  public updateDailyOpManualFieldsForSite(
    siteId: Tab1SiteId,
    input: { reportDate: string; adCost?: number | null; otherTrafficCost?: number | null; withdrawFee?: number | null }
  ) {
    const reportDate = String(input?.reportDate || '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) return
    const isCurrent = siteId === this.currentSiteId
    const cache = isCurrent ? null : this.readSiteCache(siteId)
    const history: Tab3BackendDailyReportItem[] = isCurrent ? this.state.dailyOpHistory : [...(cache?.dailyOpHistory || [])]

    let target = history.find((r) => r.reportDate === reportDate)
    if (!target) {
      target = emptyDailyOpItem(reportDate)
      history.push(target)
      history.sort((a, b) => b.reportDate.localeCompare(a.reportDate))
    }
    if (input.adCost !== undefined) target.adCost = input.adCost
    if (input.otherTrafficCost !== undefined) target.otherTrafficCost = input.otherTrafficCost
    if (input.withdrawFee !== undefined) target.withdrawFee = input.withdrawFee

    if (isCurrent) {
      this.saveState()
      this.broadcastState()
    } else {
      this.writeSiteCache(siteId, { ...cache, dailyOpHistory: history.slice(0, 365) })
    }
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('tab3:get-state', () => this.getPayload())

    ipcMain.handle('tab3:save-notes', (_, notes: string) => {
      this.state.notes = String(notes ?? '')
      this.state.lastActionText = `已保存 (${formatNowTimeText()})`
      this.saveState()
      this.broadcastState()
      return this.getPayload()
    })

    ipcMain.handle(
      'tab3:fetch-patron-logs',
      async (_, config?: Partial<Tab3PatronQueryConfig>) => {
        return await this.fetchPatronLogsByUtc7(config)
      }
    )

    ipcMain.handle('tab3:stop-fetch', () => {
      return this.stopFetching()
    })

    ipcMain.handle('tab3:reset-yesterday', async () => {
      const yesterday = getUtc7DateString(-1)
      return await this.fetchPatronLogsByUtc7({
        startDate: yesterday,
        endDate: yesterday,
      })
    })

    ipcMain.handle(
      'tab3:analyze-report',
      async (_, input: { targetDate: string; agentId?: string; lookupMissingUsers?: boolean }) => {
        return await this.analyzeDailyPatronReport(input)
      }
    )

    ipcMain.handle('tab3:stop-analysis', () => {
      return this.stopAnalysis()
    })

    ipcMain.handle('tab3:clear-analysis-history', () => {
      return this.clearAnalysisHistory()
    })

    ipcMain.handle(
      'tab3:fetch-daily-op-report',
      async (_, input: { startDate: string; endDate: string }) => {
        return await this.fetchBackendDailyOpReport(input)
      }
    )

    ipcMain.handle(
      'tab3:update-daily-op-manual',
      (
        _,
        input: {
          reportDate: string
          adCost?: number | null
          otherTrafficCost?: number | null
          withdrawFee?: number | null
        }
      ) => {
        return this.updateDailyOpManualFields(input)
      }
    )
  }
}
