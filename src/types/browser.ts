export type TabId = 'tab1' | 'tab2' | 'tab3' | 'tab4' | 'tab5' | 'tab6' | 'tab7'
export type Tab1SiteId = '201' | '106'

export interface Tab1SiteProfile {
  id: Tab1SiteId
  label: string
  shortLabel: string
  url: string
  allowedOrigin: string
  partition?: string
  agentId: number
  agentIdText: string
  dbFileName: string
}

export interface FindInPageState {
  text: string
  activeMatchOrdinal: number
  matches: number
}

export interface NavState {
  activeTabId: TabId
  activeSiteId?: Tab1SiteId
  hiddenTabs?: TabId[]
  tabOrder?: TabId[]
  tabTitles: Record<TabId, string>
  url: string
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  title: string
  isAudioMuted: boolean
  isToolbarVisible: boolean
  isSidebarVisible: boolean
  zoomFactor?: number
  isFindBarVisible?: boolean
  findState?: FindInPageState
}

export interface ScriptStepLog {
  name: string
  ok: boolean
  message: string
}

export interface ScriptExecutionLog {
  ok: boolean
  mode: string
  source: string
  timeText: string
  steps: ScriptStepLog[]
}

export type Tab1PushTargetType = 'new_users' | 'batch_users'

export interface Tab1UserPushTaskItem {
  id: string
  name: string
  targetType: Tab1PushTargetType
  recipients: string
  title: string
  content: string
  scheduleEnabled: boolean
  scheduleTime: string
  lastTriggeredSlot?: string
  lastRunText: string
}

export type Tab1VideoPointActionMode = 'point' | 'free_all'

export interface Tab1VideoPointConfig {
  pageSize: number
  startPage: number
  endPage: number
  minEpisodeCount: number
  freeEpisodes: string
  episodePointPrice: number
  skipAlreadyConfigured: boolean
}

export interface Tab1VideoPointState {
  config: Tab1VideoPointConfig
  isRunning: boolean
  runningMode?: Tab1VideoPointActionMode
  currentPage: number
  totalPages: number
  totalVideos: number
  scannedCount: number
  matchedCount: number
  updatedCount: number
  savedPageBatchCount: number
  statusText: string
  lastRunText: string
}

export interface Tab1VipFieldDiff {
  field: string
  label: string
  oldVal: string
  newVal: string
}

export interface Tab1VipDiffRow {
  level: number
  vipAwardId: number | null
  matched: boolean
  currency: string
  changes: Tab1VipFieldDiff[]
  updatePayload: Record<string, any> | null
  lastResult?: {
    ok: boolean
    message: string
    timeText: string
  }
}

export interface Tab1VipBatchState {
  fileName: string
  sheetName: string
  currency: number
  excelCount: number
  serverCount: number
  matchedCount: number
  changedCount: number
  unmatchedLevels: number[]
  rows: Tab1VipDiffRow[]
  isLoadingList: boolean
  isRunning: boolean
  currentIndex: number
  totalToRun: number
  successCount: number
  failCount: number
  statusText: string
  lastRunText: string
}

export interface Tab1SiteScriptStatus {
  runningCount: number
  labels: string[]
}

export interface Tab1AutoLoginSiteState {
  siteId: Tab1SiteId
  label: string
  enabled: boolean
  username: string
  hasPassword: boolean
  hasTotpSecret: boolean
  isLoggingIn: boolean
  lastLoginText: string
  lastError: string
}

export interface Tab1AutoLoginSaveInput {
  siteId: Tab1SiteId
  enabled?: boolean
  username?: string
  password?: string
  clearPassword?: boolean
  totpSecret?: string
  clearTotpSecret?: boolean
  clearAll?: boolean
}

