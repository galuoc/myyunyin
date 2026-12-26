import {
  BrowserWindow,
  WebContentsView,
  dialog,
  ipcMain,
  Menu,
  globalShortcut,
  session,
  type WebContents,
} from 'electron'
import path from 'node:path'
import { readConfig, writeConfig } from './configStore'
import { PARTITION_NAME, scheduleCookieSnapshot } from './cookieStore'
import {
  TAB1_CONFIG,
  TAB1_SITE_PROFILES,
  getTab1SiteProfile,
  normalizeTab1SiteId,
  ALLOWED_SITE_IDS,
  type Tab1SiteId,
} from '../tabs/tab1/config'
import { TAB2_CONFIG } from '../tabs/tab2/config'
import { TAB3_CONFIG } from '../tabs/tab3/config'
import { TAB4_CONFIG } from '../tabs/tab4/config'
import { TAB5_CONFIG } from '../tabs/tab5/config'
import { TAB6_CONFIG } from '../tabs/tab6/config'
import { TAB7_CONFIG } from '../tabs/tab7/config'
import { Tab1Controller } from '../tabs/tab1/controller'
import { Tab1AutoLoginManager } from '../tabs/tab1/autoLogin'
import { Tab2Controller } from '../tabs/tab2/controller'
import { Tab3Controller } from '../tabs/tab3/controller'
import { Tab4Controller } from '../tabs/tab4/controller'
import { Tab5Controller } from '../tabs/tab5/controller'
import { Tab5AiAnalyst } from '../tabs/tab5/aiAnalyst'
import { Tab5TelegramBot } from '../tabs/tab5/telegramBot'
import { Tab5ReportBot } from '../tabs/tab5/reportBot'
import { Tab5ShareServer } from '../tabs/tab5/shareServer'
import { attachmentFromBuffer } from '../tabs/tab5/aiAttachments'
import { xlsxReadSheets } from '../tabs/tab5/userExcelImporter'
import { localLlama } from '../tabs/tab5/aiProviders/localProvider'
import { AppLock } from './appLock'
import { Tab6Controller } from '../tabs/tab6/controller'
import { Tab7Controller } from '../tabs/tab7/controller'

declare const __HIDDEN_TABS__: string[] | undefined

export type TabId = 'tab1' | 'tab2' | 'tab3' | 'tab4' | 'tab5' | 'tab6' | 'tab7'
export const ALL_TABS: TabId[] = ['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6', 'tab7']
/** 内嵌远程网页的窗口 */
type RemoteTabId = 'tab1' | 'tab2' | 'tab4' | 'tab7'
const HIDDEN_TABS_SET = new Set<TabId>(
  (typeof __HIDDEN_TABS__ !== 'undefined' && Array.isArray(__HIDDEN_TABS__)
    ? __HIDDEN_TABS__
    : []
  ).filter((t): t is TabId => ALL_TABS.includes(t as TabId))
)
export const DEFAULT_TAB_ORDER: TabId[] = (() => {
  const visible = ALL_TABS.filter((id) => !HIDDEN_TABS_SET.has(id))
  return visible.length > 0 ? visible : ['tab1']
})()

function normalizeTabOrder(raw: any): TabId[] {
  const validSet = new Set<TabId>(DEFAULT_TAB_ORDER)
  const result: TabId[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (validSet.has(item as TabId) && !result.includes(item as TabId)) {
        result.push(item as TabId)
      }
    }
  }
  for (const id of DEFAULT_TAB_ORDER) {
    if (!result.includes(id)) {
      result.push(id)
    }
  }
  return result
}

export const TAB_STRIP_HEIGHT = 40
export const NAV_BAR_HEIGHT = 48
export const FIND_BAR_HEIGHT = 40
export const TOOLBAR_HEIGHT = TAB_STRIP_HEIGHT + NAV_BAR_HEIGHT
export const SIDEBAR_WIDTH = 360

export class ViewManager {
  private win: BrowserWindow
  private tabViews: Record<RemoteTabId, WebContentsView | null> = {
    tab1: null,
    tab2: null,
    tab4: null,
    tab7: null,
  }
  // 窗口 1 每个站点各一个页面：切站点只显示/隐藏，不重新加载（tabViews.tab1 指向当前站点那个）
  private tab1SiteViews: Partial<Record<Tab1SiteId, WebContentsView>> = {}
  private createTab1SiteView: ((siteId: Tab1SiteId) => WebContentsView) | null = null
  private findView: WebContentsView | null = null
  private lastSearchedQuery = ''

  public activeTabId: TabId = DEFAULT_TAB_ORDER[0]
  public activeSiteId: Tab1SiteId = '201'
  public tabOrder: TabId[] = [...DEFAULT_TAB_ORDER]
  public isToolbarVisible = false // 默认不显示地址栏那一块 (Shift+Cmd/Ctrl+J 切换显示/隐藏)
  public isSidebarVisible = false
  public isFindBarVisible = false // 页内搜索栏 (Cmd/Ctrl+F 开启，Esc 关闭)
  public isAudioMuted = false

  public tabZoomFactors: Record<TabId, number> = {
    tab1: 1,
    tab2: 1,
    tab3: 1,
    tab4: 1,
    tab5: 1,
    tab6: 1,
    tab7: 1,
  }

  public findState = {
    text: '',
    activeMatchOrdinal: 0,
    matches: 0,
  }

  private lastToolbarToggleTime = 0
  private lastSidebarToggleTime = 0
  private lastFindBarToggleTime = 0
  private lastTabCycleTime = 0
  private lastSiteSwitchTime = 0
  private schedulerTimer: NodeJS.Timeout | null = null

  public tabTitles: Record<TabId, string> = {
    tab1: TAB1_CONFIG.defaultTitle,
    tab2: TAB2_CONFIG.defaultTitle,
    tab3: TAB3_CONFIG.defaultTitle,
    tab4: TAB4_CONFIG.defaultTitle,
    tab5: TAB5_CONFIG.defaultTitle,
    tab6: TAB6_CONFIG.defaultTitle,
    tab7: TAB7_CONFIG.defaultTitle,
  }

  public tab1Controllers: Record<Tab1SiteId, Tab1Controller>
  public get tab1Controller(): Tab1Controller {
    return this.tab1Controllers[this.activeSiteId]
  }
  public tab2Controller: Tab2Controller
  public tab3Controller: Tab3Controller
  public tab4Controller: Tab4Controller
  public tab7Controller: Tab7Controller
  public tab5Controllers: Record<Tab1SiteId, Tab5Controller> | null = null
  /** 打包隐藏了 Tab5 时，窗口 6 调后台接口（配送、审核、导入档次、读表格）用的精简控制器：不同步、不跑定时任务，用到才建 */
  private tab6BackendControllers: Partial<Record<Tab1SiteId, Tab5Controller>> = {}
  private notifyRendererFn: (channel: string, payload: any) => void
  // AI 数据分析、Telegram 机器人：201 / 106 各一套，界面操作的是当前选中站点的那套
  private tab5AiAnalysts: Record<Tab1SiteId, Tab5AiAnalyst> = {
    '201': new Tab5AiAnalyst('201'),
    '106': new Tab5AiAnalyst('106'),
  }
  private tab5TelegramBots: Record<Tab1SiteId, Tab5TelegramBot> | null = null
  /** 群报表 AI 分析：全部项目共用一个机器人 */
  private tab5ReportBot: Tab5ReportBot | null = null
  private tab5ShareServer: Tab5ShareServer | null = null
  private offLocalState: (() => void) | null = null
  // 软件锁：超时无操作锁住，锁住时隐藏所有内嵌网页
  private appLock = new AppLock()
  private isLockDialogOpen = false
  private isAutoLoginDialogOpen = false
  private lastAutoLoginToggleTime = 0
  public autoLoginManager: Tab1AutoLoginManager
  private lastAutoLoginCheckTick = 0
  private tab6Controller = new Tab6Controller()

  private get tab5AiAnalyst(): Tab5AiAnalyst {
    return this.tab5AiAnalysts[this.activeSiteId]
  }

  private get tab5TelegramBot(): Tab5TelegramBot | null {
    return this.tab5TelegramBots ? this.tab5TelegramBots[this.activeSiteId] : null
  }

  public get tab5Controller(): Tab5Controller | null {
    return this.tab5Controllers ? this.tab5Controllers[this.activeSiteId] : null
  }

  constructor(win: BrowserWindow) {
    this.win = win

    const persisted = readConfig()
    this.activeSiteId = normalizeTab1SiteId(persisted.activeSiteId)
    if (typeof persisted.audioMuted === 'boolean') {
      this.isAudioMuted = persisted.audioMuted
    }
    if (Array.isArray(persisted.tabOrder)) {
      this.tabOrder = normalizeTabOrder(persisted.tabOrder)
    }
    // 启动时默认标签被软件锁设置隐藏了，就从第一个可见标签开始
    const visibleAtStart = this.getVisibleTabOrder()
    if (!visibleAtStart.includes(this.activeTabId) && visibleAtStart[0]) this.activeTabId = visibleAtStart[0]
    if (persisted.tabZoomFactors && typeof persisted.tabZoomFactors === 'object') {
      for (const k of ALL_TABS) {
        const v = Number(persisted.tabZoomFactors[k])
        if (Number.isFinite(v) && v >= 0.25 && v <= 3.0) {
          this.tabZoomFactors[k] = Number(v.toFixed(2))
        }
      }
    }

    const notifyRenderer = (channel: string, payload: any) => {
      if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed()) {
        this.win.webContents.send(channel, payload)
      }
    }
    this.notifyRendererFn = notifyRenderer

    this.autoLoginManager = new Tab1AutoLoginManager({
      ensureSiteView: (siteId) => this.ensureTab1SiteView(siteId),
      getSiteView: (siteId) => this.tab1SiteViews[siteId] ?? null,
      onStateChanged: () => {
        notifyRenderer('tab1:auto-login-state', this.autoLoginManager.getPublicState())
      },
      onLoginSuccess: (siteId) => {
        void this.tab1Controllers[siteId]?.onDidFinishLoad()
      },
    })

    // 在浏览器网络层直接监听各站点独立分区的 HTTP 401（即使接口返回空响应体或由页面/脚本发出也能第一时间触发自动重登）
    for (const siteId of ALLOWED_SITE_IDS) {
      const profile = TAB1_SITE_PROFILES[siteId]
      const ses = session.fromPartition(profile.partition)
      ses.webRequest.onCompleted({ urls: [`${profile.apiBase}/*`] }, (details) => {
        if (details.statusCode === 401 && this.autoLoginManager.isSiteReady(siteId)) {
          void this.autoLoginManager.triggerAutoLogin(siteId, {
            reason: '浏览器网络层检测到 HTTP 401',
            forceReload: true,
            ignoreBackoff: false,
          })
        }
      })
    }

