import { app } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

export interface Tab1SitePersistedConfig {
  scriptEnabled?: boolean
  lastTriggeredSlot?: string
  scriptLogs?: any[]
  autoRefreshEnabled?: boolean
  autoRefreshMinutes?: number
  lastAutoRefreshTime?: string
  rechargePushEnabled?: boolean
  withdrawBaselineId?: string
  rechargePollSeconds?: number
  rechargeSuccessTitleTemplate?: string
  rechargeSuccessContentTemplate?: string
  rechargeFailTitleTemplate?: string
  rechargeFailContentTemplate?: string
  rechargeCancelTitleTemplate?: string
  rechargeCancelContentTemplate?: string
  withdrawPendingOrderIds?: number[]
  rechargeLastPollText?: string
  newUserPushEnabled?: boolean
  newUserPushTime?: string
  newUserPushLastSlot?: string
  newUserPushTitle?: string
  newUserPushContent?: string
  newUserPushLastRunText?: string
  batchUserPushRecipients?: string
  batchUserPushTitle?: string
  batchUserPushContent?: string
  batchUserPushLastRunText?: string
  userPushTasks?: any[]
  videoPointConfig?: any
  videoPointLastRunText?: string
}

export interface Tab3SitePersistedCache {
  notes?: string
  queryConfig?: any
  analysisCacheVersion?: string
  analysisHistory?: any[]
  dailyOpHistory?: any[]
  dataCategoryHistory?: any[]
  rechargeChannelHistory?: any[]
}

export interface Tab5SitePersistedConfig {
  autoSyncEnabled?: boolean
  retentionDays?: number
  dailyOpSyncTime?: string
  dailyOpLastSyncDate?: string
  dailyOpLastSyncText?: string
}

export interface PersistedBrowserConfig {
  activeSiteId?: '201' | '106'
  audioMuted?: boolean
  cfEmail?: string
  tabOrder?: string[]
  tabZoomFactors?: Record<string, number>
  // Tab 1 持久化状态
  scriptEnabled?: boolean
  lastTriggeredSlot?: string
  scriptLogs?: any[]
  autoRefreshEnabled?: boolean
  autoRefreshMinutes?: number
  lastAutoRefreshTime?: string
  rechargePushEnabled?: boolean
  withdrawBaselineId?: string
  rechargePollSeconds?: number
  rechargeSuccessTitleTemplate?: string
  rechargeSuccessContentTemplate?: string
  rechargeFailTitleTemplate?: string
  rechargeFailContentTemplate?: string
  rechargeCancelTitleTemplate?: string
  rechargeCancelContentTemplate?: string
  withdrawPendingOrderIds?: number[]
  rechargeLastPollText?: string
  newUserPushEnabled?: boolean
  newUserPushTime?: string
  newUserPushLastSlot?: string
  newUserPushTitle?: string
  newUserPushContent?: string
  newUserPushLastRunText?: string
  batchUserPushRecipients?: string
  batchUserPushTitle?: string
  batchUserPushContent?: string
  batchUserPushLastRunText?: string
  userPushTasks?: any[]
  videoPointConfig?: any
  videoPointLastRunText?: string
  /** Tab 1 分站点独立脚本配置（201 / 106 各自独立开关、模板、任务与日志；旧版顶层字段仅迁移给 201） */
  tab1SiteConfigs?: Record<string, Tab1SitePersistedConfig>
  /** Tab 1 隐秘自动登录凭据（201 / 106 分开存储，密码与谷歌验证码密钥经 safeStorage 加密，不回传渲染进程） */
  tab1AutoLoginBySite?: Record<string, Tab1StoredAutoLoginConfig>
  // Tab 2 持久化状态
  tab2ScriptEnabled?: boolean
  tab2LastRunText?: string
  tab2Logs?: any[]
  // Tab 3 持久化状态
  tab3Notes?: string
  tab3QueryConfig?: any
  tab3AnalysisCacheVersion?: string
  tab3AnalysisHistory?: any[]
  tab3DailyOpHistory?: any[]
  tab3DataCategoryHistory?: any[]
  tab3RechargeChannelHistory?: any[]
  tab3SiteCaches?: Record<string, Tab3SitePersistedCache>
  // Tab 5 持久化状态
  tab5AutoSyncEnabled?: boolean
  tab5RetentionDays?: number
  tab5DailyOpSyncTime?: string
  tab5DailyOpLastSyncDate?: string
  tab5DailyOpLastSyncText?: string
  tab5SiteConfigs?: Record<string, Tab5SitePersistedConfig>
  // Tab 5 AI 数据分析：*Enc 为 safeStorage 加密后的 base64，系统不支持加密时退回 *Plain
  // 201 / 106 各一份，存在 tab5AiConfigBySite；tab5AiConfig 是分站点之前的旧配置，只用于迁移
  tab5AiConfigBySite?: Record<string, Tab5StoredAiConfig>
  tab5AiConfig?: Tab5StoredAiConfig
  // Tab 5 Telegram AI 机器人：201 / 106 各一个机器人；tab5TelegramConfig 是旧配置，只迁移给 201
  tab5TelegramConfigBySite?: Record<string, Tab5StoredTelegramConfig>
  tab5TelegramConfig?: Tab5StoredTelegramConfig
  // Tab 5 群报表 AI 分析机器人（专门分析表格，Token 要和问答机器人分开；分析规则放在 userData/tab5-report-bot/rules 文件里）
  tab5ReportBot?: Tab5StoredReportBotConfig
  // Tab 5 本地 AI 模型（llama-server + GGUF），两个站点共用
  tab5LocalAi?: Partial<import('../tabs/tab5/aiProviders/localProvider').LocalAiConfig>
  // Tab 5 数据共享服务：让别的电脑的 Tab6 连本机数据库（只读）；密码加密方式同上
  tab5ShareServer?: {
    enabled?: boolean
    port?: number
    passwordEnc?: string
    passwordPlain?: string
  }
  // Tab 5 会员自动对账：按站点记录「整天拉过、没发现缺漏」的注册日 → 当时的远端 / 本地条数（两者都没变就跳过，不再整天重拉）
  tab5UsersNoGainDays?: Record<string, Record<string, { remote: number; local: number }>>
  // Tab 6 远程数据查看：连接的对方电脑地址与访问密码
  tab6RemoteConfig?: {
    serverUrl?: string
    passwordEnc?: string
    passwordPlain?: string
    siteId?: string
    /** 断开远程后改看本机 Tab5 的数据 */
    useLocal?: boolean
  }
  // 应用自更新服务器地址（不填用 appUpdater.ts 里的默认地址）
  appUpdateUrl?: string
  // 软件锁：密码为 scrypt「salt:hash」；超时分钟数 0 = 不自动锁；locked 记录退出时是否锁着
  appLockPasswordHash?: string
  // 软件锁设置里勾掉、不在顶部显示的标签（改动需要输入软件锁密码）
  appLockHiddenTabs?: string[]
  appLockTimeoutMinutes?: number
  appLockLocked?: boolean
}

