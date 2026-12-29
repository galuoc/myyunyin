/// <reference types="vite/client" />

import type {
  AppLockState,
  NavState,
  TabId,
  Tab1SiteId,
  Tab1SiteProfile,
  Tab1ScriptState,
  Tab1AutoLoginSiteState,
  Tab1AutoLoginSaveInput,
  Tab1UserPushTaskItem,
  Tab1VideoPointConfig,
  Tab1VideoPointActionMode,
  Tab2ScriptState,
  Tab2RequestResult,
  Tab3CustomState,
  Tab3PatronQueryConfig,
  Tab4OddsItem,
  Tab4ScriptState,
  Tab7ConfigRow,
  Tab7ScriptState,
  Tab5AiChatMessage,
  Tab5AiAttachment,
  Tab5AiEffort,
  Tab5ShareLogEntry,
  Tab5ShareServerState,
  Tab6Error,
  AppUpdateState,
  Tab6PublicConfig,
  Tab6DbSyncProgress,
  Tab6ReportHistories,
  Tab5AiExportFile,
  Tab5AiProvider,
  Tab5AiPublicConfig,
  Tab5AiSqlStep,
  Tab5AiUsage,
  Tab5LocalAiConfig,
  Tab5LocalAiState,
  Tab5TgBotState,
  Tab5RbState,
  Tab5RbConfig,
  Tab5TgUserStatus,
  Tab5AnalyticsMenu,
  Tab5SyncSource,
  Tab5WarehouseState,
} from './types/browser'

/** 日运营报表人工调整：剔除个别异常会员的输赢 / 有效投注（Tab5 本地库，同步不会覆盖） */
export interface Tab5OpAdjustment {
  reportDate: string
  /** 会员赢填正数，会员输填负数；平台游戏输赢 = 后台值 + 它 */
  memberWin: number
  effectiveBet: number
  note: string
  updatedAt: number
}

/** 召回赠送配送记录（存在 Tab6 数据来源库） */
export interface RecallDistributionRecord {
  /** 配送来源：召回 / 按充值日期 / 导入表格（旧记录没有 = 召回） */
  source?: 'recall' | 'recharge' | 'import'
  tag: string
  account: string
  userId: string
  amount: number
  ruleId: string
  activityId: string
  distributeTime: string
  distributeTs: number
}

export interface BrowserAPI {
  getNavState: () => Promise<NavState>
  getSite: () => Promise<{ siteId: Tab1SiteId; profile: Tab1SiteProfile }>
  switchSite: (siteId: Tab1SiteId) => Promise<{ siteId: Tab1SiteId; profile: Tab1SiteProfile }>
  switchTab: (tabId: TabId) => void
  setTabOrder: (tabOrder: TabId[]) => void
  goBack: () => void
  goForward: () => void
  reload: () => void
  stop: () => void
  goHome: () => void
  toggleDevTools: () => void
  toggleAudioMute: () => void
  toggleSidebar: () => void
  closeSidebar: () => void
  adjustZoom: (action: 'in' | 'out' | 'reset') => void
  openFindBar: () => void
  closeFindBar: () => void
  findInPage: (text: string, options?: { forward?: boolean; findNext?: boolean }) => void
  onFindBarFocus: (callback: () => void) => () => void
  onNavStateUpdated: (callback: (state: NavState) => void) => () => void

  appLock: {
    getState: () => Promise<AppLockState>
    unlock: (password: string) => Promise<{ ok: boolean; error?: string; state: AppLockState }>
    lockNow: () => Promise<AppLockState>
    /** 已设密码时必须带正确的 currentPassword；clearPassword 会同时关闭自动锁屏 */
    saveSettings: (input: {
      currentPassword?: string
      newPassword?: string
      clearPassword?: boolean
      timeoutMinutes?: number
      /** 不在顶部显示的标签；有密码才能隐藏，取消密码会恢复全部显示 */
      hiddenTabs?: TabId[]
    }) => Promise<{ ok: boolean; error?: string; state: AppLockState }>
    onState: (callback: (state: AppLockState) => void) => () => void
    onOpenSettings: (callback: () => void) => () => void
    /** 设置弹窗打开期间隐藏内嵌网页，避免网页盖住弹窗 */
    setDialogOpen: (open: boolean) => Promise<void>
  }