export interface Tab1ScriptState {
  activeSiteId?: Tab1SiteId
  siteScriptStatuses?: Record<Tab1SiteId, Tab1SiteScriptStatus>
  enabled: boolean
  logs: ScriptExecutionLog[]
  autoRefreshEnabled: boolean
  autoRefreshMinutes: number
  lastAutoRefreshTime: string
  lastUserActiveTimestamp: number
  rechargePushEnabled: boolean
  rechargeBaselineId: string
  rechargePollSeconds: number
  rechargeSuccessTitleTemplate: string
  rechargeSuccessContentTemplate: string
  rechargeFailTitleTemplate: string
  rechargeFailContentTemplate: string
  rechargeCancelTitleTemplate: string
  rechargeCancelContentTemplate: string
  rechargePendingOrderIds: number[]
  rechargeLastPollText: string
  lastRechargePollTimestamp: number
  newUserPushEnabled: boolean
  newUserPushTime: string
  newUserPushTitle: string
  newUserPushContent: string
  newUserPushLastRunText: string
  batchUserPushRecipients: string
  batchUserPushTitle: string
  batchUserPushContent: string
  batchUserPushLastRunText: string
  userPushTasks: Tab1UserPushTaskItem[]
  videoPoint: Tab1VideoPointState
  vipBatch?: Tab1VipBatchState
}

export interface Tab2RequestResult {
  ok: boolean
  status: number
  method: string
  targetUrl: string
  pathname: string
  innerPlaintext: {
    timestamp: number
    query: string
    bodyPreview: string
    content_type: string
  }
  requestEnvelope: {
    version: number
    session: string
    key_id: string
    request_id: string
    iv: string
    ciphertext: string
    encrypted_key?: string
  }
  rawEncryptedResponse: any
  outerMetadata?: {
    content_type?: string
    content_disposition?: string
    session?: string
    session_ttl?: number
  }
  decryptedData: any
  error?: string
  durationMs: number
}

export interface Tab2PpImportedGame {
  gameId: number
  gameName: string
  minBet: number
  maxBet: number
  matched: boolean
  sheet1Name?: string
}

export interface Tab2PpPreviewItem {
  vendor?: 'PP' | 'PG'
  gameId: number
  gameName: string
  targetMinBet: number
  targetMaxBet: number
  pgCsRawText?: string
  pgAmountDisplayText?: string
  lines: number
  levelsText: string
  oldAmountRaw: string
  newAmountRaw: string
  oldMinLimit: number
  oldMaxLimit: number
  newMinLimit: number
  newMaxLimit: number
  actualMinTotalBet: number
  actualMaxTotalBet: number
  oldDefaultRaw: string
  newDefaultRaw: string
  oldDefaultDesc: string
  newDefaultDesc: string
  newDefaultTotalBet: number
  ok: boolean
  error?: string
}

export interface Tab2PpBatchState {
  vendor?: 'PP' | 'PG'
  agentId: number
  fileName: string
  sheet1Count: number
  sheet2Count: number
  matchedCount: number
  unmatchedNames: string[]
  isPreviewing: boolean
  previewItems: Tab2PpPreviewItem[]
  isRunning: boolean
  currentIndex: number
  totalToRun: number
  successCount: number
  failCount: number
  statusText: string
  lastRunText: string
  recentResults: Array<{
    gameId: number
    gameName: string
    ok: boolean
    summary: string
  }>
}

export interface Tab2ScriptState {
  enabled: boolean
  lastRunText: string
  token: string
  lastTestResult: Tab2RequestResult | null
  logs: ScriptExecutionLog[]
  ppBetLimit?: Tab2PpBatchState
}

export type PatronStatusFilter = 'both' | 'condition_close' | 'manual_open' | 'all'

export interface Tab3PatronQueryConfig {
  startDate: string
  endDate: string
  agentId: string
  pageSize: number
  statusFilter: PatronStatusFilter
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
  targetDate: string // A列: 日期
  totalDepositAmount: number // B列: 充值总额 (totalDeposit)
  totalBetAmount: number // C列: 投注总额 (gameEffectiveBet)
  turnoverMultiple: number // D列: 流水倍数 (= C / B)
  activityPrizeAmount: number // E列: 活动彩金 (dailyOperationReport/list -> giftTotal)
  patronQuotaAmount: number // F列: 养客额度 (首存预设养客金额 amount 总数)
  secondPatronQuotaAmount?: number // 二存养客金额 (手动开启第二次出现同ID的预设养客额度总数)
  thirdPatronQuotaAmount?: number // 三存养客金额 (Tab5：手动开启第三次及以后出现同ID的预设养客额度总数)
  gameProfitAmount: number // G列: 游戏盈利 (= C * 0.04)
  actualProfitAmount: number // H列: 实际盈利 (= G - E - F - 二存养客金额)
  profitRate: number // I列: 利润点 (= H / B)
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
  /** Tab5：加四存之后生成的快照才有 */
  deposit4Count?: number
  deposit4Ratio?: number
  deposit2ThenFirstWithdrawCount?: number
  deposit2ThenFirstWithdrawRatio?: number
}