export interface Tab1StoredAutoLoginConfig {
  enabled?: boolean
  username?: string
  passwordEnc?: string
  passwordPlain?: string
  totpSecretEnc?: string
  totpSecretPlain?: string
}

export interface Tab5StoredAiConfig {
  provider?: 'openai' | 'claude' | 'codex'
  baseUrl?: string
  model?: string
  claudeModel?: string
  codexModel?: string
  codexPath?: string
  extraNotes?: string
  /** 推理强度：low / medium / high / max */
  effort?: string
  apiKeyEnc?: string
  apiKeyPlain?: string
  claudeKeyEnc?: string
  claudeKeyPlain?: string
}

// Bot Token 加密方式同上；users 为授权名单
export interface Tab5StoredTelegramConfig {
  enabled?: boolean
  tokenEnc?: string
  tokenPlain?: string
  users?: import('../tabs/tab5/telegramBot').TgUser[]
}

export interface Tab5StoredReportBotConfig {
  enabled?: boolean
  tokenEnc?: string
  tokenPlain?: string
  targetChatId?: string
  sourceChatIds?: string
  autoAnalyze?: boolean
  autoSend?: boolean
  aiSiteId?: string
  maxChars?: number
  /** 允许在配置的群里 @机器人 提问（默认开） */
  qaEnabled?: boolean
  /** 每日 AI 日报（默认开）、时间 HH:MM（UTC+7，默认 00:32）、站点、最近一次定时跑的日期 */
  digestEnabled?: boolean
  digestTime?: string
  digestSites?: string[]
  digestLastRun?: string
  chats?: Record<string, import('../tabs/tab5/reportBot').RbChat>
}

function getConfigPath(): string {
  return path.join(app.getPath('userData'), 'browser-config.json')
}

export function readConfig(): PersistedBrowserConfig {
  try {
    const configPath = getConfigPath()
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf-8')) || {}
    }
  } catch (err) {
    console.error('[ConfigStore] Failed to read config:', err)
  }
  return {}
}

export function writeConfig(patch: Partial<PersistedBrowserConfig>): void {
  try {
    const configPath = getConfigPath()
    const current = readConfig()
    const next = { ...current, ...patch }
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf-8')
  } catch (err) {
    console.error('[ConfigStore] Failed to write config:', err)
  }
}

export function formatNowTimeText(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