  tab1: {
    getState: () => Promise<Tab1ScriptState>
    setEnabled: (enabled: boolean) => Promise<Tab1ScriptState>
    setAutoRefreshConfig: (patch: {
      enabled?: boolean
      minutes?: number
    }) => Promise<Tab1ScriptState>
    setRechargePushConfig: (patch: {
      enabled?: boolean
      baselineId?: string
      pollSeconds?: number
      successTitleTemplate?: string
      successContentTemplate?: string
      failTitleTemplate?: string
      failContentTemplate?: string
      cancelTitleTemplate?: string
      cancelContentTemplate?: string
      pollNow?: boolean
    }) => Promise<Tab1ScriptState>
    setNewUserPushConfig: (patch: {
      enabled?: boolean
      scheduleTime?: string
      title?: string
      content?: string
    }) => Promise<Tab1ScriptState>
    runNewUserPush: (input?: {
      title?: string
      content?: string
    }) => Promise<Tab1ScriptState>
    setBatchUserPushConfig: (patch: {
      recipients?: string
      title?: string
      content?: string
    }) => Promise<Tab1ScriptState>
    runBatchUserPush: (input?: {
      recipients?: string
      title?: string
      content?: string
    }) => Promise<Tab1ScriptState>
    saveUserPushTasks: (tasks: Partial<Tab1UserPushTaskItem>[]) => Promise<Tab1ScriptState>
    upsertUserPushTask: (task: Partial<Tab1UserPushTaskItem>) => Promise<Tab1ScriptState>
    deleteUserPushTask: (taskId: string) => Promise<Tab1ScriptState>
    runUserPushTask: (taskOrId: Partial<Tab1UserPushTaskItem> | string) => Promise<Tab1ScriptState>
    setVideoPointConfig: (patch: Partial<Tab1VideoPointConfig>) => Promise<Tab1ScriptState>
    runVideoPointBatch: (
      configPatch?: Partial<Tab1VideoPointConfig> & { actionMode?: Tab1VideoPointActionMode }
    ) => Promise<Tab1ScriptState>
    stopVideoPointBatch: () => Promise<Tab1ScriptState>
    vipImportExcel: (input: {
      fileName: string
      base64Data: string
      currency?: number
    }) => Promise<Tab1ScriptState>
    vipRefreshDiff: (currency?: number) => Promise<Tab1ScriptState>
    vipRunUpdate: (input?: {
      mode?: 'test_first' | 'all_changed' | 'single'
      level?: number
    }) => Promise<Tab1ScriptState>
    vipStopUpdate: () => Promise<Tab1ScriptState>
    vipClear: () => Promise<Tab1ScriptState>
    autoLoginGetState: () => Promise<Record<Tab1SiteId, Tab1AutoLoginSiteState>>
    autoLoginSave: (input: Tab1AutoLoginSaveInput) => Promise<{
      ok: boolean
      error?: string
      state: Record<Tab1SiteId, Tab1AutoLoginSiteState>
    }>
    autoLoginPreviewTotp: (input: { siteId?: Tab1SiteId; rawSecret?: string }) => Promise<{
      ok: boolean
      code?: string
      remainingSec?: number
      error?: string
    }>
    autoLoginTest: (input: { siteId: Tab1SiteId; forceReload?: boolean }) => Promise<{
      ok: boolean
      message: string
    }>
    autoLoginSetDialogOpen: (open: boolean) => Promise<void>
    autoLoginRequestOpen: () => void
    onAutoLoginState: (
      callback: (state: Record<Tab1SiteId, Tab1AutoLoginSiteState>) => void
    ) => () => void
    onOpenAutoLoginSettings: (callback: () => void) => () => void
    runTaskNow: (mode: 'apply' | 'restore') => Promise<Tab1ScriptState>
    clearLogs: () => Promise<Tab1ScriptState>
    onStateUpdated: (callback: (state: Tab1ScriptState) => void) => () => void
  }