    const getTab1SiteStatuses = () => ({
      '201': this.tab1Controllers['201'].getRunningSummary(),
      '106': this.tab1Controllers['106'].getRunningSummary(),
    })
    const handleTab1StateChanged = () => {
      // 始终推送当前激活站点的状态（内含 201 / 106 两个站点的脚本运行状态摘要）
      notifyRenderer('tab1:state-updated', this.tab1Controller.getPayload())
    }
    this.tab1Controllers = {
      '201': new Tab1Controller(
        () => this.tab1SiteViews['201'] ?? null,
        notifyRenderer,
        '201',
        { onStateChanged: handleTab1StateChanged, siteStatusesGetter: getTab1SiteStatuses }
      ),
      '106': new Tab1Controller(
        () => this.tab1SiteViews['106'] ?? null,
        notifyRenderer,
        '106',
        { onStateChanged: handleTab1StateChanged, siteStatusesGetter: getTab1SiteStatuses }
      ),
    }
    Tab1Controller.registerIpcHandlers(() => this.tab1Controller)
    this.tab2Controller = new Tab2Controller(() => this.tabViews.tab2, notifyRenderer)
    this.tab3Controller = new Tab3Controller(
      notifyRenderer,
      () => this.tab2Controller.resolveActiveToken(),
      () => this.tab1SiteViews[this.activeSiteId] ?? null,
      () => getTab1SiteProfile(this.activeSiteId)
    )
    this.tab4Controller = new Tab4Controller(() => this.tabViews.tab4, notifyRenderer)
    this.tab7Controller = new Tab7Controller(() => this.tabViews.tab7, notifyRenderer)

    if (!HIDDEN_TABS_SET.has('tab5')) {
      const handleTab5StateChanged = () => {
        if (this.tab5Controller) {
          notifyRenderer('tab5:state-updated', this.tab5Controller.getPayload())
        }
      }
      // 201 / 106 同域名不同账号、各自独立分区：每个站点的 Tab5 只取本站的 Tab1 页面，绝不回退到另一个站点的页面
      this.tab5Controllers = {
        '201': new Tab5Controller(
          notifyRenderer,
          () => this.tab1SiteViews['201'] ?? null,
          () => this.tab2Controller.resolveActiveToken(),
          {
            siteProfile: TAB1_SITE_PROFILES['201'],
            onStateChanged: handleTab5StateChanged,
            otherSiteSummaryGetter: () => this.tab5Controllers?.['106']?.getSiteSummary(),
            autoLoginTrigger: (reason) =>
              this.autoLoginManager.triggerAutoLogin('201', {
                reason,
                forceReload: true,
                ignoreBackoff: false,
              }),
          }
        ),
        '106': new Tab5Controller(
          notifyRenderer,
          () => this.tab1SiteViews['106'] ?? null,
          () => this.tab2Controller.resolveActiveToken(),
          {
            siteProfile: TAB1_SITE_PROFILES['106'],
            onStateChanged: handleTab5StateChanged,
            otherSiteSummaryGetter: () => this.tab5Controllers?.['201']?.getSiteSummary(),
            autoLoginTrigger: (reason) =>
              this.autoLoginManager.triggerAutoLogin('106', {
                reason,
                forceReload: true,
                ignoreBackoff: false,
              }),
          }
        ),
      }
      // 每个站点的机器人只查自己站点的数据库；界面只显示当前选中站点的机器人状态
      const createBot = (siteId: Tab1SiteId) =>
        new Tab5TelegramBot(
          siteId,
          this.tab5AiAnalysts[siteId],
          () => this.tab5Controllers?.[siteId]?.getAiContext() ?? null,
          (state) => {
            if (siteId === this.activeSiteId) notifyRenderer('tab5:tg-state', state)
          }
        )
      this.tab5TelegramBots = { '201': createBot('201'), '106': createBot('106') }
      // 群报表机器人：群里 @它 提问时 201 / 106 两个库都能查
      this.tab5ReportBot = new Tab5ReportBot(
        (siteId) => this.tab5AiAnalysts[siteId],
        (state) => notifyRenderer('tab5:rb-state', state),
        (siteId) => this.tab5Controllers?.[siteId]?.getAiContext() ?? null,
        // 每日 AI 日报前：重拉该站点前一天起的日运营报表，并等会员当日投注拉完
        async (siteId, date) => {
          const ctl = this.tab5Controllers?.[siteId]
          if (!ctl) return
          const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
          const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
          for (let i = 0; ; i++) {
            const r = await ctl.syncDailyOpReports({ startDate: shift(date, -1), endDate: today, triggerLabel: 'AI日报' })
            if (r.ok) break
            // 定时同步正好在跑：等一会再试
            if (!/正在同步/.test(r.error || '') || i >= 8) throw new Error(r.error || '同步日运营报表失败')
            await new Promise((res) => setTimeout(res, 15_000))
          }
          await ctl.syncUserDailyBets(date, date, 'AI日报')
          await ctl.syncGameStatsDay(date).catch(() => {})
          if (date !== today) await ctl.syncGameStatsDay(today).catch(() => {})
        }
      )
      this.offLocalState = localLlama.onState((state) => notifyRenderer('tab5:local-state', state))
      // 数据共享服务：别的电脑的 Tab6 通过它只读查询本机两个站点的库
      this.tab5ShareServer = new Tab5ShareServer(
        {
          getControllers: () => this.tab5Controllers,
          getTab3Reports: (siteId) => this.tab3Controller.getReportHistories(siteId),
          getAiAnalyst: (siteId) => this.tab5AiAnalysts[siteId],
        },
        (state) => notifyRenderer('tab5:share-state', state),
        (e) => notifyRenderer('tab5:share-log', e)
      )
    }