export interface Tab3ReportAnalysisResult {
  targetDate: string
  agentId: string
  firstDepositCount: number // B列: 首存人数 (来自 Tab1 dailyOperationReport)
  patronManualOpenCount: number // C列: 首存养客人数 (来自 Tab2 手动开启数量)
  patronUniqueUserCount: number // 去重后的手动开启玩家数
  actualGiftAmountTotal: number // D列口径1: 实际养客金额总额
  presetGiftAmountTotal: number // D列口径2: 手动开启预设养客额度总额 (如 2.xlsx 的 5068500)
  secondDepositPatronAmountTotal?: number // 二存养客金额: 手动开启第二次出现同ID的预设养客额度总额
  thirdDepositPatronAmountTotal?: number // 三存养客金额 (Tab5)：手动开启第三次及以后出现同ID的预设养客额度总额
  conditionCloseAllGiftTotal: number // 当日全部达成条件关闭的实际养客金额总额
  registerTotalCount: number // Tab1 当日新注册会员总数 (/user/list)
  byRegisterOnly: Tab3MetricsGroup // 仅匹配当日新注册会员 (3.xlsx 口径)
  byFirstAndRegister: Tab3MetricsGroup // 匹配当日首充 + 当日注册会员
  byAllManualOpen: Tab3MetricsGroup // 匹配全部手动开启玩家 (含往日注册)
  profitSummary: Tab3ProfitSummary // 养客统计.xlsx 数据行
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

export interface Tab3RewardTaskCell {
  taskType: number
  taskLabel: string
  prizeAmount: number // 赠送金额数值
  prizeAmountText: string // totalPrizeNumFormat 原始字符串或格式化字符串
  claimedCount: number // 领取人数 = list 中 getTime 为 true 数量（Tab5：按领取时间算在领取那天）
  participantCount: number // 参与人数 = list 总数
  claimedAmount?: number // 领取金额：按领取时间算在领取那天（Tab5 本地库才有；养客 = 当天关闭的实际使用金额）
}

export interface Tab3DataCategoryRow {
  reportDate: string // 日期
  totalAmount: number // 总金额 (13项赠送金额之和)
  totalClaimedAmount?: number // 总领取金额（Tab5 本地库才有）
  tasks: Record<number, Tab3RewardTaskCell> // key = taskType (2 ~ 14)
}

export interface Tab3ChannelRechargeItem {
  tripartiteId: string // "1000017" | "1000016" | "1000015" | "1000013"
  channelName: string // "BANKPAY" | "TARSPAY" | "YPAY" | "Cas9"
  orderCount: number // 拉单数 (orderStatus="" 的 total)
  orderAmount: number // 拉单金额 (orderStatus="" 的 summaryRechargeMoney)
  orderCountRatio: number // 单数比例 = 该渠道拉单数 / 当日总拉单数
  successCount: number // 成功单数 (orderStatus="2" + "13" 的 total 之和)
  successAmount: number // 成功金额 (orderStatus="2" + "13" 的 summaryRechargeMoney 之和)
  successRate: number // 成功率 = 成功单数 / 拉单数
  amountRatio: number // 金额占比 = 该渠道成功金额 / 当日总成功金额
}

export interface Tab3RechargeChannelDayRow {
  reportDate: string // 日期 (YYYY-MM-DD)
  totalOrderCount: number // 当日4渠道拉单总数
  totalOrderAmount: number // 当日4渠道拉单总金额
  totalSuccessCount: number // 当日4渠道成功总单数
  totalSuccessAmount: number // 当日4渠道成功总金额
  channels: Tab3ChannelRechargeItem[] // 固定按 BANKPAY, TARSPAY, YPAY, Cas9 顺序 4 条
}

export interface Tab3CustomState {
  notes: string
  lastActionText: string
  queryConfig: Tab3PatronQueryConfig
  isFetching: boolean
  currentPage: number
  totalPages: number
  apiTotalCount: number
  fetchedRawCount: number
  matchedCount: number
  conditionCloseCount: number
  manualOpenCount: number
  utc7RangeText: string
  utc0RangeText: string
  lastFetchTimeText: string
  errorMessage: string
  rows: Tab3PatronLogRow[]