  tab2: {
    getState: () => Promise<Tab2ScriptState>
    setEnabled: (enabled: boolean) => Promise<Tab2ScriptState>
    runNow: () => Promise<Tab2ScriptState>
    testRequest: (input: {
      method: 'GET' | 'POST'
      url: string
      paramsText?: string
      dataText?: string
      token?: string
    }) => Promise<Tab2RequestResult>
    extractToken: () => Promise<{ ok: boolean; token: string; message: string }>
    decryptCaptured: (
      rawResponseText: string,
      status?: number
    ) => Promise<{
      ok: boolean
      request_id?: string
      method?: string
      path?: string
      decryptedData?: any
      error?: string
    }>
    decryptCurl: (input: {
      curlText: string
      rawResponseText?: string
      status?: number
    }) => Promise<{
      ok: boolean
      meta?: {
        method: string
        url: string
        pathname: string
        version: number
        key_id: string
        session: string
        request_id: string
        token: string
        keySource: string
      }
      decryptedRequest?: {
        timestamp: number | null
        content_type: string
        query: string
        queryParams: Record<string, any>
        bodyRaw: string
        body: any
      } | null
      decryptedResponse?: any
      decryptedData?: any
      responseMeta?: Record<string, any> | null
      requestError?: string
      responseError?: string
      error?: string
    }>
    ppParseExcel: (input: {
      fileName: string
      base64Data: string
    }) => Promise<{
      ok: boolean
      message: string
      state: Tab2ScriptState
    }>
    ppPreviewFirst3: (input?: {
      agentId?: number
      token?: string
    }) => Promise<Tab2ScriptState>
    ppRunBatch: (input?: {
      mode?: 'first3' | 'all'
      agentId?: number
      token?: string
    }) => Promise<Tab2ScriptState>
    ppStopBatch: () => Promise<Tab2ScriptState>
    clearLogs: () => Promise<Tab2ScriptState>
    onStateUpdated: (callback: (state: Tab2ScriptState) => void) => () => void
  }

  tab3: {
    getState: () => Promise<Tab3CustomState>
    saveNotes: (notes: string) => Promise<Tab3CustomState>
    fetchPatronLogs: (config?: Partial<Tab3PatronQueryConfig>) => Promise<Tab3CustomState>
    stopFetch: () => Promise<Tab3CustomState>
    resetYesterday: () => Promise<Tab3CustomState>
    analyzeReport: (input: {
      targetDate: string
      agentId?: string
      lookupMissingUsers?: boolean
    }) => Promise<Tab3CustomState>
    stopAnalysis: () => Promise<Tab3CustomState>
    clearAnalysisHistory: () => Promise<Tab3CustomState>
    fetchDailyOpReport: (input: {
      startDate: string
      endDate: string
    }) => Promise<Tab3CustomState>
    updateDailyOpManual: (input: {
      reportDate: string
      adCost?: number | null
      otherTrafficCost?: number | null
      withdrawFee?: number | null
    }) => Promise<Tab3CustomState>
    onStateUpdated: (callback: (state: Tab3CustomState) => void) => () => void
  }

