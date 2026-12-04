import type { Tab5SyncSource } from '../config'

export interface Tab5SyncStateRow {
  source: Tab5SyncSource
  backfillDone: boolean
  nextPage: number
  totalRemote: number
  syncedRows: number
  lastSyncAt: number
  lastError: string
  windowStartDate: string
}

export interface Tab5UserRecord {
  userId: string
  account: string
  channelSource: string
  registerChannel: string
  registerSource: string
  vipLevel: number
  currency: string
  balance: number
  totalRecharge: number
  totalWithdraw: number
  netDiff: number
  rechargeCount: number
  withdrawCount: number
  firstRechargeAmount: number
  firstRechargeTime: string
  firstRechargeTs: number
  registerTime: string
  registerTs: number
  registerDate: string
  lastLoginTime: string
  lastActiveTs: number
  parentAccount: string
  agentAccount: string
  remark: string
  /** 1 = 测试层级会员（统计时排除） */
  isTest?: number
}

export interface Tab5RechargeRecord {
  orderKey: string
  orderNo: string
  userId: string
  userAccount: string
  orderStatus: number
  orderStatusText: string
  isSuccess: number
  tripartiteId: string
  channelName: string
  orderMoney: number
  actualMoney: number
  currency: string
  createTime: string
  createTs: number
  completeTime: string
  completeTs: number
  eventTs: number
  eventDate: string
}

export interface Tab5WithdrawRecord {
  orderKey: string
  orderNo: string
  userId: string
  userAccount: string
  orderStatus: number
  orderStatusText: string
  isSuccess: number
  tripartiteId: string
  channelName: string
  withdrawType: string
  orderMoney: number
  actualMoney: number
  fee: number
  currency: string
  createTime: string
  createTs: number
  completeTime: string
  completeTs: number
  eventTs: number
  eventDate: string
}

export interface Tab5RewardRecord {
  recordKey: string
  userId: string
  userAccount: string
  taskType: number
  taskSonType: number
  taskName: string
  prizeAmount: number
  isClaimed: number
  getTime: string
  createTime: string
  eventTs: number
  eventDate: string
  currency: string
  /** 后台返回了活动 ID 才有（自定义活动配送用来对上是哪个活动） */
  activityId: string
  isTest?: number
}

export interface Tab5PatronRecord {
  recordKey: string
  agentId: number
  agentName: string
  account3dId: string
  userAccount: string
  userId: string
  opType: number
  opTypeText: string
  patronType: number
  patronTypeText: string
  presetAmount: number
  giftAmount: number
  betCount: number
  successBetCount: number
  currency: string
  saveTs: number
  eventDate: string
  saveTime: string
}

export interface Tab5DailyOpReportRecord {
  reportDate: string
  currencyDesc: string
  accountBalance: number
  balanceChange: number
  channelUniqueIp: number
  newAgents: number
  bigPlayers: number
  newMembersRegistered: number
  firstDepositMembers: number
  loginMembers: number
  depositMembers: number
  depositTimes: number
  withdrawMembers: number
  withdrawTimes: number
  firstDepositAmount: number
  totalDeposit: number
  transferDeposit: number
  thirdPartyDeposit: number
  totalWithdraw: number
  transferWithdraw: number
  depositWithdrawDiff: number
  manualAdd: number
  manualSub: number
  gameBetMembers: number
  gameEffectiveBet: number
  gameKillRate: string
  gameProfitLoss: number
  gameBetSettlementNo: number
  gameCapital: number
  betToDepositRatio: number
  commission: number
  giftTotal: number
  testGiftTotal?: number
  activityRewards: number
  vipBackwater: number
  vipRewards: number
  rechargeGift: number
  firstRechargeAndRegisterCount: number
  rawUpdateTime: string
}

const REWARD_TYPE_LABELS: Record<number, string> = {
  2: 'VIP领取',
  3: '推荐位',
  4: '任务领取',
  5: '下注奖励',
  6: '活动领取',
  7: '代理佣金',
  8: '返水领取',
  9: '任务中心-新人',
  10: '任务中心-每日',
  11: '任务中心-每周',
  12: '利息宝',
  13: '公告',
  14: 'APP下载奖励',
}

export function getRewardTypeLabel(taskType: number, taskSonType: number): string {
  if (taskType === 6 && taskSonType === 53) return '天降宝箱 (6-53)'
  if (taskType === 6 && taskSonType === 52) return '超级加倍 (6-52)'
  if (taskType === 6 && taskSonType === 11) return '自定义活动 (6-11)'
  const base = REWARD_TYPE_LABELS[taskType] || `类型 ${taskType}`
  return taskSonType > 0 ? `${base} (${taskType}-${taskSonType})` : `${base} (${taskType})`
}

export interface Tab5ResyncTask {
  source: Tab5SyncSource
  // 用户最初选择的日期段
  startDate: string
  endDate: string
  // 下一个待同步的日期（之前的日期已完成）
  resumeDate: string
  updatedAt: number
}
