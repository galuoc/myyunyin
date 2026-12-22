import { ipcMain, type WebContentsView } from 'electron'
import {
  formatNowTimeText,
  readConfig,
  writeConfig,
  type Tab1SitePersistedConfig,
} from '../../core/configStore'
import { scheduleCookieSnapshot } from '../../core/cookieStore'

/** 周四任务：apply 全部修改；restore 全部恢复（手动）；restoreOrder 周四 23:59 恢复活动 / 轮播图；restoreRate 周五 00:00 恢复通道赠送比例 */
export type Tab1ThursdayMode = 'apply' | 'restore' | 'restoreOrder' | 'restoreRate'
import { TAB1_ALL_ALLOWED_ORIGINS, getTab1SiteProfile, type Tab1SiteId } from './config'
import { TAB1_INJECTED_SCRIPT } from './injectedScript'
import {
  buildVipDiffRows,
  parseVipExcelBuffer,
  type VipDiffRow,
  type VipExcelRow,
  type VipServerItem,
} from './vipExcelHelper'

export interface Tab1SiteScriptStatus {
  runningCount: number
  labels: string[]
}

export interface UserPushTaskRecord {
  id: string
  name: string
  targetType: 'new_users' | 'batch_users'
  recipients: string
  title: string
  content: string
  scheduleEnabled: boolean
  scheduleTime: string
  lastTriggeredSlot: string
  lastRunText: string
}