  tab4: {
    getState: () => Promise<Tab4ScriptState>
    setAutoRefreshConfig: (patch: {
      enabled?: boolean
      minutes?: number
    }) => Promise<Tab4ScriptState>
    fetchOddsList: (input: { gameType: string }) => Promise<{
      ok: boolean
      items: Tab4OddsItem[]
      total: number
      message: string
      state: Tab4ScriptState
    }>
    parseImportExcel: (input: {
      fileName: string
      base64Data: string
    }) => Promise<{
      ok: boolean
      importedCount: number
      changedCount: number
      message: string
      state: Tab4ScriptState
    }>
    setOnlyUpdateChanged: (onlyUpdateChanged: boolean) => Promise<Tab4ScriptState>
    runBatchUpdate: (input?: { onlyUpdateChanged?: boolean }) => Promise<Tab4ScriptState>
    stopBatchUpdate: () => Promise<Tab4ScriptState>
    clearLogs: () => Promise<Tab4ScriptState>
    onStateUpdated: (callback: (state: Tab4ScriptState) => void) => () => void
  }

  tab7: {
    getState: () => Promise<Tab7ScriptState>
    setManualToken: (token: string) => Promise<Tab7ScriptState>
    loadCatalog: () => Promise<Tab7ScriptState>
    exportConfigs: (input: { lotteryCodes: string[] }) => Promise<{
      ok: boolean
      rows: Tab7ConfigRow[]
      message: string
    }>
    parseImport: (input: { fileName: string; base64Data: string }) => Promise<{
      ok: boolean
      message: string
      state: Tab7ScriptState
    }>
    runUpdate: () => Promise<Tab7ScriptState>
    stopUpdate: () => Promise<Tab7ScriptState>
    clearImport: () => Promise<Tab7ScriptState>
    clearLogs: () => Promise<Tab7ScriptState>
    onStateUpdated: (callback: (state: Tab7ScriptState) => void) => () => void
  }