    this.appLock.onChange((state) => {
      if (state.isLocked && this.isFindBarVisible) this.closeFindBar()
      if (state.isLocked && this.isAutoLoginDialogOpen) this.isAutoLoginDialogOpen = false
      // 隐藏标签的设置可能变了：当前标签被隐藏就切走，并刷新顶部标签栏
      this.ensureActiveTabVisible()
      this.syncNavState()
      this.updateBounds()
      if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed()) {
        this.win.webContents.send('app-lock:state', state)
        // 锁住时把焦点拉回主界面的密码框；解锁后回到当前网页
        if (state.isLocked) this.win.webContents.focus()
        else this.getActiveSearchWebContents()?.focus()
      }
    })

    this.initTabViews()
    this.registerIpcHandlers()
    this.bindShortcuts(this.win.webContents)
    this.attachFindInPageListener(this.win.webContents, 'tab3')
    this.setupWindowCycleShortcuts()

    this.win.on('resize', () => this.updateBounds())
    this.win.on('enter-full-screen', () => this.updateBounds())
    this.win.on('leave-full-screen', () => this.updateBounds())
    this.win.on('focus', () => this.registerGlobalTabShortcuts())
    this.win.on('blur', () => this.unregisterGlobalTabShortcuts())
    this.win.on('show', () => this.registerGlobalTabShortcuts())
    this.win.on('closed', () => this.destroy())

    this.registerGlobalTabShortcuts()

    this.startScheduler()
  }

  private initTabViews(): void {
    const createRemoteTabView = (
      tabId: RemoteTabId,
      initialUrl: string,
      onLoaded?: () => void,
      partitionName: string = PARTITION_NAME
    ): WebContentsView => {
      const ses = session.fromPartition(partitionName)
      const view = new WebContentsView({
        webPreferences: {
          partition: partitionName,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      })

      this.win.contentView.addChildView(view)
      const wc = view.webContents
      // 窗口 1 有两个站点页面，后台那个的事件不能影响当前显示的
      const isCurrent = () => this.tabViews[tabId] === view
      this.applyAudioMuteToWebContents(wc)
      this.applyZoomToWebContents(wc, tabId)

      // 移除 User-Agent 中的 Electron 标识以提升站点兼容性
      const cleanUA = wc.getUserAgent().replace(/\sElectron\/[\d.]+/, '')
      wc.setUserAgent(cleanUA)

      wc.on('media-started-playing', () => {
        this.applyAudioMuteToWebContents(wc)
      })

      wc.on('did-finish-load', async () => {
        this.applyAudioMuteToWebContents(wc)
        this.applyZoomToWebContents(wc, tabId)
        if (this.activeTabId === tabId && isCurrent()) {
          this.syncNavState()
        }
        scheduleCookieSnapshot(ses)
        ses.flushStorageData()

        const currentUrl = wc.getURL() || ''
        if (currentUrl.includes('cloudflareaccess.com')) {
          this.handleCloudflareEmailAutofill(wc)
        }

        if (onLoaded && (tabId === 'tab1' || isCurrent())) onLoaded()
      })

      wc.on('did-start-loading', () => {
        this.applyAudioMuteToWebContents(wc)
        if (this.activeTabId === tabId && isCurrent()) this.syncNavState()
      })
      wc.on('did-stop-loading', () => {
        if (this.activeTabId === tabId && isCurrent()) this.syncNavState()
      })
      wc.on('did-navigate', () => {
        this.applyAudioMuteToWebContents(wc)
        this.applyZoomToWebContents(wc, tabId)
        if (this.activeTabId === tabId && isCurrent()) this.syncNavState()
        scheduleCookieSnapshot(ses)
        ses.flushStorageData()
      })
      wc.on('did-navigate-in-page', () => {
        this.applyAudioMuteToWebContents(wc)
        if (this.activeTabId === tabId && isCurrent()) this.syncNavState()
      })

      wc.on('page-title-updated', (_, title) => {
        if (!isCurrent()) return
        if (title && title.trim()) {
          this.tabTitles[tabId] = title.trim()
        }
        if (this.activeTabId === tabId && !this.win.isDestroyed()) {
          this.win.setTitle(this.tabTitles[tabId])
        }
        this.syncNavState()
      })

      // 拦截新窗口打开请求，在当前固定窗口内跳转
      wc.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) {
          wc.loadURL(url).catch(() => {})
        }
        return { action: 'deny' }
      })

      this.bindShortcuts(wc)
      this.setupContextMenu(wc)
      this.attachFindInPageListener(wc, tabId)

      wc.loadURL(initialUrl).catch((err) => {
        if (err && err.errno !== -3 && err.code !== 'ERR_ABORTED') {
          console.error(`[ViewManager] Failed to load ${tabId} URL:`, initialUrl, err.message)
        }
      })

      return view
    }

    if (!HIDDEN_TABS_SET.has('tab1')) {
      this.createTab1SiteView = (siteId) => {
        const profile = getTab1SiteProfile(siteId)
        const view = createRemoteTabView(
          'tab1',
          profile.url,
          () => {
            this.tab1Controllers[siteId].onDidFinishLoad()
            // 页面加载完成后检测是否处于登录界面，已配置自动登录则自动填写账号/密码/谷歌验证码登录
            setTimeout(() => {
              void this.autoLoginManager.checkPageAndAutoLogin(siteId, '检测到登录界面')
            }, 900)
          },
          profile.partition
        )
        this.tab1SiteViews[siteId] = view
        return view
      }
      this.tabViews.tab1 = this.createTab1SiteView(this.activeSiteId)
      // 若非当前站点已开启后台脚本或自动登录，启动时在后台预建它的独立分区页面（静默隐藏，不切页面）
      for (const siteId of ALLOWED_SITE_IDS) {
        if (
          siteId !== this.activeSiteId &&
          (this.tab1Controllers[siteId].hasEnabledBackgroundScripts() ||
            this.autoLoginManager.isSiteReady(siteId))
        ) {
          const bgView = this.createTab1SiteView(siteId)
          bgView.setVisible(false)
          bgView.setBounds({ x: 0, y: 0, width: 0, height: 0 })
        }
      }
    }

    if (!HIDDEN_TABS_SET.has('tab2')) {
      this.tabViews.tab2 = createRemoteTabView('tab2', TAB2_CONFIG.url, () => {
        this.tab2Controller.onDidFinishLoad()
      })
    }

    if (!HIDDEN_TABS_SET.has('tab4')) {
      this.tabViews.tab4 = createRemoteTabView('tab4', TAB4_CONFIG.url, () => {
        this.tab4Controller.onDidFinishLoad()
      })
    }

    if (!HIDDEN_TABS_SET.has('tab7')) {
      this.tabViews.tab7 = createRemoteTabView('tab7', TAB7_CONFIG.url, () => {
        this.tab7Controller.onDidFinishLoad()
      })
    }

    this.initFindView()
    this.updateBounds()
  }

  private initFindView(): void {
    const preloadPath = path.join(process.env.APP_ROOT || '', 'dist-electron/preload/index.mjs')
    const view = new WebContentsView({
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    try {
      ;(view as any).setBorderRadius?.(8)
    } catch {}

    this.win.contentView.addChildView(view)
    view.setVisible(false)
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 })

    const wc = view.webContents
    this.bindShortcuts(wc)

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body {
    width: 100vw;
    height: 100vh;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #ffffff;
  }
  .find-card {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    background: #ffffff;
    border: 1.5px solid #94a3b8;
    border-radius: 8px;
  }
  .find-icon {
    font-size: 13px;
    color: #64748b;
    flex-shrink: 0;
  }
  #find-input {
    flex: 1;
    min-width: 90px;
    height: 100%;
    border: none;
    background: transparent;
    font-size: 13px;
    color: #0f172a;
    outline: none;
    user-select: text;
  }
  #find-count {
    font-size: 12px;
    font-weight: 600;
    color: #475569;
    white-space: nowrap;
    flex-shrink: 0;
    padding: 0 4px;
  }
  #find-count.no-match {
    color: #dc2626;
  }
  .divider {
    width: 1px;
    height: 18px;
    background: #cbd5e1;
    flex-shrink: 0;
  }
  .icon-btn {
    width: 26px;
    height: 26px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: #334155;
    font-size: 11px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .icon-btn:hover:not(:disabled) {
    background: #f1f5f9;
    color: #0f172a;
  }
  .icon-btn.close:hover {
    background: #fee2e2;
    color: #dc2626;
  }
  .icon-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
</style>
</head>
<body>
  <div class="find-card">
    <span class="find-icon">🔍</span>
    <input id="find-input" type="text" placeholder="搜索页面内容..." spellcheck="false" />
    <span id="find-count"></span>
    <div class="divider"></div>
    <button id="prev-btn" class="icon-btn" title="上一个 (Shift+Enter)" disabled>▲</button>
    <button id="next-btn" class="icon-btn" title="下一个 (Enter)" disabled>▼</button>
    <button id="close-btn" class="icon-btn close" title="关闭 (Cmd/Ctrl+F 或 Esc)">✕</button>
  </div>
  <script>
    const input = document.getElementById('find-input');
    const countEl = document.getElementById('find-count');
    const prevBtn = document.getElementById('prev-btn');
    const nextBtn = document.getElementById('next-btn');
    const closeBtn = document.getElementById('close-btn');

    function updateUI(findState) {
      const q = (input.value || '').trim();
      if (!q) {
        countEl.textContent = '';
        countEl.classList.remove('no-match');
        prevBtn.disabled = true;
        nextBtn.disabled = true;
        return;
      }
      const matches = (findState && typeof findState.matches === 'number') ? findState.matches : 0;
      const ordinal = (findState && typeof findState.activeMatchOrdinal === 'number') ? findState.activeMatchOrdinal : 0;
      countEl.textContent = (matches > 0 ? ordinal : 0) + ' / ' + matches;
      if (matches === 0) {
        countEl.classList.add('no-match');
        prevBtn.disabled = true;
        nextBtn.disabled = true;
      } else {
        countEl.classList.remove('no-match');
        prevBtn.disabled = false;
        nextBtn.disabled = false;
      }
    }

    input.addEventListener('input', () => {
      if (window.browserAPI && window.browserAPI.findInPage) {
        window.browserAPI.findInPage(input.value, { forward: true, findNext: false });
      }
      if (!input.value.trim()) updateUI({ matches: 0, activeMatchOrdinal: 0 });
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (input.value.trim() && window.browserAPI && window.browserAPI.findInPage) {
          window.browserAPI.findInPage(input.value, { forward: !e.shiftKey, findNext: true });
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (window.browserAPI && window.browserAPI.closeFindBar) {
          window.browserAPI.closeFindBar();
        }
      }
    });

    prevBtn.addEventListener('click', () => {
      if (input.value.trim() && window.browserAPI && window.browserAPI.findInPage) {
        window.browserAPI.findInPage(input.value, { forward: false, findNext: true });
      }
      input.focus();
    });

    nextBtn.addEventListener('click', () => {
      if (input.value.trim() && window.browserAPI && window.browserAPI.findInPage) {
        window.browserAPI.findInPage(input.value, { forward: true, findNext: true });
      }
      input.focus();
    });

    closeBtn.addEventListener('click', () => {
      if (window.browserAPI && window.browserAPI.closeFindBar) {
        window.browserAPI.closeFindBar();
      }
    });

    if (window.browserAPI) {
      if (window.browserAPI.onFindBarFocus) {
        window.browserAPI.onFindBarFocus(() => {
          input.focus();
          if (input.value) input.select();
        });
      }
      if (window.browserAPI.onNavStateUpdated) {
        window.browserAPI.onNavStateUpdated((state) => {
          if (state && state.findState) {
            updateUI(state.findState);
          }
        });
      }
    }
  </script>
</body>
</html>`

    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {})
    wc.on('did-finish-load', () => {
      if (this.isFindBarVisible) {
        wc.focus()
        wc.send('find-bar-focus')
        this.syncNavState()
      }
    })

    this.findView = view
  }

  private handleCloudflareEmailAutofill(wc: WebContents): void {
    const savedEmail = readConfig().cfEmail || ''
    wc.executeJavaScript(
      `(function() {
        const saved = ${JSON.stringify(savedEmail)};
        const emailInput = document.querySelector('input[type="email"], input[name="email"]');
        if (emailInput) {
          if (saved && !emailInput.value) {
            emailInput.value = saved;
            emailInput.dispatchEvent(new Event('input', { bubbles: true }));
            emailInput.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const cacheEmail = () => {
            const val = (emailInput.value || '').trim();
            if (val && val.includes('@')) {
              localStorage.setItem('__cf_saved_email__', val);
            }
          };
          emailInput.addEventListener('input', cacheEmail);
          emailInput.addEventListener('change', cacheEmail);
        }
        return localStorage.getItem('__cf_saved_email__') || '';
      })()`,
      true
    )
      .then((emailFromPage) => {
        if (emailFromPage && emailFromPage.includes('@')) {
          writeConfig({ cfEmail: emailFromPage })
        }
      })
      .catch(() => {})
  }

  private applyAudioMuteToWebContents(wc?: WebContents | null): void {
    if (!wc || wc.isDestroyed()) return
    const muted = Boolean(this.isAudioMuted)
    try {
      wc.setAudioMuted(muted)
    } catch {}

    const url = wc.getURL() || ''
    if (!/^https?:\/\//i.test(url)) return

    // 同时在页面 DOM 层拦截 <audio>/<video> 与 WebAudio，确保后台提示音被彻底静音/恢复
    wc.executeJavaScript(
      `(function(muted) {
        window.__ELECTRON_AUDIO_MUTED__ = muted;
        const applyMediaMute = (el) => {
          if (!el) return;
          try {
            el.muted = muted;
            if (muted) {
              el.dataset.__prevVol = el.volume > 0 ? String(el.volume) : (el.dataset.__prevVol || '1');
              el.volume = 0;
              if (!el.paused) el.pause();
            } else if (el.volume === 0) {
              el.volume = Number(el.dataset.__prevVol || 1) || 1;
            }
          } catch (_) {}
        };
        document.querySelectorAll('audio, video').forEach(applyMediaMute);

        if (!window.__ELECTRON_AUDIO_HOOKED__) {
          window.__ELECTRON_AUDIO_HOOKED__ = true;
          const origPlay = HTMLMediaElement.prototype.play;
          HTMLMediaElement.prototype.play = function(...args) {
            if (window.__ELECTRON_AUDIO_MUTED__) {
              this.muted = true;
              this.volume = 0;
              return Promise.resolve();
            }
            return origPlay.apply(this, args);
          };
        }
      })(${JSON.stringify(muted)})`,
      true
    ).catch(() => {})
  }

  private applyAudioMuteToAll(): void {
    this.applyAudioMuteToWebContents(this.win.webContents)
    for (const v of Object.values(this.tab1SiteViews)) this.applyAudioMuteToWebContents(v?.webContents)
    this.applyAudioMuteToWebContents(this.tabViews.tab2?.webContents)
    this.applyAudioMuteToWebContents(this.tabViews.tab4?.webContents)
    this.applyAudioMuteToWebContents(this.tabViews.tab7?.webContents)
  }

  private applyZoomToWebContents(
    wc: WebContents | null | undefined,
    tabId: RemoteTabId
  ): void {
    if (!wc || wc.isDestroyed()) return
    try {
      wc.setZoomFactor(this.tabZoomFactors[tabId] || 1)
    } catch {}
  }

  public adjustZoom(action: 'in' | 'out' | 'reset'): void {
    const steps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0]
    const current = this.tabZoomFactors[this.activeTabId] || 1.0
    let next = 1.0
    if (action === 'reset') {
      next = 1.0
    } else if (action === 'in') {
      const found = steps.find((s) => s > current + 0.01)
      next = found !== undefined ? found : steps[steps.length - 1]
    } else if (action === 'out') {
      const reversed = [...steps].reverse()
      const found = reversed.find((s) => s < current - 0.01)
      next = found !== undefined ? found : steps[0]
    }

    this.tabZoomFactors[this.activeTabId] = Number(next.toFixed(2))
    writeConfig({ tabZoomFactors: this.tabZoomFactors })

    if (
      this.activeTabId === 'tab1' ||
      this.activeTabId === 'tab2' ||
      this.activeTabId === 'tab4' ||
      this.activeTabId === 'tab7'
    ) {
      this.applyZoomToWebContents(this.getActiveRemoteWebContents(), this.activeTabId)
    }
    this.syncNavState()
  }

  private attachFindInPageListener(wc: WebContents, tabId: TabId): void {
    wc.on('found-in-page', (_, result) => {
      if (this.activeTabId !== tabId) return
      this.findState = {
        text: this.findState.text,
        activeMatchOrdinal:
          typeof result.activeMatchOrdinal === 'number'
            ? result.activeMatchOrdinal
            : this.findState.activeMatchOrdinal,
        matches:
          typeof result.matches === 'number' ? result.matches : this.findState.matches,
      }
      this.syncNavState()
    })
  }

  private getActiveSearchWebContents(): WebContents | null {
    if (this.activeTabId === 'tab1') return this.tabViews.tab1?.webContents || null
    if (this.activeTabId === 'tab2') return this.tabViews.tab2?.webContents || null
    if (this.activeTabId === 'tab4') return this.tabViews.tab4?.webContents || null
    if (this.activeTabId === 'tab7') return this.tabViews.tab7?.webContents || null
    if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed()) {
      return this.win.webContents
    }
    return null
  }

  public toggleFindBar(): void {
    const now = Date.now()
    if (now - this.lastFindBarToggleTime < 150) return
    this.lastFindBarToggleTime = now

    if (this.isFindBarVisible) {
      this.closeFindBar()
    } else {
      this.openFindBar()
    }
  }

  public openFindBar(): void {
    this.isFindBarVisible = true
    this.updateBounds()
    const findWc = this.findView?.webContents
    if (findWc && !findWc.isDestroyed()) {
      findWc.focus()
      findWc.send('find-bar-focus')
    }
    if (this.findState.text.trim()) {
      this.lastSearchedQuery = ''
      this.findInPage(this.findState.text, { forward: true, findNext: false })
    }
  }

  public closeFindBar(): void {
    if (!this.isFindBarVisible) return
    this.isFindBarVisible = false
    this.lastSearchedQuery = ''
    this.findState = {
      text: this.findState.text,
      activeMatchOrdinal: 0,
      matches: 0,
    }
    const allWcs = [
      this.win.webContents,
      ...Object.values(this.tab1SiteViews).map((v) => v?.webContents),
      this.tabViews.tab2?.webContents,
      this.tabViews.tab4?.webContents,
      this.tabViews.tab7?.webContents,
    ]
    for (const wc of allWcs) {
      if (wc && !wc.isDestroyed()) {
        try {
          wc.stopFindInPage('clearSelection')
        } catch {}
      }
    }
    this.updateBounds()
    const activeWc = this.getActiveSearchWebContents()
    if (activeWc && !activeWc.isDestroyed()) {
      activeWc.focus()
    }
  }

  public findInPage(text: string, options?: { forward?: boolean; findNext?: boolean }): void {
    const query = text ?? ''
    this.findState.text = query
    const wc = this.getActiveSearchWebContents()
    if (!wc || wc.isDestroyed()) {
      this.syncNavState()
      return
    }

    if (!query.trim()) {
      this.lastSearchedQuery = ''
      try {
        wc.stopFindInPage('clearSelection')
      } catch {}
      this.findState.activeMatchOrdinal = 0
      this.findState.matches = 0
      this.syncNavState()
      return
    }

    const isSameQuery = query === this.lastSearchedQuery
    this.lastSearchedQuery = query

    try {
      wc.findInPage(query, {
        forward: options?.forward ?? true,
        findNext: isSameQuery ? Boolean(options?.findNext) : false,
      })
    } catch {}
  }

  public updateBounds(): void {
    if (this.win.isDestroyed()) return
    const { width, height } = this.win.getContentBounds()

    // 顶部标签切换栏 (TAB_STRIP_HEIGHT=40) 常驻显示；后退前进与地址栏那一行 (NAV_BAR_HEIGHT=48) 默认隐藏
    // 搜索框通过独立 findView 悬浮在页面右上角，绝不增加 topOffset、不挤压任何窗口布局
    const topOffset = this.isToolbarVisible ? TOOLBAR_HEIGHT : TAB_STRIP_HEIGHT
    const rightSidebarWidth = this.isSidebarVisible
      ? Math.min(SIDEBAR_WIDTH, Math.max(280, width - 200))
      : 0
    const pageWidth = Math.max(0, width - rightSidebarWidth)
    const pageHeight = Math.max(0, height - topOffset)

    const tabIds: RemoteTabId[] = ['tab1', 'tab2', 'tab4', 'tab7']
    // 锁屏或顶层弹窗打开时，内嵌网页全部隐藏（它们会盖在主界面之上）
    const isLocked = this.appLock.isLocked() || this.isLockDialogOpen || this.isAutoLoginDialogOpen
    for (const id of tabIds) {
      const view = this.tabViews[id]
      if (!view) continue
      if (this.activeTabId === id && !isLocked) {
        view.setVisible(true)
        view.setBounds({
          x: 0,
          y: topOffset,
          width: pageWidth,
          height: pageHeight,
        })
      } else {
        view.setVisible(false)
        view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      }
    }

    if (this.findView) {
      if (this.isFindBarVisible && !isLocked) {
        const findWidth = Math.min(360, Math.max(240, pageWidth - 32))
        const findHeight = 38
        const findX = Math.max(12, pageWidth - findWidth - 20)
        const findY = topOffset + 8
        this.findView.setVisible(true)
        this.findView.setBounds({
          x: findX,
          y: findY,
          width: findWidth,
          height: findHeight,
        })
      } else {
        this.findView.setVisible(false)
        this.findView.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      }
    }

    this.syncNavState()
  }

  public switchTab(tabId: TabId): void {
    if (!DEFAULT_TAB_ORDER.includes(tabId) || this.getUserHiddenTabs().has(tabId)) return
    const prevWc = this.getActiveSearchWebContents()
    if (prevWc && !prevWc.isDestroyed()) {
      try {
        prevWc.stopFindInPage('clearSelection')
      } catch {}
    }
    this.activeTabId = tabId
    this.lastSearchedQuery = ''
    this.updateBounds()
    const nextWc = this.getActiveSearchWebContents()
    if (nextWc && !nextWc.isDestroyed()) {
      nextWc.focus()
    }
    if (this.isFindBarVisible && this.findState.text.trim()) {
      this.findInPage(this.findState.text, { forward: true, findNext: false })
    }
    if (!this.win.isDestroyed()) {
      this.win.setTitle(this.tabTitles[tabId] || '--')
    }
  }

  /** 软件锁设置里勾掉的标签（至少保留一个可见） */
  private getUserHiddenTabs(): Set<TabId> {
    const hidden = new Set(
      this.appLock.getState().hiddenTabs.filter((t): t is TabId => DEFAULT_TAB_ORDER.includes(t as TabId))
    )
    return hidden.size >= DEFAULT_TAB_ORDER.length ? new Set() : hidden
  }

  /** 顶部实际显示的标签顺序 */
  private getVisibleTabOrder(): TabId[] {
    const hidden = this.getUserHiddenTabs()
    const base = this.tabOrder.length === DEFAULT_TAB_ORDER.length ? this.tabOrder : DEFAULT_TAB_ORDER
    return base.filter((id) => !hidden.has(id))
  }

  /** 当前标签被隐藏时切到第一个可见标签 */
  private ensureActiveTabVisible(): void {
    const visible = this.getVisibleTabOrder()
    if (!visible.includes(this.activeTabId) && visible[0]) this.switchTab(visible[0])
  }

  public cycleTab(reverse = false): void {
    const now = Date.now()
    if (now - this.lastTabCycleTime < 150) return
    this.lastTabCycleTime = now

    const tabOrder = this.getVisibleTabOrder()
    if (tabOrder.length === 0) return
    const curIdx = tabOrder.indexOf(this.activeTabId)
    const nextIdx = reverse
      ? (curIdx - 1 + tabOrder.length) % tabOrder.length
      : (curIdx + 1) % tabOrder.length
    this.switchTab(tabOrder[nextIdx])
  }

  public setTabOrder(nextOrder: TabId[]): void {
    this.tabOrder = normalizeTabOrder(nextOrder)
    writeConfig({ tabOrder: this.tabOrder })
    this.syncNavState()
  }

  private setupWindowCycleShortcuts(): void {
    // macOS 默认在系统层将 Command+` 作为同应用多窗口切换快捷键并拦截事件，不会传递到 WebContents 的 before-input-event。
    // 通过应用菜单 Accelerator + 窗口聚焦期间的 globalShortcut 双重接管，确保在 macOS 下按 Command+` 100% 触发标签切换。
    if (process.platform === 'darwin') {
      const menu = Menu.buildFromTemplate([
        {
          label: '应用',
          submenu: [
            {
              label: '切换下一个标签页',
              accelerator: 'CommandOrControl+`',
              click: () => this.cycleTab(false),
            },
            {
              label: '切换上一个标签页',
              accelerator: 'CommandOrControl+Shift+`',
              click: () => this.cycleTab(true),
            },
            { type: 'separator' },
            { role: 'quit', label: '退出' },
          ],
        },
        {
          label: '编辑',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' },
          ],
        },
      ])
      Menu.setApplicationMenu(menu)
    }
  }

  private registerGlobalTabShortcuts(): void {
    try {
      globalShortcut.register('CommandOrControl+`', () => {
        if (!this.win.isDestroyed()) {
          this.cycleTab(false)
        }
      })
    } catch {}
    try {
      globalShortcut.register('CommandOrControl+Shift+`', () => {
        if (!this.win.isDestroyed()) {
          this.cycleTab(true)
        }
      })
    } catch {}
    // 隐秘自动登录弹窗快捷键：Shift + Alt + A（避开 macOS 中文输入法自带的 Shift+Option+L「查找输入码」）
    try {
      globalShortcut.register('Shift+Alt+A', () => {
        this.toggleAutoLoginSettingsDialog()
      })
    } catch {}
  }

  private unregisterGlobalTabShortcuts(): void {
    try {
      globalShortcut.unregister('CommandOrControl+`')
      globalShortcut.unregister('CommandOrControl+Shift+`')
      globalShortcut.unregister('Shift+Alt+A')
    } catch {}
  }

  public toggleAutoLoginSettingsDialog(): void {
    if (this.win.isDestroyed() || this.appLock.isLocked()) return
    const now = Date.now()
    if (now - this.lastAutoLoginToggleTime < 250) return
    this.lastAutoLoginToggleTime = now
    if (!this.win.webContents.isDestroyed()) {
      this.win.webContents.send('tab1:open-auto-login-settings')
      this.win.webContents.focus()
    }
  }

  public toggleToolbar(): void {
    const now = Date.now()
    if (now - this.lastToolbarToggleTime < 150) return
    this.lastToolbarToggleTime = now

    this.isToolbarVisible = !this.isToolbarVisible
    this.updateBounds()
  }

  public toggleSidebar(forceState?: boolean): void {
    const now = Date.now()
    if (now - this.lastSidebarToggleTime < 150) return
    this.lastSidebarToggleTime = now

    this.isSidebarVisible =
      typeof forceState === 'boolean' ? forceState : !this.isSidebarVisible
    this.updateBounds()
    if (this.isSidebarVisible) {
      this.tab1Controller.broadcastState()
      this.tab2Controller.broadcastState()
      this.tab3Controller.broadcastState()
      this.tab4Controller.broadcastState()
      this.tab7Controller.broadcastState()
      this.tab5Controller?.broadcastState()
    }
  }

  private getActiveRemoteWebContents(): WebContents | null {
    if (this.activeTabId === 'tab1') return this.tabViews.tab1?.webContents || null
    if (this.activeTabId === 'tab2') return this.tabViews.tab2?.webContents || null
    if (this.activeTabId === 'tab4') return this.tabViews.tab4?.webContents || null
    if (this.activeTabId === 'tab7') return this.tabViews.tab7?.webContents || null
    return null
  }

  public getNavStatePayload() {
    const wc = this.getActiveRemoteWebContents()
    let fixedOrLiveUrl = TAB3_CONFIG.url
    if (this.activeTabId === 'tab1') {
      fixedOrLiveUrl = wc?.getURL() || getTab1SiteProfile(this.activeSiteId).url
    } else if (this.activeTabId === 'tab2') {
      fixedOrLiveUrl = wc?.getURL() || TAB2_CONFIG.url
    } else if (this.activeTabId === 'tab4') {
      fixedOrLiveUrl = wc?.getURL() || TAB4_CONFIG.url
    } else if (this.activeTabId === 'tab5') {
      fixedOrLiveUrl = TAB5_CONFIG.url
    } else if (this.activeTabId === 'tab6') {
      fixedOrLiveUrl = TAB6_CONFIG.url
    } else if (this.activeTabId === 'tab7') {
      fixedOrLiveUrl = wc?.getURL() || TAB7_CONFIG.url
    }

    return {
      activeTabId: this.activeTabId,
      activeSiteId: this.activeSiteId,
      hiddenTabs: [...HIDDEN_TABS_SET, ...this.getUserHiddenTabs()],
      tabOrder: this.tabOrder,
      tabTitles: this.tabTitles,
      url: fixedOrLiveUrl,
      canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
      canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
      isLoading: wc ? wc.isLoading() : false,
      title: this.tabTitles[this.activeTabId],
      isAudioMuted: this.isAudioMuted,
      isToolbarVisible: this.isToolbarVisible,
      isSidebarVisible: this.isSidebarVisible,
      zoomFactor: this.tabZoomFactors[this.activeTabId] || 1,
      isFindBarVisible: this.isFindBarVisible,
      findState: this.findState,
    }
  }

  public syncNavState(): void {
    if (this.win.isDestroyed()) return
    const payload = this.getNavStatePayload()
    if (!this.win.webContents.isDestroyed()) {
      this.win.webContents.send('nav-state-updated', payload)
    }
    if (this.findView && !this.findView.webContents.isDestroyed()) {
      this.findView.webContents.send('nav-state-updated', payload)
    }
  }

  private bindShortcuts(wc: WebContents): void {
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const isCmdOrCtrl = process.platform === 'darwin' ? input.meta : input.control
      const key = (input.key || '').toLowerCase()
      const code = input.code || ''

      // 锁屏期间屏蔽所有快捷键（切标签、切站点等），只让按键进入密码框
      if (this.appLock.isLocked()) {
        if (wc !== this.win.webContents) {
          event.preventDefault()
          return
        }
        // 没有应用菜单，密码框的粘贴 / 全选要手动处理
        if (isCmdOrCtrl && !input.shift && !input.alt && (key === 'v' || key === 'a')) {
          event.preventDefault()
          if (key === 'v') wc.paste()
          else wc.selectAll()
        }
        return
      }

      // Shift + Alt + P 打开软件锁设置（修改密码、自动锁屏时间）
      if (input.shift && input.alt && !isCmdOrCtrl && (code === 'KeyP' || key === 'p')) {
        event.preventDefault()
        if (!this.win.webContents.isDestroyed()) {
          this.win.webContents.send('app-lock:open-settings')
          this.win.webContents.focus()
        }
        return
      }

      // Shift + Alt + K 显示 / 隐藏 Tab6 的隐藏功能（整库同步到本地）
      if (input.shift && input.alt && !isCmdOrCtrl && (code === 'KeyK' || key === 'k')) {
        event.preventDefault()
        if (!this.win.webContents.isDestroyed()) this.win.webContents.send('tab6:toggle-hidden-tools')
        return
      }

      // Shift + Alt + A（macOS 为 Shift + Option + A，可能输出字符 Å/å）打开隐秘自动登录配置弹窗
      if (
        input.shift &&
        input.alt &&
        !isCmdOrCtrl &&
        (code === 'KeyA' || key === 'a' || key === 'å')
      ) {
        event.preventDefault()
        this.toggleAutoLoginSettingsDialog()
        return
      }

      // Esc 关闭页内搜索栏
      if (input.key === 'Escape' && this.isFindBarVisible) {
        event.preventDefault()
        this.closeFindBar()
        return
      }

      // Cmd/Ctrl + F 切换打开/关闭页内悬浮搜索栏
      if (isCmdOrCtrl && !input.shift && !input.alt && key === 'f') {
        event.preventDefault()
        this.toggleFindBar()
        return
      }

      // Cmd/Ctrl + + 或 = 放大页面分辨率
      if (
        isCmdOrCtrl &&
        !input.alt &&
        (key === '+' || key === '=' || code === 'Equal' || code === 'NumpadAdd')
      ) {
        event.preventDefault()
        this.adjustZoom('in')
        return
      }

      // Cmd/Ctrl + - 缩小页面分辨率
      if (
        isCmdOrCtrl &&
        !input.alt &&
        (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract')
      ) {
        event.preventDefault()
        this.adjustZoom('out')
        return
      }

      // Cmd/Ctrl + 0 恢复 100% 默认缩放
      if (
        isCmdOrCtrl &&
        !input.shift &&
        !input.alt &&
        (key === '0' || code === 'Digit0' || code === 'Numpad0')
      ) {
        event.preventDefault()
        this.adjustZoom('reset')
        return
      }

      // Cmd/Ctrl + ` 快速循环切换 Tab (支持中文输入法下的 · 以及 Shift+Cmd+` 反向切换)
      if (
        isCmdOrCtrl &&
        !input.alt &&
        (code === 'Backquote' || key === '`' || key === '~' || key === '·')
      ) {
        event.preventDefault()
        this.cycleTab(Boolean(input.shift))
        return
      }

      if (isCmdOrCtrl && input.shift && !input.alt && key === 'j') {
        event.preventDefault()
        this.toggleToolbar()
        return
      }

      if (isCmdOrCtrl && input.shift && !input.alt && key === 'l') {
        event.preventDefault()
        this.toggleSidebar()
        return
      }

      // Shift + Cmd/Ctrl + S 一键切换 201 / 106 站点
      if (isCmdOrCtrl && input.shift && !input.alt && key === 's') {
        event.preventDefault()
        this.toggleSite()
        return
      }

      // 由于移除了 Electron 默认顶部菜单栏，手动保障输入框复制/粘贴/剪切/全选/撤销快捷键可用（需 preventDefault 防止触发两次）
      if (isCmdOrCtrl && !input.shift && !input.alt) {
        if (key === 'c') {
          event.preventDefault()
          wc.copy()
          return
        }
        if (key === 'v') {
          event.preventDefault()
          wc.paste()
          return
        }
        if (key === 'x') {
          event.preventDefault()
          wc.cut()
          return
        }
        if (key === 'a') {
          event.preventDefault()
          wc.selectAll()
          return
        }
        if (key === 'z') {
          event.preventDefault()
          wc.undo()
          return
        }
      }
      if (isCmdOrCtrl && input.shift && !input.alt && key === 'z') {
        event.preventDefault()
        wc.redo()
        return
      }

      const targetWc = this.getActiveRemoteWebContents() || this.win.webContents

      if (input.key === 'F12' || (isCmdOrCtrl && input.alt && key === 'i')) {
        event.preventDefault()
        if (targetWc.isDevToolsOpened()) {
          targetWc.closeDevTools()
        } else {
          targetWc.openDevTools({ mode: 'right' })
        }
      } else if (isCmdOrCtrl && !input.shift && key === 'r') {
        event.preventDefault()
        targetWc.reload()
      }
    })
  }

  private setupContextMenu(wc: WebContents): void {
    wc.on('context-menu', (_, params) => {
      const menuTemplate: Electron.MenuItemConstructorOptions[] = [
        {
          label: '后退',
          enabled: wc.navigationHistory.canGoBack(),
          click: () => wc.navigationHistory.goBack(),
        },
        {
          label: '前进',
          enabled: wc.navigationHistory.canGoForward(),
          click: () => wc.navigationHistory.goForward(),
        },
        {
          label: '重新加载',
          click: () => wc.reload(),
        },
        { type: 'separator' },
      ]

      if (params.isEditable) {
        menuTemplate.push(
          { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
          { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
          { type: 'separator' },
          { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
          { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
          { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
          { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
          { type: 'separator' }
        )
      } else if (params.selectionText) {
        menuTemplate.push({ label: '复制', role: 'copy' }, { type: 'separator' })
      }

      const zoomPercent = Math.round((this.tabZoomFactors[this.activeTabId] || 1) * 100)
      menuTemplate.push(
        {
          label: '🔍 在页面中查找 (⌘F)',
          click: () => this.openFindBar(),
        },
        {
          label: `🔍+ 放大页面 (⌘+) [当前 ${zoomPercent}%]`,
          click: () => this.adjustZoom('in'),
        },
        {
          label: '🔍- 缩小页面 (⌘-)',
          click: () => this.adjustZoom('out'),
        },
        {
          label: '还原默认缩放 100% (⌘0)',
          enabled: zoomPercent !== 100,
          click: () => this.adjustZoom('reset'),
        },
        { type: 'separator' },
        {
          label: this.isAudioMuted ? '🔊 开启网页声音' : '🔇 禁止网页声音 (静音)',
          click: () => {
            this.isAudioMuted = !this.isAudioMuted
            this.applyAudioMuteToAll()
            writeConfig({ audioMuted: this.isAudioMuted })
            this.syncNavState()
          },
        },
        {
          label: this.isSidebarVisible
            ? '关闭自定义脚本侧边栏 (⇧⌘L)'
            : '打开自定义脚本侧边栏 (⇧⌘L)',
          click: () => this.toggleSidebar(),
        },
        {
          label: this.isToolbarVisible ? '隐藏后退前进与地址栏 (⇧⌘J)' : '显示后退前进与地址栏 (⇧⌘J)',
          click: () => this.toggleToolbar(),
        },
        {
          label: '检查元素',
          click: () => wc.inspectElement(params.x, params.y),
        }
      )

      Menu.buildFromTemplate(menuTemplate).popup({ window: this.win })
    })
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('nav:get-state', () => this.getNavStatePayload())

    ipcMain.on('switch-tab', (_, tabId: TabId) => {
      this.switchTab(tabId)
    })

    ipcMain.on('set-tab-order', (_, tabOrder: TabId[]) => {
      this.setTabOrder(tabOrder)
    })

    ipcMain.on('nav-back', () => {
      const wc = this.getActiveRemoteWebContents()
      if (wc?.navigationHistory.canGoBack()) {
        wc.navigationHistory.goBack()
      }
    })

    ipcMain.on('nav-forward', () => {
      const wc = this.getActiveRemoteWebContents()
      if (wc?.navigationHistory.canGoForward()) {
        wc.navigationHistory.goForward()
      }
    })

    ipcMain.on('nav-reload', () => {
      const wc = this.getActiveRemoteWebContents()
      wc?.reload()
    })

    ipcMain.on('nav-stop', () => {
      const wc = this.getActiveRemoteWebContents()
      wc?.stop()
    })

    ipcMain.on('nav-home', () => {
      if (this.activeTabId === 'tab1') {
        this.tabViews.tab1?.webContents
          .loadURL(getTab1SiteProfile(this.activeSiteId).url)
          .catch(() => {})
      } else if (this.activeTabId === 'tab2') {
        this.tabViews.tab2?.webContents.loadURL(TAB2_CONFIG.url).catch(() => {})
      } else if (this.activeTabId === 'tab4') {
        this.tabViews.tab4?.webContents.loadURL(TAB4_CONFIG.url).catch(() => {})
      } else if (this.activeTabId === 'tab7') {
        this.tabViews.tab7?.webContents.loadURL(TAB7_CONFIG.url).catch(() => {})
      }
    })

    ipcMain.on('toggle-devtools', () => {
      const targetWc = this.getActiveRemoteWebContents() || this.win.webContents
      if (targetWc.isDevToolsOpened()) {
        targetWc.closeDevTools()
      } else {
        targetWc.openDevTools({ mode: 'right' })
      }
    })

    ipcMain.on('toggle-audio-mute', () => {
      this.isAudioMuted = !this.isAudioMuted
      this.applyAudioMuteToAll()
      writeConfig({ audioMuted: this.isAudioMuted })
      this.syncNavState()
    })

    ipcMain.on('toggle-sidebar', () => {
      this.toggleSidebar()
    })

    ipcMain.on('close-sidebar', () => {
      this.toggleSidebar(false)
    })

    ipcMain.on('adjust-zoom', (_, action: 'in' | 'out' | 'reset') => {
      this.adjustZoom(action)
    })

    ipcMain.on('open-find-bar', () => {
      this.toggleFindBar()
    })

    ipcMain.on('close-find-bar', () => {
      this.closeFindBar()
    })

    ipcMain.on(
      'find-in-page',
      (_, textOrPayload: any, maybeOptions?: { forward?: boolean; findNext?: boolean }) => {
        if (typeof textOrPayload === 'string') {
          this.findInPage(textOrPayload, maybeOptions)
        } else if (textOrPayload && typeof textOrPayload === 'object') {
          this.findInPage(textOrPayload.text || '', {
            forward: textOrPayload.forward,
            findNext: textOrPayload.findNext,
          })
        }
      }
    )

    // 站点环境切换 (201 <-> 106，联动 Tab1 / Tab3 / Tab5 展示库，双库后台并行同步)
    ipcMain.handle('site:get', () => ({
      siteId: this.activeSiteId,
      profile: getTab1SiteProfile(this.activeSiteId),
    }))
    ipcMain.handle('site:switch', (_, siteId: Tab1SiteId) => this.switchSite(siteId))

    // 隐秘自动登录配置与测试（Shift + Alt + L 唤出；201 / 106 各自独立凭据与谷歌验证码密钥）
    // 注意：锁屏期间只屏蔽前台配置修改弹窗，后台自动登录与 Tab5 401 自动恢复照常在锁屏后静默运行
    ipcMain.handle('tab1:auto-login-get-state', () => this.autoLoginManager.getPublicState())
    ipcMain.handle('tab1:auto-login-save', (_, input: any) => {
      if (this.appLock.isLocked()) {
        return { ok: false, error: '软件已锁定，请先解锁', state: this.autoLoginManager.getPublicState() }
      }
      const res = this.autoLoginManager.saveSiteConfig(input || {})
      const siteId: Tab1SiteId = input?.siteId === '106' ? '106' : '201'
      // 开启自动登录后立即在后台确保该站点页面就绪并检查是否需要登录（无需手动切到 Tab1/切站点）
      if (res.ok && this.autoLoginManager.isSiteReady(siteId)) {
        this.ensureTab1SiteView(siteId)
        setTimeout(() => {
          void this.autoLoginManager.checkPageAndAutoLogin(siteId, '保存配置后检测到登录界面')
        }, 1200)
      }
      return res
    })
    ipcMain.handle('tab1:auto-login-preview-totp', (_, input: any) => {
      if (this.appLock.isLocked()) return { ok: false, error: '软件已锁定' }
      return this.autoLoginManager.previewTotp(input || {})
    })
    ipcMain.handle(
      'tab1:auto-login-test',
      (_, input: { siteId?: Tab1SiteId; forceReload?: boolean } = {}) => {
        if (this.appLock.isLocked()) return { ok: false, message: '软件已锁定，请先解锁' }
        const siteId: Tab1SiteId = input?.siteId === '106' ? '106' : '201'
        return this.autoLoginManager.triggerAutoLogin(siteId, {
          reason: '手动测试自动登录',
          forceReload: Boolean(input?.forceReload),
          ignoreBackoff: true,
        })
      }
    )
    ipcMain.handle('tab1:auto-login-set-dialog-open', (_, open: boolean) => {
      this.isAutoLoginDialogOpen = Boolean(open)
      this.updateBounds()
      if (!this.isAutoLoginDialogOpen && !this.appLock.isLocked() && !this.isLockDialogOpen) {
        this.getActiveSearchWebContents()?.focus()
      }
    })
    ipcMain.on('tab1:request-open-auto-login', () => {
      this.toggleAutoLoginSettingsDialog()
    })

    // 窗口 5 (数据仓库与分析) IPC（若打包隐藏了 tab5，则返回空/错误保护，不触发后台同步）
    ipcMain.handle('tab5:get-state', () => this.tab5Controller?.getPayload() ?? null)
    ipcMain.handle('tab5:set-auto-sync', (_, enabled: boolean) =>
      this.tab5Controller?.setAutoSyncEnabled(enabled) ?? null
    )
    ipcMain.handle('tab5:sync-now', () => this.tab5Controller?.triggerSyncNow() ?? null)
    ipcMain.handle('tab5:reset-backfill', (_, source?: any) =>
      this.tab5Controller?.resetBackfill(source) ?? null
    )
    ipcMain.handle('tab5:clear-table', (_, source: any) =>
      this.tab5Controller?.clearTable(source) ?? null
    )
    ipcMain.handle(
      'tab5:resync-source',
      (
        _,
        input: {
          source: any
          resetBackfill?: boolean
          startDate?: string
          endDate?: string
          resumePending?: boolean
          mode?: 'unclaimed' | 'sonTypes' | 'sonTypesMissing'
          sonGroups?: ('activity' | 'daily')[]
        }
      ) =>
        this.tab5Controller?.resyncSingleSource(
          input.source,
          input.resetBackfill !== false,
          input.startDate,
          input.endDate,
          input.resumePending === true,
          input.mode === 'unclaimed' || input.mode === 'sonTypes' || input.mode === 'sonTypesMissing' ? input.mode : undefined,
          Array.isArray(input.sonGroups) ? input.sonGroups : undefined
        ) ?? null
    )
    ipcMain.handle('tab5:stop-sync', () => this.tab5Controller?.stopSync() ?? null)
    ipcMain.handle('tab5:set-retention-days', (_, days: number) =>
      this.tab5Controller?.setRetentionDays(days) ?? null
    )
    ipcMain.handle('tab5:set-daily-op-sync-time', (_, timeStr: string) =>
      this.tab5Controller?.setDailyOpSyncTime(timeStr) ?? null
    )
    ipcMain.handle(
      'tab5:sync-daily-op-now',
      (_, input?: { startDate?: string; endDate?: string }) =>
        this.tab5Controller?.syncDailyOpReports({
          startDate: input?.startDate,
          endDate: input?.endDate,
          triggerLabel: '手动同步',
        }) ?? null
    )
    ipcMain.handle('tab5:import-users-excel', () =>
      this.tab5Controller?.importUsersExcelDialog() ?? null
    )
    ipcMain.handle('tab5:import-rewards-excel', () =>
      this.tab5Controller?.importRewardsExcelDialog() ?? null
    )
    ipcMain.handle('tab5:list-op-adjustments', () => this.tab5Controller?.listOpAdjustments() ?? [])
    ipcMain.handle(
      'tab5:set-op-adjustment',
      (_, input: { reportDate: string; memberWin: number; effectiveBet: number; note?: string }) =>
        this.tab5Controller?.setOpAdjustment(input) ?? null
    )
    ipcMain.handle(
      'tab5:check-missing',
      (_, input: { source: any; autoRepair?: boolean; startDate?: string; endDate?: string }) =>
        this.tab5Controller?.checkMissingIds(
          input.source,
          input.autoRepair !== false,
          input.startDate,
          input.endDate
        ) ?? null
    )
    ipcMain.handle('tab5:resync-channel-stats', (_, input: { startDate?: string; endDate?: string }) =>
      this.tab5Controller?.resyncChannelStats(input?.startDate, input?.endDate) ?? null
    )
    ipcMain.handle('tab5:clear-channel-stats', () => this.tab5Controller?.clearChannelStats() ?? null)
    ipcMain.handle('tab5:sync-user-bets-now', () => this.tab5Controller?.syncUserDailyBetsNow() ?? null)
    ipcMain.handle('tab5:refresh-vip-levels', () => this.tab5Controller?.refreshVipLevelsFromRewards() ?? null)
    ipcMain.handle('tab5:query-analytics', (_, input: any) =>
      this.tab5Controller?.queryAnalytics(input) ?? null
    )
    ipcMain.handle('tab5:tg-get-state', () => this.tab5TelegramBot?.getState() ?? null)
    ipcMain.handle('tab5:tg-save-config', (_, patch: { token?: string | null; enabled?: boolean }) =>
      this.tab5TelegramBot?.saveConfig(patch || {}) ?? null
    )
    ipcMain.handle('tab5:tg-set-user-status', (_, input: { userId: number; status: any }) =>
      this.tab5TelegramBot?.setUserStatus(Number(input?.userId), input?.status) ?? null
    )
    ipcMain.handle('tab5:tg-add-user', (_, input: { userId: number; note?: string }) =>
      this.tab5TelegramBot?.addUser(Number(input?.userId), String(input?.note || '')) ?? null
    )
    ipcMain.handle('tab5:tg-delete-user', (_, userId: number) => this.tab5TelegramBot?.deleteUser(Number(userId)) ?? null)
    ipcMain.handle('tab5:tg-clear-chat', (_, userId: number) => this.tab5TelegramBot?.clearChat(Number(userId)) ?? null)
    ipcMain.handle('tab5:tg-stop-user', (_, userId: number) => this.tab5TelegramBot?.stopUser(Number(userId)))
    ipcMain.handle('tab5:tg-show-file', (_, filePath: string) => this.tab5TelegramBot?.showFile(String(filePath || '')))
    // 群报表 AI 分析机器人
    ipcMain.handle('tab5:rb-get-state', () => this.tab5ReportBot?.getState() ?? null)
    ipcMain.handle('tab5:rb-save-config', (_, patch: any) => this.tab5ReportBot?.saveConfig(patch || {}) ?? null)
    ipcMain.handle('tab5:rb-run-digest', (_, input?: { siteId?: Tab1SiteId; date?: string }) =>
      this.tab5ReportBot?.runDigestNow(input?.siteId, input?.date) ?? null
    )
    ipcMain.handle('tab5:rb-send-digest', (_, id: string) => this.tab5ReportBot?.sendDigest(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-delete-digest', (_, id: string) => this.tab5ReportBot?.deleteDigest(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-stop-qa', (_, chatId: string) => this.tab5ReportBot?.stopQa(String(chatId || '')))
    ipcMain.handle('tab5:rb-delete-qa', (_, id: string) => this.tab5ReportBot?.deleteQa(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-get-rules', (_, typeKey?: string) => this.tab5ReportBot?.getRules(String(typeKey || '')) ?? null)
    ipcMain.handle('tab5:rb-save-rules', (_, input: { typeKey?: string; text: string }) =>
      this.tab5ReportBot?.saveRules(String(input?.typeKey || ''), String(input?.text ?? '')) ?? null
    )
    ipcMain.handle('tab5:rb-open-dir', (_, what?: 'root' | 'rules') => this.tab5ReportBot?.openDataDir(what === 'rules' ? 'rules' : 'root'))
    ipcMain.handle('tab5:rb-remove-chat', (_, chatId: string) => this.tab5ReportBot?.removeChat(String(chatId || '')) ?? null)
    ipcMain.handle('tab5:rb-analyze', (_, id: string) => this.tab5ReportBot?.analyze(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-stop', (_, id: string) => this.tab5ReportBot?.stopAnalyze(String(id || '')))
    ipcMain.handle('tab5:rb-send', (_, id: string) => this.tab5ReportBot?.send(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-delete', (_, id: string) => this.tab5ReportBot?.deleteReport(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-show-file', (_, id: string) => this.tab5ReportBot?.showFile(String(id || '')))
    ipcMain.handle('tab5:rb-summarize', (_, input: { date: string; send?: boolean }) =>
      this.tab5ReportBot?.summarizeDay(String(input?.date || ''), !!input?.send) ?? null
    )
    ipcMain.handle('tab5:rb-send-summary', (_, id: string) => this.tab5ReportBot?.sendSummary(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-delete-summary', (_, id: string) => this.tab5ReportBot?.deleteSummary(String(id || '')) ?? null)
    ipcMain.handle('tab5:rb-test-send', () => this.tab5ReportBot?.testSend() ?? { ok: false, error: '模块未启用' })
    ipcMain.handle('tab5:rb-send-menu', (_, chatId?: string) =>
      this.tab5ReportBot?.sendMenuKeyboard(chatId ? String(chatId) : undefined) ?? { ok: false, error: '模块未启用' }
    )
    ipcMain.handle('tab5:ai-get-config', () => this.tab5AiAnalyst.getPublicConfig())
    ipcMain.handle('tab5:ai-save-config', (_, patch: any) => this.tab5AiAnalyst.saveConfig(patch || {}))
    ipcMain.handle('tab5:ai-test', () => this.tab5AiAnalyst.testConnection())
    ipcMain.handle('tab5:ai-stop', () => this.tab5AiAnalyst.stop())
    ipcMain.handle('tab5:ai-show-export', (_, filePath: string) => this.tab5AiAnalyst.showExport(String(filePath || '')))
    ipcMain.handle('tab5:ai-chat', (_, input: any) => {
      const controller = this.tab5Controller
      if (!controller) return { ok: false, reply: '', steps: [], error: 'Tab 5 已禁用' }
      const siteId = this.activeSiteId
      return this.tab5AiAnalysts[siteId].chat(input, controller.getAiContext(), (step) =>
        this.notifyRendererFn('tab5:ai-step', { ...step, siteId })
      )
    })
    // 软件锁
    ipcMain.handle('app-lock:get-state', () => this.appLock.getState())
    ipcMain.handle('app-lock:unlock', (_, password: string) => this.appLock.unlock(String(password || '')))
    ipcMain.handle('app-lock:lock-now', () => this.appLock.lock())
    ipcMain.handle('app-lock:save-settings', (_, input: any) => {
      const req = { ...(input || {}) }
      if (Array.isArray(req.hiddenTabs)) {
        req.hiddenTabs = req.hiddenTabs.filter((t: any) => DEFAULT_TAB_ORDER.includes(t))
        if (req.hiddenTabs.length >= DEFAULT_TAB_ORDER.length) {
          return { ok: false, error: '至少要保留一个标签显示', state: this.appLock.getState() }
        }
      }
      return this.appLock.saveSettings(req)
    })
    ipcMain.handle('app-lock:set-dialog-open', (_, open: boolean) => {
      this.isLockDialogOpen = !!open
      this.updateBounds()
      if (!open) this.getActiveSearchWebContents()?.focus()
    })

    // 本地 AI 模型（llama-server），两个站点共用一个进程
    ipcMain.handle('tab5:local-get-state', () => localLlama.getState())
    ipcMain.handle('tab5:local-save-config', (_, patch: any) => localLlama.saveConfig(patch || {}))
    ipcMain.handle('tab5:local-start', async () => {
      try {
        await localLlama.start()
      } catch {
        // 错误已写进 state.error
      }
      return localLlama.getState()
    })
    ipcMain.handle('tab5:local-stop', () => localLlama.stop())
    ipcMain.handle('tab5:local-restart', () => localLlama.restart())
    ipcMain.handle('tab5:local-test', () => localLlama.test())
    ipcMain.handle('tab5:local-pick-dir', async () => {
      const res = await dialog.showOpenDialog(this.win, {
        title: '选择 LocalDataAI 目录（含 runtime/llama 与 runtime/model）',
        properties: ['openDirectory'],
      })
      return res.canceled ? '' : res.filePaths[0] || ''
    })
    ipcMain.handle('tab5:share-get-state', () => this.tab5ShareServer?.getState() ?? null)
    ipcMain.handle('tab5:share-save-config', (_, patch: any) => this.tab5ShareServer?.saveConfig(patch || {}) ?? null)
    // 别的电脑的访问记录（查询、AI 提问）
    ipcMain.handle('tab5:share-get-log', () => this.tab5ShareServer?.getAccessLog() ?? [])
    ipcMain.handle('tab5:share-clear-log', () => this.tab5ShareServer?.clearAccessLog())
    ipcMain.handle('tab5:share-ai-stop', (_, id: string) => this.tab5ShareServer?.stopRemoteAi(String(id || '')))

    // 窗口 6 (远程数据)：连别的电脑 Tab5 的数据共享服务，只读
    // 活动预测 AI：连远程时用对方电脑的 AI（对方的 Key / 模型 / 推理强度和库），断开远程时用本机窗口 5 的 AI 设置和本机库
    const tab6AiAnalyst = () => this.tab5AiAnalysts[this.tab6Controller.getConfig().siteId]
    const tab6AiRemote = () => !this.tab6Controller.getConfig().useLocal
    ipcMain.handle('tab6:ai-get-config', () =>
      tab6AiRemote() ? this.tab6Controller.aiGetConfig() : { ...tab6AiAnalyst().getPublicConfig(), remote: false }
    )
    ipcMain.handle('tab6:ai-stop', (_, scope: string) =>
      tab6AiRemote() ? this.tab6Controller.aiForecastStop(String(scope || '')) : tab6AiAnalyst().stopForecast(String(scope || ''))
    )
    // 页面选的 / 粘贴的 / 拖进来的文件（base64）转成 AI 附件：图片、PDF、Excel 转 CSV、文本
    ipcMain.handle('tab6:ai-prepare-files', (_, list: any) => {
      const attachments: any[] = []
      const errors: string[] = []
      for (const f of Array.isArray(list) ? list.slice(0, 10) : []) {
        const name = String(f?.name || '附件')
        try {
          attachments.push(attachmentFromBuffer(name, String(f?.mime || ''), Buffer.from(String(f?.data || ''), 'base64')))
        } catch (err: any) {
          errors.push(`${name}：${err?.message || err}`)
        }
      }
      return { attachments, errors }
    })
    ipcMain.handle('tab6:ai-chat', (_, raw: any) => {
      const input = {
        messages: Array.isArray(raw?.messages) ? raw.messages : [],
        startDate: String(raw?.startDate || ''),
        endDate: String(raw?.endDate || ''),
        forecastContext: String(raw?.forecastContext || ''),
        scope: String(raw?.scope || ''),
      }
      if (tab6AiRemote()) return this.tab6Controller.aiForecastChat(input)
      const siteId = this.tab6Controller.getConfig().siteId
      const ctx = this.tab5Controllers?.[siteId]?.getAiContext() ?? null
      return this.tab5AiAnalysts[siteId].forecastChat(input, ctx, (step) =>
        this.notifyRendererFn('tab6:ai-step', { ...step, siteId, scope: input.scope })
      )
    })
    // 活动预测导入：读回导出的 Excel（别人改过数值再发回来），按工作表名给每页的单元格
    ipcMain.handle('tab6:read-xlsx', (_, base64: string) => {
      try {
        return { ok: true, sheets: xlsxReadSheets(Buffer.from(String(base64 || ''), 'base64')) }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    })
    ipcMain.handle('tab6:get-config', () => this.tab6Controller.getConfig())
    ipcMain.handle('tab6:save-config', (_, patch: any) => this.tab6Controller.saveConfig(patch || {}))
    // 断开远程（useLocal）后，同样的接口改查本机 Tab5 两个站点的库与本机 Tab3 报表历史
    const tab6LocalControllers = () => (this.tab6Controller.getConfig().useLocal ? this.tab5Controllers : undefined)
    const TAB6_LOCAL_DISABLED = { ok: false, error: '已断开远程，但本机数据仓库（Tab5）未启用' }
    ipcMain.handle('tab6:get-info', () => {
      if (!this.tab6Controller.getConfig().useLocal) return this.tab6Controller.getInfo()
      const controllers = tab6LocalControllers()
      if (!controllers) return TAB6_LOCAL_DISABLED
      return { ok: true, sites: ALLOWED_SITE_IDS.map((id) => controllers[id].getPayload()) }
    })
    ipcMain.handle('tab6:query-analytics', (_, input: any) => {
      if (!this.tab6Controller.getConfig().useLocal) return this.tab6Controller.queryAnalytics(input || {})
      const controllers = tab6LocalControllers()
      if (!controllers) return TAB6_LOCAL_DISABLED
      return controllers[this.tab6Controller.getConfig().siteId].queryAnalytics(input || {})
    })
    // 手动把会员标成测试层级：连远程改对方电脑的库，断开远程改本机库
    ipcMain.handle('tab6:mark-test-user', (_, keyword: string) => {
      if (!this.tab6Controller.getConfig().useLocal) return this.tab6Controller.markUserAsTest(String(keyword || ''))
      const controllers = tab6LocalControllers()
      if (!controllers) return TAB6_LOCAL_DISABLED
      return controllers[this.tab6Controller.getConfig().siteId].markUserAsTest(String(keyword || ''))
    })
    // 导入超级加倍档次：不管窗口 6 连没连远程，都用本机窗口 1 的后台登录态写入（不经过共享服务）
    const tab6SuperDoubleController = () => {
      const siteId = this.tab6Controller.getConfig().siteId
      if (this.tab5Controllers) return this.tab5Controllers[siteId] ?? null
      // 没有 Tab5（打包给别人的版本）：后台请求一样走对应站点独立分区的登录态
      if (!this.tab6BackendControllers[siteId]) {
        this.tab6BackendControllers[siteId] = new Tab5Controller(
          this.notifyRendererFn,
          () => this.tab1SiteViews[siteId] ?? null,
          () => this.tab2Controller.resolveActiveToken(),
          {
            siteProfile: TAB1_SITE_PROFILES[siteId],
            backendOnly: true,
            autoLoginTrigger: (reason) =>
              this.autoLoginManager.triggerAutoLogin(siteId, {
                reason,
                forceReload: true,
                ignoreBackoff: false,
              }),
          }
        )
      }
      return this.tab6BackendControllers[siteId] ?? null
    }
    ipcMain.handle('tab6:super-double-pick-import', () => {
      const c = tab6SuperDoubleController()
      return c ? c.pickSuperDoubleImportFile() : { ok: false, error: '本机数据仓库（Tab5）未启用，无法导入' }
    })
    ipcMain.handle('tab6:gift-import-pick', () => {
      const c = tab6SuperDoubleController()
      return c ? c.pickGiftImportFile() : { ok: false, error: '本机数据仓库（Tab5）未启用，无法读取表格' }
    })
    ipcMain.handle('tab6:reward-audit-list', () => {
      const c = tab6SuperDoubleController()
      return c ? c.listPendingRewardAudits() : { ok: false, error: '本机数据仓库（Tab5）未启用', items: [], total: 0, skipped: 0 }
    })
    ipcMain.handle('tab6:reward-audit-approve', (_, input: any) => {
      const c = tab6SuperDoubleController()
      return c ? c.batchApproveRewardAudits(input || {}) : { ok: false, message: '本机数据仓库（Tab5）未启用' }
    })
    // 召回领取用的是本机库：先跑一轮本机 Tab5 增量同步（优惠明细、充值等），完成后再查
    ipcMain.handle('tab6:recall-claims-sync', async () => {
      const c = this.tab5Controllers?.[this.tab6Controller.getConfig().siteId] ?? null
      if (!c) return { ok: false, error: '本机数据仓库（Tab5）未启用' }
      await c.runSyncCycle('manual')
      return { ok: true }
    })
    // 本机库里的召回配送记录：连远程时补传到对方库用
    ipcMain.handle('tab6:recall-local-records', (_, afterId: number) => {
      const c = tab6SuperDoubleController()
      return c ? c.getLocalRecallRecords(afterId) : { ok: false, maxId: 0, records: [] }
    })
    ipcMain.handle('tab6:recall-distribute', (_, input: any) => {
      const c = tab6SuperDoubleController()
      return c ? c.distributeActivity(input || {}) : { ok: false, message: '本机数据仓库（Tab5）未启用，无法配送' }
    })
    ipcMain.handle('tab6:super-double-create', (_, input: any) => {
      const c = tab6SuperDoubleController()
      return c ? c.createSuperDoubleRule(input || {}) : { ok: false, message: '本机数据仓库（Tab5）未启用，无法导入' }
    })
    // 运营报表换算 USD：ExchangeRate-API 免费接口（每天更新一次），本机缓存 1 小时
    let usdRatesCache: { at: number; data: any } | null = null
    ipcMain.handle('tab6:usd-rates', async (_, force?: boolean) => {
      if (!force && usdRatesCache && Date.now() - usdRatesCache.at < 3_600_000) return usdRatesCache.data
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 15_000)
      try {
        const resp = await fetch('https://open.er-api.com/v6/latest/USD', { signal: controller.signal })
        const json: any = await resp.json().catch(() => null)
        if (!json || json.result !== 'success' || !json.rates) {
          return { ok: false, error: `汇率接口返回异常（HTTP ${resp.status}${json?.['error-type'] ? `，${json['error-type']}` : ''}）` }
        }
        const data = {
          ok: true,
          rates: { IDR: Number(json.rates.IDR) || 0, VND: Number(json.rates.VND) || 0 },
          updatedAt: Number(json.time_last_update_unix) * 1000 || Date.now(),
        }
        usdRatesCache = { at: Date.now(), data }
        return data
      } catch (err: any) {
        // 拿不到新的就用上次的
        if (usdRatesCache) return { ...usdRatesCache.data, stale: true }
        return { ok: false, error: err?.name === 'AbortError' ? '请求汇率超时' : `请求汇率失败：${err?.message || err}` }
      } finally {
        clearTimeout(timer)
      }
    })
    ipcMain.handle('tab6:get-tab3-reports', () => {
      const cfg = this.tab6Controller.getConfig()
      if (!cfg.useLocal) return this.tab6Controller.getTab3Reports()
      return { ok: true, ...this.tab3Controller.getReportHistories(cfg.siteId) }
    })
    // 隐藏功能（Shift+Alt+K 显示按钮）：把对方电脑的库整库同步到本机 Tab5 同站点
    ipcMain.handle('tab6:sync-db-to-local', () =>
      this.tab6Controller.syncDbToLocal(
        (siteId) => this.tab5Controllers?.[siteId] ?? null,
        (p) => this.notifyRendererFn('tab6:db-sync-progress', p)
      )
    )
    ipcMain.handle('tab6:cancel-db-sync', () => this.tab6Controller.cancelDbSync())
    // 窗口 6 报表一人工填写的列读写本机 Tab3（按窗口 6 当前站点），不回写对方电脑
    const tab6ManualFields = () => {
      const siteId = this.tab6Controller.getConfig().siteId
      const map: Record<string, { adCost: number | null; otherTrafficCost: number | null; withdrawFee: number | null }> = {}
      for (const r of this.tab3Controller.getReportHistories(siteId).dailyOpHistory) {
        map[r.reportDate] = { adCost: r.adCost, otherTrafficCost: r.otherTrafficCost, withdrawFee: r.withdrawFee }
      }
      return map
    }
    ipcMain.handle('tab6:get-manual-fields', () => tab6ManualFields())
    ipcMain.handle('tab6:update-manual-fields', (_, input: any) => {
      this.tab3Controller.updateDailyOpManualFieldsForSite(this.tab6Controller.getConfig().siteId, input || {})
      return tab6ManualFields()
    })
    ipcMain.handle('tab5:execute-sql', (_, input: { sql: string; maxRows?: number }) =>
      this.tab5Controller?.executeSql(input?.sql || '', input?.maxRows) ?? {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
        error: 'Tab 5 已禁用',
      }
    )
  }

  public toggleSite() {
    const now = Date.now()
    if (now - this.lastSiteSwitchTime < 250) return
    this.lastSiteSwitchTime = now
    // 只能看一个站点的包：不切换
    if (ALLOWED_SITE_IDS.length < 2) return this.switchSite(this.activeSiteId)
    const nextSite: Tab1SiteId = this.activeSiteId === '201' ? '106' : '201'
    return this.switchSite(nextSite)
  }

  public switchSite(siteId: Tab1SiteId) {
    const nextSiteId = normalizeTab1SiteId(siteId)
    const profile = getTab1SiteProfile(nextSiteId)
    const changed = this.activeSiteId !== nextSiteId
    this.activeSiteId = nextSiteId
    writeConfig({ activeSiteId: nextSiteId })

    // 每个站点一个页面：第一次切过去才创建，之后只切换显示，原页面不销毁
    const existing = this.tab1SiteViews[nextSiteId]
    if (existing) {
      this.tabViews.tab1 = existing
      if (!existing.webContents.getURL().startsWith(profile.allowedOrigin)) {
        existing.webContents.loadURL(profile.url).catch((err) => {
          if (err && err.errno !== -3 && err.code !== 'ERR_ABORTED') {
            console.error('[ViewManager] Failed to switch Tab1 URL:', profile.url, err.message)
          }
        })
      } else if (changed && !existing.webContents.isLoading()) {
        // 切回来补一次脚本与保活追踪检查（只针对当前站点自己的控制器）
        void this.tab1Controllers[nextSiteId].onDidFinishLoad()
      }
    } else if (this.createTab1SiteView) {
      this.tabViews.tab1 = this.createTab1SiteView(nextSiteId)
      // 新页面加在最上层，搜索框要重新放回它上面
      if (this.findView) this.win.contentView.addChildView(this.findView)
    }
    if (changed) {
      for (const v of Object.values(this.tab1SiteViews)) {
        if (v && v !== this.tabViews.tab1) {
          v.setVisible(false)
          v.setBounds({ x: 0, y: 0, width: 0, height: 0 })
        }
      }
      this.updateBounds()
      if (this.activeTabId === 'tab1' && !this.win.isDestroyed()) {
        this.win.setTitle(this.tabViews.tab1?.webContents.getTitle() || this.tabTitles.tab1)
      }
    }

    this.tab1Controller.broadcastState()
    this.tab3Controller.onSiteChanged(profile)
    if (this.tab5Controller) {
      this.notifyRendererFn('tab5:state-updated', this.tab5Controller.getPayload())
    }
    this.syncNavState()
    return {
      siteId: nextSiteId,
      profile,
    }
  }

  private ensureTab1SiteView(siteId: Tab1SiteId): WebContentsView | null {
    const existing = this.tab1SiteViews[siteId]
    if (existing && !existing.webContents.isDestroyed()) {
      return existing
    }
    if (!this.createTab1SiteView) return null
    const view = this.createTab1SiteView(siteId)
    if (this.findView) this.win.contentView.addChildView(this.findView)
    const isBlocked = this.appLock.isLocked() || this.isLockDialogOpen || this.isAutoLoginDialogOpen
    if (isBlocked || siteId !== this.activeSiteId || this.activeTabId !== 'tab1') {
      view.setVisible(false)
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      if (siteId === this.activeSiteId) {
        this.tabViews.tab1 = view
      }
    } else {
      this.tabViews.tab1 = view
      this.updateBounds()
    }
    return view
  }

  private startScheduler(): void {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer)
    this.schedulerTimer = setInterval(() => {
      for (const siteId of ALLOWED_SITE_IDS) {
        this.tab1Controllers[siteId].onTick()
      }
      // 每 15 秒静默检查已启用自动登录的站点是否掉回登录界面（无需手动切到 Tab1 或对应站点）
      const now = Date.now()
      if (now - this.lastAutoLoginCheckTick >= 15_000) {
        this.lastAutoLoginCheckTick = now
        for (const siteId of ALLOWED_SITE_IDS) {
          if (this.autoLoginManager.isSiteReady(siteId)) {
            if (!this.tab1SiteViews[siteId]) {
              this.ensureTab1SiteView(siteId)
            } else {
              void this.autoLoginManager.checkPageAndAutoLogin(siteId, '定时检测到登录界面')
            }
          }
        }
      }
      this.tab2Controller.onTick()
      this.tab4Controller.onTick()
    }, 1000)
  }

  public destroy(): void {
    this.unregisterGlobalTabShortcuts()
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = null
    }
    if (this.tab5Controllers) {
      this.tab5Controllers['201'].destroy()
      this.tab5Controllers['106'].destroy()
    }
    this.tab5TelegramBots?.['201'].destroy()
    this.tab5TelegramBots?.['106'].destroy()
    this.tab5ReportBot?.destroy()
    this.tab5ShareServer?.destroy()
    this.offLocalState?.()
    localLlama.stop()
    this.appLock.destroy()
    this.tabViews.tab1 = null
    this.tab1SiteViews = {}
    this.createTab1SiteView = null
    this.tabViews.tab2 = null
    this.tabViews.tab4 = null
    this.tabViews.tab7 = null
    this.findView = null
  }
}

