import { ipcRenderer, contextBridge } from 'electron'

contextBridge.exposeInMainWorld('browserAPI', {
  // 1. 顶部标签与导航控制
  getNavState: () => ipcRenderer.invoke('nav:get-state'),
  getSite: () => ipcRenderer.invoke('site:get'),
  switchSite: (siteId: '201' | '106') => ipcRenderer.invoke('site:switch', siteId),
  switchTab: (tabId: 'tab1' | 'tab2' | 'tab3' | 'tab4' | 'tab5' | 'tab6' | 'tab7') =>
    ipcRenderer.send('switch-tab', tabId),
  setTabOrder: (tabOrder: Array<'tab1' | 'tab2' | 'tab3' | 'tab4' | 'tab5' | 'tab6' | 'tab7'>) =>
    ipcRenderer.send('set-tab-order', tabOrder),
  goBack: () => ipcRenderer.send('nav-back'),
  goForward: () => ipcRenderer.send('nav-forward'),
  reload: () => ipcRenderer.send('nav-reload'),
  stop: () => ipcRenderer.send('nav-stop'),
  goHome: () => ipcRenderer.send('nav-home'),
  toggleDevTools: () => ipcRenderer.send('toggle-devtools'),
  toggleAudioMute: () => ipcRenderer.send('toggle-audio-mute'),
  toggleSidebar: () => ipcRenderer.send('toggle-sidebar'),
  closeSidebar: () => ipcRenderer.send('close-sidebar'),
  adjustZoom: (action: 'in' | 'out' | 'reset') => ipcRenderer.send('adjust-zoom', action),
  openFindBar: () => ipcRenderer.send('open-find-bar'),
  closeFindBar: () => ipcRenderer.send('close-find-bar'),
  findInPage: (text: string, options?: { forward?: boolean; findNext?: boolean }) =>
    ipcRenderer.send('find-in-page', text, options),
  onFindBarFocus: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('find-bar-focus', listener)
    return () => ipcRenderer.off('find-bar-focus', listener)
  },
  onNavStateUpdated: (callback: (state: any) => void) => {
    const listener = (_: any, state: any) => callback(state)
    ipcRenderer.on('nav-state-updated', listener)
    return () => ipcRenderer.off('nav-state-updated', listener)
  },

  // 软件锁
  appLock: {
    getState: () => ipcRenderer.invoke('app-lock:get-state'),
    unlock: (password: string) => ipcRenderer.invoke('app-lock:unlock', password),
    lockNow: () => ipcRenderer.invoke('app-lock:lock-now'),
    saveSettings: (input: any) => ipcRenderer.invoke('app-lock:save-settings', input),
    setDialogOpen: (open: boolean) => ipcRenderer.invoke('app-lock:set-dialog-open', open),
    onState: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('app-lock:state', listener)
      return () => ipcRenderer.off('app-lock:state', listener)
    },
    onOpenSettings: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on('app-lock:open-settings', listener)
      return () => ipcRenderer.off('app-lock:open-settings', listener)
    },
  },

  // 2. 窗口 1 (tab1: 201后台管理) 专属脚本控制
  tab1: {
    getState: () => ipcRenderer.invoke('tab1:get-state'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('tab1:set-enabled', enabled),
    setAutoRefreshConfig: (patch: any) => ipcRenderer.invoke('tab1:set-auto-refresh', patch),
    setRechargePushConfig: (patch: any) => ipcRenderer.invoke('tab1:set-recharge-push', patch),
    setNewUserPushConfig: (patch: any) => ipcRenderer.invoke('tab1:set-new-user-push-config', patch),
    runNewUserPush: (input?: any) => ipcRenderer.invoke('tab1:run-new-user-push', input),
    setBatchUserPushConfig: (patch: any) =>
      ipcRenderer.invoke('tab1:set-batch-user-push-config', patch),
    runBatchUserPush: (input?: any) => ipcRenderer.invoke('tab1:run-batch-user-push', input),
    saveUserPushTasks: (tasks: any[]) => ipcRenderer.invoke('tab1:save-user-push-tasks', tasks),
    upsertUserPushTask: (task: any) => ipcRenderer.invoke('tab1:upsert-user-push-task', task),
    deleteUserPushTask: (taskId: string) =>
      ipcRenderer.invoke('tab1:delete-user-push-task', taskId),
    runUserPushTask: (taskOrId: any) => ipcRenderer.invoke('tab1:run-user-push-task', taskOrId),
    setVideoPointConfig: (patch: any) => ipcRenderer.invoke('tab1:set-video-point-config', patch),
    runVideoPointBatch: (configPatch?: any) =>
      ipcRenderer.invoke('tab1:run-video-point-batch', configPatch),
    stopVideoPointBatch: () => ipcRenderer.invoke('tab1:stop-video-point-batch'),
    vipImportExcel: (input: { fileName: string; base64Data: string; currency?: number }) =>
      ipcRenderer.invoke('tab1:vip-import-excel', input),
    vipRefreshDiff: (currency?: number) => ipcRenderer.invoke('tab1:vip-refresh-diff', currency),
    vipRunUpdate: (input?: { mode?: 'test_first' | 'all_changed' | 'single'; level?: number }) =>
      ipcRenderer.invoke('tab1:vip-run-update', input),
    vipStopUpdate: () => ipcRenderer.invoke('tab1:vip-stop-update'),
    vipClear: () => ipcRenderer.invoke('tab1:vip-clear'),
    autoLoginGetState: () => ipcRenderer.invoke('tab1:auto-login-get-state'),
    autoLoginSave: (input: any) => ipcRenderer.invoke('tab1:auto-login-save', input),
    autoLoginPreviewTotp: (input: { siteId?: '201' | '106'; rawSecret?: string }) =>
      ipcRenderer.invoke('tab1:auto-login-preview-totp', input),
    autoLoginTest: (input: { siteId: '201' | '106'; forceReload?: boolean }) =>
      ipcRenderer.invoke('tab1:auto-login-test', input),
    autoLoginSetDialogOpen: (open: boolean) =>
      ipcRenderer.invoke('tab1:auto-login-set-dialog-open', open),
    autoLoginRequestOpen: () => ipcRenderer.send('tab1:request-open-auto-login'),
    onAutoLoginState: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab1:auto-login-state', listener)
      return () => ipcRenderer.off('tab1:auto-login-state', listener)
    },
    onOpenAutoLoginSettings: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on('tab1:open-auto-login-settings', listener)
      return () => ipcRenderer.off('tab1:open-auto-login-settings', listener)
    },
    runTaskNow: (mode: 'apply' | 'restore') => ipcRenderer.invoke('tab1:run-now', mode),
    clearLogs: () => ipcRenderer.invoke('tab1:clear-logs'),
    onStateUpdated: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab1:state-updated', listener)
      return () => ipcRenderer.off('tab1:state-updated', listener)
    },
  },

  // 3. 窗口 2 (tab2: 数据中心 https://zk.omgsoft.cc/) 专属脚本控制
  tab2: {
    getState: () => ipcRenderer.invoke('tab2:get-state'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('tab2:set-enabled', enabled),
    runNow: () => ipcRenderer.invoke('tab2:run-now'),
    testRequest: (input: {
      method: 'GET' | 'POST'
      url: string
      paramsText?: string
      dataText?: string
      token?: string
    }) => ipcRenderer.invoke('tab2:test-request', input),
    extractToken: () => ipcRenderer.invoke('tab2:extract-token'),
    decryptCaptured: (rawResponseText: string, status?: number) =>
      ipcRenderer.invoke('tab2:decrypt-captured', rawResponseText, status),
    decryptCurl: (input: { curlText: string; rawResponseText?: string; status?: number }) =>
      ipcRenderer.invoke('tab2:decrypt-curl', input),
    ppParseExcel: (input: { fileName: string; base64Data: string }) =>
      ipcRenderer.invoke('tab2:pp-parse-excel', input),
    ppPreviewFirst3: (input?: { agentId?: number; token?: string }) =>
      ipcRenderer.invoke('tab2:pp-preview-first3', input),
    ppRunBatch: (input?: { mode?: 'first3' | 'all'; agentId?: number; token?: string }) =>
      ipcRenderer.invoke('tab2:pp-run-batch', input),
    ppStopBatch: () => ipcRenderer.invoke('tab2:pp-stop-batch'),
    clearLogs: () => ipcRenderer.invoke('tab2:clear-logs'),
    onStateUpdated: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab2:state-updated', listener)
      return () => ipcRenderer.off('tab2:state-updated', listener)
    },
  },

  // 4. 窗口 3 (tab3: 数据分析工作台) 专属控制
  tab3: {
    getState: () => ipcRenderer.invoke('tab3:get-state'),
    saveNotes: (notes: string) => ipcRenderer.invoke('tab3:save-notes', notes),
    fetchPatronLogs: (config?: any) => ipcRenderer.invoke('tab3:fetch-patron-logs', config),
    stopFetch: () => ipcRenderer.invoke('tab3:stop-fetch'),
    resetYesterday: () => ipcRenderer.invoke('tab3:reset-yesterday'),
    analyzeReport: (input: { targetDate: string; agentId?: string; lookupMissingUsers?: boolean }) =>
      ipcRenderer.invoke('tab3:analyze-report', input),
    stopAnalysis: () => ipcRenderer.invoke('tab3:stop-analysis'),
    clearAnalysisHistory: () => ipcRenderer.invoke('tab3:clear-analysis-history'),
    fetchDailyOpReport: (input: { startDate: string; endDate: string }) =>
      ipcRenderer.invoke('tab3:fetch-daily-op-report', input),
    updateDailyOpManual: (input: {
      reportDate: string
      adCost?: number | null
      otherTrafficCost?: number | null
      withdrawFee?: number | null
    }) => ipcRenderer.invoke('tab3:update-daily-op-manual', input),
    onStateUpdated: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab3:state-updated', listener)
      return () => ipcRenderer.off('tab3:state-updated', listener)
    },
  },

  // 5. 窗口 4 (tab4: 游戏中心赔率导出与批量修改) 专属控制
  tab4: {
    getState: () => ipcRenderer.invoke('tab4:get-state'),
    setAutoRefreshConfig: (patch: any) => ipcRenderer.invoke('tab4:set-auto-refresh', patch),
    fetchOddsList: (input: { gameType: string }) =>
      ipcRenderer.invoke('tab4:fetch-odds-list', input),
    parseImportExcel: (input: { fileName: string; base64Data: string }) =>
      ipcRenderer.invoke('tab4:parse-import-excel', input),
    setOnlyUpdateChanged: (onlyUpdateChanged: boolean) =>
      ipcRenderer.invoke('tab4:set-only-update-changed', onlyUpdateChanged),
    runBatchUpdate: (input?: { onlyUpdateChanged?: boolean }) =>
      ipcRenderer.invoke('tab4:run-batch-update', input),
    stopBatchUpdate: () => ipcRenderer.invoke('tab4:stop-batch-update'),
    clearLogs: () => ipcRenderer.invoke('tab4:clear-logs'),
    onStateUpdated: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab4:state-updated', listener)
      return () => ipcRenderer.off('tab4:state-updated', listener)
    },
  },

  // 窗口 7 (tab7: PL 游戏配置 赔率 / 单项限红导出与批量修改) 专属控制
  tab7: {
    getState: () => ipcRenderer.invoke('tab7:get-state'),
    setManualToken: (token: string) => ipcRenderer.invoke('tab7:set-manual-token', token),
    loadCatalog: () => ipcRenderer.invoke('tab7:load-catalog'),
    exportConfigs: (input: { lotteryCodes: string[] }) => ipcRenderer.invoke('tab7:export', input),
    parseImport: (input: { fileName: string; base64Data: string }) =>
      ipcRenderer.invoke('tab7:parse-import', input),
    runUpdate: () => ipcRenderer.invoke('tab7:run-update'),
    stopUpdate: () => ipcRenderer.invoke('tab7:stop-update'),
    clearImport: () => ipcRenderer.invoke('tab7:clear-import'),
    clearLogs: () => ipcRenderer.invoke('tab7:clear-logs'),
    onStateUpdated: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab7:state-updated', listener)
      return () => ipcRenderer.off('tab7:state-updated', listener)
    },
  },

  // 6. 窗口 5 (tab5: 数据仓库与分析) 专属控制
  tab5: {
    getState: () => ipcRenderer.invoke('tab5:get-state'),
    setAutoSync: (enabled: boolean) => ipcRenderer.invoke('tab5:set-auto-sync', enabled),
    syncNow: () => ipcRenderer.invoke('tab5:sync-now'),
    resetBackfill: (source?: string) => ipcRenderer.invoke('tab5:reset-backfill', source),
    clearTable: (source: string) => ipcRenderer.invoke('tab5:clear-table', source),
    resyncSource: (
      source: string,
      resetBackfill = true,
      startDate?: string,
      endDate?: string,
      resumePending = false,
      mode?: 'unclaimed' | 'sonTypes' | 'sonTypesMissing',
      sonGroups?: ('activity' | 'daily')[]
    ) =>
      ipcRenderer.invoke('tab5:resync-source', {
        source,
        resetBackfill,
        startDate,
        endDate,
        resumePending,
        mode,
        sonGroups,
      }),
    stopSync: () => ipcRenderer.invoke('tab5:stop-sync'),
    setRetentionDays: (days: number) => ipcRenderer.invoke('tab5:set-retention-days', days),
    setDailyOpSyncTime: (timeStr: string) =>
      ipcRenderer.invoke('tab5:set-daily-op-sync-time', timeStr),
    syncDailyOpNow: (input?: { startDate?: string; endDate?: string }) =>
      ipcRenderer.invoke('tab5:sync-daily-op-now', input),
    importUsersExcel: () => ipcRenderer.invoke('tab5:import-users-excel'),
    importRewardsExcel: () => ipcRenderer.invoke('tab5:import-rewards-excel'),
    listOpAdjustments: () => ipcRenderer.invoke('tab5:list-op-adjustments'),
    setOpAdjustment: (input: { reportDate: string; memberWin: number; effectiveBet: number; note?: string }) =>
      ipcRenderer.invoke('tab5:set-op-adjustment', input),
    checkMissing: (
      source: string,
      autoRepair = true,
      startDate?: string,
      endDate?: string
    ) => ipcRenderer.invoke('tab5:check-missing', { source, autoRepair, startDate, endDate }),
    queryAnalytics: (input: any) => ipcRenderer.invoke('tab5:query-analytics', input),
    resyncChannelStats: (startDate?: string, endDate?: string) =>
      ipcRenderer.invoke('tab5:resync-channel-stats', { startDate, endDate }),
    clearChannelStats: () => ipcRenderer.invoke('tab5:clear-channel-stats'),
    refreshVipLevels: () => ipcRenderer.invoke('tab5:refresh-vip-levels'),
    syncUserBetsNow: () => ipcRenderer.invoke('tab5:sync-user-bets-now'),
    executeSql: (sql: string, maxRows = 1000) =>
      ipcRenderer.invoke('tab5:execute-sql', { sql, maxRows }),
    aiGetConfig: () => ipcRenderer.invoke('tab5:ai-get-config'),
    aiSaveConfig: (patch: any) => ipcRenderer.invoke('tab5:ai-save-config', patch),
    aiTest: () => ipcRenderer.invoke('tab5:ai-test'),
    aiStop: () => ipcRenderer.invoke('tab5:ai-stop'),
    aiShowExport: (filePath: string) => ipcRenderer.invoke('tab5:ai-show-export', filePath),
    aiChat: (input: any) => ipcRenderer.invoke('tab5:ai-chat', input),
    localGetState: () => ipcRenderer.invoke('tab5:local-get-state'),
    localSaveConfig: (patch: any) => ipcRenderer.invoke('tab5:local-save-config', patch),
    localStart: () => ipcRenderer.invoke('tab5:local-start'),
    localStop: () => ipcRenderer.invoke('tab5:local-stop'),
    localRestart: () => ipcRenderer.invoke('tab5:local-restart'),
    localTest: () => ipcRenderer.invoke('tab5:local-test'),
    localPickDir: () => ipcRenderer.invoke('tab5:local-pick-dir'),
    onLocalState: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab5:local-state', listener)
      return () => ipcRenderer.off('tab5:local-state', listener)
    },
    tgGetState: () => ipcRenderer.invoke('tab5:tg-get-state'),
    tgSaveConfig: (patch: any) => ipcRenderer.invoke('tab5:tg-save-config', patch),
    tgSetUserStatus: (userId: number, status: string) =>
      ipcRenderer.invoke('tab5:tg-set-user-status', { userId, status }),
    tgAddUser: (userId: number, note?: string) => ipcRenderer.invoke('tab5:tg-add-user', { userId, note }),
    tgDeleteUser: (userId: number) => ipcRenderer.invoke('tab5:tg-delete-user', userId),
    tgClearChat: (userId: number) => ipcRenderer.invoke('tab5:tg-clear-chat', userId),
    tgStopUser: (userId: number) => ipcRenderer.invoke('tab5:tg-stop-user', userId),
    tgShowFile: (filePath: string) => ipcRenderer.invoke('tab5:tg-show-file', filePath),
    onTgState: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab5:tg-state', listener)
      return () => ipcRenderer.off('tab5:tg-state', listener)
    },
    // 群报表 AI 分析机器人
    rbGetState: () => ipcRenderer.invoke('tab5:rb-get-state'),
    rbSaveConfig: (patch: any) => ipcRenderer.invoke('tab5:rb-save-config', patch),
    rbRunDigest: (input?: { siteId?: string; date?: string }) => ipcRenderer.invoke('tab5:rb-run-digest', input),
    rbSendDigest: (id: string) => ipcRenderer.invoke('tab5:rb-send-digest', id),
    rbDeleteDigest: (id: string) => ipcRenderer.invoke('tab5:rb-delete-digest', id),
    rbStopQa: (chatId: string) => ipcRenderer.invoke('tab5:rb-stop-qa', chatId),
    rbDeleteQa: (id: string) => ipcRenderer.invoke('tab5:rb-delete-qa', id),
    rbGetRules: (typeKey?: string) => ipcRenderer.invoke('tab5:rb-get-rules', typeKey),
    rbSaveRules: (typeKey: string, text: string) => ipcRenderer.invoke('tab5:rb-save-rules', { typeKey, text }),
    rbOpenDir: (what?: 'root' | 'rules') => ipcRenderer.invoke('tab5:rb-open-dir', what),
    rbRemoveChat: (chatId: string) => ipcRenderer.invoke('tab5:rb-remove-chat', chatId),
    rbAnalyze: (id: string) => ipcRenderer.invoke('tab5:rb-analyze', id),
    rbStop: (id: string) => ipcRenderer.invoke('tab5:rb-stop', id),
    rbSend: (id: string) => ipcRenderer.invoke('tab5:rb-send', id),
    rbDelete: (id: string) => ipcRenderer.invoke('tab5:rb-delete', id),
    rbShowFile: (id: string) => ipcRenderer.invoke('tab5:rb-show-file', id),
    rbSummarize: (date: string, send?: boolean) => ipcRenderer.invoke('tab5:rb-summarize', { date, send }),
    rbSendSummary: (id: string) => ipcRenderer.invoke('tab5:rb-send-summary', id),
    rbDeleteSummary: (id: string) => ipcRenderer.invoke('tab5:rb-delete-summary', id),
    rbTestSend: () => ipcRenderer.invoke('tab5:rb-test-send'),
    rbSendMenu: (chatId?: string) => ipcRenderer.invoke('tab5:rb-send-menu', chatId),
    onRbState: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab5:rb-state', listener)
      return () => ipcRenderer.off('tab5:rb-state', listener)
    },
    onAiStep: (callback: (step: any) => void) => {
      const listener = (_: any, step: any) => callback(step)
      ipcRenderer.on('tab5:ai-step', listener)
      return () => ipcRenderer.off('tab5:ai-step', listener)
    },
    onStateUpdated: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab5:state-updated', listener)
      return () => ipcRenderer.off('tab5:state-updated', listener)
    },
    shareGetState: () => ipcRenderer.invoke('tab5:share-get-state'),
    shareSaveConfig: (patch: any) => ipcRenderer.invoke('tab5:share-save-config', patch),
    shareGetLog: () => ipcRenderer.invoke('tab5:share-get-log'),
    shareClearLog: () => ipcRenderer.invoke('tab5:share-clear-log'),
    shareAiStop: (id: string) => ipcRenderer.invoke('tab5:share-ai-stop', id),
    onShareLog: (callback: (e: any) => void) => {
      const listener = (_: any, e: any) => callback(e)
      ipcRenderer.on('tab5:share-log', listener)
      return () => ipcRenderer.off('tab5:share-log', listener)
    },
    onShareState: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('tab5:share-state', listener)
      return () => ipcRenderer.off('tab5:share-state', listener)
    },
  },

  // 应用自更新（右上角 UP 按钮）
  appUpdate: {
    getState: () => ipcRenderer.invoke('app-update:get-state'),
    check: () => ipcRenderer.invoke('app-update:check'),
    onState: (callback: (state: any) => void) => {
      const listener = (_: any, state: any) => callback(state)
      ipcRenderer.on('app-update:state', listener)
      return () => ipcRenderer.off('app-update:state', listener)
    },
  },

  // 7. 窗口 6 (tab6: 远程数据) 专属控制
  tab6: {
    getConfig: () => ipcRenderer.invoke('tab6:get-config'),
    saveConfig: (patch: any) => ipcRenderer.invoke('tab6:save-config', patch),
    getInfo: () => ipcRenderer.invoke('tab6:get-info'),
    queryAnalytics: (input: any) => ipcRenderer.invoke('tab6:query-analytics', input),
    aiGetConfig: () => ipcRenderer.invoke('tab6:ai-get-config'),
    aiStop: (scope: string) => ipcRenderer.invoke('tab6:ai-stop', scope),
    aiChat: (input: any) => ipcRenderer.invoke('tab6:ai-chat', input),
    aiPrepareFiles: (list: any) => ipcRenderer.invoke('tab6:ai-prepare-files', list),
    readXlsx: (base64: string) => ipcRenderer.invoke('tab6:read-xlsx', base64),
    onAiStep: (callback: (step: any) => void) => {
      const listener = (_: any, step: any) => callback(step)
      ipcRenderer.on('tab6:ai-step', listener)
      return () => ipcRenderer.off('tab6:ai-step', listener)
    },
    getTab3Reports: () => ipcRenderer.invoke('tab6:get-tab3-reports'),
    markTestUser: (keyword: string) => ipcRenderer.invoke('tab6:mark-test-user', keyword),
    getUsdRates: (force?: boolean) => ipcRenderer.invoke('tab6:usd-rates', force),
    pickSuperDoubleImport: () => ipcRenderer.invoke('tab6:super-double-pick-import'),
    pickGiftImport: () => ipcRenderer.invoke('tab6:gift-import-pick'),
    createSuperDoubleRule: (input: any) => ipcRenderer.invoke('tab6:super-double-create', input),
    recallDistribute: (input: any) => ipcRenderer.invoke('tab6:recall-distribute', input),
    recallLocalRecords: (afterId: number) => ipcRenderer.invoke('tab6:recall-local-records', afterId),
    rewardAuditList: () => ipcRenderer.invoke('tab6:reward-audit-list'),
    recallClaimsSync: () => ipcRenderer.invoke('tab6:recall-claims-sync'),
    rewardAuditApprove: (input: any) => ipcRenderer.invoke('tab6:reward-audit-approve', input),
    getManualFields: () => ipcRenderer.invoke('tab6:get-manual-fields'),
    updateManualFields: (input: any) => ipcRenderer.invoke('tab6:update-manual-fields', input),
    syncDbToLocal: () => ipcRenderer.invoke('tab6:sync-db-to-local'),
    cancelDbSync: () => ipcRenderer.invoke('tab6:cancel-db-sync'),
    onDbSyncProgress: (callback: (p: any) => void) => {
      const listener = (_: any, p: any) => callback(p)
      ipcRenderer.on('tab6:db-sync-progress', listener)
      return () => ipcRenderer.off('tab6:db-sync-progress', listener)
    },
    onToggleHiddenTools: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on('tab6:toggle-hidden-tools', listener)
      return () => ipcRenderer.off('tab6:toggle-hidden-tools', listener)
    },
  },
})