  tab5: {
    getState: () => Promise<Tab5WarehouseState>
    setAutoSync: (enabled: boolean) => Promise<Tab5WarehouseState>
    syncNow: () => Promise<Tab5WarehouseState>
    resetBackfill: (source?: Tab5SyncSource) => Promise<Tab5WarehouseState>
    clearTable: (source: Tab5SyncSource) => Promise<Tab5WarehouseState>
    resyncSource: (
      source: Tab5SyncSource,
      resetBackfill?: boolean,
      startDate?: string,
      endDate?: string,
      resumePending?: boolean,
      mode?: 'unclaimed' | 'sonTypes' | 'sonTypesMissing',
      /** 小类同步 / 补缺小类：同步哪几组小类（活动领取 6-xx / 每日任务 10-xx），不传 = 全部 */
      sonGroups?: ('activity' | 'daily')[]
    ) => Promise<Tab5WarehouseState>
    stopSync: () => Promise<Tab5WarehouseState>
    setRetentionDays: (days: number) => Promise<Tab5WarehouseState>
    setDailyOpSyncTime: (timeStr: string) => Promise<Tab5WarehouseState>
    syncDailyOpNow: (input?: { startDate?: string; endDate?: string }) => Promise<{
      ok: boolean
      count: number
      startDate: string
      endDate: string
      error?: string
      state: Tab5WarehouseState
    }>
    importUsersExcel: () => Promise<{
      ok: boolean
      canceled?: boolean
      importedFiles: { fileName: string; rows: number }[]
      totalImported: number
      localTotalAfter: number
      elapsedMs: number
      error?: string
    }>
    importRewardsExcel: () => Promise<{
      ok: boolean
      canceled?: boolean
      importedFiles: { fileName: string; rows: number }[]
      totalImported: number
      inserted: number
      changed: number
      keptClaimed: number
      elapsedMs: number
      error?: string
    }>
    /** 日运营报表人工调整（剔除异常会员输赢），存单独的表，同步不会覆盖 */
    listOpAdjustments: () => Promise<Tab5OpAdjustment[]>
    setOpAdjustment: (input: {
      reportDate: string
      memberWin: number
      effectiveBet: number
      note?: string
    }) => Promise<{ ok: boolean; error?: string; list: Tab5OpAdjustment[] } | null>
    checkMissing: (
      source: Tab5SyncSource,
      autoRepair?: boolean,
      startDate?: string,
      endDate?: string
    ) => Promise<{
      ok: boolean
      source: Tab5SyncSource
      remoteTotal: number
      localBefore: number
      localAfter: number
      missingCount: number
      repairedCount: number
      localOnlyCount: number
      scannedPages: number
      totalPages: number
      missingItems: {
        key: string
        account: string
        amount: number
        status: string
        createTime: string
        completeTime: string
        page: number
      }[]
      error?: string
    }>
    resyncChannelStats: (startDate?: string, endDate?: string) => Promise<Tab5WarehouseState | null>
    clearChannelStats: () => Promise<Tab5WarehouseState | null>
    /** 按本地优惠明细的 VIP 升级奖励更新会员 VIP 等级（只往上调），返回调高了几个会员 */
    /** 立即同步会员当日投注（活动预测用），后台跑，进度看 state.userBetSyncText */
    syncUserBetsNow: () => Promise<Tab5WarehouseState | null>
    refreshVipLevels: () => Promise<{ ok: boolean; changed: number; error?: string } | null>
    queryAnalytics: (input: {
      menu: Tab5AnalyticsMenu
      startDate?: string
      endDate?: string
      sortBy?: 'recharge' | 'withdraw' | 'net' | 'reward'
      keyword?: string
      source?: Tab5SyncSource
      page?: number
      pageSize?: number
      filters?: Record<string, any>
    }) => Promise<{
      ok: boolean
      menu: Tab5AnalyticsMenu
      startDate: string
      endDate: string
      queryMs: number
      data: any
    }>
    executeSql: (
      sql: string,
      maxRows?: number
    ) => Promise<{
      ok: boolean
      columns: string[]
      rows: Record<string, any>[]
      rowCount: number
      truncated: boolean
      elapsedMs: number
      error?: string
    }>
    aiGetConfig: () => Promise<Tab5AiPublicConfig>
    /** apiKey / claudeApiKey 传空字符串保持原值，传 null 清除 */
    aiSaveConfig: (patch: {
      provider?: Tab5AiProvider
      baseUrl?: string
      model?: string
      claudeModel?: string
      codexModel?: string
      codexPath?: string
      extraNotes?: string
      effort?: Tab5AiEffort
      apiKey?: string | null
      claudeApiKey?: string | null
    }) => Promise<Tab5AiPublicConfig>
    aiTest: () => Promise<{ ok: boolean; reply?: string; error?: string }>
    aiStop: () => Promise<void>
    aiShowExport: (filePath: string) => Promise<void>
    aiChat: (input: {
      messages: Tab5AiChatMessage[]
      startDate: string
      endDate: string
      engine?: 'cloud' | 'local'
    }) => Promise<{
      ok: boolean
      reply: string
      steps: Tab5AiSqlStep[]
      files: Tab5AiExportFile[]
      usage: Tab5AiUsage
      model: string
      error?: string
    }>
    onAiStep: (callback: (step: Tab5AiSqlStep) => void) => () => void
    localGetState: () => Promise<Tab5LocalAiState>
    localSaveConfig: (patch: Partial<Tab5LocalAiConfig>) => Promise<Tab5LocalAiState>
    localStart: () => Promise<Tab5LocalAiState>
    localStop: () => Promise<Tab5LocalAiState>
    localRestart: () => Promise<Tab5LocalAiState>
    localTest: () => Promise<{ ok: boolean; reply?: string; error?: string; elapsedMs?: number }>
    /** 返回选中的目录，取消时返回空字符串 */
    localPickDir: () => Promise<string>
    onLocalState: (callback: (state: Tab5LocalAiState) => void) => () => void
    tgGetState: () => Promise<Tab5TgBotState | null>
    /** token 传空字符串保持原值，传 null 清除 */
    tgSaveConfig: (patch: { token?: string | null; enabled?: boolean }) => Promise<Tab5TgBotState | null>
    tgSetUserStatus: (userId: number, status: Tab5TgUserStatus) => Promise<Tab5TgBotState | null>
    tgAddUser: (userId: number, note?: string) => Promise<Tab5TgBotState | null>
    tgDeleteUser: (userId: number) => Promise<Tab5TgBotState | null>
    tgClearChat: (userId: number) => Promise<Tab5TgBotState | null>
    tgStopUser: (userId: number) => Promise<void>
    tgShowFile: (filePath: string) => Promise<void>
    onTgState: (callback: (state: Tab5TgBotState) => void) => () => void
    /** 群报表 AI 分析机器人 */
    rbGetState: () => Promise<Tab5RbState | null>
    /** token 传空字符串保持原值，传 null 清除 */
    rbSaveConfig: (patch: Partial<Omit<Tab5RbConfig, 'hasToken' | 'tokenMasked'>> & { token?: string | null }) => Promise<Tab5RbState | null>
    /** 每日 AI 日报：立即生成（默认昨天、配置的站点）/ 重新发到群 / 删除 */
    rbRunDigest: (input?: { siteId?: Tab1SiteId; date?: string }) => Promise<Tab5RbState | null>
    rbSendDigest: (id: string) => Promise<Tab5RbState | null>
    rbDeleteDigest: (id: string) => Promise<Tab5RbState | null>
    /** 停止某个群正在回答的提问 */
    rbStopQa: (chatId: string) => Promise<void>
    rbDeleteQa: (id: string) => Promise<Tab5RbState | null>
    /** 读分析规则；typeKey 空 = 通用规则 */
    rbGetRules: (typeKey?: string) => Promise<{ typeKey: string; path: string; text: string } | null>
    /** 保存分析规则；专属规则清空会删掉文件 */
    rbSaveRules: (typeKey: string, text: string) => Promise<{ typeKey: string; path: string; text: string } | null>
    rbOpenDir: (what?: 'root' | 'rules') => Promise<void>
    rbRemoveChat: (chatId: string) => Promise<Tab5RbState | null>
    rbAnalyze: (id: string) => Promise<Tab5RbState | null>
    rbStop: (id: string) => Promise<void>
    rbSend: (id: string) => Promise<Tab5RbState | null>
    rbDelete: (id: string) => Promise<Tab5RbState | null>
    rbShowFile: (id: string) => Promise<void>
    rbSummarize: (date: string, send?: boolean) => Promise<Tab5RbState | null>
    rbSendSummary: (id: string) => Promise<Tab5RbState | null>
    rbDeleteSummary: (id: string) => Promise<Tab5RbState | null>
    rbTestSend: () => Promise<{ ok: boolean; error?: string }>
    rbSendMenu: (chatId?: string) => Promise<{ ok: boolean; error?: string }>
    onRbState: (callback: (state: Tab5RbState) => void) => () => void
    onStateUpdated: (callback: (state: Tab5WarehouseState) => void) => () => void
    shareGetState: () => Promise<Tab5ShareServerState | null>
    /** password 传空字符串表示重新随机生成 */
    shareSaveConfig: (patch: { enabled?: boolean; port?: number; password?: string }) => Promise<Tab5ShareServerState | null>
    /** 别的电脑通过数据共享发来的请求（查询、AI 提问），新的在前 */
    shareGetLog: () => Promise<Tab5ShareLogEntry[]>
    shareClearLog: () => Promise<void>
    /** 停止对方电脑发来、还在跑的 AI 提问 */
    shareAiStop: (id: string) => Promise<void>
    onShareLog: (callback: (e: { entry?: Tab5ShareLogEntry; cleared?: boolean }) => void) => () => void
    onShareState: (callback: (state: Tab5ShareServerState) => void) => () => void
  }