function normalizePushTask(raw: any, index = 0): UserPushTaskRecord {
  const targetType = raw?.targetType === 'batch_users' ? 'batch_users' : 'new_users'
  const scheduleTime =
    typeof raw?.scheduleTime === 'string' && /^\d{2}:\d{2}$/.test(raw.scheduleTime.trim())
      ? raw.scheduleTime.trim()
      : '00:00'
  const defaultName =
    targetType === 'new_users' ? `所有新用户推送 #${index + 1}` : `自定义多用户推送 #${index + 1}`
  return {
    id:
      typeof raw?.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : `push_task_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
    name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : defaultName,
    targetType,
    recipients: typeof raw?.recipients === 'string' ? raw.recipients : '',
    title: typeof raw?.title === 'string' ? raw.title : '',
    content: typeof raw?.content === 'string' ? raw.content : '',
    scheduleEnabled: Boolean(raw?.scheduleEnabled),
    scheduleTime,
    lastTriggeredSlot: typeof raw?.lastTriggeredSlot === 'string' ? raw.lastTriggeredSlot : '',
    lastRunText: typeof raw?.lastRunText === 'string' ? raw.lastRunText : '',
  }
}

export class Tab1Controller {
  public readonly siteId: Tab1SiteId
  private viewGetter: () => WebContentsView | null
  private notifyRenderer: (channel: string, payload: any) => void
  private onStateChanged?: (siteId: Tab1SiteId) => void
  private siteStatusesGetter?: () => Record<Tab1SiteId, Tab1SiteScriptStatus>

  private isTaskExecuting = false
  private isRechargePolling = false
  private rechargePollStartedAt = 0
  private rechargePollRunId = 0
  private shouldStopVideoPoint = false
  private shouldStopVipBatch = false
  private vipExcelRowsCache: VipExcelRow[] = []
  private runningPushTaskIds = new Set<string>()
  private lastUserActiveTimestamp = Date.now()
  private lastRechargePollTimestamp = 0

  public state = {
    enabled: false,
    lastTriggeredSlot: '',
    logs: [] as any[],
    autoRefreshEnabled: false,
    autoRefreshMinutes: 10,
    lastAutoRefreshTime: '',
    rechargePushEnabled: false,
    rechargeBaselineId: '',
    rechargePollSeconds: 10,
    rechargeSuccessTitleTemplate: '',
    rechargeSuccessContentTemplate: '',
    rechargeFailTitleTemplate: '',
    rechargeFailContentTemplate: '',
    rechargeCancelTitleTemplate: '',
    rechargeCancelContentTemplate: '',
    rechargePendingOrderIds: [] as number[],
    rechargeLastPollText: '',
    newUserPushEnabled: false,
    newUserPushTime: '00:00',
    newUserPushLastSlot: '',
    newUserPushTitle: '',
    newUserPushContent: '',
    newUserPushLastRunText: '',
    batchUserPushRecipients: '',
    batchUserPushTitle: '',
    batchUserPushContent: '',
    batchUserPushLastRunText: '',
    userPushTasks: [] as UserPushTaskRecord[],
    videoPoint: {
      config: {
        pageSize: 10,
        startPage: 1,
        endPage: 0,
        minEpisodeCount: 2,
        freeEpisodes: '1,2',
        episodePointPrice: 20,
        skipAlreadyConfigured: false,
      },
      isRunning: false,
      runningMode: 'point' as 'point' | 'free_all',
      currentPage: 0,
      totalPages: 0,
      totalVideos: 0,
      scannedCount: 0,
      matchedCount: 0,
      updatedCount: 0,
      savedPageBatchCount: 0,
      statusText: '',
      lastRunText: '',
    },
    vipBatch: {
      fileName: '',
      sheetName: '',
      currency: 0,
      excelCount: 0,
      serverCount: 0,
      matchedCount: 0,
      changedCount: 0,
      unmatchedLevels: [] as number[],
      rows: [] as VipDiffRow[],
      isLoadingList: false,
      isRunning: false,
      currentIndex: 0,
      totalToRun: 0,
      successCount: 0,
      failCount: 0,
      statusText: '',
      lastRunText: '',
    },
  }

  constructor(
    viewGetter: () => WebContentsView | null,
    notifyRenderer: (channel: string, payload: any) => void,
    siteId: Tab1SiteId = '201',
    options?: {
      onStateChanged?: (siteId: Tab1SiteId) => void
      siteStatusesGetter?: () => Record<Tab1SiteId, Tab1SiteScriptStatus>
    }
  ) {
    this.viewGetter = viewGetter
    this.notifyRenderer = notifyRenderer
    this.siteId = siteId
    this.onStateChanged = options?.onStateChanged
    this.siteStatusesGetter = options?.siteStatusesGetter
    this.loadPersistedState()
  }

  private readSitePersistedConfig(): Tab1SitePersistedConfig {
    const persisted = readConfig()
    const siteCfg = persisted.tab1SiteConfigs?.[this.siteId]
    if (siteCfg && typeof siteCfg === 'object') {
      return siteCfg
    }
    // 兼容旧版单站点配置：仅平滑迁移给 201；106 默认全部关闭、互不影响
    if (this.siteId === '201') {
      return persisted
    }
    return {}
  }

  public loadPersistedState(): void {
    const data = this.readSitePersistedConfig()
    if (typeof data.scriptEnabled === 'boolean') this.state.enabled = data.scriptEnabled
    if (typeof data.lastTriggeredSlot === 'string') this.state.lastTriggeredSlot = data.lastTriggeredSlot
    if (Array.isArray(data.scriptLogs)) this.state.logs = data.scriptLogs.slice(0, 30)
    if (typeof data.autoRefreshEnabled === 'boolean') this.state.autoRefreshEnabled = data.autoRefreshEnabled
    if (typeof data.autoRefreshMinutes === 'number' && data.autoRefreshMinutes >= 1) {
      this.state.autoRefreshMinutes = Math.floor(data.autoRefreshMinutes)
    }
    if (typeof data.lastAutoRefreshTime === 'string') this.state.lastAutoRefreshTime = data.lastAutoRefreshTime
    if (typeof data.rechargePushEnabled === 'boolean') this.state.rechargePushEnabled = data.rechargePushEnabled
    if (data.withdrawBaselineId !== undefined && data.withdrawBaselineId !== null) {
      this.state.rechargeBaselineId = String(data.withdrawBaselineId).trim()
    }
    if (typeof data.rechargePollSeconds === 'number' && data.rechargePollSeconds >= 2) {
      this.state.rechargePollSeconds = Math.floor(data.rechargePollSeconds)
    }
    if (typeof data.rechargeSuccessTitleTemplate === 'string') {
      this.state.rechargeSuccessTitleTemplate = data.rechargeSuccessTitleTemplate
    }
    if (typeof data.rechargeSuccessContentTemplate === 'string') {
      this.state.rechargeSuccessContentTemplate = data.rechargeSuccessContentTemplate
    }
    if (typeof data.rechargeFailTitleTemplate === 'string') {
      this.state.rechargeFailTitleTemplate = data.rechargeFailTitleTemplate
    }
    if (typeof data.rechargeFailContentTemplate === 'string') {
      this.state.rechargeFailContentTemplate = data.rechargeFailContentTemplate
    }
    if (typeof data.rechargeCancelTitleTemplate === 'string') {
      this.state.rechargeCancelTitleTemplate = data.rechargeCancelTitleTemplate
    }
    if (typeof data.rechargeCancelContentTemplate === 'string') {
      this.state.rechargeCancelContentTemplate = data.rechargeCancelContentTemplate
    }
    if (Array.isArray(data.withdrawPendingOrderIds)) {
      this.state.rechargePendingOrderIds = data.withdrawPendingOrderIds.slice(-500)
    }
    if (typeof data.rechargeLastPollText === 'string') {
      this.state.rechargeLastPollText = data.rechargeLastPollText
    }
    if (typeof data.newUserPushEnabled === 'boolean') {
      this.state.newUserPushEnabled = data.newUserPushEnabled
    }
    if (typeof data.newUserPushTime === 'string' && /^\d{2}:\d{2}$/.test(data.newUserPushTime)) {
      this.state.newUserPushTime = data.newUserPushTime
    }
    if (typeof data.newUserPushLastSlot === 'string') {
      this.state.newUserPushLastSlot = data.newUserPushLastSlot
    }
    if (typeof data.newUserPushTitle === 'string') {
      this.state.newUserPushTitle = data.newUserPushTitle
    }
    if (typeof data.newUserPushContent === 'string') {
      this.state.newUserPushContent = data.newUserPushContent
    }
    if (typeof data.newUserPushLastRunText === 'string') {
      this.state.newUserPushLastRunText = data.newUserPushLastRunText
    }
    if (typeof data.batchUserPushRecipients === 'string') {
      this.state.batchUserPushRecipients = data.batchUserPushRecipients
    }
    if (typeof data.batchUserPushTitle === 'string') {
      this.state.batchUserPushTitle = data.batchUserPushTitle
    }
    if (typeof data.batchUserPushContent === 'string') {
      this.state.batchUserPushContent = data.batchUserPushContent
    }
    if (typeof data.batchUserPushLastRunText === 'string') {
      this.state.batchUserPushLastRunText = data.batchUserPushLastRunText
    }
    if (Array.isArray(data.userPushTasks)) {
      this.state.userPushTasks = data.userPushTasks.map((t: any, i: number) => normalizePushTask(t, i))
    } else {
      // 首次从旧版单条配置平滑迁移为任务列表
      const migrated: UserPushTaskRecord[] = []
      if (this.state.newUserPushTitle || this.state.newUserPushContent || this.state.newUserPushEnabled) {
        migrated.push(
          normalizePushTask(
            {
              id: 'push_task_migrated_new_users',
              name: '所有新用户消息推送',
              targetType: 'new_users',
              recipients: '',
              title: this.state.newUserPushTitle,
              content: this.state.newUserPushContent,
              scheduleEnabled: this.state.newUserPushEnabled,
              scheduleTime: this.state.newUserPushTime || '00:00',
              lastTriggeredSlot: this.state.newUserPushLastSlot || '',
              lastRunText: this.state.newUserPushLastRunText || '',
            },
            0
          )
        )
      }
      if (
        this.state.batchUserPushRecipients ||
        this.state.batchUserPushTitle ||
        this.state.batchUserPushContent
      ) {
        migrated.push(
          normalizePushTask(
            {
              id: 'push_task_migrated_batch_users',
              name: '自定义多用户消息推送',
              targetType: 'batch_users',
              recipients: this.state.batchUserPushRecipients,
              title: this.state.batchUserPushTitle,
              content: this.state.batchUserPushContent,
              scheduleEnabled: false,
              scheduleTime: '00:00',
              lastTriggeredSlot: '',
              lastRunText: this.state.batchUserPushLastRunText || '',
            },
            migrated.length
          )
        )
      }
      this.state.userPushTasks = migrated
    }
    if (data.videoPointConfig && typeof data.videoPointConfig === 'object') {
      const cfg = data.videoPointConfig
      this.state.videoPoint.config = {
        pageSize: Math.max(1, Math.min(500, Math.floor(Number(cfg.pageSize) || 10))),
        startPage: Math.max(1, Math.floor(Number(cfg.startPage) || 1)),
        endPage: Math.max(0, Math.floor(Number(cfg.endPage) || 0)),
        minEpisodeCount:
          cfg.minEpisodeCount !== undefined ? Math.max(0, Math.floor(Number(cfg.minEpisodeCount))) : 2,
        freeEpisodes:
          typeof cfg.freeEpisodes === 'string' && cfg.freeEpisodes.trim()
            ? cfg.freeEpisodes.trim()
            : '1,2',
        episodePointPrice:
          cfg.episodePointPrice !== undefined
            ? Math.max(0, Math.floor(Number(cfg.episodePointPrice)))
            : 20,
        skipAlreadyConfigured: Boolean(cfg.skipAlreadyConfigured),
      }
    }
    if (typeof data.videoPointLastRunText === 'string') {
      this.state.videoPoint.lastRunText = data.videoPointLastRunText
    }
  }

  public saveState(): void {
    const snapshot: Tab1SitePersistedConfig = {
      scriptEnabled: this.state.enabled,
      lastTriggeredSlot: this.state.lastTriggeredSlot,
      scriptLogs: this.state.logs.slice(0, 30),
      autoRefreshEnabled: this.state.autoRefreshEnabled,
      autoRefreshMinutes: this.state.autoRefreshMinutes,
      lastAutoRefreshTime: this.state.lastAutoRefreshTime,
      rechargePushEnabled: this.state.rechargePushEnabled,
      withdrawBaselineId: this.state.rechargeBaselineId,
      rechargePollSeconds: this.state.rechargePollSeconds,
      rechargeSuccessTitleTemplate: this.state.rechargeSuccessTitleTemplate,
      rechargeSuccessContentTemplate: this.state.rechargeSuccessContentTemplate,
      rechargeFailTitleTemplate: this.state.rechargeFailTitleTemplate,
      rechargeFailContentTemplate: this.state.rechargeFailContentTemplate,
      rechargeCancelTitleTemplate: this.state.rechargeCancelTitleTemplate,
      rechargeCancelContentTemplate: this.state.rechargeCancelContentTemplate,
      withdrawPendingOrderIds: this.state.rechargePendingOrderIds.slice(-500),
      rechargeLastPollText: this.state.rechargeLastPollText,
      newUserPushEnabled: this.state.newUserPushEnabled,
      newUserPushTime: this.state.newUserPushTime,
      newUserPushLastSlot: this.state.newUserPushLastSlot,
      newUserPushTitle: this.state.newUserPushTitle,
      newUserPushContent: this.state.newUserPushContent,
      newUserPushLastRunText: this.state.newUserPushLastRunText,
      batchUserPushRecipients: this.state.batchUserPushRecipients,
      batchUserPushTitle: this.state.batchUserPushTitle,
      batchUserPushContent: this.state.batchUserPushContent,
      batchUserPushLastRunText: this.state.batchUserPushLastRunText,
      userPushTasks: this.state.userPushTasks,
      videoPointConfig: this.state.videoPoint.config,
      videoPointLastRunText: this.state.videoPoint.lastRunText,
    }
    const persisted = readConfig()
    const nextSiteConfigs = {
      ...(persisted.tab1SiteConfigs || {}),
      [this.siteId]: snapshot,
    }
    writeConfig({ tab1SiteConfigs: nextSiteConfigs })
  }

  public getRunningSummary(): Tab1SiteScriptStatus {
    const labels: string[] = []
    if (this.state.rechargePushEnabled) labels.push('提现推送')
    if (this.state.userPushTasks.some((t) => t.scheduleEnabled)) labels.push('定时推送')
    if (this.state.enabled) labels.push('周四定时')
    if (this.state.autoRefreshEnabled) labels.push('自动保活')
    if (this.state.videoPoint.isRunning) labels.push('影视积分')
    if (this.state.vipBatch.isRunning) labels.push('VIP修改')
    return { runningCount: labels.length, labels }
  }

  public hasEnabledBackgroundScripts(): boolean {
    return (
      this.state.enabled ||
      this.state.autoRefreshEnabled ||
      this.state.rechargePushEnabled ||
      this.state.userPushTasks.some((t) => t.scheduleEnabled)
    )
  }

  public getPayload() {
    const ownSummary = this.getRunningSummary()
    const siteScriptStatuses = this.siteStatusesGetter
      ? this.siteStatusesGetter()
      : {
          '201': this.siteId === '201' ? ownSummary : { runningCount: 0, labels: [] },
          '106': this.siteId === '106' ? ownSummary : { runningCount: 0, labels: [] },
        }
    return {
      activeSiteId: this.siteId,
      siteScriptStatuses,
      enabled: this.state.enabled,
      logs: this.state.logs,
      autoRefreshEnabled: this.state.autoRefreshEnabled,
      autoRefreshMinutes: this.state.autoRefreshMinutes,
      lastAutoRefreshTime: this.state.lastAutoRefreshTime,
      lastUserActiveTimestamp: this.lastUserActiveTimestamp,
      rechargePushEnabled: this.state.rechargePushEnabled,
      rechargeBaselineId: this.state.rechargeBaselineId,
      rechargePollSeconds: this.state.rechargePollSeconds,
      rechargeSuccessTitleTemplate: this.state.rechargeSuccessTitleTemplate,
      rechargeSuccessContentTemplate: this.state.rechargeSuccessContentTemplate,
      rechargeFailTitleTemplate: this.state.rechargeFailTitleTemplate,
      rechargeFailContentTemplate: this.state.rechargeFailContentTemplate,
      rechargeCancelTitleTemplate: this.state.rechargeCancelTitleTemplate,
      rechargeCancelContentTemplate: this.state.rechargeCancelContentTemplate,
      rechargePendingOrderIds: this.state.rechargePendingOrderIds,
      rechargeLastPollText: this.state.rechargeLastPollText,
      lastRechargePollTimestamp: this.lastRechargePollTimestamp,
      newUserPushEnabled: this.state.newUserPushEnabled,
      newUserPushTime: this.state.newUserPushTime,
      newUserPushTitle: this.state.newUserPushTitle,
      newUserPushContent: this.state.newUserPushContent,
      newUserPushLastRunText: this.state.newUserPushLastRunText,
      batchUserPushRecipients: this.state.batchUserPushRecipients,
      batchUserPushTitle: this.state.batchUserPushTitle,
      batchUserPushContent: this.state.batchUserPushContent,
      batchUserPushLastRunText: this.state.batchUserPushLastRunText,
      userPushTasks: this.state.userPushTasks,
      videoPoint: this.state.videoPoint,
      vipBatch: this.state.vipBatch,
    }
  }

  public broadcastState(): void {
    if (this.onStateChanged) {
      this.onStateChanged(this.siteId)
      return
    }
    this.notifyRenderer('tab1:state-updated', this.getPayload())
  }

  private getTab1WebContents() {
    const view = this.viewGetter()
    if (!view || view.webContents.isDestroyed()) return null
    const url = view.webContents.getURL() || ''
    // 严格校验域名：仅在窗口1对应的 201 / 106 后台域名下允许注入与执行
    if (!TAB1_ALL_ALLOWED_ORIGINS.some((origin) => url.startsWith(origin))) return null
    return view.webContents
  }

  public async injectIdleTracker(): Promise<boolean> {
    const wc = this.getTab1WebContents()
    if (!wc) return false
    try {
      await wc.executeJavaScript(
        `(function() {
          if (window.__IDLE_TRACKER_INITIALIZED__) return;
          window.__IDLE_TRACKER_INITIALIZED__ = true;
          window.__LAST_ACTIVE_TIME__ = Date.now();
          let lastRecord = 0;
          const markActive = () => {
            const now = Date.now();
            if (now - lastRecord > 800) {
              lastRecord = now;
              window.__LAST_ACTIVE_TIME__ = now;
            }
          };
          ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'click'].forEach((evt) => {
            window.addEventListener(evt, markActive, { passive: true, capture: true });
          });
        })()`,
        true
      )
      return true
    } catch {
      return false
    }
  }

  private lastInjectError = ''

  public async injectScript(): Promise<boolean> {
    const wc = this.getTab1WebContents()
    if (!wc) {
      this.lastInjectError = `窗口1未就绪或尚未进入 ${this.siteId} 后台页面`
      return false
    }
    try {
      // 先写好当前站点的接口前缀和请求头（201、106 同一个域名，脚本自己分不出来）
      const profile = getTab1SiteProfile(this.siteId)
      const siteApi = {
        prefix: new URL(profile.apiBase).pathname.replace(/\/+$/, ''),
        headers: profile.apiHeaders,
      }
      await wc.executeJavaScript(`window.__TAB1_SITE_API__ = ${JSON.stringify(siteApi)};\n${TAB1_INJECTED_SCRIPT}`, true)
      this.lastInjectError = ''
      return true
    } catch (err: any) {
      this.lastInjectError = `注入脚本异常: ${err?.message || '未知错误'}`
      console.error('[Tab1Controller] 注入脚本失败:', err?.message)
      return false
    }
  }

  public async onDidFinishLoad(): Promise<void> {
    // 页面重新加载后，释放可能因页面跳转/刷新导致的旧轮询锁
    this.isRechargePolling = false
    this.rechargePollStartedAt = 0

    if (
      this.state.enabled ||
      this.state.rechargePushEnabled ||
      this.state.userPushTasks.some((t) => t.scheduleEnabled)
    ) {
      await this.injectScript()
    }
    if (this.state.rechargePushEnabled) {
      this.lastRechargePollTimestamp = 0
    }
    if (this.state.autoRefreshEnabled) {
      this.lastUserActiveTimestamp = Date.now()
      await this.injectIdleTracker()
    }
  }

  public async executeThursdayTask(mode: Tab1ThursdayMode, source = '定时任务') {
    if (this.isTaskExecuting) return this.getPayload()
    this.isTaskExecuting = true

    try {
      const injected = await this.injectScript()
      const wc = this.getTab1WebContents()
      if (!injected || !wc) {
        this.state.logs.unshift({
          ok: false,
          mode,
          source,
          timeText: formatNowTimeText(),
          steps: [{ name: '环境检查', ok: false, message: `窗口1未就绪或尚未进入 ${this.siteId} 后台页面` }],
        })
        this.state.logs = this.state.logs.slice(0, 30)
        this.saveState()
        this.broadcastState()
        return this.getPayload()
      }

      const safeMode: Tab1ThursdayMode = (['apply', 'restore', 'restoreOrder', 'restoreRate'] as const).includes(mode) ? mode : 'apply'
      const safeSource = JSON.stringify(source)
      const result = await wc.executeJavaScript(
        `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.executeTask('${safeMode}', ${safeSource})`,
        true
      )

      this.state.logs.unshift({
        ok: Boolean(result?.ok),
        mode: safeMode,
        source,
        timeText: formatNowTimeText(),
        steps: result?.steps || [{ name: '执行脚本', ok: false, message: '未返回结果' }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
      this.saveState()
      this.broadcastState()
    } catch (err: any) {
      this.state.logs.unshift({
        ok: false,
        mode,
        source,
        timeText: formatNowTimeText(),
        steps: [{ name: '脚本执行异常', ok: false, message: err?.message || '未知错误' }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
      this.saveState()
      this.broadcastState()
    } finally {
      this.isTaskExecuting = false
    }

    return this.getPayload()
  }

  public async checkIdleKeepAlive(): Promise<void> {
    if (!this.state.autoRefreshEnabled) return
    const wc = this.getTab1WebContents()
    if (!wc || wc.isLoading()) return

    try {
      const pageActive = await wc.executeJavaScript(`window.__LAST_ACTIVE_TIME__ || 0`, true)
      if (typeof pageActive === 'number' && pageActive > this.lastUserActiveTimestamp) {
        this.lastUserActiveTimestamp = pageActive
        this.broadcastState()
      }
    } catch {}

    const minutes = Math.max(1, Number(this.state.autoRefreshMinutes) || 10)
    const thresholdMs = minutes * 60 * 1000
    const idleMs = Date.now() - this.lastUserActiveTimestamp

    if (idleMs >= thresholdMs) {
      this.lastUserActiveTimestamp = Date.now()
      try {
        await this.injectScript()
        const pingStatus = await wc.executeJavaScript(
          `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.keepAlivePing()`,
          true
        )
        this.state.lastAutoRefreshTime = `${formatNowTimeText()} (${pingStatus || '成功'})`
        scheduleCookieSnapshot(getTab1SiteProfile(this.siteId).partition)
      } catch {
        this.state.lastAutoRefreshTime = `${formatNowTimeText()} (失败)`
      }
      this.saveState()
      this.broadcastState()
    }
  }

  private executeWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | null = null
    return new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label}超时 (${Math.round(timeoutMs / 1000)}s)`))
      }, timeoutMs)
      promise.then(
        (val) => {
          if (timer) clearTimeout(timer)
          resolve(val)
        },
        (err) => {
          if (timer) clearTimeout(timer)
          reject(err)
        }
      )
    })
  }

  public async checkWithdrawPushPoll(forceNow = false): Promise<void> {
    if (!this.state.rechargePushEnabled) return

    const nowMs = Date.now()
    // 防止因页面跳转或网络挂起导致 isRechargePolling 永久死锁（超过 65s 自动释放；一轮最多翻 5 页，超时 60s）
    if (this.isRechargePolling) {
      if (this.rechargePollStartedAt > 0 && nowMs - this.rechargePollStartedAt > 65000) {
        this.isRechargePolling = false
        this.rechargePollStartedAt = 0
      } else {
        return
      }
    }

    const pollSec = Math.max(2, Number(this.state.rechargePollSeconds) || 10)
    if (!forceNow && nowMs - this.lastRechargePollTimestamp < pollSec * 1000) return

    const wc = this.getTab1WebContents()
    if (!wc || wc.isLoading()) {
      this.lastRechargePollTimestamp = nowMs
      this.state.rechargeLastPollText = `${formatNowTimeText()} (${
        !wc ? `窗口1未进入 ${this.siteId} 后台页面` : '窗口1页面加载中，稍后重试'
      })`
      this.broadcastState()
      return
    }

    const runId = ++this.rechargePollRunId
    this.isRechargePolling = true
    this.rechargePollStartedAt = nowMs
    this.lastRechargePollTimestamp = nowMs

    try {
      const injected = await this.executeWithTimeout(this.injectScript(), 10000, '脚本注入')
      if (!injected) {
        this.state.rechargeLastPollText = `${formatNowTimeText()} (${
          this.lastInjectError || '窗口1未就绪'
        })`
        this.saveState()
        this.broadcastState()
        return
      }

      const pollOptions = {
        baselineId: this.state.rechargeBaselineId,
        successTitleTemplate: this.state.rechargeSuccessTitleTemplate,
        successContentTemplate: this.state.rechargeSuccessContentTemplate,
        failTitleTemplate: this.state.rechargeFailTitleTemplate,
        failContentTemplate: this.state.rechargeFailContentTemplate,
        cancelTitleTemplate: this.state.rechargeCancelTitleTemplate,
        cancelContentTemplate: this.state.rechargeCancelContentTemplate,
        pendingOrderIds: this.state.rechargePendingOrderIds,
      }

      const res = await this.executeWithTimeout(
        wc.executeJavaScript(
          `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.pollRechargeAndPush(${JSON.stringify(pollOptions)})`,
          true
        ),
        60000,
        '提现轮询执行'
      )

      // 若本次轮询已被停止或被更新一轮覆盖，忽略过期结果
      if (runId !== this.rechargePollRunId || !this.state.rechargePushEnabled) {
        return
      }

      if (res && res.ok) {
        if (res.baselineId !== undefined && res.baselineId !== null) {
          this.state.rechargeBaselineId = String(res.baselineId)
        }
        if (Array.isArray(res.pendingOrderIds)) {
          this.state.rechargePendingOrderIds = res.pendingOrderIds.slice(-500)
        }
        this.state.rechargeLastPollText = `${formatNowTimeText()} - ${res.message || '检测完成'}`

        if (res.initializedBaseline) {
          this.state.logs.unshift({
            ok: true,
            mode: 'recharge_push',
            source: '提现监听初始化',
            timeText: formatNowTimeText(),
            steps: [
              {
                name: '自动获取最新提现ID',
                ok: true,
                message: `最大ID = ${this.state.rechargeBaselineId}`,
              },
            ],
          })
          this.state.logs = this.state.logs.slice(0, 30)
        } else if (Array.isArray(res.pushedRecords) && res.pushedRecords.length > 0) {
          const steps = res.pushedRecords.map((r: any) => ({
            name: `${r.orderStatusFormatter} ${(r.userAccounts || []).length}人：${(r.userAccounts || []).join(',')}`,
            ok: Boolean(r.ok),
            message: r.ok
              ? `已推送并审核(${(r.approvedMsgIds || []).join(',') || '通过'})`
              : r.error || '失败',
          }))
          // 删除已过期消息的结果也记进同一条日志
          if (Array.isArray(res.cleanupSteps)) steps.push(...res.cleanupSteps)
          this.state.logs.unshift({
            ok: res.pushedRecords.every((r: any) => r.ok),
            mode: 'recharge_push',
            source: `提现推送 (最新ID:${res.baselineId})`,
            timeText: formatNowTimeText(),
            steps,
          })
          this.state.logs = this.state.logs.slice(0, 30)
        }
      } else {
        this.state.rechargeLastPollText = `${formatNowTimeText()} (轮询未返回有效数据)`
      }
    } catch (err: any) {
      if (runId === this.rechargePollRunId) {
        this.state.rechargeLastPollText = `${formatNowTimeText()} (异常: ${err?.message || '失败'})`
      }
    } finally {
      if (runId === this.rechargePollRunId) {
        this.isRechargePolling = false
        this.rechargePollStartedAt = 0
      }
      this.saveState()
      this.broadcastState()
    }
  }

  public async executeNewUserPush(source = '手动推送') {
    try {
      const injected = await this.injectScript()
      const wc = this.getTab1WebContents()
      if (!injected || !wc) {
        const reason = this.lastInjectError || `窗口1未就绪或尚未进入 ${this.siteId} 后台页面`
        this.state.newUserPushLastRunText = `${formatNowTimeText()} (${reason})`
        this.state.logs.unshift({
          ok: false,
          mode: 'new_user_push',
          source,
          timeText: formatNowTimeText(),
          steps: [{ name: '环境检查', ok: false, message: reason }],
        })
        this.state.logs = this.state.logs.slice(0, 30)
        this.saveState()
        this.broadcastState()
        return this.getPayload()
      }

      const payload = {
        title: this.state.newUserPushTitle,
        content: this.state.newUserPushContent,
      }
      const res = await wc.executeJavaScript(
        `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.pushToAllNewUsers(${JSON.stringify(payload)})`,
        true
      )

      const isOk = Boolean(res?.ok)
      this.state.newUserPushLastRunText = `${formatNowTimeText()} - ${res?.message || (isOk ? '推送成功' : '推送失败')}`
      this.state.logs.unshift({
        ok: isOk,
        mode: 'new_user_push',
        source,
        timeText: formatNowTimeText(),
        steps: res?.steps || [{ name: '新用户推送', ok: isOk, message: res?.message || '完成' }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    } catch (err: any) {
      const msg = err?.message || '推送异常'
      this.state.newUserPushLastRunText = `${formatNowTimeText()} (异常: ${msg})`
      this.state.logs.unshift({
        ok: false,
        mode: 'new_user_push',
        source,
        timeText: formatNowTimeText(),
        steps: [{ name: '新用户消息推送', ok: false, message: msg }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    }

    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public async executeBatchUserPush(source = '手动批量推送') {
    try {
      const injected = await this.injectScript()
      const wc = this.getTab1WebContents()
      if (!injected || !wc) {
        const reason = this.lastInjectError || `窗口1未就绪或尚未进入 ${this.siteId} 后台页面`
        this.state.batchUserPushLastRunText = `${formatNowTimeText()} (${reason})`
        this.state.logs.unshift({
          ok: false,
          mode: 'batch_user_push',
          source,
          timeText: formatNowTimeText(),
          steps: [{ name: '环境检查', ok: false, message: reason }],
        })
        this.state.logs = this.state.logs.slice(0, 30)
        this.saveState()
        this.broadcastState()
        return this.getPayload()
      }

      const payload = {
        recipients: this.state.batchUserPushRecipients,
        title: this.state.batchUserPushTitle,
        content: this.state.batchUserPushContent,
      }
      const res = await wc.executeJavaScript(
        `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.pushToBatchUsers(${JSON.stringify(payload)})`,
        true
      )

      const isOk = Boolean(res?.ok)
      this.state.batchUserPushLastRunText = `${formatNowTimeText()} - ${res?.message || (isOk ? '推送成功' : '推送失败')}`
      this.state.logs.unshift({
        ok: isOk,
        mode: 'batch_user_push',
        source,
        timeText: formatNowTimeText(),
        steps: res?.steps || [{ name: '自定义多用户推送', ok: isOk, message: res?.message || '完成' }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    } catch (err: any) {
      const msg = err?.message || '推送异常'
      this.state.batchUserPushLastRunText = `${formatNowTimeText()} (异常: ${msg})`
      this.state.logs.unshift({
        ok: false,
        mode: 'batch_user_push',
        source,
        timeText: formatNowTimeText(),
        steps: [{ name: '自定义多用户推送', ok: false, message: msg }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    }

    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public async executeUserPushTask(taskId: string, source = '手动推送') {
    const task = this.state.userPushTasks.find((t) => t.id === taskId)
    if (!task) return this.getPayload()
    if (this.runningPushTaskIds.has(taskId)) return this.getPayload()

    this.runningPushTaskIds.add(taskId)
    const mode = task.targetType === 'batch_users' ? 'batch_user_push' : 'new_user_push'
    const taskLabel =
      task.name || (task.targetType === 'batch_users' ? '自定义多用户推送' : '所有新用户推送')
    const logSource = `${taskLabel} · ${source}`

    try {
      const injected = await this.injectScript()
      const wc = this.getTab1WebContents()
      if (!injected || !wc) {
        const reason = this.lastInjectError || `窗口1未就绪或尚未进入 ${this.siteId} 后台页面`
        task.lastRunText = `${formatNowTimeText()} (${reason})`
        this.state.logs.unshift({
          ok: false,
          mode,
          source: logSource,
          timeText: formatNowTimeText(),
          steps: [{ name: '环境检查', ok: false, message: reason }],
        })
        this.state.logs = this.state.logs.slice(0, 30)
        this.saveState()
        this.broadcastState()
        return this.getPayload()
      }

      let res: any = null
      if (task.targetType === 'batch_users') {
        const payload = {
          recipients: task.recipients,
          title: task.title,
          content: task.content,
        }
        res = await wc.executeJavaScript(
          `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.pushToBatchUsers(${JSON.stringify(payload)})`,
          true
        )
      } else {
        const payload = {
          title: task.title,
          content: task.content,
        }
        res = await wc.executeJavaScript(
          `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.pushToAllNewUsers(${JSON.stringify(payload)})`,
          true
        )
      }

      const isOk = Boolean(res?.ok)
      task.lastRunText = `${formatNowTimeText()} - ${res?.message || (isOk ? '推送成功' : '推送失败')}`
      this.state.logs.unshift({
        ok: isOk,
        mode,
        source: logSource,
        timeText: formatNowTimeText(),
        steps: res?.steps || [{ name: taskLabel, ok: isOk, message: res?.message || '完成' }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    } catch (err: any) {
      const msg = err?.message || '推送异常'
      task.lastRunText = `${formatNowTimeText()} (异常: ${msg})`
      this.state.logs.unshift({
        ok: false,
        mode,
        source: logSource,
        timeText: formatNowTimeText(),
        steps: [{ name: taskLabel, ok: false, message: msg }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    } finally {
      this.runningPushTaskIds.delete(taskId)
    }

    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  private applyVideoPointConfigPatch(patch: any = {}): void {
    const cur = this.state.videoPoint.config
    if (patch.pageSize !== undefined) {
      cur.pageSize = Math.max(1, Math.min(500, Math.floor(Number(patch.pageSize) || 10)))
    }
    if (patch.startPage !== undefined) {
      cur.startPage = Math.max(1, Math.floor(Number(patch.startPage) || 1))
    }
    if (patch.endPage !== undefined) {
      cur.endPage = Math.max(0, Math.floor(Number(patch.endPage) || 0))
    }
    if (patch.minEpisodeCount !== undefined) {
      cur.minEpisodeCount = Math.max(0, Math.floor(Number(patch.minEpisodeCount) || 0))
    }
    if (typeof patch.freeEpisodes === 'string' && patch.freeEpisodes.trim()) {
      cur.freeEpisodes = patch.freeEpisodes.trim()
    }
    if (patch.episodePointPrice !== undefined) {
      cur.episodePointPrice = Math.max(0, Math.floor(Number(patch.episodePointPrice) || 0))
    }
    if (typeof patch.skipAlreadyConfigured === 'boolean') {
      cur.skipAlreadyConfigured = patch.skipAlreadyConfigured
    }
  }

  public stopVideoPointBatch() {
    if (this.state.videoPoint.isRunning) {
      this.shouldStopVideoPoint = true
      this.state.videoPoint.statusText = '正在停止 (等待当前页完成)...'
      this.broadcastState()
    }
    return this.getPayload()
  }

  public async runVideoPointBatch(configPatch: any = {}) {
    if (this.state.videoPoint.isRunning) return this.getPayload()

    const actionMode: 'point' | 'free_all' =
      configPatch?.actionMode === 'free_all' ? 'free_all' : 'point'
    const isFreeAll = actionMode === 'free_all'
    const actionLabel = isFreeAll ? '恢复全部可观看' : '设置积分观看'

    this.applyVideoPointConfigPatch(configPatch)
    this.saveState()

    const vp = this.state.videoPoint
    const cfg = vp.config
    this.shouldStopVideoPoint = false
    vp.isRunning = true
    vp.runningMode = actionMode
    vp.currentPage = cfg.startPage
    vp.totalPages = 0
    vp.totalVideos = 0
    vp.scannedCount = 0
    vp.matchedCount = 0
    vp.updatedCount = 0
    vp.savedPageBatchCount = 0
    vp.statusText = `[${actionLabel}] 正在初始化并拉取第 ${cfg.startPage} 页...`
    this.broadcastState()

    try {
      const injected = await this.injectScript()
      const wc = this.getTab1WebContents()
      if (!injected || !wc) {
        const reason = this.lastInjectError || `窗口1未就绪或尚未进入 ${this.siteId} 后台页面`
        vp.isRunning = false
        vp.statusText = `失败: ${reason}`
        vp.lastRunText = `${formatNowTimeText()} [${actionLabel}] (${reason})`
        this.state.logs.unshift({
          ok: false,
          mode: 'video_point_setting',
          source: `影视批量${actionLabel}`,
          timeText: formatNowTimeText(),
          steps: [{ name: '环境检查', ok: false, message: reason }],
        })
        this.state.logs = this.state.logs.slice(0, 30)
        this.saveState()
        this.broadcastState()
        return this.getPayload()
      }

      let page = cfg.startPage
      let maxTargetPage = cfg.endPage > 0 ? cfg.endPage : Number.MAX_SAFE_INTEGER

      while (page <= maxTargetPage) {
        if (this.shouldStopVideoPoint) {
          break
        }

        const currentWc = this.getTab1WebContents()
        if (!currentWc) {
          throw new Error(`窗口1页面已断开或离开 ${this.siteId} 后台域名`)
        }

        vp.currentPage = page
        vp.statusText =
          vp.totalPages > 0
            ? `[${actionLabel}] 正在拉取并处理第 ${page} / ${Math.min(maxTargetPage, vp.totalPages)} 页...`
            : `[${actionLabel}] 正在拉取并处理第 ${page} 页...`
        this.broadcastState()

        const pageOpts = {
          actionMode,
          pageNumber: page,
          pageSize: cfg.pageSize,
          minEpisodeCount: cfg.minEpisodeCount,
          freeEpisodes: cfg.freeEpisodes,
          episodePointPrice: cfg.episodePointPrice,
          skipAlreadyConfigured: cfg.skipAlreadyConfigured,
        }

        const pageRes = await currentWc.executeJavaScript(
          `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.processVideoPointSinglePage(${JSON.stringify(pageOpts)})`,
          true
        )

        if (!pageRes || !pageRes.ok) {
          throw new Error(pageRes?.message || `第 ${page} 页处理失败`)
        }

        vp.totalVideos = Number(pageRes.total) || vp.totalVideos
        vp.totalPages = Number(pageRes.totalPages) || vp.totalPages
        vp.scannedCount += Number(pageRes.scannedCount) || 0
        vp.matchedCount += Number(pageRes.matchedCount) || 0
        vp.updatedCount += Number(pageRes.updatedCount) || 0
        if ((Number(pageRes.updatedCount) || 0) > 0) {
          vp.savedPageBatchCount += 1
        }

        if (vp.totalPages > 0) {
          maxTargetPage = cfg.endPage > 0 ? Math.min(cfg.endPage, vp.totalPages) : vp.totalPages
        }

        vp.statusText = `[${actionLabel}] 第 ${page}/${maxTargetPage} 页完成 (本页提交 ${pageRes.updatedCount} 部，累计 ${vp.updatedCount} 部)`
        this.broadcastState()

        if (page >= maxTargetPage || (Number(pageRes.scannedCount) || 0) === 0) {
          break
        }
        page++
      }

      const stoppedByUser = this.shouldStopVideoPoint
      const summaryMsg = `[${actionLabel}] ${stoppedByUser ? '已手动停止' : '全部处理完成'} | 共扫描 ${vp.scannedCount} 部，符合(>${cfg.minEpisodeCount}集) ${vp.matchedCount} 部，已提交 ${vp.updatedCount} 部 (${vp.savedPageBatchCount} 批)`
      vp.statusText = summaryMsg
      vp.lastRunText = `${formatNowTimeText()} - ${summaryMsg}`

      const sourceDetail = isFreeAll
        ? `恢复全部可观看 (>${cfg.minEpisodeCount}集 → accessType=0)`
        : `设置积分观看 (>${cfg.minEpisodeCount}集 → 免费:${cfg.freeEpisodes} | 积分:${cfg.episodePointPrice})`

      this.state.logs.unshift({
        ok: true,
        mode: 'video_point_setting',
        source: sourceDetail,
        timeText: formatNowTimeText(),
        steps: [
          {
            name: `页码范围 (${cfg.startPage} ~ ${vp.currentPage}/${vp.totalPages || vp.currentPage})`,
            ok: true,
            message: `扫描 ${vp.scannedCount} 部 / 符合>${cfg.minEpisodeCount}集 ${vp.matchedCount} 部`,
          },
          {
            name: `${actionLabel} (每页条数 ${cfg.pageSize})`,
            ok: true,
            message: `成功提交 ${vp.updatedCount} 部视频 (${vp.savedPageBatchCount} 页批次)`,
          },
        ],
      })
      this.state.logs = this.state.logs.slice(0, 30)

      const finalWc = this.getTab1WebContents()
      if (finalWc) {
        const toastTitle = JSON.stringify(`影视批量 · ${actionLabel}`)
        const toastSteps = JSON.stringify([
          {
            name: `扫描视频 (${cfg.startPage}~${vp.currentPage}页)`,
            ok: true,
            message: `${vp.scannedCount} 部`,
          },
          {
            name: isFreeAll
              ? `>${cfg.minEpisodeCount}集恢复全部可观看(accessType=0)`
              : `>${cfg.minEpisodeCount}集设置免费(${cfg.freeEpisodes})+${cfg.episodePointPrice}积分`,
            ok: true,
            message: `已处理 ${vp.updatedCount} 部`,
          },
        ])
        await finalWc
          .executeJavaScript(
            `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.showPageToast(${toastTitle}, ${toastSteps}, true)`,
            true
          )
          .catch(() => {})
      }
    } catch (err: any) {
      const errMsg = err?.message || '影视设置异常'
      vp.statusText = `[${actionLabel}] 异常中断 (第 ${vp.currentPage} 页): ${errMsg}`
      vp.lastRunText = `${formatNowTimeText()} [${actionLabel}] (第 ${vp.currentPage} 页异常: ${errMsg})`
      this.state.logs.unshift({
        ok: false,
        mode: 'video_point_setting',
        source: `影视批量${actionLabel}`,
        timeText: formatNowTimeText(),
        steps: [
          {
            name: `第 ${vp.currentPage} 页执行异常`,
            ok: false,
            message: `${errMsg} (已累计提交 ${vp.updatedCount} 部)`,
          },
        ],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    } finally {
      vp.isRunning = false
      this.shouldStopVideoPoint = false
      this.saveState()
      this.broadcastState()
    }

    return this.getPayload()
  }

  private async fetchVipServerList(currency = 0): Promise<VipServerItem[]> {
    const wc = this.getTab1WebContents()
    if (!wc) {
      throw new Error('窗口1未就绪或尚未进入后台页面')
    }
    const injected = await this.executeWithTimeout(this.injectScript(), 10000, '脚本注入')
    if (!injected) {
      throw new Error(this.lastInjectError || '窗口1脚本注入失败')
    }
    const res = await this.executeWithTimeout(
      wc.executeJavaScript(
        `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.fetchVipAwardList(${JSON.stringify(currency)})`,
        true
      ),
      20000,
      '获取 VIP 列表'
    )
    if (!res || !res.ok || !Array.isArray(res.list)) {
      throw new Error(res?.msg || '获取 VIP 列表失败')
    }
    return res.list as VipServerItem[]
  }

  public async importVipExcel(input: {
    fileName?: string
    base64Data?: string
    currency?: number
  }) {
    const vb = this.state.vipBatch
    if (vb.isRunning) {
      return this.getPayload()
    }

    const fileName = String(input?.fileName || '活动预测表.xlsx').trim()
    const base64Data = String(input?.base64Data || '').trim()
    const currency =
      input?.currency !== undefined && Number.isFinite(Number(input.currency))
        ? Number(input.currency)
        : vb.currency || 0

    if (!base64Data) {
      vb.statusText = '导入失败：文件内容为空'
      this.broadcastState()
      return this.getPayload()
    }

    try {
      const buf = Buffer.from(base64Data, 'base64')
      const parsed = parseVipExcelBuffer(buf)
      this.vipExcelRowsCache = parsed.rows
      vb.fileName = fileName
      vb.sheetName = parsed.sheetName
      vb.currency = currency
      vb.excelCount = parsed.rows.length
      vb.statusText = `已解析「${parsed.sheetName}」共 ${parsed.rows.length} 个 VIP 等级，正在拉取后台 VIP 列表对比...`
      vb.isLoadingList = true
      this.broadcastState()

      await this.refreshVipDiff(currency, true)
    } catch (err: any) {
      vb.isLoadingList = false
      vb.statusText = `导入解析失败：${err?.message || '未知错误'}`
      this.broadcastState()
    }

    return this.getPayload()
  }

  public async refreshVipDiff(currency?: number, keepPrevResults = false) {
    const vb = this.state.vipBatch
    if (vb.isRunning) {
      return this.getPayload()
    }
    if (this.vipExcelRowsCache.length === 0) {
      vb.statusText = '请先导入活动预测 Excel 表'
      this.broadcastState()
      return this.getPayload()
    }

    const targetCurrency =
      currency !== undefined && Number.isFinite(Number(currency)) ? Number(currency) : vb.currency || 0
    vb.currency = targetCurrency
    vb.isLoadingList = true
    vb.statusText = '正在拉取后台 VIP 列表并对比差异...'
    this.broadcastState()

    try {
      const prevResults = keepPrevResults
        ? new Map(vb.rows.filter((r) => r.lastResult).map((r) => [r.level, r.lastResult]))
        : undefined
      const serverList = await this.fetchVipServerList(targetCurrency)
      const diff = buildVipDiffRows(this.vipExcelRowsCache, serverList, prevResults)
      vb.serverCount = serverList.length
      vb.matchedCount = diff.matchedCount
      vb.changedCount = diff.changedCount
      vb.unmatchedLevels = diff.unmatchedLevels
      vb.rows = diff.rows
      vb.statusText =
        diff.changedCount > 0
          ? `对比完成：匹配 ${diff.matchedCount}/${vb.excelCount} 个等级，其中 ${diff.changedCount} 个等级有修改`
          : `对比完成：匹配 ${diff.matchedCount}/${vb.excelCount} 个等级，全部与表格一致（无需修改）`
    } catch (err: any) {
      vb.statusText = `拉取后台 VIP 列表失败：${err?.message || '未知错误'}（请确认窗口1已登录后台后点“刷新后台对比”）`
    } finally {
      vb.isLoadingList = false
      this.broadcastState()
    }

    return this.getPayload()
  }

  public clearVipBatch() {
    const vb = this.state.vipBatch
    if (vb.isRunning) return this.getPayload()
    this.vipExcelRowsCache = []
    vb.fileName = ''
    vb.sheetName = ''
    vb.excelCount = 0
    vb.serverCount = 0
    vb.matchedCount = 0
    vb.changedCount = 0
    vb.unmatchedLevels = []
    vb.rows = []
    vb.currentIndex = 0
    vb.totalToRun = 0
    vb.successCount = 0
    vb.failCount = 0
    vb.statusText = ''
    this.broadcastState()
    return this.getPayload()
  }

  public stopVipBatch() {
    if (this.state.vipBatch.isRunning) {
      this.shouldStopVipBatch = true
      this.state.vipBatch.statusText = '正在停止 VIP 修改（完成当前条后结束）...'
      this.broadcastState()
    }
    return this.getPayload()
  }

  public async runVipUpdate(input: {
    mode?: 'test_first' | 'all_changed' | 'single'
    level?: number
  } = {}) {
    const vb = this.state.vipBatch
    if (vb.isRunning) return this.getPayload()

    const mode = input?.mode || 'test_first'
    if (this.vipExcelRowsCache.length === 0 || vb.rows.length === 0) {
      vb.statusText = '请先导入表格并完成后台对比'
      this.broadcastState()
      return this.getPayload()
    }

    let targets: VipDiffRow[] = []
    if (mode === 'single' && typeof input?.level === 'number') {
      const found = vb.rows.find((r) => r.matched && r.level === input.level && r.updatePayload)
      if (found) targets = [found]
    } else if (mode === 'test_first') {
      // 测试时优先改第一个有变化的等级（通常是 VIP1），若全部一致则取第一个匹配等级
      const firstChanged = vb.rows.find((r) => r.matched && r.changes.length > 0 && r.updatePayload)
      const firstMatched = vb.rows.find((r) => r.matched && r.updatePayload)
      const pick = firstChanged || firstMatched
      if (pick) targets = [pick]
    } else {
      targets = vb.rows.filter((r) => r.matched && r.changes.length > 0 && r.updatePayload)
    }

    if (targets.length === 0) {
      vb.statusText = '没有可修改的目标等级'
      this.broadcastState()
      return this.getPayload()
    }

    const wc = this.getTab1WebContents()
    if (!wc) {
      vb.statusText = '窗口1未就绪或尚未进入后台页面'
      this.broadcastState()
      return this.getPayload()
    }

    const injected = await this.executeWithTimeout(this.injectScript(), 10000, '脚本注入')
    if (!injected) {
      vb.statusText = this.lastInjectError || '窗口1脚本注入失败'
      this.broadcastState()
      return this.getPayload()
    }

    const sourceLabel =
      mode === 'test_first'
        ? `测试修改第1条 (VIP${targets[0].level})`
        : mode === 'single'
          ? `单条修改 (VIP${targets[0].level})`
          : `批量修改 (${targets.length}条)`

    this.shouldStopVipBatch = false
    vb.isRunning = true
    vb.currentIndex = 0
    vb.totalToRun = targets.length
    vb.successCount = 0
    vb.failCount = 0
    vb.statusText = `开始执行：${sourceLabel}...`
    this.broadcastState()

    const stepLogs: Array<{ name: string; ok: boolean; message: string }> = []
    const resultMap = new Map<number, VipDiffRow['lastResult']>()

    try {
      for (let i = 0; i < targets.length; i++) {
        if (this.shouldStopVipBatch) {
          stepLogs.push({
            name: '手动停止',
            ok: true,
            message: `已在第 ${i}/${targets.length} 条处停止`,
          })
          break
        }

        const row = targets[i]
        vb.currentIndex = i + 1
        vb.statusText = `正在修改 VIP${row.level} (vipAwardId=${row.vipAwardId}) [${i + 1}/${targets.length}]...`
        this.broadcastState()

        try {
          const res = await this.executeWithTimeout(
            wc.executeJavaScript(
              `window.__AUTO_SCRIPT__ && window.__AUTO_SCRIPT__.updateVipAward(${JSON.stringify(row.updatePayload)})`,
              true
            ),
            20000,
            `修改 VIP${row.level}`
          )
          const ok = Boolean(res?.ok)
          const msg = res?.msg || (ok ? '修改成功' : '修改失败')
          if (ok) {
            vb.successCount++
          } else {
            vb.failCount++
          }
          const rInfo = { ok, message: msg, timeText: formatNowTimeText() }
          row.lastResult = rInfo
          resultMap.set(row.level, rInfo)
          const diffSummary =
            row.changes.length > 0
              ? row.changes.map((c) => `${c.label}:${c.oldVal}->${c.newVal}`).join('; ')
              : '提交原值校验'
          stepLogs.push({
            name: `VIP${row.level} (ID:${row.vipAwardId})`,
            ok,
            message: `${msg} | ${diffSummary}`,
          })
        } catch (err: any) {
          vb.failCount++
          const errMsg = err?.message || '请求异常'
          const rInfo = { ok: false, message: errMsg, timeText: formatNowTimeText() }
          row.lastResult = rInfo
          resultMap.set(row.level, rInfo)
          stepLogs.push({
            name: `VIP${row.level} (ID:${row.vipAwardId})`,
            ok: false,
            message: errMsg,
          })
        }

        this.broadcastState()

        if (i + 1 < targets.length && !this.shouldStopVipBatch) {
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }

      const stoppedText = this.shouldStopVipBatch ? '（已手动停止）' : ''
      vb.lastRunText = `${formatNowTimeText()} ${sourceLabel}：成功 ${vb.successCount} / 失败 ${vb.failCount}${stoppedText}`

      this.state.logs.unshift({
        ok: vb.failCount === 0,
        mode: 'vip_update',
        source: sourceLabel,
        timeText: formatNowTimeText(),
        steps: stepLogs.slice(0, 40),
      })
      this.state.logs = this.state.logs.slice(0, 30)
      this.saveState()

      // 提交结束后自动重新拉取一次后台 VIP 列表，验证修改是否已生效并更新差异展示
      try {
        const serverList = await this.fetchVipServerList(vb.currency)
        const diff = buildVipDiffRows(this.vipExcelRowsCache, serverList, resultMap)
        vb.serverCount = serverList.length
        vb.matchedCount = diff.matchedCount
        vb.changedCount = diff.changedCount
        vb.unmatchedLevels = diff.unmatchedLevels
        vb.rows = diff.rows
        vb.statusText = `${sourceLabel} 完成（成功 ${vb.successCount}，失败 ${vb.failCount}），已重新拉取后台确认，剩余差异 ${diff.changedCount} 项`
      } catch (refreshErr: any) {
        vb.statusText = `${sourceLabel} 完成（成功 ${vb.successCount}，失败 ${vb.failCount}），自动刷新对比失败：${refreshErr?.message || '未知错误'}`
      }
    } finally {
      vb.isRunning = false
      this.shouldStopVipBatch = false
      this.broadcastState()
    }

    return this.getPayload()
  }

  public onTick(): void {
    this.checkIdleKeepAlive()
    this.checkWithdrawPushPoll(false)

    const now = new Date()
    const hour = now.getHours()
    const minute = now.getMinutes()
    const pad = (n: number) => String(n).padStart(2, '0')
    const dateKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`

    // 遍历用户消息推送任务列表的定时推送
    for (const task of this.state.userPushTasks) {
      if (!task.scheduleEnabled) continue
      const timeStr = /^\d{2}:\d{2}$/.test(task.scheduleTime) ? task.scheduleTime : '00:00'
      const [targetHourStr, targetMinStr] = timeStr.split(':')
      const targetHour = Number(targetHourStr) || 0
      const targetMin = Number(targetMinStr) || 0
      if (hour === targetHour && minute === targetMin) {
        const slotKey = `${dateKey}_${timeStr}_task_${task.id}`
        if (task.lastTriggeredSlot !== slotKey) {
          task.lastTriggeredSlot = slotKey
          this.saveState()
          this.executeUserPushTask(task.id, `每日 ${timeStr} 定时推送`)
        }
      }
    }

    if (!this.state.enabled || this.isTaskExecuting) return

    // 周五 00:00：充值通道赠送比例改回 0.02
    if (now.getDay() === 5 && hour === 0 && minute === 0) {
      const slotKey = `${dateKey}_restoreRate`
      if (this.state.lastTriggeredSlot !== slotKey) {
        this.state.lastTriggeredSlot = slotKey
        this.saveState()
        this.executeThursdayTask('restoreRate', '周五 00:00 自动定时')
      }
    }

    if (now.getDay() !== 4) return

    if (hour === 0 && minute === 0) {
      const slotKey = `${dateKey}_apply`
      if (this.state.lastTriggeredSlot !== slotKey) {
        this.state.lastTriggeredSlot = slotKey
        this.saveState()
        this.executeThursdayTask('apply', '周四 00:00 自动定时')
      }
    }

    if (hour === 23 && minute === 59) {
      const slotKey = `${dateKey}_restore`
      if (this.state.lastTriggeredSlot !== slotKey) {
        this.state.lastTriggeredSlot = slotKey
        this.saveState()
        this.executeThursdayTask('restoreOrder', '周四 23:59 自动定时')
      }
    }
  }

  public async setEnabled(enabled: boolean) {
    this.state.enabled = Boolean(enabled)
    this.saveState()
    if (this.state.enabled) {
      await this.injectScript()
    }
    this.broadcastState()
    return this.getPayload()
  }

  public async setAutoRefreshConfig(patch: any = {}) {
    if (typeof patch.enabled === 'boolean') {
      this.state.autoRefreshEnabled = patch.enabled
    }
    if (patch.minutes !== undefined) {
      this.state.autoRefreshMinutes = Math.max(1, Math.min(1440, Math.floor(Number(patch.minutes) || 10)))
    }
    this.lastUserActiveTimestamp = Date.now()
    this.saveState()
    if (this.state.autoRefreshEnabled) {
      await this.injectIdleTracker()
    }
    this.broadcastState()
    return this.getPayload()
  }

  public async setRechargePushConfig(patch: any = {}) {
    const wasEnabled = this.state.rechargePushEnabled
    if (typeof patch.enabled === 'boolean') {
      this.state.rechargePushEnabled = patch.enabled
    }
    if (!wasEnabled && patch.baselineId !== undefined) {
      const nextBase = String(patch.baselineId ?? '').trim()
      if (nextBase !== this.state.rechargeBaselineId) {
        this.state.rechargeBaselineId = nextBase
        this.state.rechargePendingOrderIds = []
      }
    }
    if (patch.pollSeconds !== undefined) {
      this.state.rechargePollSeconds = Math.max(2, Math.min(3600, Math.floor(Number(patch.pollSeconds) || 10)))
    }
    if (typeof patch.successTitleTemplate === 'string') {
      this.state.rechargeSuccessTitleTemplate = patch.successTitleTemplate
    }
    if (typeof patch.successContentTemplate === 'string') {
      this.state.rechargeSuccessContentTemplate = patch.successContentTemplate
    }
    if (typeof patch.failTitleTemplate === 'string') {
      this.state.rechargeFailTitleTemplate = patch.failTitleTemplate
    }
    if (typeof patch.failContentTemplate === 'string') {
      this.state.rechargeFailContentTemplate = patch.failContentTemplate
    }
    if (typeof patch.cancelTitleTemplate === 'string') {
      this.state.rechargeCancelTitleTemplate = patch.cancelTitleTemplate
    }
    if (typeof patch.cancelContentTemplate === 'string') {
      this.state.rechargeCancelContentTemplate = patch.cancelContentTemplate
    }

    if (!this.state.rechargePushEnabled) {
      this.isRechargePolling = false
      this.rechargePollStartedAt = 0
      this.rechargePollRunId++
    }

    this.saveState()
    this.broadcastState()

    if (this.state.rechargePushEnabled && (!wasEnabled || patch.pollNow)) {
      this.isRechargePolling = false
      this.rechargePollStartedAt = 0
      this.lastRechargePollTimestamp = 0
      await this.checkWithdrawPushPoll(true)
    }

    return this.getPayload()
  }

  public async setNewUserPushConfig(patch: any = {}) {
    const wasEnabled = this.state.newUserPushEnabled
    if (typeof patch.enabled === 'boolean') {
      this.state.newUserPushEnabled = patch.enabled
    }
    if (typeof patch.scheduleTime === 'string' && /^\d{2}:\d{2}$/.test(patch.scheduleTime.trim())) {
      this.state.newUserPushTime = patch.scheduleTime.trim()
    }
    if (typeof patch.title === 'string') {
      this.state.newUserPushTitle = patch.title
    }
    if (typeof patch.content === 'string') {
      this.state.newUserPushContent = patch.content
    }
    this.saveState()
    this.broadcastState()
    if (this.state.newUserPushEnabled && !wasEnabled && patch.pushNow) {
      return await this.executeNewUserPush('启动时立即推送')
    }
    return this.getPayload()
  }

  public async runNewUserPush(input: any = {}) {
    if (typeof input?.title === 'string') {
      this.state.newUserPushTitle = input.title
    }
    if (typeof input?.content === 'string') {
      this.state.newUserPushContent = input.content
    }
    this.saveState()
    return await this.executeNewUserPush('手动立即推送')
  }

  public setBatchUserPushConfig(patch: any = {}) {
    if (typeof patch.recipients === 'string') {
      this.state.batchUserPushRecipients = patch.recipients
    }
    if (typeof patch.title === 'string') {
      this.state.batchUserPushTitle = patch.title
    }
    if (typeof patch.content === 'string') {
      this.state.batchUserPushContent = patch.content
    }
    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public async runBatchUserPush(input: any = {}) {
    if (typeof input?.recipients === 'string') {
      this.state.batchUserPushRecipients = input.recipients
    }
    if (typeof input?.title === 'string') {
      this.state.batchUserPushTitle = input.title
    }
    if (typeof input?.content === 'string') {
      this.state.batchUserPushContent = input.content
    }
    this.saveState()
    return await this.executeBatchUserPush('手动批量推送')
  }

  public saveUserPushTasks(tasks: any[] = []) {
    if (Array.isArray(tasks)) {
      const existingMap = new Map(this.state.userPushTasks.map((t) => [t.id, t]))
      this.state.userPushTasks = tasks.map((raw, idx) => {
        const prev = raw?.id ? existingMap.get(String(raw.id)) : undefined
        return normalizePushTask(
          {
            ...prev,
            ...raw,
            lastTriggeredSlot:
              raw?.scheduleTime && prev && raw.scheduleTime !== prev.scheduleTime
                ? ''
                : prev?.lastTriggeredSlot || raw?.lastTriggeredSlot || '',
            lastRunText: raw?.lastRunText ?? prev?.lastRunText ?? '',
          },
          idx
        )
      })
    }
    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public upsertUserPushTask(rawTask: any = {}) {
    const idx = this.state.userPushTasks.findIndex((t) => t.id === rawTask?.id)
    if (idx >= 0) {
      const prev = this.state.userPushTasks[idx]
      const next = normalizePushTask(
        {
          ...prev,
          ...rawTask,
          lastTriggeredSlot:
            rawTask?.scheduleTime && rawTask.scheduleTime !== prev.scheduleTime
              ? ''
              : prev.lastTriggeredSlot,
          lastRunText: rawTask?.lastRunText ?? prev.lastRunText,
        },
        idx
      )
      this.state.userPushTasks[idx] = next
    } else {
      const next = normalizePushTask(rawTask, this.state.userPushTasks.length)
      this.state.userPushTasks.push(next)
    }
    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public deleteUserPushTask(taskId: string) {
    this.state.userPushTasks = this.state.userPushTasks.filter((t) => t.id !== taskId)
    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public async runUserPushTask(rawTask: any = {}) {
    const taskId = typeof rawTask === 'string' ? rawTask : String(rawTask?.id || '')
    if (!taskId) return this.getPayload()
    const idx = this.state.userPushTasks.findIndex((t) => t.id === taskId)
    if (idx >= 0 && typeof rawTask === 'object' && rawTask !== null) {
      const prev = this.state.userPushTasks[idx]
      this.state.userPushTasks[idx] = normalizePushTask(
        {
          ...prev,
          ...rawTask,
          lastTriggeredSlot: prev.lastTriggeredSlot,
          lastRunText: prev.lastRunText,
        },
        idx
      )
    } else if (idx < 0 && typeof rawTask === 'object' && rawTask !== null) {
      this.state.userPushTasks.push(normalizePushTask(rawTask, this.state.userPushTasks.length))
    }
    this.saveState()
    return await this.executeUserPushTask(taskId, '手动立即推送')
  }

  public setVideoPointConfig(patch: any = {}) {
    this.applyVideoPointConfigPatch(patch)
    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public clearLogs() {
    this.state.logs = []
    this.saveState()
    this.broadcastState()
    return this.getPayload()
  }

  public static registerIpcHandlers(getController: () => Tab1Controller): void {
    ipcMain.handle('tab1:get-state', () => getController().getPayload())
    ipcMain.handle('tab1:set-enabled', (_, enabled: boolean) => getController().setEnabled(enabled))
    ipcMain.handle('tab1:set-auto-refresh', (_, patch: any = {}) =>
      getController().setAutoRefreshConfig(patch)
    )
    ipcMain.handle('tab1:set-recharge-push', (_, patch: any = {}) =>
      getController().setRechargePushConfig(patch)
    )
    ipcMain.handle('tab1:set-new-user-push-config', (_, patch: any = {}) =>
      getController().setNewUserPushConfig(patch)
    )
    ipcMain.handle('tab1:run-new-user-push', (_, input: any = {}) =>
      getController().runNewUserPush(input)
    )
    ipcMain.handle('tab1:set-batch-user-push-config', (_, patch: any = {}) =>
      getController().setBatchUserPushConfig(patch)
    )
    ipcMain.handle('tab1:run-batch-user-push', (_, input: any = {}) =>
      getController().runBatchUserPush(input)
    )
    ipcMain.handle('tab1:save-user-push-tasks', (_, tasks: any[] = []) =>
      getController().saveUserPushTasks(tasks)
    )
    ipcMain.handle('tab1:upsert-user-push-task', (_, rawTask: any = {}) =>
      getController().upsertUserPushTask(rawTask)
    )
    ipcMain.handle('tab1:delete-user-push-task', (_, taskId: string) =>
      getController().deleteUserPushTask(taskId)
    )
    ipcMain.handle('tab1:run-user-push-task', (_, rawTask: any = {}) =>
      getController().runUserPushTask(rawTask)
    )
    ipcMain.handle('tab1:set-video-point-config', (_, patch: any = {}) =>
      getController().setVideoPointConfig(patch)
    )
    ipcMain.handle('tab1:run-video-point-batch', (_, configPatch: any = {}) =>
      getController().runVideoPointBatch(configPatch)
    )
    ipcMain.handle('tab1:stop-video-point-batch', () => getController().stopVideoPointBatch())
    ipcMain.handle('tab1:vip-import-excel', (_, input: any = {}) =>
      getController().importVipExcel(input)
    )
    ipcMain.handle('tab1:vip-refresh-diff', (_, currency?: number) =>
      getController().refreshVipDiff(currency, false)
    )
    ipcMain.handle('tab1:vip-run-update', (_, input: any = {}) =>
      getController().runVipUpdate(input)
    )
    ipcMain.handle('tab1:vip-stop-update', () => getController().stopVipBatch())
    ipcMain.handle('tab1:vip-clear', () => getController().clearVipBatch())
    ipcMain.handle('tab1:run-now', (_, mode: 'apply' | 'restore') => {
      const label = mode === 'restore' ? '手动恢复' : '手动修改'
      return getController().executeThursdayTask(mode, label)
    })
    ipcMain.handle('tab1:clear-logs', () => getController().clearLogs())
  }
}