  // 2.xlsx 综合报表分析状态
  isAnalyzingReport: boolean
  analysisStepText: string
  analysisProgressPercent: number
  analysisError: string
  analysisResult: Tab3ReportAnalysisResult | null
  analysisHistory: Tab3ReportAnalysisResult[]

  // 4-Tab 综合报表 (报表一: 后台日运营报表 + 报表二: 数据分类 + 报表四: 充值渠道数据) 状态
  isFetchingDailyOpReport: boolean
  dailyOpStepText: string
  dailyOpError: string
  dailyOpHistory: Tab3BackendDailyReportItem[]
  dataCategoryHistory: Tab3DataCategoryRow[]
  rechargeChannelHistory: Tab3RechargeChannelDayRow[]
}

export interface Tab4OddsItem {
  id: number
  gameType: string
  lotteryCode: string | null
  categoryCode: string | null
  groupName: string | null
  item: string | null
  code: string | null
  nameEn: string | null
  nameId: string | null
  nameVi: string | null
  rate: number | string
  showRate: string
  itemType: any | null
  luckyNumbers: any | null
  maxAmount: any | null
  sort: any | null
}

export interface Tab4OddsDiffItem {
  id: number
  gameType: string
  groupName: string
  item: string
  code: string
  oldRate: string
  newRate: string
  oldShowRate: string
  newShowRate: string
}

export interface Tab4ScriptState {
  selectedGameType: string
  autoRefreshEnabled: boolean
  autoRefreshMinutes: number
  lastAutoRefreshTime: string
  lastUserActiveTimestamp: number
  isFetching: boolean
  fetchProgressText: string
  fetchedCount: number
  totalCount: number
  exportedCount: number
  importedFileName: string
  importedTotalCount: number
  changedCount: number
  diffPreviewList: Tab4OddsDiffItem[]
  onlyUpdateChanged: boolean
  isUpdating: boolean
  updateProgressCount: number
  updateTotalCount: number
  updateSuccessCount: number
  updateFailCount: number
  lastActionText: string
  errorMessage: string
  logs: ScriptExecutionLog[]
}

/** 窗口 7 彩种目录 /api/game/pl/catalog */
export interface Tab7Lottery {
  gameType: string
  lotteryCode: string
  lotteryName: string
}

/** 导出表格的一行：某彩种的一个投注项 */
export interface Tab7ConfigRow {
  gameType: string
  categoryName: string
  lotteryCode: string
  lotteryName: string
  itemId: string
  group: string
  item: string
  itemType: string
  rate: string
  showRate: string
  maxAmount: string
}

/** 导入后识别出的一条修改：odds = 赔率 / 展示赔率，limit = 单项限红 */
export interface Tab7ChangeItem {
  key: string
  kind: 'odds' | 'limit'
  lotteryCode: string
  lotteryName: string
  itemId: string
  item: string
  oldValue: string
  newValue: string
  oldShowRate: string
  newShowRate: string
  status: 'pending' | 'ok' | 'fail'
  message: string
}

export interface Tab7ScriptState {
  hasToken: boolean
  tokenSource: string
  catalog: Tab7Lottery[]
  isLoadingCatalog: boolean
  isFetching: boolean
  fetchProgressText: string
  fetchedLotteries: number
  totalLotteries: number
  exportedRows: number
  importedFileName: string
  importedRowCount: number
  changes: Tab7ChangeItem[]
  isUpdating: boolean
  updateProgressCount: number
  updateTotalCount: number
  updateSuccessCount: number
  updateFailCount: number
  lastActionText: string
  errorMessage: string
  logs: ScriptExecutionLog[]
}

export type Tab5SyncSource = 'users' | 'recharges' | 'withdraws' | 'rewards' | 'patrons'
export type Tab5AnalyticsMenu =
  | 'overview'
  | 'daily'
  | 'sameTime'
  | 'channels'
  | 'rewards'
  | 'users'
  | 'orders'
  | 'compare'
  | 'recall'
  | 'abuse'
  | 'rechargeTier'
  | 'sourceMembers'
  | 'depositSeq'
  | 'depositCount'
  | 'withdrawChannels'
  | 'betRatio'
  | 'forecast'
  | 'sql'
  | 'ai'
  | 'local'
  | 'telegram'
  | 'reports'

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

export interface Tab5ResyncTask {
  source: Tab5SyncSource
  startDate: string
  endDate: string
  resumeDate: string
  updatedAt: number
}

export interface Tab5SyncLogItem {
  timeText: string
  ok: boolean
  message: string
}

export interface Tab5SiteSyncSummary {
  siteId: Tab1SiteId
  shortLabel: string
  isAutoSyncEnabled: boolean
  isSyncing: boolean
  lastSyncTimeText: string
  totalRows: number
}

export interface AppLockState {
  hasPassword: boolean
  /** 无操作多少分钟后锁定，0 = 不自动锁 */
  timeoutMinutes: number
  isLocked: boolean
  retryAfterMs: number
  /** 软件锁设置里勾掉、不在顶部显示的标签 */
  hiddenTabs: TabId[]
}

export type Tab5AiProvider = 'openai' | 'claude' | 'codex'
/** 推理强度（低 / 中 / 高 / 最高） */
export type Tab5AiEffort = 'low' | 'medium' | 'high' | 'max'

export interface Tab5AiPublicConfig {
  provider: Tab5AiProvider
  baseUrl: string
  model: string
  claudeModel: string
  /** 本机 Codex 模型，空 = Codex 默认 */
  codexModel: string
  /** codex.exe 路径，空 = 自动找 */
  codexPath: string
  extraNotes: string
  effort: Tab5AiEffort
  hasApiKey: boolean
  apiKeyMasked: string
  hasClaudeKey: boolean
  claudeKeyMasked: string
  codexLoggedIn: boolean
  codexExe: string
}

export interface Tab5LocalAiConfig {
  rootDir: string
  modelFile: string
  ctxSize: number
  gpuLayers: number
  autoStart: boolean
  idleStopMinutes: number
}

export interface Tab5LocalAiState {
  status: 'stopped' | 'starting' | 'running' | 'error'
  config: Tab5LocalAiConfig
  serverExe: string
  models: string[]
  modelPath: string
  port: number
  startedAt: number
  lastUsedAt: number
  activeRequests: number
  error: string
  logTail: string
}

export interface Tab5AiExportFile {
  name: string
  path: string
  rowCount: number
  written: number
}

export interface Tab5AiUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** 随提问附带的文件：图片 / PDF 为 base64，文本类（含已转成 CSV 的 Excel）为纯文本 */
export interface Tab5AiAttachment {
  name: string
  kind: 'image' | 'pdf' | 'text'
  mediaType: string
  data: string
}

export interface Tab5AiChatMessage {
  role: 'user' | 'assistant'
  content: string
  attachments?: Tab5AiAttachment[]
}

export interface Tab5AiSqlStep {
  sql: string
  purpose: string
  ok: boolean
  rowCount: number
  truncated: boolean
  elapsedMs: number
  error?: string
  previewColumns: string[]
  previewRows: Record<string, any>[]
  /** 只在实时推送（onAiStep）时带上，表示是哪个站点的分析 */
  siteId?: '201' | '106'
}

export type Tab5TgUserStatus = 'pending' | 'approved' | 'rejected' | 'blocked'

export interface Tab5TgUser {
  id: number
  firstName: string
  lastName: string
  username: string
  status: Tab5TgUserStatus
  requestedAt: number
  decidedAt?: number
  lastMessageAt?: number
}

export interface Tab5TgAttachment {
  name: string
  path: string
  mime: string
  size: number
  messageId?: number
  botMessageId?: number
}

export interface Tab5TgChatEntry {
  role: 'user' | 'assistant'
  content: string
  at: number
  /** 旧记录只有单个 attachment，新记录统一写 attachments */
  attachment?: Tab5TgAttachment
  attachments?: Tab5TgAttachment[]
  fileOnly?: boolean
  files?: Tab5AiExportFile[]
  steps?: Tab5AiSqlStep[]
  usage?: Tab5AiUsage
  model?: string
  error?: string
}

export interface Tab5TgBotState {
  siteId: '201' | '106'
  enabled: boolean
  running: boolean
  hasToken: boolean
  tokenMasked: string
  botUsername: string
  statusText: string
  lastError: string
  users: Tab5TgUser[]
  chats: Record<string, Tab5TgChatEntry[]>
  busyUserIds: number[]
  queuedUserIds: number[]
}

/** 群报表 AI 分析机器人（对应 electron/main/tabs/tab5/reportBot.ts） */
export type Tab5RbStatus = 'received' | 'queued' | 'analyzing' | 'done' | 'error'

export interface Tab5RbChat {
  id: string
  title: string
  type: string
  lastSeenAt: number
}

export interface Tab5RbReport {
  id: string
  chatId: string
  chatTitle: string
  fromName: string
  fileName: string
  /** 表格类型：文件名去掉日期数字和符号，同类表格共用专属规则、互相对比 */
  typeKey: string
  /** 这份表格在本机的目录 */
  dir: string
  path: string
  size: number
  caption: string
  messageId: number
  receivedAt: number
  sheets: { name: string; rows: number; cols: number; csvPath?: string }[]
  status: Tab5RbStatus
  analysis?: string
  error?: string
  model?: string
  usage?: Tab5AiUsage
  analyzedAt?: number
  compareWithId?: string
  compareWithName?: string
  sentAt?: number
  sendError?: string
}

export interface Tab5RbSummary {
  id: string
  date: string
  reportIds: string[]
  text: string
  model?: string
  usage?: Tab5AiUsage
  createdAt: number
  sentAt?: number
  sendError?: string
}

export interface Tab5RbConfig {
  enabled: boolean
  hasToken: boolean
  tokenMasked: string
  targetChatId: string
  sourceChatIds: string
  autoAnalyze: boolean
  autoSend: boolean
  aiSiteId: '201' | '106'
  maxChars: number
  /** 允许在配置的群里 @机器人 提问（能查 201 / 106 的库） */
  qaEnabled: boolean
  /** 每日 AI 日报 */
  digestEnabled: boolean
  digestTime: string
  digestSites: Tab1SiteId[]
  digestLastRun: string
}

/** 每日 AI 日报（一个站点一天一条） */
export interface Tab5RbDigest {
  id: string
  siteId: Tab1SiteId
  date: string
  trigger: 'schedule' | 'manual'
  status: 'running' | 'done' | 'error'
  stage?: string
  text?: string
  error?: string
  model?: string
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  sqlCount?: number
  dataUpdateTime?: string
  at: number
  finishedAt?: number
  sentAt?: number
  sendError?: string
  sentChatId?: string
  sentMessageIds?: number[]
}
/** 群里 @机器人 的一次提问 */
export interface Tab5RbQa {
  id: string
  chatId: string
  chatTitle: string
  fromName: string
  fromId: number
  messageId: number
  question: string
  files: { name: string; path: string; size: number }[]
  status: 'running' | 'done' | 'error'
  answer?: string
  error?: string
  model?: string
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  sqlCount?: number
  sqlSites?: string[]
  exports?: string[]
  /** 这次提问用到的群里报表 */
  reportFile?: string
  at: number
  answeredAt?: number
}
export interface Tab5RbState {
  config: Tab5RbConfig
  running: boolean
  botUsername: string
  canReadAllGroupMessages: boolean | null
  statusText: string
  lastError: string
  aiReady: boolean
  dataDir: string
  chats: Tab5RbChat[]
  /** 最近的表格（界面只显示这么多，本机全部保留） */
  reports: Tab5RbReport[]
  totalReports: number
  summaries: Tab5RbSummary[]
  busyIds: string[]
  /** 最近的群提问（新的在前） */
  qa: Tab5RbQa[]
  /** 可以 @机器人 提问的群 ID */
  qaChatIds: string[]
  /** 最近的每日 AI 日报（新的在前） */
  digests: Tab5RbDigest[]
}

export interface Tab5ChannelStatsStatus {
  count: number
  dayCount: number
  minDate: string
  maxDate: string
  missingDays: number
  isSyncing: boolean
  lastSyncText: string
  lastError: string
}

export interface Tab5WarehouseState {
  siteId?: Tab1SiteId
  siteLabel?: string
  agentId?: number
  otherSiteSummary?: Tab5SiteSyncSummary
  isAutoSyncEnabled: boolean
  isSyncing: boolean
  resyncingSource?: Tab5SyncSource | ''
  statusText: string
  lastSyncTimeText: string
  nextSyncAt: number
  retentionDays: number
  windowStartDate: string
  windowEndDate: string
  dbPath: string
  dbSizeBytes: number
  tableCounts: Record<Tab5SyncSource, number>
  windowCounts?: Record<Tab5SyncSource, number>
  dailyOpCount?: number
  channelStats?: Tab5ChannelStatsStatus
  dailyOpSyncTime?: string
  dailyOpLastSyncText?: string
  isSyncingDailyOp?: boolean
  /** 会员当日投注（活动预测用）：拉过多少天、正在拉的进度 */
  userBetDays?: number
  userBetSyncText?: string
  syncStates: Record<Tab5SyncSource, Tab5SyncStateRow>
  pendingResyncs?: Partial<Record<Tab5SyncSource, Tab5ResyncTask>>
  logs: Tab5SyncLogItem[]
}

export interface Tab5ShareServerState {
  enabled: boolean
  running: boolean
  port: number
  password: string
  addresses: string[]
  error: string
  lastAccessText: string
}

/** 别的电脑的一次请求（窗口 5「访问记录」）；AI 提问带问题、回答、查过的 SQL、提的改动 */
export interface Tab5ShareLogEntry {
  id: string
  ts: number
  ip: string
  siteId: string
  url: string
  kind: 'query' | 'ai' | 'other' | 'denied'
  /** 查询的页面（menu）、AI 的活动（scope） */
  target: string
  detail: string
  status: 'running' | 'ok' | 'error'
  error: string
  elapsedMs: number
  ai?: {
    question: string
    rounds: number
    reply: string
    model: string
    usage: Tab5AiUsage | null
    steps: Tab5AiSqlStep[]
    proposals: { path: string; value: string; reason: string }[]
  }
}

export interface Tab6DbSyncProgress {
  siteId: Tab1SiteId
  phase: 'preparing' | 'downloading' | 'verifying' | 'replacing' | 'done' | 'error' | 'canceled'
  received: number
  total: number
  message: string
}

export interface Tab6PublicConfig {
  serverUrl: string
  hasPassword: boolean
  siteId: Tab1SiteId
  /** true = 已断开远程，Tab6 查看本机 Tab5 的数据 */
  useLocal: boolean
}

/** Tab6 远程请求失败时统一返回 { ok: false, error } */
/** 应用自更新状态（右上角 UP 按钮） */
export interface AppUpdateState {
  status: 'idle' | 'checking' | 'downloading' | 'downloaded' | 'error'
  currentVersion: string
  newVersion: string
  percent: number
  error: string
}

export interface Tab6Error {
  ok: false
  error: string
}

export interface Tab6ReportHistories {
  dailyOpHistory: any[]
  dataCategoryHistory: any[]
  rechargeChannelHistory: any[]
}