  appUpdate: {
    getState: () => Promise<AppUpdateState>
    /** 检查更新；已下载完则弹窗询问是否重启安装 */
    check: () => Promise<AppUpdateState>
    onState: (callback: (state: AppUpdateState) => void) => () => void
  }

  tab6: {
    getConfig: () => Promise<Tab6PublicConfig>
    /** password 传空字符串保持原值 */
    saveConfig: (patch: {
      serverUrl?: string
      password?: string
      siteId?: Tab1SiteId
      useLocal?: boolean
    }) => Promise<Tab6PublicConfig>
    getInfo: () => Promise<{ ok: true; sites: Tab5WarehouseState[] } | Tab6Error>
    queryAnalytics: (input: {
      menu: 'overview' | 'daily' | 'sameTime' | 'orders' | 'compare' | 'channels' | 'rewards' | 'recall' | 'abuse' | 'rechargeTier' | 'retentionUsers' | 'sourceMembers' | 'depositSeq' | 'depositCount' | 'withdrawChannels' | 'betRatio' | 'forecast'
      startDate?: string
      endDate?: string
      keyword?: string
      source?: Tab5SyncSource
      page?: number
      pageSize?: number
      filters?: Record<string, any>
    }) => Promise<{ ok: true; menu: string; startDate: string; endDate: string; queryMs: number; data: any } | Tab6Error>
    /** 活动预测 AI：连远程时是对方电脑的 AI 设置（remote = true，不含 Key），断开远程时是本机窗口 5 的 */
    aiGetConfig: () => Promise<
      Partial<Tab5AiPublicConfig> & { remote: boolean; error?: string }
    >
    /** scope = 活动 id，每个活动一个会话 */
    aiStop: (scope: string) => Promise<void>
    aiChat: (input: {
      messages: Tab5AiChatMessage[]
      startDate: string
      endDate: string
      /** 活动规则说明、当前配置、测算结果（拼进系统提示词） */
      forecastContext: string
      scope: string
    }) => Promise<{
      ok: boolean
      reply: string
      steps: Tab5AiSqlStep[]
      files: Tab5AiExportFile[]
      usage: Tab5AiUsage | null
      model: string
      proposals: { path: string; value: string; reason: string }[]
      error?: string
    }>
    /** 选的 / 粘贴的 / 拖进来的文件（base64）转成 AI 附件；转不了的放 errors */
    aiPrepareFiles: (list: { name: string; mime: string; data: string }[]) => Promise<{ attachments: Tab5AiAttachment[]; errors: string[] }>
    /** 读 Excel（base64）：按工作表名给每页的单元格（字符串） */
    readXlsx: (base64: string) => Promise<{ ok: true; sheets: { name: string; rows: string[][] }[] } | { ok: false; error: string }>
    /** 只有用本机 AI 时有实时进度（连远程时等对方算完一起返回） */
    onAiStep: (callback: (step: Tab5AiSqlStep & { siteId?: Tab1SiteId; scope?: string }) => void) => () => void
    getTab3Reports: () => Promise<({ ok: true } & Tab6ReportHistories) | Tab6Error>
    /** 手动把会员（账号或 ID）标成测试层级，只改 Tab5 本地库（连远程时改对方电脑的库） */
    markTestUser: (
      keyword: string
    ) => Promise<{ ok: true; user: { userId: string; account: string; wasTest: boolean } } | { ok: false; error: string }>
    /** 1 USD = 多少印尼盾 / 越南盾（ExchangeRate-API，主进程缓存 1 小时） */
    getUsdRates: (
      force?: boolean
    ) => Promise<{ ok: true; rates: { IDR: number; VND: number }; updatedAt: number; stale?: boolean } | { ok: false; error: string }>
    /** 召回赠送：选超级加倍档次表格并读出来（本机） */
    /** 导入配送：选 .xlsx，解析所有工作表的会员账号 / 彩金 / 会员ID；byId = 表格里没账号，按 ID 配送（account 是本地库补的，可能为空） */
    pickGiftImport: () => Promise<
      | {
          ok: true
          canceled: boolean
          fileName: string
          sheets: { name: string; rows: { line: number; userId: string; account: string; amount: number; byId?: boolean }[]; errors: string[] }[]
        }
      | { ok: false; error: string }
    >
    pickSuperDoubleImport: () => Promise<
      | {
          ok: true
          canceled: boolean
          fileName: string
          items: { line: number; name: string; tiers: { rechargeAmount: number; bonusMultiple: number }[] }[]
          errors: string[]
        }
      | { ok: false; error: string }
    >
    /** 召回赠送：在后台新增一个超级加倍档次（本机窗口 1 登录态） */
    createSuperDoubleRule: (input: {
      name: string
      tiers: { rechargeAmount: number; bonusMultiple: number }[]
      auditMultiple: number
      validDays: number
      rechargeMethodIds: number[]
    }) => Promise<{ ok: boolean; code?: number | null; message: string }>
    /** 召回赠送：后台活动配送（一批账号同一金额 + 同一超级加倍档次；本机窗口 1 登录态，不自动重试） */
    recallDistribute: (input: {
      activityId: string
      tag: string
      users: { account: string; userId: string }[]
      /** 按会员 ID 配送（后台 userType 1） */
      byId?: boolean
      amount: number
      playCodeMul: number
      playCodeLimit: number
      superDoubleRuleId: string
      frontRemark: string
      backendRemark: string
    }) => Promise<{ ok: boolean; code?: number | null; message: string; distributeTime?: string; distributeTs?: number }>
    /** 召回领取：先跑一轮本机 Tab5 增量同步 */
    recallClaimsSync: () => Promise<{ ok: boolean; error?: string }>
    /** 后台奖励审核：全部待审核记录（本机窗口 1） */
    rewardAuditList: () => Promise<{
      ok: boolean
      error?: string
      items: { id: string; activityId: string; activityName: string; account: string; amount: number; createTime: string }[]
      total: number
      /** 取不到 ID / 活动 ID 的记录数（没返回） */
      skipped: number
    }>
    /** 后台奖励审核：批量审核通过（每次最多 200 条，不自动重试） */
    rewardAuditApprove: (input: { ids: string[]; remark?: string }) => Promise<{ ok: boolean; message: string }>
    /** 召回赠送：本机库里的配送记录（id > afterId），连远程时补传到对方库 */
    recallLocalRecords: (afterId: number) => Promise<{ ok: boolean; maxId: number; records: RecallDistributionRecord[] }>
    /** 本机 Tab3 里报表一人工填写的列（窗口 6 当前站点，按日期），不回写对方电脑 */
    getManualFields: () => Promise<Record<string, { adCost?: number | null; otherTrafficCost?: number | null; withdrawFee?: number | null }>>
    /** 写进本机 Tab3，字段传 null 表示清空 */
    updateManualFields: (
      input: { reportDate: string } & { adCost?: number | null; otherTrafficCost?: number | null; withdrawFee?: number | null }
    ) => Promise<Record<string, { adCost?: number | null; otherTrafficCost?: number | null; withdrawFee?: number | null }>>
    /** 隐藏功能：把对方当前站点的库整库同步到本机 Tab5（替换本机同站点的库，原库备份） */
    syncDbToLocal: () => Promise<{ ok: boolean; error?: string; siteId: Tab1SiteId }>
    cancelDbSync: () => Promise<void>
    onDbSyncProgress: (callback: (p: Tab6DbSyncProgress) => void) => () => void
    /** Shift+Alt+K */
    onToggleHiddenTools: (callback: () => void) => () => void
  }
}

declare global {
  const __HIDDEN_TABS__: string[]
  /** 打包类型（build-variants.json）：all / 201 / 106 */
  const __BUILD_VARIANT__: string
  /** 这个包能看的站点 */
  const __ALLOWED_SITES__: string[]
  /** 这个包的更新地址 */
  const __UPDATE_FEED_URL__: string
  interface Window {
    browserAPI: BrowserAPI
  }
}
