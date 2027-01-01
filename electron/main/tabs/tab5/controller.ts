import fs from 'node:fs'
import path from 'node:path'
import { app, dialog, session, type WebContentsView } from 'electron'
import { readConfig, writeConfig, type Tab5SitePersistedConfig } from '../../core/configStore'
import { getTab1SiteProfile, isSiteAllowed, type Tab1SiteId, type Tab1SiteProfile } from '../tab1/config'
import { executeTab2EncryptedRequest } from '../tab2/transportCrypto'
import {
  TAB5_BACKFILL_PAGES_PER_TICK,
  TAB5_DEFAULT_SYNC_WINDOW_DAYS,
  TAB5_PAGE_DELAY_MS,
  TAB5_PATRON_DEFAULT_AGENT_ID,
  TAB5_PATRON_SERVER_PAGE_SIZE,
  TAB5_RETENTION_DAYS,
  TAB5_SOURCE_CONCURRENCY,
  TAB5_SYNC_INTERVAL_MS,
  TAB5_SYNC_SOURCES,
  type Tab5SyncSource,
} from './config'
import {
  Tab5Database,
  type Tab5DailyOpReportRecord,
  type Tab5PatronRecord,
  type Tab5RechargeRecord,
  type Tab5ResyncTask,
  type Tab5RewardRecord,
  type Tab5SyncStateRow,
  type Tab5UserRecord,
  type Tab5WithdrawRecord,
} from './database'
import { streamParseUserReportExcel } from './userExcelImporter'
import { streamParseRewardExcel } from './rewardExcelImporter'
import { parseXlsxBufferToRows } from '../tab4/controller'
import { parseXlsxAllSheets } from '../tab2/ppBetLimitHelper'
import { normalizeSource, pageRecallClaims, type RecallDistributionRepository } from './db/repositories/recallDistributionRepository'
import type { WithdrawFlowGame, WithdrawFlowStart } from './db/repositories/withdrawFlowRepository'
import type { BetRatioSourceRow } from './db/analytics/betRatioAnalytics'
import type { RetentionKind } from './db/analytics/rechargeTierAnalytics'
import type { UserDailyBetRecord } from './db/repositories/userDailyBetRepository'
import type { Tab5AiContext } from './aiAnalyst'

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

export interface Tab5StatePayload {
  siteId: Tab1SiteId
  siteLabel: string
  agentId: number
  otherSiteSummary?: Tab5SiteSyncSummary
  isAutoSyncEnabled: boolean
  isSyncing: boolean
  resyncingSource: Tab5SyncSource | ''
  statusText: string
  lastSyncTimeText: string
  nextSyncAt: number
  retentionDays: number
  windowStartDate: string
  windowEndDate: string
  dbPath: string
  dbSizeBytes: number
  tableCounts: Record<Tab5SyncSource, number>
  // 同步窗口内的本地条数（口径与远端 totalRemote 一致，用于判断数据是否缺漏）
  windowCounts: Record<Tab5SyncSource, number>
  dailyOpCount: number
  // 渠道统计 channel_stats：按天同步，没有远端总数，用本地覆盖的日期范围与缺失天数判断完整性
  channelStats: {
    count: number
    dayCount: number
    minDate: string
    maxDate: string
    missingDays: number
    isSyncing: boolean
    lastSyncText: string
    lastError: string
  }
  dailyOpSyncTime: string
  dailyOpLastSyncText: string
  isSyncingDailyOp: boolean
  /** 会员当日投注：拉过多少天、正在拉的进度（空 = 没在拉） */
  userBetDays: number
  userBetSyncText: string
  syncStates: Record<Tab5SyncSource, Tab5SyncStateRow>
  // 未完成的按日期段重同步（停止/报错/关闭应用时保留）
  pendingResyncs: Partial<Record<Tab5SyncSource, Tab5ResyncTask>>
  logs: Tab5SyncLogItem[]
}

// rewards 对账 / 重同步按「天 × 大类 taskType」分桶拉取（单天总数会超过接口 offset 上限）
const REWARD_SPLIT_TYPES = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]
// 增量翻页判断：当前页最后 N 条都已入库（优惠明细还要求状态无变化）即认为已追平，不再翻下一页
const INCREMENTAL_TAIL_ROWS = 20
// /rewardRecord/list 后端 offset 硬上限：offset >= 10000 时始终返回 offset=10000 那一页，单次查询最多只能翻到 10000 条
const REWARD_OFFSET_CAP = 10000

// 渠道统计（/register/channel/static/list）：单页上限，一天的渠道数远小于它，一次拿完
const CHANNEL_STATS_PAGE_SIZE = 500
/** 超级加倍档次：Tab6 打开召回赠送时，距上次同步超过这个时间才重拉后台 */
const SUPER_DOUBLE_SYNC_INTERVAL_MS = 10 * 60_000
// 后台约 00:24 (UTC+7) 生成前一天的最终数据，过了这个时间再刷新最近几天
const CHANNEL_STATS_REFRESH_TIME = '00:40'
const CHANNEL_STATS_REFRESH_DAYS = 3
// 首次补拉的历史天数，以及每轮最多补几天（避免拖慢同步周期）
const CHANNEL_STATS_BACKFILL_DAYS = 150
const CHANNEL_STATS_BACKFILL_PER_CYCLE = 30

// 游戏输赢统计（/gameStat/listSummary?groupBy=game_id）：仅支持按天汇总，单日约 250 款游戏，500 一页即可拉完
const GAME_STATS_PAGE_SIZE = 500
const GAME_STATS_REFRESH_TIME = '00:40'
const GAME_STATS_REFRESH_DAYS = 3
const GAME_STATS_BACKFILL_DAYS = 90
const GAME_STATS_BACKFILL_PER_CYCLE = 15

// 提现前流水：每轮最多处理几笔新提现（每笔请求 2 次后台接口）
const WITHDRAW_FLOW_PER_CYCLE = 30

// 首充养客统计快照生成时间 (UTC+7)：过了这个时间才生成昨天的快照
const PATRON_SNAPSHOT_TIME = '12:00'
// 首充养客统计快照从这一天开始记录（2026-11-30 12:00 生成第一份），更早的日期不补
const PATRON_SNAPSHOT_START_DATE = '2026-11-29'

/** 优惠明细「小类同步」要同步的活动领取小类：打码 / 自定义活动 / 抢红包 / 签到 / 救援金 / 幸运注单 / 分享转盘 / 回归彩金 */
const ACTIVITY_SON_TYPES = [8, 11, 12, 13, 15, 16, 17, 55]
/** 优惠明细「小类同步」要同步的任务中心-每日小类 */
const DAILY_TASK_SON_TYPES = [29, 31, 36]

/**
 * 优惠明细小类 taskSonType：后台列表里经常只给中文名（不给数字），按名字映射成小类 ID，认不出的为 0。
 * 名字与 ID 的对应来自本地「小类同步」按 taskSonType 筛选查到的记录
 */
const REWARD_SON_NAME_TO_ID: [string, number][] = [
  ['天降宝箱', 53],
  ['神秘彩金宝箱', 53],
  ['超级加倍', 52],
  ['自定义活动', 11],
  ['抢红包活动', 12],
  ['签到活动', 13],
  ['救援金活动', 15],
  ['分享转盘活动', 17],
  ['幸运注单', 16],
  ['回归彩金', 55],
  ['打码', 8],
  ['每日累计充值', 29],
  ['每日累计有效投注', 31],
  ['每日累计亏损', 36],
]
function parseRewardSonType(raw: any): number {
  if (Number(raw) > 0) return Number(raw)
  const s = String(raw ?? '').trim()
  if (!s) return 0
  for (const [name, id] of REWARD_SON_NAME_TO_ID) if (s.includes(name)) return id
  return 0
}

/** 提现转账方式：后台 financeAuditWithdrawType 1 自动转账、2 手动；没给数字时看中文文案，都没有为 0 */
function parseFinanceWithdrawType(w: any): number {
  const n = Number(w?.financeAuditWithdrawType)
  if (n === 1 || n === 2) return n
  const s = String(w?.financeAuditWithdrawTypeFormatter ?? w?.financeAuditWithdrawTypeName ?? '')
  if (s.includes('自动')) return 1
  if (s.includes('手动') || s.includes('人工')) return 2
  return 0
}

function getUtc7HHMM(): string {
  const d = new Date(Date.now() + 7 * 3600 * 1000)
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function getUtc7DateString(offsetDays = 0): string {
  const utc7Ms = Date.now() + 7 * 3600 * 1000 + offsetDays * 86400 * 1000
  const d = new Date(utc7Ms)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

/**
 * 窗口 2 养客接口节流（全局共享：多站点、多个同步任务同时拉也排队）。
 * 后端限流会返回 code 10043「请求太频繁」（实测 1.5 秒 1 个仍会触发，限额按账号算，窗口 2/3 也占用）：
 * 触发后间隔 ×1.5（最多 15 秒）；连续成功 30 次才缩短 10%，最低 PATRON_MIN_INTERVAL_MS，避免很快又撞上限流。
 */
const PATRON_MIN_INTERVAL_MS = 2000
const PATRON_MAX_INTERVAL_MS = 15000
const PATRON_SPEEDUP_AFTER = 30
const patronThrottle = {
  intervalMs: PATRON_MIN_INTERVAL_MS,
  nextAt: 0,
  okStreak: 0,
  chain: Promise.resolve() as Promise<void>,
}

function patronThrottleWait(): Promise<void> {
  const turn = patronThrottle.chain.then(async () => {
    const wait = patronThrottle.nextAt - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    patronThrottle.nextAt = Date.now() + patronThrottle.intervalMs
  })
  patronThrottle.chain = turn.catch(() => undefined)
  return turn
}

function patronThrottleOnSuccess(): void {
  patronThrottle.okStreak++
  if (patronThrottle.okStreak >= PATRON_SPEEDUP_AFTER) {
    patronThrottle.okStreak = 0
    patronThrottle.intervalMs = Math.max(PATRON_MIN_INTERVAL_MS, Math.round(patronThrottle.intervalMs * 0.9))
  }
}

function patronThrottleOnLimited(): void {
  patronThrottle.okStreak = 0
  patronThrottle.intervalMs = Math.min(PATRON_MAX_INTERVAL_MS, Math.round(patronThrottle.intervalMs * 1.5))
  patronThrottle.nextAt = Math.max(patronThrottle.nextAt, Date.now() + patronThrottle.intervalMs)
}

function addDaysToDate(dateStr: string, deltaDays: number): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`)
  if (!Number.isFinite(ms)) return dateStr
  const d = new Date(ms + deltaDays * 86400 * 1000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

function formatNowTimeText(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

function parseMoney(val: any, decimals = 2): number {
  if (val === null || val === undefined || val === '') return 0
  if (typeof val === 'number') return Number.isFinite(val) ? Number(val.toFixed(decimals)) : 0
  const cleaned = String(val).replace(/[,%\s]/g, '')
  const n = Number(cleaned)
  return Number.isFinite(n) ? Number(n.toFixed(decimals)) : 0
}

function parseTimestampMs(raw: any): number {
  if (raw === null || raw === undefined || raw === '') return 0
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 1e12) return Math.floor(raw)
    if (raw > 1e9) return Math.floor(raw * 1000)
    return 0
  }
  const str = String(raw).trim()
  if (!str) return 0
  if (/^\d{13}$/.test(str)) return Number(str)
  if (/^\d{10}$/.test(str)) return Number(str) * 1000
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    const parsed = Date.parse(str.slice(0, 19).replace(' ', 'T') + '+07:00')
    if (Number.isFinite(parsed)) return parsed
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const parsed = Date.parse(str + 'T00:00:00+07:00')
    if (Number.isFinite(parsed)) return parsed
  }
  const fallback = Date.parse(str)
  return Number.isFinite(fallback) ? fallback : 0
}

/** 测试层级会员：照样入库，标记 is_test = 1，统计时排除 */
function isTestTierUser(u: any): boolean {
  return String(u?.userTierName ?? u?.tierName ?? '').trim().includes('测试')
}

function formatDateFromTsOrText(ts: number, rawText?: any): string {
  const text = String(rawText || '').trim()
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(text)
  if (m) return m[1]
  if (ts > 0) {
    const d = new Date(ts + 7 * 3600 * 1000)
    const yyyy = d.getUTCFullYear()
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(d.getUTCDate()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
  }
  return ''
}

function formatTimeText(raw: any, ts: number): string {
  const text = String(raw ?? '').trim()
  if (text && !/^\d{10,13}$/.test(text)) return text
  if (ts > 0) {
    const d = new Date(ts + 7 * 3600 * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
      d.getUTCHours()
    )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  }
  return ''
}

/** 充值 / 提现列表的时间段参数：传日期（YYYY-MM-DD）按整天，传到秒（YYYY-MM-DD HH:mm:ss）原样用（查缺补漏按时间段二分） */
function rangeStartText(d: string): string {
  return d.length > 10 ? d : `${d} 00:00:00`
}
function rangeEndText(d: string): string {
  return d.length > 10 ? d : `${d} 23:59:59`
}

/** 充值 / 提现单下单后超过这么久仍是「支付中 / 审核中 / 补单中」，才按订单号复查最新状态 */
const STALE_PENDING_MIN_AGE_MS = 60 * 60 * 1000

/** 充值 / 提现查缺补漏：后台条数 ≤ 这么多页就整段拉，不再往下拆 */
const ORDER_RECONCILE_LEAF_PAGES = 3

/** 同步时后台接口异常的重试次数和间隔 */
const TAB1_RETRY_TIMES = 3
const TAB1_RETRY_DELAY_MS = 1000

/** 后台接口成功返回 */
function isRespOk(resp: any): boolean {
  return !!resp && (resp.code === 200 || resp.code === 0 || resp.success === true)
}

/** 在常见的分页结构里找数据行：data.result / data.list / data.rows / rows / list / data 本身是数组 */
function findRespRows(resp: any): any[] | null {
  const d = resp?.data
  for (const v of [d?.result, d?.list, d?.rows, d?.records, resp?.rows, resp?.list, resp?.result, d]) {
    if (Array.isArray(v)) return v
  }
  return null
}

/** 按候选字段名取金额，取不到再按字段名正则找（排除比例、次数类字段）；都没有返回 null */
function pickMoney(row: any, keys: string[], re?: RegExp): number | null {
  if (!row || typeof row !== 'object') return null
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && row[k] !== '') return parseMoney(row[k])
  }
  if (re) {
    for (const [k, v] of Object.entries(row)) {
      if (!re.test(k) || /rate|ratio|percent|count|times|num|formatter/i.test(k)) continue
      if (v === null || v === '' || typeof v === 'object' || typeof v === 'boolean') continue
      if (Number.isFinite(Number(String(v).replace(/[,\s]/g, '')))) return parseMoney(v)
    }
  }
  return null
}

/** 投注充值比：每页条数、最多页数、一次查询最多等多久（再久就先回进度）、拉完缓存多久 */
const BET_RATIO_PAGE_SIZE = 500
/** 会员当日投注最多往回拉多少天（够算上个月的月俸禄） */
const USER_BET_MAX_DAYS = 62
const BET_RATIO_MAX_PAGES = 400
const BET_RATIO_WAIT_MS = 40_000
const BET_RATIO_CACHE_MS = 10 * 60_000
/** 赠送领取分页：整段结果缓存多久（翻页 / 换筛选不重算） */
const RECALL_CLAIMS_CACHE_MS = 60_000
interface BetRatioJob {
  fetched: number
  total: number
  rows: BetRatioSourceRow[]
  granularity: 'time' | 'day'
  doneAt: number
  error: string
  promise: Promise<void>
}

const VALID_BET_KEYS = ['validBetAmount', 'validBet', 'validBetMoney', 'effectiveBet', 'effectiveBetAmount', 'validAmount']
const VALID_BET_RE = /valid.*bet|bet.*valid|effective/i
const BET_KEYS = ['betAmount', 'betMoney', 'totalBet', 'totalBetAmount', 'bet']
const BET_RE = /^(total)?bet(amount|money)?$/i
const WIN_LOSS_KEYS = ['winLoss', 'winLose', 'profitLoss', 'userWinLoss', 'netWin', 'profit', 'winLossAmount']
const WIN_LOSS_RE = /win.*los|profit|winlose|netwin/i

export class Tab5Controller {
  public readonly siteProfile: Tab1SiteProfile
  private notifyRenderer: (channel: string, payload: any) => void
  private tab1ViewGetter: () => WebContentsView | null
  private tokenResolver: () => Promise<string>
  private onStateChanged?: (siteId: Tab1SiteId) => void
  private autoLoginTrigger?: (reason: string) => Promise<{ ok: boolean; message: string }>
  /** 投注充值比：按日期范围拉后台会员综合报表的任务（拉完缓存一会儿） */
  private betRatioJobs = new Map<string, BetRatioJob>()
  /** 已经提示过「超过 offset 上限」的桶（天|桶|条数），同一桶不重复提示 */
  private rewardCapWarned = new Set<string>()
  /** 领取状态对账：整桶重拉后仍对不上的「领取日|大类|远端条数|远端金额」，远端不变就不再重拉 */
  private rewardClaimNoGain = new Set<string>()
  /** 充值 / 提现单入库时状态（状态 / 成功标记 / 到账金额）有变化的累计条数，用来算某一步更新了几条状态 */
  private orderStatusChangedTotal = 0
  /** 充值 / 提现「完成时间窗口」增量下一轮的起点（毫秒）：上一轮拉到的时间点 − 5 分钟 */
  private orderWindowFromTs: Partial<Record<'recharges' | 'withdraws', number>> = {}
  /** 充值 / 提现最近几天自动对账：对完时的远端条数，没变化就不再对 */
  private orderReconcileCache = new Map<string, number>()
  /** 超过 offset 上限、已经拉过一遍的「天|大类」：自动对账不再重复拉（存在 userData，重启也记得），读的时候才加载 */
  private rewardCapDone: Set<string> | null = null

  private rewardCapDonePath(): string {
    return path.join(app.getPath('userData'), `tab5-reward-cap-done-${this.siteProfile.id}.json`)
  }

  private getRewardCapDone(): Set<string> {
    if (!this.rewardCapDone) {
      try {
        const list = JSON.parse(fs.readFileSync(this.rewardCapDonePath(), 'utf8'))
        this.rewardCapDone = new Set(Array.isArray(list) ? list.map(String) : [])
      } catch {
        this.rewardCapDone = new Set()
      }
    }
    return this.rewardCapDone
  }

  private markRewardCapDone(day: string, tType: number, label: string, remoteTotal: number): void {
    const set = this.getRewardCapDone()
    const key = `${day}|${tType}`
    if (set.has(key)) return
    set.add(key)
    try {
      fs.writeFileSync(this.rewardCapDonePath(), JSON.stringify([...set].sort()))
    } catch {}
    this.pushLog(true, `[${label}] ${day} 大类${tType} 共 ${remoteTotal} 条超过接口上限，已拉完能拉到的部分，之后自动对账不再重复拉这一天这一类`)
  }
  private otherSiteSummaryGetter?: () => Tab5SiteSyncSummary | undefined
  private db: Tab5Database

  private isAutoSyncEnabled = false
  private isSyncing = false
  private resyncingSource: Tab5SyncSource | '' = ''
  private shouldStopCurrentCycle = false
  private syncTimer: NodeJS.Timeout | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private dailyOpScheduleTimer: NodeJS.Timeout | null = null
  private nextSyncAt = 0
  private retentionDays = TAB5_RETENTION_DAYS
  private dailyOpSyncTime = '00:30'
  private dailyOpLastSyncDate = ''
  private dailyOpLastSyncText = '尚未同步'
  private isSyncingDailyOp = false
  /** 会员每日投注（活动预测用）正在拉 / 拉到哪天 */
  private userBetSyncing: Promise<void> | null = null
  private userBetSyncText = ''
  /** 会员历史总打码底数（VIP 升级用）正在拉 */
  private baselineSyncing: Promise<void> | null = null
  private baselineText = ''
  private baselineError = ''
  private statusText = `待启动（点击「启动定时拉取」每 ${TAB5_SYNC_INTERVAL_MS / 60_000} 分钟自动同步）`
  private lastSyncTimeText = '尚未同步'
  private logs: Tab5SyncLogItem[] = []
  private activeSourceStatus = new Map<Tab5SyncSource, string>()
  // 自动对账缓存：区间 -> 上次对账完成时的远端 total，远端不变则跳过，避免本地多出记录时反复重拉
  private autoReconcileCache = new Map<string, number>()
  /**
   * 会员按注册日整天拉过一遍、没发现缺漏的日期 → 当时远端 / 本地条数。
   * 自动对账时两者都没变就跳过该日，避免每轮整天重拉；存到配置里，重启后依然有效
   */
  private usersNoGainMemo = new Map<string, { remote: number; local: number }>()

  private isUsersDayNoGain(day: string, remote: number): boolean {
    const memo = this.usersNoGainMemo.get(day) || readConfig().tab5UsersNoGainDays?.[this.siteProfile.id]?.[day]
    const skip = !!memo && memo.remote === remote && memo.local === this.db.users.countByRegisterDay(day, day)
    if (skip) this.updateSourceStatus('users', `[会员列表] ${day} 已整天对过账且条数未变，跳过`)
    return skip
  }

  private markUsersDayNoGain(day: string, remote: number): void {
    const entry = { remote, local: this.db.users.countByRegisterDay(day, day) }
    this.usersNoGainMemo.set(day, entry)
    const all = { ...(readConfig().tab5UsersNoGainDays || {}) }
    const site = { ...(all[this.siteProfile.id] || {}) }
    site[day] = entry
    // 只保留近 30 天，自动对账只看最近 7 天
    const cutoff = getUtc7DateString(-30)
    for (const d of Object.keys(site)) if (d < cutoff) delete site[d]
    all[this.siteProfile.id] = site
    writeConfig({ tab5UsersNoGainDays: all })
  }
  // 渠道统计：已刷新最近几天的日期；本次运行中已尝试补拉过的历史日期（远端没数据的日期不重复请求）
  private channelStatsRefreshedDay = ''
  private channelStatsBackfillTried = new Set<string>()
  private isSyncingChannelStats = false
  private stopChannelStats = false
  private channelStatsLastSyncText = '尚未同步'
  private channelStatsLastError = ''
  // 游戏每日输赢统计：已刷新最近几天的日期；本次运行中已尝试补拉过的历史日期
  private gameStatsRefreshedDay = ''
  private gameStatsBackfillTried = new Set<string>()

  private updateSourceStatus(source: Tab5SyncSource, text: string): void {
    if (text) {
      this.activeSourceStatus.set(source, text)
    } else {
      this.activeSourceStatus.delete(source)
    }
    if (this.activeSourceStatus.size > 0) {
      this.statusText = `并发${TAB5_SOURCE_CONCURRENCY}: ${Array.from(
        this.activeSourceStatus.values()
      ).join(' | ')}`
    }
    this.broadcastState()
  }

  private readSiteConfig(): Tab5SitePersistedConfig {
    const persisted = readConfig()
    if (this.siteProfile.id === '201') {
      return {
        autoSyncEnabled: persisted.tab5AutoSyncEnabled,
        retentionDays: persisted.tab5RetentionDays,
        dailyOpSyncTime: persisted.tab5DailyOpSyncTime,
        dailyOpLastSyncDate: persisted.tab5DailyOpLastSyncDate,
        dailyOpLastSyncText: persisted.tab5DailyOpLastSyncText,
      }
    }
    const siteCfg = persisted.tab5SiteConfigs?.[this.siteProfile.id] || {}
    return {
      // 默认跟随主站自动同步开关，确保双库后台同时同步
      autoSyncEnabled:
        typeof siteCfg.autoSyncEnabled === 'boolean'
          ? siteCfg.autoSyncEnabled
          : persisted.tab5AutoSyncEnabled === true,
      retentionDays: siteCfg.retentionDays,
      dailyOpSyncTime: siteCfg.dailyOpSyncTime || persisted.tab5DailyOpSyncTime,
      dailyOpLastSyncDate: siteCfg.dailyOpLastSyncDate,
      dailyOpLastSyncText: siteCfg.dailyOpLastSyncText,
    }
  }

  private writeSiteConfig(patch: Partial<Tab5SitePersistedConfig>): void {
    if (this.siteProfile.id === '201') {
      const mapped: Record<string, any> = {}
      if (patch.autoSyncEnabled !== undefined) mapped.tab5AutoSyncEnabled = patch.autoSyncEnabled
      if (patch.retentionDays !== undefined) mapped.tab5RetentionDays = patch.retentionDays
      if (patch.dailyOpSyncTime !== undefined) mapped.tab5DailyOpSyncTime = patch.dailyOpSyncTime
      if (patch.dailyOpLastSyncDate !== undefined) {
        mapped.tab5DailyOpLastSyncDate = patch.dailyOpLastSyncDate
      }
      if (patch.dailyOpLastSyncText !== undefined) {
        mapped.tab5DailyOpLastSyncText = patch.dailyOpLastSyncText
      }
      writeConfig(mapped)
      return
    }
    const persisted = readConfig()
    const nextMap = { ...(persisted.tab5SiteConfigs || {}) }
    nextMap[this.siteProfile.id] = {
      ...(nextMap[this.siteProfile.id] || {}),
      ...patch,
    }
    writeConfig({ tab5SiteConfigs: nextMap })
  }

  constructor(
    notifyRenderer: (channel: string, payload: any) => void,
    tab1ViewGetter: () => WebContentsView | null,
    tokenResolver?: () => Promise<string>,
    options?: {
      siteProfile?: Tab1SiteProfile
      onStateChanged?: (siteId: Tab1SiteId) => void
      otherSiteSummaryGetter?: () => Tab5SiteSyncSummary | undefined
      /** 遇到 401 Unauthorized / Cookie 失效时自动触发该站点的自动登录 */
      autoLoginTrigger?: (reason: string) => Promise<{ ok: boolean; message: string }>
      /** 只给窗口 6 调后台接口用（打包隐藏了 Tab5 时）：不跑定时任务、不自动同步 */
      backendOnly?: boolean
    }
  ) {
    this.siteProfile = options?.siteProfile || getTab1SiteProfile('201')
    this.notifyRenderer = notifyRenderer
    this.tab1ViewGetter = tab1ViewGetter
    this.tokenResolver = tokenResolver || (async () => '')
    this.onStateChanged = options?.onStateChanged
    this.otherSiteSummaryGetter = options?.otherSiteSummaryGetter
    this.autoLoginTrigger = options?.autoLoginTrigger
    const dbPath = path.join(app.getPath('userData'), this.siteProfile.dbFileName)
    this.db = new Tab5Database(dbPath)

    const siteCfg = this.readSiteConfig()
    if (
      typeof siteCfg.dailyOpSyncTime === 'string' &&
      /^([01]\d|2[0-3]):([0-5]\d)$/.test(siteCfg.dailyOpSyncTime)
    ) {
      this.dailyOpSyncTime = siteCfg.dailyOpSyncTime
    }
    if (typeof siteCfg.dailyOpLastSyncDate === 'string') {
      this.dailyOpLastSyncDate = siteCfg.dailyOpLastSyncDate
    }
    if (typeof siteCfg.dailyOpLastSyncText === 'string' && siteCfg.dailyOpLastSyncText) {
      this.dailyOpLastSyncText = siteCfg.dailyOpLastSyncText
    }
    if (
      typeof siteCfg.retentionDays === 'number' &&
      Number.isFinite(siteCfg.retentionDays) &&
      siteCfg.retentionDays >= 0
    ) {
      this.retentionDays = Math.floor(siteCfg.retentionDays)
    }
    // 这个包不能看的站点 / 只调后台接口：不跑定时任务、不同步
    if (!isSiteAllowed(this.siteProfile.id) || options?.backendOnly) return
    this.startDailyOpScheduler()
    if (siteCfg.autoSyncEnabled === true) {
      const startupDelayMs = this.siteProfile.id === '201' ? 5000 : 8000
      this.isAutoSyncEnabled = true
      this.statusText = `已恢复上次启动状态，${Math.round(startupDelayMs / 1000)} 秒后自动继续同步...`
      this.nextSyncAt = Date.now() + startupDelayMs
      this.pushLog(true, `[${this.siteProfile.id}站点] 检测到已开启定时拉取，即将自动恢复同步`)
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null
        if (!this.isAutoSyncEnabled) return
        this.nextSyncAt = Date.now() + TAB5_SYNC_INTERVAL_MS
        void this.runSyncCycle('auto_start')
        this.syncTimer = setInterval(() => {
          if (!this.isAutoSyncEnabled) return
          this.nextSyncAt = Date.now() + TAB5_SYNC_INTERVAL_MS
          void this.runSyncCycle('timer')
        }, TAB5_SYNC_INTERVAL_MS)
      }, startupDelayMs)
    }
  }

  /** 手动把会员标成测试层级（只改本地库，不改后台）：之后优惠彩金拆解、报表二都排除他 */
  public markUserAsTest(keyword: string) {
    const res = this.db.users.markAsTest(keyword)
    if (res.ok && res.user) {
      this.pushLog(true, `[${this.siteProfile.id}站点] 已把会员 ${res.user.account || res.user.userId}（ID ${res.user.userId}）标为测试层级`)
    }
    return res
  }

  public getSiteSummary(): Tab5SiteSyncSummary {
    const c = this.db.maintenance.getCounts()
    const totalRows =
      (c.users || 0) + (c.recharges || 0) + (c.withdraws || 0) + (c.rewards || 0) + (c.patrons || 0)
    return {
      siteId: this.siteProfile.id,
      shortLabel: this.siteProfile.shortLabel,
      isAutoSyncEnabled: this.isAutoSyncEnabled,
      isSyncing: this.isSyncing,
      lastSyncTimeText: this.lastSyncTimeText,
      totalRows,
    }
  }

  private getSyncWindowDays(): number {
    return this.retentionDays > 0 ? this.retentionDays : TAB5_DEFAULT_SYNC_WINDOW_DAYS
  }

  public getPayload(): Tab5StatePayload {
    const winDays = this.getSyncWindowDays()
    const windowStartDate = getUtc7DateString(-winDays)
    const windowEndDate = getUtc7DateString(0)
    return {
      siteId: this.siteProfile.id,
      siteLabel: this.siteProfile.label,
      agentId: this.siteProfile.agentId,
      otherSiteSummary: this.otherSiteSummaryGetter?.(),
      isAutoSyncEnabled: this.isAutoSyncEnabled,
      isSyncing: this.isSyncing,
      resyncingSource: this.resyncingSource,
      statusText: this.statusText,
      lastSyncTimeText: this.lastSyncTimeText,
      nextSyncAt: this.nextSyncAt,
      retentionDays: this.retentionDays,
      windowStartDate,
      windowEndDate,
      dbPath: this.db.dbPath,
      dbSizeBytes: this.db.maintenance.getDbSizeBytes(),
      tableCounts: this.db.maintenance.getCounts(),
      windowCounts: this.db.maintenance.getWindowCounts(windowStartDate, windowEndDate),
      dailyOpCount: this.db.dailyOp.count(),
      channelStats: this.getChannelStatsStatus(),
      dailyOpSyncTime: this.dailyOpSyncTime,
      dailyOpLastSyncText: this.dailyOpLastSyncText,
      isSyncingDailyOp: this.isSyncingDailyOp,
      userBetDays: this.db.userDailyBets.countDays(),
      userBetSyncText: this.userBetSyncing ? this.userBetSyncText || '正在拉会员当日投注' : '',
      syncStates: this.db.syncState.getAll(),
      pendingResyncs: this.db.resyncTasks.getAll(),
      logs: this.logs,
    }
  }

  public setRetentionDays(days: number): Tab5StatePayload {
    const parsed = Number(days)
    const nextDays = Number.isFinite(parsed) && parsed > 0 ? Math.min(3650, Math.floor(parsed)) : 0
    this.retentionDays = nextDays
    this.writeSiteConfig({ retentionDays: nextDays })
    this.pushLog(
      true,
      nextDays === 0
        ? '已设置数据保留策略：永久保存（不自动删除历史数据）'
        : `已设置数据保留策略：充提/优惠保留近 ${nextDays} 天（会员永久保存）`
    )
    this.broadcastState()
    return this.getPayload()
  }

  private startDailyOpScheduler(): void {
    if (this.dailyOpScheduleTimer) {
      clearInterval(this.dailyOpScheduleTimer)
      this.dailyOpScheduleTimer = null
    }
    this.dailyOpScheduleTimer = setInterval(() => {
      if (this.isSyncingDailyOp) return
      const today = getUtc7DateString(0)
      const nowHHMM = getUtc7HHMM()
      if (nowHHMM >= this.dailyOpSyncTime && this.dailyOpLastSyncDate !== today) {
        void this.syncDailyOpReports({ triggerLabel: `定时 ${this.dailyOpSyncTime}` })
      }
    }, 30 * 1000)
  }

  public setDailyOpSyncTime(timeStr: string): Tab5StatePayload {
    const cleaned = String(timeStr || '').trim()
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(cleaned)) {
      throw new Error('同步时间格式必须为 HH:MM（例如 00:30）')
    }
    this.dailyOpSyncTime = cleaned
    this.writeSiteConfig({ dailyOpSyncTime: cleaned })
    this.pushLog(true, `已更新日运营报表每日自动同步时间为 ${cleaned} (UTC+7)`)
    this.broadcastState()
    return this.getPayload()
  }

  public async syncDailyOpReports(input?: {
    startDate?: string
    endDate?: string
    triggerLabel?: string
  }): Promise<{ ok: boolean; count: number; startDate: string; endDate: string; error?: string; state: Tab5StatePayload }> {
    const today = getUtc7DateString(0)
    const existingCount = this.db.dailyOp.count()
    const isScheduled = Boolean(input?.triggerLabel && input.triggerLabel.startsWith('定时'))
    const defaultLookback = existingCount === 0 ? -89 : isScheduled ? -3 : -29
    const startDate =
      input?.startDate && /^\d{4}-\d{2}-\d{2}$/.test(input.startDate)
        ? input.startDate
        : getUtc7DateString(defaultLookback)
    const endDate =
      input?.endDate && /^\d{4}-\d{2}-\d{2}$/.test(input.endDate) ? input.endDate : today
    const triggerLabel = input?.triggerLabel || '手动同步'

    if (this.isSyncingDailyOp) {
      return { ok: false, count: 0, startDate, endDate, error: '正在同步日运营报表，请稍候', state: this.getPayload() }
    }

    this.isSyncingDailyOp = true
    this.broadcastState()

    try {
      const ts = Date.now()
      const opUrl = `/report/operationalStatic/dailyOperationReport/list?offset=0&limit=120&currencyType=&startTime=${encodeURIComponent(
        startDate
      )}&endTime=${encodeURIComponent(endDate)}&_=${ts}`
      const retUrl = `/report/retentionStatic/rechargeRetention/list?offset=0&limit=120&currencyType=0&startTime=${encodeURIComponent(
        startDate
      )}&endTime=${encodeURIComponent(endDate)}&_=${ts + 1}`

      const [opResp, retResp] = await Promise.all([
        this.requestTab1Json({ pathnameAndSearch: opUrl, method: 'GET' }),
        this.requestTab1Json({ pathnameAndSearch: retUrl, method: 'GET' }),
      ])

      if (!opResp || opResp.code !== 200) {
        throw new Error(opResp?.msg || '日运营统计报表接口请求失败，请确认窗口 1 已登录')
      }

      const opList: any[] = Array.isArray(opResp.data?.list) ? opResp.data.list : []
      const retList: any[] =
        retResp && retResp.code === 200 && Array.isArray(retResp.data?.list)
          ? retResp.data.list
          : []

      const retentionMap = new Map<string, number>()
      for (const r of retList) {
        const d = String(r?.statisticDate || '').trim()
        if (d) {
          const cnt = Math.round(parseMoney(r?.firstRechargeAndRegisterUserCount ?? 0))
          retentionMap.set(d, cnt)
        }
      }

      // 并发探测每日测试层级彩金总额 (testTierFilter=1 仅测试层级, limit=1 轻量请求)
      const testGiftMap = new Map<string, number>()
      const validDates = opList
        .map((row) => String(row?.reportDate || '').trim())
        .filter(Boolean)
      let probeCursor = 0
      const probeWorker = async () => {
        while (probeCursor < validDates.length) {
          const d = validDates[probeCursor++]
          try {
            const url = `/rewardRecord/list?offset=0&limit=1&startTime=${encodeURIComponent(
              d
            )}&endTime=${encodeURIComponent(
              d
            )}&searchType=2&searchValue=&taskType=&currency=&taskSonType=&isGet=&timeType=2&testTierFilter=1&_=${Date.now()}`
            const resp = await this.requestTab1Json({ pathnameAndSearch: url, method: 'GET' }).catch(
              () => null
            )
            if (resp && resp.code === 200) {
              testGiftMap.set(d, parseMoney(resp.data?.totalPrizeNumFormat ?? 0))
            }
          } catch { }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(4, Math.max(1, validDates.length)) }, () => probeWorker())
      )

      const records: Tab5DailyOpReportRecord[] = []
      for (const row of opList) {
        const reportDate = String(row?.reportDate || '').trim()
        if (!reportDate) continue
        records.push({
          reportDate,
          currencyDesc: String(row.currencyDesc ?? '印尼盾'),
          accountBalance: parseMoney(row.accountBalance),
          balanceChange: parseMoney(row.balanceChange),
          channelUniqueIp: Math.round(parseMoney(row.channelLinkUniqueIpCount)),
          newAgents: Math.round(parseMoney(row.newAgents)),
          bigPlayers: Math.round(parseMoney(row.bigPlayers)),
          newMembersRegistered: Math.round(parseMoney(row.newMembersRegistered)),
          firstDepositMembers: Math.round(parseMoney(row.firstDepositMembers)),
          loginMembers: Math.round(parseMoney(row.loginMembers)),
          depositMembers: Math.round(parseMoney(row.depositMembers)),
          depositTimes: Math.round(parseMoney(row.depositTimes)),
          withdrawMembers: Math.round(parseMoney(row.withdrawMembers)),
          withdrawTimes: Math.round(parseMoney(row.withdrawTimes)),
          firstDepositAmount: parseMoney(row.firstDepositAmount),
          totalDeposit: parseMoney(row.totalDeposit),
          transferDeposit: parseMoney(row.transferDeposit),
          thirdPartyDeposit: parseMoney(row.thirdPartyDeposit),
          totalWithdraw: parseMoney(row.totalWithdraw),
          transferWithdraw: parseMoney(row.transferWithdraw),
          depositWithdrawDiff: parseMoney(row.depositWithdrawDiff),
          manualAdd: parseMoney(row.manualAdd),
          manualSub: parseMoney(row.manualSub),
          gameBetMembers: Math.round(parseMoney(row.gameBetMembers)),
          gameEffectiveBet: parseMoney(row.gameEffectiveBet),
          gameKillRate: String(row.gameKillRate ?? '0.00%'),
          gameProfitLoss: parseMoney(row.gameProfitLoss),
          gameBetSettlementNo: parseMoney(row.gameBetSettlementNo),
          gameCapital: parseMoney(row.gameCapital),
          betToDepositRatio: parseMoney(row.betToDepositRatio),
          commission: parseMoney(row.commission),
          giftTotal: parseMoney(row.giftTotal),
          testGiftTotal: testGiftMap.get(reportDate) ?? 0,
          activityRewards: parseMoney(row.activityRewards),
          vipBackwater: parseMoney(row.vipBackwater),
          vipRewards: parseMoney(row.vipRewards),
          rechargeGift: parseMoney(row.rechargeGift),
          firstRechargeAndRegisterCount: retentionMap.get(reportDate) ?? 0,
          rawUpdateTime: String(row.updateTime ?? ''),
        })
      }

      const upserted = this.db.dailyOp.upsert(records)
      this.dailyOpLastSyncDate = today
      this.dailyOpLastSyncText = `${today} ${formatNowTimeText()} (${upserted}天)`
      this.writeSiteConfig({
        dailyOpLastSyncDate: this.dailyOpLastSyncDate,
        dailyOpLastSyncText: this.dailyOpLastSyncText,
      })
      this.pushLog(
        true,
        `[日运营报表·${triggerLabel}] 同步 ${startDate} ~ ${endDate} 成功，入库 ${upserted} 天（含活跃/投注/盈亏/留存）`
      )
      // 顺便按天拉会员当日投注（活动预测用），在后台跑，不卡日报表
      void this.syncUserDailyBets(startDate, endDate, triggerLabel)
      return { ok: true, count: upserted, startDate, endDate, state: this.getPayload() }
    } catch (err: any) {
      const msg = err?.message || '同步日运营报表失败'
      this.pushLog(false, `[日运营报表·${triggerLabel}] 失败: ${msg}`)
      return { ok: false, count: 0, startDate, endDate, error: msg, state: this.getPayload() }
    } finally {
      this.isSyncingDailyOp = false
      this.broadcastState()
    }
  }

  /**
   * 按天拉后台会员综合报表（/report/userAllList）存每个会员当天的打码量 / 有效投注（活动预测的 VIP 周 / 月俸禄用）：
   * 最多往回 USER_BET_MAX_DAYS 天；拉过的日期跳过，最近 3 天（后台还会更新）每次都重拉
   */
  public syncUserDailyBets(startDate: string, endDate: string, triggerLabel = '手动'): Promise<void> {
    if (this.userBetSyncing) return this.userBetSyncing
    const run = async () => {
      const earliest = getUtc7DateString(-USER_BET_MAX_DAYS)
      const recent = getUtc7DateString(-3)
      const from = startDate < earliest ? earliest : startDate
      const synced = this.db.userDailyBets.syncedDays(from, endDate)
      const days: string[] = []
      for (let d = from; d <= endDate; d = addDaysToDate(d, 1)) {
        if (!synced.has(d) || d >= recent) days.push(d)
      }
      if (days.length === 0) return
      let done = 0
      let rowsTotal = 0
      try {
        for (const d of days) {
          this.userBetSyncText = `正在拉会员当日投注 ${d}（${done + 1}/${days.length}）`
          this.broadcastState()
          rowsTotal += await this.fetchUserDailyBetsOfDay(d)
          done++
        }
        this.pushLog(true, `[会员当日投注·${triggerLabel}] ${days[0]} ~ ${days[days.length - 1]} 共 ${done} 天，入库 ${rowsTotal} 行`)
        // 还没有历史总打码底数：接着拉一次（VIP 升级按历史总打码算）
        if (!this.db.userDailyBets.getBaselineMeta()) void this.syncUserBetBaseline()
      } catch (err: any) {
        this.pushLog(false, `[会员当日投注·${triggerLabel}] 拉到第 ${done + 1}/${days.length} 天失败: ${err?.message || err}`)
      }
    }
    this.userBetSyncing = run().finally(() => {
      this.userBetSyncing = null
      this.userBetSyncText = ''
      this.broadcastState()
    })
    return this.userBetSyncing
  }

  /**
   * 拉会员历史总打码底数：开站（最早注册日）~ 最早一天每日投注的前一天，每个会员的打码合计；
   * 之后的历史总打码 = 底数 + 每日投注。后台不支持这么长的时间段就按月分段拉再加起来
   */
  public syncUserBetBaseline(): Promise<void> {
    if (this.baselineSyncing) return this.baselineSyncing
    const run = async () => {
      const start = this.db.userDailyBets.siteStartDate()
      const first = this.db.userDailyBets.firstSyncedDay()
      const asOf = first ? addDaysToDate(first, -1) : getUtc7DateString(-USER_BET_MAX_DAYS - 1)
      if (!start || start > asOf) {
        this.db.userDailyBets.replaceBaseline(start || asOf, asOf, new Map())
        return
      }
      this.baselineError = ''
      const totals = new Map<string, { bet: number; validBet: number }>()
      const add = (rows: Map<string, { bet: number; validBet: number }>) => {
        for (const [u, t] of rows) {
          const x = totals.get(u) ?? { bet: 0, validBet: 0 }
          x.bet += t.bet
          x.validBet += t.validBet
          totals.set(u, x)
        }
      }
      try {
        try {
          this.baselineText = `正在拉历史总打码 ${start} ~ ${asOf}`
          this.broadcastState()
          add(await this.fetchUsersBetRange(start, asOf))
        } catch {
          // 时间段太长：按月分段
          totals.clear()
          for (let s = start; s <= asOf; ) {
            const e0 = addDaysToDate(s, 29)
            const e = e0 > asOf ? asOf : e0
            this.baselineText = `正在分段拉历史总打码 ${s} ~ ${e}`
            this.broadcastState()
            add(await this.fetchUsersBetRange(s, e))
            s = addDaysToDate(e, 1)
          }
        }
        const n = this.db.userDailyBets.replaceBaseline(start, asOf, totals)
        this.pushLog(true, `[会员历史总打码] ${start} ~ ${asOf} 入库 ${n} 个会员`)
      } catch (err: any) {
        this.baselineError = err?.message || String(err)
        this.pushLog(false, `[会员历史总打码] 失败: ${this.baselineError}`)
      }
    }
    this.baselineSyncing = run().finally(() => {
      this.baselineSyncing = null
      this.baselineText = ''
      this.broadcastState()
    })
    return this.baselineSyncing
  }

  /** 后台会员综合报表一个时间段内每个会员的打码合计（翻完所有页） */
  private async fetchUsersBetRange(start: string, end: string): Promise<Map<string, { bet: number; validBet: number }>> {
    let limit = BET_RATIO_PAGE_SIZE
    let offset = 0
    let total = 0
    const out = new Map<string, { bet: number; validBet: number }>()
    for (let page = 0; page < BET_RATIO_MAX_PAGES; page++) {
      const res = await this.requestWithTimeFallback(
        (s, e) =>
          `/report/userAllList?offset=${offset}&limit=${limit}&pageSize=${limit}&pageNumber=${Math.floor(offset / limit) + 1}&startTime=${encodeURIComponent(
            s
          )}&endTime=${encodeURIComponent(e)}&channelId=&gamePrefTagId=&searchField=userId&searchValue=&_=${Date.now()}`,
        `${start} 00:00:00`,
        `${end} 23:59:59`
      )
      const list = findRespRows(res.resp) ?? []
      const d = res.resp?.data
      total = Number(d?.total ?? d?.totalCount ?? d?.count ?? res.resp?.total ?? 0) || total
      offset += list.length
      for (const r of list) {
        const userId = String(r?.userId ?? '').trim()
        if (!userId) continue
        const x = out.get(userId) ?? { bet: 0, validBet: 0 }
        x.bet += pickMoney(r, BET_KEYS, BET_RE) ?? 0
        x.validBet += pickMoney(r, VALID_BET_KEYS, VALID_BET_RE) ?? 0
        out.set(userId, x)
      }
      if (this.baselineSyncing) this.baselineText = `正在拉历史总打码 ${start} ~ ${end}（${offset}${total ? ` / ${total}` : ''}）`
      if (list.length === 0 || (total > 0 && offset >= total)) break
      if (list.length < limit) {
        if (total <= 0) break
        limit = list.length
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    return out
  }

  /** 拉某一天全部会员的当日投注，整天替换入库，返回行数 */
  private async fetchUserDailyBetsOfDay(day: string): Promise<number> {
    let limit = BET_RATIO_PAGE_SIZE
    let offset = 0
    let total = 0
    const records: UserDailyBetRecord[] = []
    for (let page = 0; page < BET_RATIO_MAX_PAGES; page++) {
      const res = await this.requestWithTimeFallback(
        (s, e) =>
          `/report/userAllList?offset=${offset}&limit=${limit}&pageSize=${limit}&pageNumber=${Math.floor(offset / limit) + 1}&startTime=${encodeURIComponent(
            s
          )}&endTime=${encodeURIComponent(e)}&channelId=&gamePrefTagId=&searchField=userId&searchValue=&_=${Date.now()}`,
        `${day} 00:00:00`,
        `${day} 23:59:59`
      )
      const list = findRespRows(res.resp) ?? []
      const d = res.resp?.data
      total = Number(d?.total ?? d?.totalCount ?? d?.count ?? res.resp?.total ?? 0) || total
      offset += list.length
      for (const r of list) {
        records.push({
          userId: String(r?.userId ?? '').trim(),
          account: String(r?.account ?? ''),
          // 「VIP 1」→ 1
          vipLevel: Number(String(r?.vipLevel ?? '').replace(/\D+/g, '')) || 0,
          bet: pickMoney(r, BET_KEYS, BET_RE) ?? 0,
          validBet: pickMoney(r, VALID_BET_KEYS, VALID_BET_RE) ?? 0,
          winLose: pickMoney(r, WIN_LOSS_KEYS, WIN_LOSS_RE) ?? 0,
          recharge: parseMoney(r?.rechargeAmount),
          withdraw: parseMoney(r?.withdrawAmount),
          reward: parseMoney(r?.rewardAmount),
          vipReward: parseMoney(r?.vipRewardAmount),
        })
      }
      if (list.length === 0 || (total > 0 && offset >= total)) break
      // 后台限制了每页条数：按实际返回的条数翻页
      if (list.length < limit) {
        if (total <= 0) break
        limit = list.length
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    return this.db.userDailyBets.replaceDay(day, records, total)
  }

  /**
   * 活动预测（VIP 周 / 月俸禄）：日期段内每个会员的打码量合计 + 哪些天还没拉会员投注 + 每天的总充值（日运营报表）；
   * sync = true 时把没拉的天补上（后台跑，前端隔几秒再查）
   */
  private getForecastData(
    startDate: string,
    endDate: string,
    sync: boolean,
    rechargeOnly = false,
    checkin?: { minRecharge?: number; minBet?: number; betField?: string; from?: string } | null,
    patron = false,
    vipUpgrade?: { betField?: string } | boolean | null,
    dailyBet?: { minBet?: number; betField?: string; metric?: string } | null,
    /** 新人存款：查到第几笔充值（0 = 不是新人存款） */
    newbie = 0,
    /** 天降宝箱：当天充值 ≥ minRecharge 的会员 */
    skyBox: { minRecharge?: number } | null = null,
    /** 抢红包：当天充值 ≥ minRecharge 的会员 */
    redPacket: { minRecharge?: number } | null = null,
    /** 全民代理 */
    agent = false,
    /** 返水：各档有效投注门槛 */
    rebate: { thresholds?: number[] } | null = null
  ) {
    // rechargeGift = 充值赠送（笔笔充）
    const daily = this.db.dailyOp.getRange(startDate, endDate).map((r) => ({ date: r.reportDate, recharge: r.totalDeposit, rechargeGift: r.rechargeGift }))
    // 只要每天的总充值（算平均日充值用）
    // 只要日报表充值（预测统计用），顺带分享转盘每天实际领取（6-17）
    if (rechargeOnly) return { daily, shareWheel: this.db.rewards.activityDaily(6, 17, startDate, endDate) }
    // 新人存款：每一笔是会员第几笔充值（前 5 笔）+ 同期实际发的新人福利充值
    if (newbie > 0) return { ...this.db.patronForecast.getNthDeposits(startDate, endDate, Math.min(20, Math.floor(newbie))), daily }
    // 养客：新会员首存 / 二存 / 三存（不用会员投注）
    if (patron) return { ...this.db.patronForecast.getDeposits(startDate, endDate), daily }
    const synced = this.db.userDailyBets.syncedDays(startDate, endDate)
    const today = getUtc7DateString(0)
    const missingDays: string[] = []
    for (let d = startDate; d <= endDate && d <= today; d = addDaysToDate(d, 1)) if (!synced.has(d)) missingDays.push(d)
    // 补拉：没拉的天 + 最近 3 天（后台还会更新）都重拉
    if (sync) void this.syncUserDailyBets(startDate, endDate > today ? today : endDate, 'Tab6 同步')
    // 返水：每天按会员当天有效投注分档汇总 + 同期实际返水（task_type 8，实时领取）
    if (rebate) {
      const thresholds = Array.isArray(rebate.thresholds) ? rebate.thresholds.slice(0, 20).map((x) => Number(x) || 0) : [1]
      return {
        users: [],
        buckets: this.db.userDailyBets.getRebateBuckets(startDate, endDate, thresholds),
        actualRebate: this.db.rewards.activityDaily(8, null, startDate, endDate),
        syncedDays: synced.size,
        missingDays,
        syncing: !!this.userBetSyncing,
        syncText: this.userBetSyncText,
        maxDays: USER_BET_MAX_DAYS,
        daily,
      }
    }
    // 全民代理：每个代理每天直属下级的有效投注 + 同期实际佣金（task_type 7）
    if (agent) {
      return {
        users: [],
        agentDaily: this.db.userDailyBets.getAgentDaily(startDate, endDate),
        actualAgent: this.db.rewards.agentCommissionActual(startDate, endDate),
        syncedDays: synced.size,
        missingDays,
        syncing: !!this.userBetSyncing,
        syncText: this.userBetSyncText,
        maxDays: USER_BET_MAX_DAYS,
        daily,
      }
    }
    // 抢红包：每个会员每天的充值（只要够最低档的天）+ 同期每个会员每天实际抢到的（优惠明细 6-12）
    if (redPacket) {
      return {
        users: [],
        dailyUsers: this.db.userDailyBets.getPeriodDailyLoss(startDate, endDate, Math.max(0.01, Number(redPacket.minRecharge) || 0), 'recharge'),
        actualRp: this.db.rewards.redPacketActual(startDate, endDate),
        syncedDays: synced.size,
        missingDays,
        syncing: !!this.userBetSyncing,
        syncText: this.userBetSyncText,
        maxDays: USER_BET_MAX_DAYS,
        daily,
      }
    }
    // 天降宝箱：每个会员每天的充值（只要够最低档的天）+ 同期实际发放（优惠明细 6-53）
    if (skyBox) {
      return {
        users: [],
        dailyUsers: this.db.userDailyBets.getPeriodDailyLoss(startDate, endDate, Math.max(0.01, Number(skyBox.minRecharge) || 0), 'recharge'),
        actualBox: this.db.rewards.skyBoxActual(startDate, endDate),
        syncedDays: synced.size,
        missingDays,
        syncing: !!this.userBetSyncing,
        syncText: this.userBetSyncText,
        maxDays: USER_BET_MAX_DAYS,
        daily,
      }
    }
    // 每日累计投注 / 亏损 / 充值：每个会员每天的打码或亏损（只要够最低一档的天）+ 同期实际发放（任务中心 10-31 / 10-36，按投注日期）
    if (dailyBet) {
      const metric = dailyBet.metric === 'loss' || dailyBet.metric === 'recharge' ? dailyBet.metric : 'bet'
      const min = Math.max(0.01, Number(dailyBet.minBet) || 0)
      return {
        users: [],
        dailyUsers:
          metric !== 'bet'
            ? this.db.userDailyBets.getPeriodDailyLoss(startDate, endDate, min, metric)
            : this.db.userDailyBets.getPeriodDaily(startDate, endDate, 0, min, dailyBet.betField === 'bet' ? 'bet' : 'validBet'),
        // 任务中心 10-31 投注 / 10-36 亏损 / 10-29 充值
        actualDailyBet: this.db.rewards.dailyTaskActual(metric === 'loss' ? 36 : metric === 'recharge' ? 29 : 31, startDate, endDate),
        syncedDays: synced.size,
        missingDays,
        syncing: !!this.userBetSyncing,
        syncText: this.userBetSyncText,
        maxDays: USER_BET_MAX_DAYS,
        daily,
      }
    }
    // 签到：每个会员每天的充值 / 打码（前端按签到规则模拟），再带上这段时间实际发的签到奖励（优惠明细 6-13）对照
    if (checkin) {
      // startDate 往前多查了 14 天推签到进度，实际发放只算测算周期（from ~ endDate）
      const from = typeof checkin.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(checkin.from) ? checkin.from : startDate
      const actual = this.db.rewards.sumByTypeAndDate(6, 13, from, endDate)
      return {
        users: [],
        dailyUsers: this.db.userDailyBets.getPeriodDaily(
          startDate,
          endDate,
          Math.max(0, Number(checkin.minRecharge) || 0),
          Math.max(0, Number(checkin.minBet) || 0),
          checkin.betField === 'validBet' ? 'validBet' : 'bet'
        ),
        actualCheckin: actual,
        actualCheckinDays: this.db.rewards.checkinActual(from, endDate),
        syncedDays: synced.size,
        missingDays,
        syncing: !!this.userBetSyncing,
        syncText: this.userBetSyncText,
        maxDays: USER_BET_MAX_DAYS,
        daily,
      }
    }
    // VIP 周 / 月俸禄按现在的升级规则重新定级：只要开始前的历史总打码（不要每天明细和升级统计）
    if (vipUpgrade && typeof vipUpgrade === 'object' && (vipUpgrade as any).lifetimeOnly) {
      const field = vipUpgrade.betField === 'validBet' ? 'validBet' : 'bet'
      return {
        users: this.db.userDailyBets.getPeriodUsers(startDate, endDate),
        lifetime: this.db.userDailyBets.lifetimeBefore(startDate, endDate, field),
        rechargeBefore: this.db.userDailyBets.rechargeBefore(startDate, endDate),
        baselineSyncing: !!this.baselineSyncing,
        syncedDays: synced.size,
        missingDays,
        syncing: !!this.userBetSyncing,
        syncText: this.userBetSyncText,
        maxDays: USER_BET_MAX_DAYS,
        daily,
      }
    }
    return {
      users: this.db.userDailyBets.getPeriodUsers(startDate, endDate),
      // VIP升级：这段时间开始后每人领了几条升级奖励（推算开始时的等级）+ 同期实际发的升级奖励
      ...(vipUpgrade
        ? {
            vipUpgrade: this.db.rewards.vipUpgradeStats(startDate, endDate),
            // 晋级还要累计存款：这段时间开始前每人的累计存款
            rechargeBefore: this.db.userDailyBets.rechargeBefore(startDate, endDate),
            // 历史总打码：这段时间开始前每人累计打了多少（底数 + 每日投注）；syncBaseline 时重新拉底数
            ...(() => {
              const field = typeof vipUpgrade === 'object' && vipUpgrade.betField === 'validBet' ? 'validBet' : 'bet'
              if (typeof vipUpgrade === 'object' && (vipUpgrade as any).syncBaseline) void this.syncUserBetBaseline()
              return {
                lifetime: this.db.userDailyBets.lifetimeBefore(startDate, endDate, field),
                baselineSyncing: !!this.baselineSyncing,
                baselineText: this.baselineText,
                baselineError: this.baselineError,
              }
            })(),
            // 每个会员每天的打码和充值（VIP 升级按天模拟，看每天发多少；只充值没打码的天也要，存款要累加）
            dailyUsers: this.db.userDailyBets.getPeriodDaily(
              startDate,
              endDate,
              0,
              0,
              typeof vipUpgrade === 'object' && vipUpgrade.betField === 'validBet' ? 'validBet' : 'bet'
            ),
          }
        : {}),
      syncedDays: synced.size,
      missingDays,
      syncing: !!this.userBetSyncing,
      syncText: this.userBetSyncText,
      maxDays: USER_BET_MAX_DAYS,
      daily,
    }
  }

  public broadcastState(): void {
    if (this.onStateChanged) {
      this.onStateChanged(this.siteProfile.id)
      return
    }
    this.notifyRenderer('tab5:state-updated', this.getPayload())
  }

  private pushLog(ok: boolean, message: string): void {
    const timeText = formatNowTimeText()
    this.logs.unshift({
      timeText,
      ok,
      message,
    })
    // 同时写到 userData/tab5-sync-<站点>.log，方便排查（超过 2MB 清空重写）
    try {
      const logPath = path.join(app.getPath('userData'), `tab5-sync-${this.siteProfile.id}.log`)
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2 * 1024 * 1024) fs.writeFileSync(logPath, '')
      fs.appendFileSync(logPath, `${timeText} ${ok ? 'OK ' : 'ERR'} ${message}\n`)
    } catch {
      // 写日志失败不影响同步
    }
    if (this.logs.length > 40) {
      this.logs = this.logs.slice(0, 40)
    }
  }

  public setAutoSyncEnabled(enabled: boolean): Tab5StatePayload {
    this.isAutoSyncEnabled = Boolean(enabled)
    this.writeSiteConfig({ autoSyncEnabled: this.isAutoSyncEnabled })
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer)
      this.syncTimer = null
    }

    if (this.isAutoSyncEnabled) {
      this.shouldStopCurrentCycle = false
      this.statusText = `定时拉取已启动（每 ${TAB5_SYNC_INTERVAL_MS / 60_000} 分钟同步一次），正在发起首轮拉取...`
      this.nextSyncAt = Date.now() + TAB5_SYNC_INTERVAL_MS
      this.pushLog(true, `已启动每 ${TAB5_SYNC_INTERVAL_MS / 60_000} 分钟定时同步（保留近 3 个月数据）`)
      this.broadcastState()

      void this.runSyncCycle('auto_start')

      this.syncTimer = setInterval(() => {
        if (!this.isAutoSyncEnabled) return
        this.nextSyncAt = Date.now() + TAB5_SYNC_INTERVAL_MS
        void this.runSyncCycle('timer')
      }, TAB5_SYNC_INTERVAL_MS)
    } else {
      this.shouldStopCurrentCycle = true
      this.nextSyncAt = 0
      this.statusText = this.isSyncing
        ? '已停止定时拉取，正在等待当前页完成后退出...'
        : '定时拉取已停止'
      this.pushLog(true, '已停止定时同步')
      this.broadcastState()
    }

    return this.getPayload()
  }

  public async triggerSyncNow(): Promise<Tab5StatePayload> {
    this.shouldStopCurrentCycle = false
    await this.runSyncCycle('manual')
    return this.getPayload()
  }

  public resetBackfill(source?: Tab5SyncSource): Tab5StatePayload {
    this.db.syncState.resetBackfill(source)
    this.pushLog(
      true,
      source ? `已重置 [${source}] 近 3 个月从尾页回溯进度` : '已重置全部 5 表近 3 个月从尾页回溯进度'
    )
    this.statusText = '已重置回溯进度，下次同步将从最后一页往前拉取近 3 个月数据'
    this.broadcastState()
    return this.getPayload()
  }

  public clearTable(source: Tab5SyncSource): Tab5StatePayload {
    if (this.isSyncing) {
      this.pushLog(false, `当前正在同步中，请先停止同步再清理 [${source}]`)
      this.broadcastState()
      return this.getPayload()
    }
    const cfg = TAB5_SYNC_SOURCES.find((c) => c.source === source)
    const label = cfg?.label || source
    const deleted = this.db.maintenance.clear(source)
    this.statusText = `已清空 [${label}] 本地数据 (${deleted} 条)，可点击「重同步」重新拉取`
    this.pushLog(true, `已清空 [${label}] 本地数据，共删除 ${deleted} 条并重置回溯进度`)
    this.broadcastState()
    return this.getPayload()
  }

  public stopSync(): Tab5StatePayload {
    this.shouldStopCurrentCycle = true
    this.stopChannelStats = true
    if (this.isSyncing) {
      this.statusText = '正在停止当前同步任务，请等待当前页完成...'
      this.pushLog(true, '已请求停止当前同步任务')
      this.broadcastState()
    }
    return this.getPayload()
  }

  public async resyncSingleSource(
    source: Tab5SyncSource,
    resetBackfill = true,
    customStartDate?: string,
    customEndDate?: string,
    resumePending = false,
    /**
     * 'unclaimed'：优惠明细所选时间段内本地仍未领取的记录，按会员 ID 逐个查一遍刷新领取状态；
     * 'sonTypes'：按创建日期逐天同步活动领取的小类（见 resyncActivitySonTypes）；
     * 'sonTypesMissing'：同上，只同步本地还有小类没写上的那些创建日期（不用选日期）
     */
    mode?: 'unclaimed' | 'sonTypes' | 'sonTypesMissing',
    /** 小类同步 / 补缺小类：同步哪几组小类（activity 活动领取 6-xx / daily 每日任务 10-xx），不传 = 全部 */
    sonGroups?: ('activity' | 'daily')[]
  ): Promise<Tab5StatePayload> {
    const cfg = TAB5_SYNC_SOURCES.find((c) => c.source === source)
    if (!cfg) return this.getPayload()
    if (mode === 'unclaimed' && source === 'rewards') {
      return this.resyncUnclaimed(customStartDate, customEndDate)
    }
    if (mode === 'sonTypes' && source === 'rewards') {
      return this.resyncActivitySonTypes(customStartDate, customEndDate, sonGroups)
    }
    if (mode === 'sonTypesMissing' && source === 'rewards') {
      return this.resyncSonTypesMissingByUser(sonGroups)
    }
    if (this.isSyncing) {
      this.pushLog(false, `当前正在同步中，请稍后再单独重同步 [${cfg.label}]`)
      this.broadcastState()
      return this.getPayload()
    }

    // 继续上次未完成的按日期段重同步：从断点日期续拉到原结束日期
    const pending = resumePending ? this.db.resyncTasks.get(source) : null
    if (pending) {
      customStartDate = pending.resumeDate
      customEndDate = pending.endDate
    }

    // 优惠明细已没有分页回溯，「全部近 90 天」也按日期段逐天重同步（可断点续拉）
    const hasCustomRange =
      source === 'rewards' ||
      Boolean(customStartDate && /^\d{4}-\d{2}-\d{2}$/.test(customStartDate))
    const winDays = this.getSyncWindowDays()
    const endDate =
      customEndDate && /^\d{4}-\d{2}-\d{2}$/.test(customEndDate)
        ? customEndDate
        : getUtc7DateString(0)
    const startDate =
      customStartDate && /^\d{4}-\d{2}-\d{2}$/.test(customStartDate)
        ? customStartDate
        : getUtc7DateString(-winDays)

    if (!hasCustomRange && resetBackfill) {
      this.db.syncState.resetBackfill(source)
    }
    if (hasCustomRange) {
      this.db.resyncTasks.save({
        source,
        startDate: pending ? pending.startDate : startDate,
        endDate,
        resumeDate: startDate,
      })
    }

    this.isSyncing = true
    this.resyncingSource = source
    this.shouldStopCurrentCycle = false
    this.activeSourceStatus.clear()
    this.statusText = `正在单独重新同步 [${cfg.label}] (${startDate} ~ ${endDate})...`
    this.broadcastState()

    try {
      let res: { netAdded: number; localTotal: number; progressText: string }
      if (hasCustomRange) {
        res = await this.resyncSourceInDateRange(
          cfg.source,
          cfg.label,
          cfg.pageSize,
          startDate,
          endDate
        )
      } else {
        res = await this.syncSingleSource(cfg.source, cfg.label, cfg.pageSize, startDate, endDate)
      }
      this.lastSyncTimeText = formatNowTimeText()
      const stoppedNote = this.shouldStopCurrentCycle ? '（已手动停止，下次点「重同步」可继续）' : ''
      const msg = `[单表重同步·${cfg.label} ${startDate}~${endDate}] +${res.netAdded} (库存 ${res.localTotal} · ${res.progressText})${stoppedNote}`
      this.statusText = msg
      this.pushLog(true, msg)
    } catch (err: any) {
      const errMsg = err?.message || '请求失败'
      this.db.syncState.update(cfg.source, {
        lastSyncAt: Date.now(),
        lastError: errMsg,
      })
      const msg = `[单表重同步·${cfg.label}] 失败: ${errMsg}${hasCustomRange ? '（下次点「重同步」可从中断日期继续）' : ''}`
      this.statusText = msg
      this.pushLog(false, msg)
    } finally {
      this.activeSourceStatus.clear()
      this.resyncingSource = ''
      this.isSyncing = false
      this.broadcastState()
    }

    return this.getPayload()
  }

  /**
   * 优惠明细「小类同步」：活动领取（taskType=6）的小类，后台列表里 taskSonType 有时只给中文名、存下来是 6-0，
   * 报表二拆不出来。按创建日期逐天、每个小类带 taskSonType 筛选查一遍，查到的整页入库，小类按查询条件写死
   */
  private async resyncActivitySonTypes(
    customStartDate?: string,
    customEndDate?: string,
    sonGroups?: ('activity' | 'daily')[]
  ): Promise<Tab5StatePayload> {
    const label = '小类同步'
    if (this.isSyncing) {
      this.pushLog(false, `当前正在同步中，请稍后再点 [${label}]`)
      this.broadcastState()
      return this.getPayload()
    }
    const isDate = (d?: string) => Boolean(d && /^\d{4}-\d{2}-\d{2}$/.test(d))
    const endDate = isDate(customEndDate) ? customEndDate! : getUtc7DateString(0)
    const startDate = isDate(customStartDate) ? customStartDate! : endDate
    const days: { day: string; hasNoId: boolean; dailyTask: boolean }[] = []
    const useActivity = !sonGroups || sonGroups.includes('activity')
    const useDaily = !sonGroups || sonGroups.includes('daily')
    const sonList = [...(useActivity ? ACTIVITY_SON_TYPES.map((t) => `6-${t}`) : []), ...(useDaily ? DAILY_TASK_SON_TYPES.map((t) => `10-${t}`) : [])]
    if (sonList.length === 0) {
      this.pushLog(false, `[${label}] 没选要同步的小类`)
      this.broadcastState()
      return this.getPayload()
    }
    for (let d = startDate; d <= endDate; d = addDaysToDate(d, 1))
      days.push({ day: d, hasNoId: useActivity, dailyTask: useDaily })
    const rangeText = `${startDate}~${endDate}`
    const t0 = Date.now()

    this.isSyncing = true
    this.resyncingSource = 'rewards'
    this.shouldStopCurrentCycle = false
    this.activeSourceStatus.clear()
    this.statusText = `正在同步活动领取小类 ${rangeText}...`
    this.broadcastState()

    const pageSize = 100
    const out = { requests: 0, rows: 0, inserted: 0, changed: 0, days: 0 }
    /** 某天某小类超过接口 offset 上限、只拉到前 10000 条的 */
    const capped: string[] = []
    try {
      /** 拉一天里某大类某小类（可按活动 ID 筛）的全部页并入库，返回远端条数 */
      const pull = async (day: string, taskType: number, son: number, activityId: string): Promise<number> => {
        let total = 0
        for (let p = 1; !this.shouldStopCurrentCycle; p++) {
          const res = activityId
            ? await this.fetchSourcePage('rewards', p, pageSize, day, day, pageSize, taskType, '', false, 2, activityId, 3, son)
            : await this.fetchSourcePage('rewards', p, pageSize, day, day, pageSize, taskType, '', false, 2, '', 2, son)
          out.requests++
          total = res.total
          if (res.rows.length > 0) {
            const records = this.mapRewardRecords(res.rows).map((r) => ({ ...r, taskType, taskSonType: son }))
            const diff = this.db.rewards.upsert(records)
            out.rows += records.length
            out.inserted += diff.inserted
            out.changed += diff.changed
          }
          if (res.rows.length < pageSize || p * pageSize >= res.total) break
          if (p * pageSize >= REWARD_OFFSET_CAP) {
            capped.push(`${day} ${taskType}-${son}${activityId ? ` 活动${activityId}` : ''}（共 ${res.total} 条）`)
            break
          }
        }
        return total
      }
      for (const { day, hasNoId, dailyTask } of days) {
        if (this.shouldStopCurrentCycle) break
        const progress = `（第 ${out.days + 1}/${days.length} 天）`
        if (hasNoId) {
          for (const son of ACTIVITY_SON_TYPES) {
            if (this.shouldStopCurrentCycle) break
            this.updateSourceStatus('rewards', `[${label}] ${day} 6-${son}${progress}`)
            await pull(day, 6, son, '')
          }
        }
        if (dailyTask) {
          for (const son of DAILY_TASK_SON_TYPES) {
            if (this.shouldStopCurrentCycle) break
            this.updateSourceStatus('rewards', `[${label}] ${day} 10-${son}${progress}`)
            await pull(day, 10, son, '')
          }
        }
        if (!this.shouldStopCurrentCycle) out.days++
      }
      this.lastSyncTimeText = formatNowTimeText()
      const stoppedNote = this.shouldStopCurrentCycle ? `（已手动停止，完成 ${out.days} 天）` : ''
      const capNote = capped.length ? `；超过 ${REWARD_OFFSET_CAP} 条只拉到前 ${REWARD_OFFSET_CAP} 条：${capped.join('、')}` : ''
      const msg =
        `[${label} ${rangeText}] 小类 ${sonList.join(' / ')}，` +
        `查到 ${out.rows} 条（${out.requests} 次请求），+${out.inserted}新 ${out.changed}更新，` +
        `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s${stoppedNote}${capNote}`
      this.statusText = msg
      this.pushLog(true, msg)
    } catch (err: any) {
      const msg = `[${label}] 失败: ${err?.message || '请求失败'}（已完成 ${out.days} 天）`
      this.statusText = msg
      this.pushLog(false, msg)
    } finally {
      this.activeSourceStatus.clear()
      this.resyncingSource = ''
      this.isSyncing = false
      this.broadcastState()
    }
    return this.getPayload()
  }

  /**
   * 优惠明细「补缺小类」：本地小类是 0 的记录按任务名认出应是哪个小类，按「创建日期 + 会员 ID（searchType=1）+ 大类 + 小类」
   * 逐组查（不并发），查到的整页入库，小类按查询条件写死
   */
  private async resyncSonTypesMissingByUser(sonGroups?: ('activity' | 'daily')[]): Promise<Tab5StatePayload> {
    const label = '补缺小类'
    if (this.isSyncing) {
      this.pushLog(false, `当前正在同步中，请稍后再点 [${label}]`)
      this.broadcastState()
      return this.getPayload()
    }
    const before = this.db.rewards.sonTypeMissingByUser(sonGroups)
    if (before.rows === 0) {
      this.pushLog(true, `[${label}] 本地没有缺小类的记录，不用同步`)
      this.broadcastState()
      return this.getPayload()
    }
    const { items } = before
    const t0 = Date.now()

    this.isSyncing = true
    this.resyncingSource = 'rewards'
    this.shouldStopCurrentCycle = false
    this.activeSourceStatus.clear()
    this.statusText = `正在补缺小类（${before.rows} 条，${items.length} 组）...`
    this.broadcastState()

    const pageSize = 100
    const out = { requests: 0, done: 0, inserted: 0, changed: 0 }
    try {
      for (const { day, userId, taskType, son } of items) {
        if (this.shouldStopCurrentCycle) break
        if (out.done % 10 === 0) {
          this.updateSourceStatus('rewards', `[${label}] ${day} 会员 ${userId} ${taskType}-${son}（${out.done}/${items.length}）`)
        }
        for (let p = 1; !this.shouldStopCurrentCycle; p++) {
          const res = await this.fetchSourcePage(
            'rewards', p, pageSize, day, day, pageSize, taskType, '', false, 2, userId, 1, son
          )
          out.requests++
          if (res.rows.length > 0) {
            const records = this.mapRewardRecords(res.rows).map((r) => ({ ...r, taskType, taskSonType: son }))
            const diff = this.db.rewards.upsert(records)
            out.inserted += diff.inserted
            out.changed += diff.changed
          }
          if (res.rows.length < pageSize || p * pageSize >= res.total) break
        }
        out.done++
      }
      const after = this.db.rewards.sonTypeMissingByUser(sonGroups).rows
      this.lastSyncTimeText = formatNowTimeText()
      const stoppedNote = this.shouldStopCurrentCycle ? `（已手动停止，查到第 ${out.done}/${items.length} 组）` : ''
      const noUserNote = before.noUserRows ? `；${before.noUserRows} 条没有会员 ID 查不了` : ''
      const msg =
        `[${label}] 缺小类 ${before.rows} 条，按「日期 + 会员 ID」查 ${out.done}/${items.length} 组（${out.requests} 次请求），` +
        `+${out.inserted}新 ${out.changed}更新，缺小类 ${before.rows}→${after}，` +
        `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s${stoppedNote}${noUserNote}`
      this.statusText = msg
      this.pushLog(true, msg)
    } catch (err: any) {
      const msg = `[${label}] 失败: ${err?.message || '请求失败'}（已查 ${out.done} 组）`
      this.statusText = msg
      this.pushLog(false, msg)
    } finally {
      this.activeSourceStatus.clear()
      this.resyncingSource = ''
      this.isSyncing = false
      this.broadcastState()
    }
    return this.getPayload()
  }

  /**
   * 优惠明细「未领取同步」：所选创建日期段内本地仍是「未领取」的记录（所有大类），会员 ID 去重后
   * 按会员 ID（searchType=1）一个一个查（不并发），按创建时间查整个日期段、不分大类，查到的整页入库刷新领取状态
   */
  private async resyncUnclaimed(customStartDate?: string, customEndDate?: string): Promise<Tab5StatePayload> {
    const label = '未领取同步'
    if (this.isSyncing) {
      this.pushLog(false, `当前正在同步中，请稍后再点 [${label}]`)
      this.broadcastState()
      return this.getPayload()
    }
    const isDate = (d?: string) => Boolean(d && /^\d{4}-\d{2}-\d{2}$/.test(d))
    const endDate = isDate(customEndDate) ? customEndDate! : getUtc7DateString(0)
    const startDate = isDate(customStartDate) ? customStartDate! : endDate
    const t0 = Date.now()

    this.isSyncing = true
    this.resyncingSource = 'rewards'
    this.shouldStopCurrentCycle = false
    this.activeSourceStatus.clear()
    this.statusText = `正在同步未领取优惠 ${startDate} ~ ${endDate}...`
    this.broadcastState()

    const pageSize = 100
    const out = { requests: 0, done: 0, inserted: 0, changed: 0 }
    try {
      const { userIds, rows: unclaimedBefore } = this.db.rewards.unclaimedUserIdsByCreateRange(startDate, endDate)
      for (const uid of userIds) {
        if (this.shouldStopCurrentCycle) break
        if (out.done % 10 === 0) {
          this.updateSourceStatus('rewards', `[${label}] 按会员 ID 查 ${out.done}/${userIds.length}`)
        }
        for (let p = 1; !this.shouldStopCurrentCycle; p++) {
          const res = await this.fetchSourcePage(
            'rewards', p, pageSize, startDate, endDate, pageSize, '', '', false, 2, uid, 1
          )
          out.requests++
          if (res.rows.length > 0) {
            const diff = this.db.rewards.upsert(this.mapRewardRecords(res.rows))
            out.inserted += diff.inserted
            out.changed += diff.changed
          }
          if (res.rows.length < pageSize || p * pageSize >= res.total) break
        }
        out.done++
      }
      const unclaimedAfter = this.db.rewards.unclaimedUserIdsByCreateRange(startDate, endDate).rows
      this.lastSyncTimeText = formatNowTimeText()
      const stoppedNote = this.shouldStopCurrentCycle ? `（已手动停止，查到第 ${out.done}/${userIds.length} 个）` : ''
      const msg =
        `[${label} ${startDate}~${endDate}] 未领取 ${unclaimedBefore} 条（${userIds.length} 个会员），` +
        `按会员 ID 查 ${out.done} 个（${out.requests} 次请求），+${out.inserted}新 ${out.changed}更新，` +
        `未领取 ${unclaimedBefore}→${unclaimedAfter}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s${stoppedNote}`
      this.statusText = msg
      this.pushLog(true, msg)
    } catch (err: any) {
      const msg = `[${label}] 失败: ${err?.message || '请求失败'}（已查 ${out.done} 个会员）`
      this.statusText = msg
      this.pushLog(false, msg)
    } finally {
      this.activeSourceStatus.clear()
      this.resyncingSource = ''
      this.isSyncing = false
      this.broadcastState()
    }
    return this.getPayload()
  }

  /**
   * 按日期段重同步：逐天拉取，每完成一天把断点推进到下一天（resync_tasks），全部完成后清除断点
   */
  private async resyncSourceInDateRange(
    source: Tab5SyncSource,
    label: string,
    pageSize: number,
    startDate: string,
    endDate: string
  ): Promise<{ netAdded: number; localTotal: number; progressText: string }> {
    const beforeCount = this.db.maintenance.getCounts()[source]
    let fetchedPages = 0

    let curDay = startDate
    while (curDay <= endDate && !this.shouldStopCurrentCycle) {
      fetchedPages += await this.resyncSourceOneDay(source, label, pageSize, curDay)
      if (this.shouldStopCurrentCycle) break
      curDay = addDaysToDate(curDay, 1)
      this.db.resyncTasks.updateResumeDate(source, curDay)
    }
    if (curDay > endDate) this.db.resyncTasks.clear(source)

    const afterCount = this.db.maintenance.getCounts()[source]
    this.db.syncState.update(source, {
      syncedRows: afterCount,
      lastSyncAt: Date.now(),
      lastError: '',
    })
    return {
      netAdded: Math.max(0, afterCount - beforeCount),
      localTotal: afterCount,
      progressText:
        curDay > endDate ? `共拉取 ${fetchedPages} 页` : `共拉取 ${fetchedPages} 页，停在 ${curDay}`,
    }
  }

  /**
   * 重同步单天，返回请求页数。正序翻页：远端按 id 倒序且同步期间有新数据插入表头，倒序翻页会在页边界漏单，正序只会重复
   */
  private async resyncSourceOneDay(
    source: Tab5SyncSource,
    label: string,
    pageSize: number,
    day: string
  ): Promise<number> {
    let fetchedPages = 0
    if (source === 'rewards') {
      this.updateSourceStatus('rewards', `[${label}] ${day} 探测总数`)
      const probe = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, '', '', false, 2)
      fetchedPages++
      if (probe.total <= 0) return fetchedPages
      const localKeys = this.db.maintenance.getAllKeys('rewards')
      for (const tType of REWARD_SPLIT_TYPES) {
        if (this.shouldStopCurrentCycle) break
        const tProbe = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, tType, '', false, 2)
        fetchedPages++
        if (tProbe.total <= 0) continue
        const bucket = await this.syncRewardBucket(label, day, tType, tProbe.total, localKeys, true, false)
        fetchedPages += bucket.requests
      }
      return fetchedPages
    }

    this.updateSourceStatus(source, `[${label}] ${day} 第1页`)
    const p1 = await this.fetchSourcePage(source, 1, pageSize, day, day)
    this.mapAndUpsert(source, p1.rows)
    fetchedPages++
    const step = p1.rows.length > 0 ? Math.min(pageSize, p1.rows.length) : pageSize
    const totalPages = Math.max(1, Math.ceil(p1.total / step))
    for (let p = 2; p <= totalPages && !this.shouldStopCurrentCycle; p++) {
      this.updateSourceStatus(source, `[${label}] ${day} 第${p}/${totalPages}页`)
      const pRes = await this.fetchSourcePage(source, p, pageSize, day, day, step)
      this.mapAndUpsert(source, pRes.rows)
      fetchedPages++
    }
    return fetchedPages
  }

  /**
   * 通过系统原生文件选择器导入一个或多个会员报表 .xlsx 文件（流式解压分批入库，支持十万级大表）
   */
  public async importUsersExcelDialog(): Promise<{
    ok: boolean
    canceled?: boolean
    importedFiles: { fileName: string; rows: number }[]
    totalImported: number
    localTotalAfter: number
    elapsedMs: number
    error?: string
  }> {
    const picked = await dialog.showOpenDialog({
      title: '选择会员报表 Excel 文件（支持同时多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Excel 文件', extensions: ['xlsx'] }],
    })
    if (picked.canceled || !picked.filePaths || picked.filePaths.length === 0) {
      return {
        ok: true,
        canceled: true,
        importedFiles: [],
        totalImported: 0,
        localTotalAfter: this.db.maintenance.getCounts().users,
        elapsedMs: 0,
      }
    }

    const t0 = Date.now()
    const importedFiles: { fileName: string; rows: number }[] = []
    let totalImported = 0

    try {
      for (let i = 0; i < picked.filePaths.length; i++) {
        const fp = picked.filePaths[i]
        let fileMtimeMs = Date.now()
        try {
          fileMtimeMs = fs.statSync(fp).mtimeMs || Date.now()
        } catch { }
        const res = await streamParseUserReportExcel(
          fp,
          (batch) => {
            this.db.users.upsert(batch, fileMtimeMs)
          },
          ({ fileName, parsedRows }) => {
            this.statusText = `正在导入会员报表 (${i + 1}/${picked.filePaths.length}) ${fileName}：已写入 ${parsedRows.toLocaleString()} 条...`
            this.broadcastState()
          }
        )
        importedFiles.push({ fileName: res.fileName, rows: res.totalParsed })
        totalImported += res.totalParsed
      }

      // 导入完成后自动用本地充值表补全缺失的首充时间，并将历史回溯标记完成
      const filledFirstCount = this.db.users.backfillMissingFirstRechargeTimes()
      const localAfter = this.db.maintenance.getCounts().users
      const curState = this.db.syncState.get('users')
      this.db.syncState.update('users', {
        backfillDone: true,
        nextPage: 0,
        totalRemote: Math.max(curState.totalRemote, localAfter),
        syncedRows: localAfter,
        lastSyncAt: Date.now(),
        lastError: '',
        windowStartDate: 'EXCEL_IMPORTED',
      })

      const elapsedMs = Date.now() - t0
      const fileDesc = importedFiles.map((f) => `${f.fileName}(${f.rows})`).join(' + ')
      const firstNote = filledFirstCount > 0 ? `，自动补全首充时间 ${filledFirstCount.toLocaleString()} 人` : ''
      const msg = `[导入会员Excel] 完成：${fileDesc}，共写入 ${totalImported.toLocaleString()} 条${firstNote}（当前会员库 ${localAfter.toLocaleString()} 条，耗时 ${(elapsedMs / 1000).toFixed(1)}s），已切换为仅增量同步`
      this.statusText = msg
      this.pushLog(true, msg)
      this.broadcastState()

      return {
        ok: true,
        importedFiles,
        totalImported,
        localTotalAfter: localAfter,
        elapsedMs,
      }
    } catch (err: any) {
      const msg = err?.message || '导入会员 Excel 失败'
      this.statusText = `[导入会员Excel] 失败: ${msg}`
      this.pushLog(false, this.statusText)
      this.broadcastState()
      return {
        ok: false,
        importedFiles,
        totalImported,
        localTotalAfter: this.db.maintenance.getCounts().users,
        elapsedMs: Date.now() - t0,
        error: msg,
      }
    }
  }

  /** 日运营报表人工调整（剔除异常会员输赢）：列表 */
  public listOpAdjustments() {
    return this.db.dailyOp.listAdjustments()
  }

  /** 新增 / 修改一天的调整（金额都填 0 = 删除），返回最新列表；存单独的表，以后同步日运营报表也不会冲掉 */
  public setOpAdjustment(input: { reportDate: string; memberWin: number; effectiveBet: number; note?: string }) {
    try {
      this.db.dailyOp.setAdjustment(input)
      console.log(
        `[日运营报表调整] ${input.reportDate} 剔除会员输赢 ${input.memberWin}、有效投注 ${input.effectiveBet}${input.note ? `（${input.note}）` : ''}`
      )
      return { ok: true as const, list: this.db.dailyOp.listAdjustments() }
    } catch (e: any) {
      return { ok: false as const, error: e?.message || String(e), list: this.db.dailyOp.listAdjustments() }
    }
  }

  /**
   * 导入后台导出的「优惠明细」.xlsx（可多选）：每行按同步的映射规则入库，本地没有的补进来、状态有变化的刷新；
   * 本地已领取、表格里还是未领取的不覆盖（表格是导出那一刻的旧状态）
   */
  public async importRewardsExcelDialog(): Promise<{
    ok: boolean
    canceled?: boolean
    importedFiles: { fileName: string; rows: number }[]
    totalImported: number
    inserted: number
    changed: number
    keptClaimed: number
    elapsedMs: number
    error?: string
  }> {
    const empty = { importedFiles: [], totalImported: 0, inserted: 0, changed: 0, keptClaimed: 0, elapsedMs: 0 }
    const picked = await dialog.showOpenDialog({
      title: '选择优惠明细 Excel 文件（支持同时多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Excel 文件', extensions: ['xlsx'] }],
    })
    if (picked.canceled || !picked.filePaths || picked.filePaths.length === 0) {
      return { ok: true, canceled: true, ...empty }
    }

    const t0 = Date.now()
    const importedFiles: { fileName: string; rows: number }[] = []
    let totalImported = 0
    let inserted = 0
    let changed = 0
    let keptClaimed = 0
    const fileNotes: string[] = []
    try {
      for (let i = 0; i < picked.filePaths.length; i++) {
        const res = await streamParseRewardExcel(
          picked.filePaths[i],
          (rawRows) => {
            const diff = this.db.rewards.upsert(this.mapRewardRecords(rawRows), { keepClaimed: true })
            inserted += diff.inserted
            changed += diff.changed
            keptClaimed += diff.keptClaimed
          },
          ({ fileName, parsedRows }) => {
            this.statusText = `正在导入优惠明细 (${i + 1}/${picked.filePaths.length}) ${fileName}：已读 ${parsedRows.toLocaleString()} 条...`
            this.broadcastState()
          }
        )
        importedFiles.push({ fileName: res.fileName, rows: res.totalParsed })
        totalImported += res.totalParsed
        const range = res.minDate ? (res.minDate === res.maxDate ? res.minDate : `${res.minDate}~${res.maxDate}`) : '无日期'
        fileNotes.push(`${res.fileName}(${range} ${res.totalParsed.toLocaleString()}条${res.skipped ? `，跳过汇总等 ${res.skipped} 行` : ''})`)
      }

      const elapsedMs = Date.now() - t0
      const msg =
        `[导入优惠明细Excel] 完成：${fileNotes.join(' + ')}，新增 ${inserted.toLocaleString()} 条、` +
        `更新领取状态/金额 ${changed.toLocaleString()} 条` +
        (keptClaimed > 0 ? `、本地已领取保留不覆盖 ${keptClaimed.toLocaleString()} 条` : '') +
        `（耗时 ${(elapsedMs / 1000).toFixed(1)}s）`
      this.statusText = msg
      this.pushLog(true, msg)
      this.broadcastState()
      return { ok: true, importedFiles, totalImported, inserted, changed, keptClaimed, elapsedMs }
    } catch (err: any) {
      const msg = err?.message || '导入优惠明细 Excel 失败'
      this.statusText = `[导入优惠明细Excel] 失败: ${msg}`
      this.pushLog(false, this.statusText)
      this.broadcastState()
      return {
        ok: false,
        importedFiles,
        totalImported,
        inserted,
        changed,
        keptClaimed,
        elapsedMs: Date.now() - t0,
        error: msg,
      }
    }
  }

  /**
   * 基于 ID 有序性的二分跳页定位缺漏 ID（O(k log N) 次请求即可在数百页中秒级定位），并自动补齐入库
   */
  public async checkMissingIds(
    source: Tab5SyncSource,
    autoRepair = true,
    customStartDate?: string,
    customEndDate?: string
  ): Promise<{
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
  }> {
    const cfg = TAB5_SYNC_SOURCES.find((s) => s.source === source)
    if (!cfg) {
      return {
        ok: false,
        source,
        remoteTotal: 0,
        localBefore: 0,
        localAfter: 0,
        missingCount: 0,
        repairedCount: 0,
        localOnlyCount: 0,
        scannedPages: 0,
        totalPages: 0,
        missingItems: [],
        error: `未知数据源: ${source}`,
      }
    }

    const defaultStart = getUtc7DateString(-this.getSyncWindowDays())
    const defaultEnd = getUtc7DateString(0)
    const isCustomRange = Boolean(
      customStartDate && /^\d{4}-\d{2}-\d{2}$/.test(customStartDate)
    )
    const startDate =
      customStartDate && /^\d{4}-\d{2}-\d{2}$/.test(customStartDate)
        ? customStartDate
        : defaultStart
    const endDate =
      customEndDate && /^\d{4}-\d{2}-\d{2}$/.test(customEndDate) ? customEndDate : defaultEnd

    this.shouldStopCurrentCycle = false
    if (source === 'rewards' || source === 'users') {
      return this.checkMissingByDateRange(source, autoRepair, startDate, endDate)
    }
    const localKeys = this.db.maintenance.getAllKeys(source)
    const localBefore = localKeys.size
    const missingRawRows: any[] = []
    const missingItems: {
      key: string
      account: string
      amount: number
      status: string
      createTime: string
      completeTime: string
      page: number
    }[] = []

    const extractRowMeta = (raw: any, page: number) => {
      if (source === 'patrons') {
        const account3dId = String(raw?.account3d_id ?? '').trim()
        const opType = Number(raw?.op_type ?? 0) || 0
        const saveSec = Number(raw?.save_time_stamp ?? 0) || 0
        const saveTs = saveSec > 1e12 ? saveSec : saveSec * 1000
        const rawId = String(raw?.id ?? '').trim()
        const key = `${rawId}_${account3dId}_${opType}_${saveSec}`
        return {
          key,
          account: String(raw?.account3d ?? account3dId),
          amount: Number((Number(raw?.amount ?? 0) / 10000).toFixed(2)),
          status: String(raw?.op_type ?? ''),
          createTime: formatTimeText('', saveTs),
          completeTime: '',
          page,
        }
      }
      const key = String(raw?.id ?? raw?.orderNo ?? raw?.orderId ?? raw?.tradeNo ?? '').trim()
      return {
        key,
        account: String(raw?.userAccount ?? raw?.account ?? ''),
        amount: parseMoney(
          raw?.withdrawMoney ??
          raw?.withdrawOrderMoney ??
          raw?.rechargeMoney ??
          raw?.rechargeOrderMoney ??
          raw?.actualMoney
        ),
        status: String(raw?.orderStatusFormatter ?? raw?.orderStatus ?? ''),
        createTime: String(raw?.createTime ?? raw?.createTimeFormatter ?? ''),
        completeTime: String(raw?.completeTime ?? raw?.completeTimeFormatter ?? ''),
        page,
      }
    }

    // 充值 / 提现：按时间段二分对账（旧的订单号二分会把区间里别的日期的本地单也算进来，缺漏被抵消成「一致」）
    if (source === 'recharges' || source === 'withdraws') {
      try {
        const res = await this.reconcileOrdersByTime(source, startDate, endDate, autoRepair)
        const localAfter = this.db.maintenance.getCounts()[source]
        this.db.syncState.update(source, {
          ...(isCustomRange ? {} : { totalRemote: res.remoteTotal }),
          syncedRows: localAfter,
          lastSyncAt: Date.now(),
        })
        const repairedCount = autoRepair ? res.missingRows.length : 0
        const stoppedTag = this.shouldStopCurrentCycle ? '（已手动停止）' : ''
        const msg =
          `[时间二分对账] ${cfg.label} (${startDate}~${endDate}): 请求 ${res.requests} 次（其中整段拉取 ${res.pulledPages} 页）` +
          ` · 区间远端 ${res.remoteTotal} / 本地 ${res.localInRange}→${res.localInRangeAfter} / 发现缺漏 ${res.missingRows.length} 条` +
          `${repairedCount > 0 ? `（已自动补齐 ${repairedCount} 条）` : ''}${stoppedTag}`
        this.statusText = msg
        this.pushLog(true, msg)
        this.activeSourceStatus.delete(source)
        this.broadcastState()
        return {
          ok: true,
          source,
          remoteTotal: res.remoteTotal,
          localBefore,
          localAfter,
          missingCount: res.missingRows.length,
          repairedCount,
          localOnlyCount: Math.max(0, res.localInRangeAfter - res.remoteTotal),
          scannedPages: res.requests,
          totalPages: Math.ceil(res.remoteTotal / cfg.pageSize),
          missingItems: res.missingRows.slice(0, 200).map((r) => extractRowMeta(r, 0)),
        }
      } catch (err: any) {
        const msg = err?.message || '核对缺漏失败'
        this.statusText = `[时间二分对账] ${cfg.label} 失败: ${msg}`
        this.pushLog(false, this.statusText)
        this.activeSourceStatus.delete(source)
        this.broadcastState()
        return {
          ok: false,
          source,
          remoteTotal: 0,
          localBefore,
          localAfter: this.db.maintenance.getCounts()[source],
          missingCount: 0,
          repairedCount: 0,
          localOnlyCount: 0,
          scannedPages: 0,
          totalPages: 0,
          missingItems: [],
          error: msg,
        }
      }
    }

    const getNumericId = (raw: any): number => {
      const k = extractRowMeta(raw, 0).key
      const n = Number(k)
      return Number.isFinite(n) ? n : 0
    }

    try {
      let scannedPages = 0
      const visitedPages = new Set<number>()

      const fetchAndScanPage = async (page: number) => {
        visitedPages.add(page)
        scannedPages++
        const res = await this.fetchSourcePage(source, page, cfg.pageSize, startDate, endDate)
        let newlyFoundOnPage = 0
        for (const r of res.rows) {
          const meta = extractRowMeta(r, page)
          if (!meta.key) continue
          if (!localKeys.has(meta.key)) {
            localKeys.add(meta.key)
            missingRawRows.push(r)
            newlyFoundOnPage++
            if (missingItems.length < 200) {
              missingItems.push(meta)
            }
          }
        }
        return { res, newlyFoundOnPage }
      }

      this.statusText = `正在二分定位 [${cfg.label}] (${startDate} ~ ${endDate}) 缺漏 ID（读取首尾页）...`
      this.broadcastState()

      const p1Wrap = await fetchAndScanPage(1)
      const remoteTotal = p1Wrap.res.total
      const actualStep =
        p1Wrap.res.rows.length > 0 ? Math.min(cfg.pageSize, p1Wrap.res.rows.length) : cfg.pageSize
      const totalPages = Math.max(1, Math.ceil(remoteTotal / actualStep))

      let lastWrap = p1Wrap
      if (totalPages > 1 && !this.shouldStopCurrentCycle) {
        lastWrap = await fetchAndScanPage(totalPages)
      }

      const maxRemoteId = p1Wrap.res.rows.length > 0 ? getNumericId(p1Wrap.res.rows[0]) : 0
      const minRemoteId =
        lastWrap.res.rows.length > 0
          ? getNumericId(lastWrap.res.rows[lastWrap.res.rows.length - 1])
          : 0

      // 判断远端是否为按数值 ID 严格降序排列（满足二分跳页条件）
      const p1FirstId = maxRemoteId
      const p1LastId =
        p1Wrap.res.rows.length > 0
          ? getNumericId(p1Wrap.res.rows[p1Wrap.res.rows.length - 1])
          : 0
      const canBinarySearch =
        totalPages > 2 &&
        maxRemoteId > 0 &&
        minRemoteId > 0 &&
        maxRemoteId > minRemoteId &&
        p1FirstId >= p1LastId

      if (canBinarySearch) {
        // 提取本地落在 [minRemoteId, maxRemoteId] 区间内的数值 ID，按降序排列用于 O(log M) 计数
        const localNumsDesc: number[] = []
        for (const k of this.db.maintenance.getAllKeys(source)) {
          const n = Number(k)
          if (Number.isFinite(n) && n >= minRemoteId && n <= maxRemoteId) {
            localNumsDesc.push(n)
          }
        }
        localNumsDesc.sort((a, b) => b - a)

        // 二分计算 localNumsDesc 中严格大于 targetId 的元素个数
        const countLocalGreater = (targetId: number): number => {
          let l = 0
          let r = localNumsDesc.length
          while (l < r) {
            const m = (l + r) >>> 1
            if (localNumsDesc[m] > targetId) l = m + 1
            else r = m
          }
          return l
        }

        // 计算整个 [1 .. totalPages] 区间内本地总共缺漏了多少条
        const totalMissingInWindow = Math.max(0, remoteTotal - localNumsDesc.length)
        const MAX_BINARY_REQUESTS = 80

        // 递归二分定位：仅深入存在缺漏的子区间 [lo .. hi]
        const binaryLocate = async (
          lo: number,
          hi: number,
          missingInSubRange: number,
          missingBeforeLo: number
        ): Promise<void> => {
          if (
            this.shouldStopCurrentCycle ||
            lo > hi ||
            missingInSubRange <= 0 ||
            scannedPages >= MAX_BINARY_REQUESTS
          ) {
            return
          }

          const mid = (lo + hi) >>> 1
          if (visitedPages.has(mid)) return

          this.statusText = `正在二分跳页定位 [${cfg.label}] (${startDate}~${endDate}) 第 ${mid}/${totalPages} 页 (已查 ${scannedPages} 页，找到 ${missingRawRows.length} 条)...`
          this.broadcastState()

          const midWrap = await fetchAndScanPage(mid)
          if (this.shouldStopCurrentCycle) return
          const rows = midWrap.res.rows
          if (rows.length === 0) return

          const firstIdOnMid = getNumericId(rows[0])
          const expectedBeforeMid = (mid - 1) * actualStep
          const localBeforeMid = countLocalGreater(firstIdOnMid)
          // 区间 [1 .. mid-1] 累计缺漏数
          const totalMissingBeforeMid = Math.max(0, expectedBeforeMid - localBeforeMid)
          // 左半边 [lo .. mid-1] 的缺漏数
          const missingLeft = Math.max(0, totalMissingBeforeMid - missingBeforeLo)
          // 右半边 [mid+1 .. hi] 的缺漏数
          const missingRight = Math.max(0, missingInSubRange - missingLeft - midWrap.newlyFoundOnPage)

          if (missingLeft > 0 && !this.shouldStopCurrentCycle) {
            await binaryLocate(lo, mid - 1, missingLeft, missingBeforeLo)
          }
          if (missingRight > 0 && !this.shouldStopCurrentCycle) {
            await binaryLocate(
              mid + 1,
              hi,
              missingRight,
              missingBeforeLo + missingLeft + midWrap.newlyFoundOnPage
            )
          }
        }

        const remainingMissing = Math.max(0, totalMissingInWindow - missingRawRows.length)
        if (remainingMissing > 0 && !this.shouldStopCurrentCycle) {
          await binaryLocate(2, totalPages - 1, remainingMissing, p1Wrap.newlyFoundOnPage)
        }
      }

      let repairedCount = 0
      if (autoRepair && missingRawRows.length > 0) {
        repairedCount = this.mapAndUpsert(source, missingRawRows)
      }

      const localAfter = this.db.maintenance.getCounts()[source]
      const localOnlyCount = Math.max(0, localAfter - remoteTotal)
      this.db.syncState.update(source, {
        ...(isCustomRange ? {} : { totalRemote: remoteTotal }),
        syncedRows: localAfter,
        lastSyncAt: Date.now(),
      })

      const stoppedTag = this.shouldStopCurrentCycle ? '（已手动停止）' : ''
      const msg = `[二分查缺漏] ${cfg.label} (${startDate}~${endDate}): 仅请求 ${scannedPages}/${totalPages} 页 · 区间远端 ${remoteTotal} / 本地 ${localBefore}→${localAfter} / 发现缺漏 ${missingRawRows.length} 条${repairedCount > 0 ? `（已自动补齐 ${repairedCount} 条）` : ''
        }${stoppedTag}`
      this.statusText = msg
      this.pushLog(true, msg)
      this.broadcastState()

      return {
        ok: true,
        source,
        remoteTotal,
        localBefore,
        localAfter,
        missingCount: missingRawRows.length,
        repairedCount,
        localOnlyCount,
        scannedPages,
        totalPages,
        missingItems,
      }
    } catch (err: any) {
      const msg = err?.message || '核对缺漏失败'
      this.statusText = `[二分查缺漏] ${cfg.label} 失败: ${msg}`
      this.pushLog(false, this.statusText)
      this.broadcastState()
      return {
        ok: false,
        source,
        remoteTotal: 0,
        localBefore,
        localAfter: this.db.maintenance.getCounts()[source],
        missingCount: 0,
        repairedCount: 0,
        localOnlyCount: 0,
        scannedPages: 0,
        totalPages: 0,
        missingItems: [],
        error: msg,
      }
    }
  }

  /**
   * 请求后台接口；接口异常（请求失败，或返回了 code 但不是成功）自动重试，最多 TAB1_RETRY_TIMES 次，每次隔 1 秒。
   * 写操作（noFallback / noRetry）不重试，避免重复提交
   */
  private async requestTab1Json(options: {
    pathnameAndSearch: string
    method: 'GET' | 'POST'
    body?: any
    /** 只在窗口 1 页面里请求，失败不改用 Cookie 重发（发钱类写操作用，避免重复提交） */
    noFallback?: boolean
    /** 不重试（新增档次等写操作） */
    noRetry?: boolean
  }): Promise<any> {
    if (options.noFallback || options.noRetry) return this.requestTab1JsonOnce(options)
    const path = options.pathnameAndSearch.split('?')[0]
    for (let attempt = 0; ; attempt++) {
      let reason = ''
      try {
        const res = await this.requestTab1JsonOnce(options)
        // 超级加倍列表等接口没有 code，有返回就算成功
        const failed = !res || typeof res !== 'object' || (res.code !== undefined && !isRespOk(res))
        if (!failed || attempt >= TAB1_RETRY_TIMES) return res
        reason = String(res?.msg ?? res?.message ?? (res ? `code ${res.code}` : '后台没有返回'))
      } catch (err: any) {
        if (attempt >= TAB1_RETRY_TIMES) throw err
        reason = err?.message || String(err)
      }
      this.pushLog(false, `[接口异常] ${path}：${reason}，1 秒后第 ${attempt + 1}/${TAB1_RETRY_TIMES} 次重试`)
      await new Promise((r) => setTimeout(r, TAB1_RETRY_DELAY_MS))
    }
  }

  private async requestTab1JsonOnce(options: {
    pathnameAndSearch: string
    method: 'GET' | 'POST'
    body?: any
    noFallback?: boolean
    _retriedAfterLogin?: boolean
  }): Promise<any> {
    const allowedOrigin = this.siteProfile.allowedOrigin
    const apiUrl = this.siteProfile.apiBase + options.pathnameAndSearch
    const apiHeaders = this.siteProfile.apiHeaders
    const view = this.tab1ViewGetter()
    const wc = view && !view.webContents.isDestroyed() ? view.webContents : null
    const currentUrl = wc?.getURL() || ''

    const tryAutoLoginAndRetry = async (reason: string): Promise<any | null> => {
      if (options._retriedAfterLogin || !this.autoLoginTrigger) return null
      this.pushLog(true, `[${this.siteProfile.id}站点] ${reason}，尝试自动重新登录...`)
      const loginRes = await this.autoLoginTrigger(reason)
      if (!loginRes.ok) {
        this.pushLog(false, `[${this.siteProfile.id}站点] 自动登录未成功：${loginRes.message}`)
        throw new Error(`${reason}（${loginRes.message}）`)
      }
      this.pushLog(true, `[${this.siteProfile.id}站点] 自动重新登录成功，重试同步请求`)
      return await this.requestTab1JsonOnce({ ...options, _retriedAfterLogin: true })
    }

    if (wc && currentUrl.startsWith(allowedOrigin)) {
      let pageAuthFailReason = ''
      try {
        const res = await wc.executeJavaScript(
          `(async function() {
            const ctrl = new AbortController();
            // 窗口 1 可能已经跳到另一个站点（切站点 / 页面加载中）：域名不对就不发请求，交给主进程按本站 Cookie 请求
            if (location.origin !== ${JSON.stringify(allowedOrigin)}) return { __tab5WrongOrigin: location.origin };
            const timer = setTimeout(() => ctrl.abort(), 45000);
            try {
              // 用完整地址：页面中途跳走时跨域请求直接失败，不会拿到别的站点的数据
              const resp = await fetch(${JSON.stringify(apiUrl)}, {
                method: ${JSON.stringify(options.method)},
                credentials: 'include',
                signal: ctrl.signal,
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
              if (resp.status === 401) {
                return { __tab5AuthFail: '同步接口返回 401 Unauthorized' };
              }
              if (resp.redirected && /login|auth/i.test(resp.url || '')) {
                return { __tab5AuthFail: '同步接口被重定向到登录页' };
              }
              const rawText = await resp.text();
              const trimmed = (rawText || '').trim();
              if (!trimmed) {
                return { __tab5AuthFail: '同步接口返回空响应 (HTTP ' + resp.status + ')' };
              }
              if (trimmed.startsWith('<')) {
                return { __tab5AuthFail: '同步接口返回 HTML 页面 (疑似登录失效)' };
              }
              const data = JSON.parse(trimmed);
              if (data && typeof data === 'object' && Number(data.code) === 401) {
                return { __tab5AuthFail: '同步接口返回 code=401' };
              }
              return data;
            } finally {
              clearTimeout(timer);
            }
          })()`,
          true
        )
        if (res && typeof res === 'object' && typeof res.__tab5AuthFail === 'string') {
          pageAuthFailReason = res.__tab5AuthFail
        } else {
          const wrongOrigin = !!(res && typeof res === 'object' && '__tab5WrongOrigin' in res)
          if (res && typeof res === 'object' && !wrongOrigin) {
            return res
          }
          // 域名不对时请求没有发出：noFallback 走下面的「请先切到站点」提示，其余改用 Cookie 请求
          if (options.noFallback && !wrongOrigin) throw new Error('后台没有返回 JSON')
        }
      } catch (err: any) {
        // fallback to session cookie fetch
        if (options.noFallback) {
          throw new Error(`请求结果未知（${err?.message || err}），请到后台核对是否已经生效，不要直接重试`)
        }
      }

      if (pageAuthFailReason) {
        const retried = await tryAutoLoginAndRetry(pageAuthFailReason)
        if (retried !== null) return retried
        throw new Error(`站点 ${this.siteProfile.id} ${pageAuthFailReason}，请重新登录`)
      }
    }
    if (options.noFallback) {
      throw new Error(`请先把窗口 1 切到 ${this.siteProfile.id} 后台页面并登录（没有发出请求）`)
    }

    const ses = session.fromPartition(this.siteProfile.partition)
    // 注意：新系统认证 Cookie (IAM-ACCESS) 的 path 为 /sys-admin，必须传 apiUrl 才能匹配读取，传 allowedOrigin 会漏掉 IAM-ACCESS 导致 403 Deny！
    const cookies = await ses.cookies.get({ url: apiUrl })
    const hasAuthCookie = cookies.some(
      (c) =>
        (c.name === 'IAM-ACCESS' || c.name === 'JSESSIONID' || c.name === 'CF_Authorization') &&
        Boolean(c.value)
    )
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    if (!cookieHeader || !hasAuthCookie) {
      const retried = await tryAutoLoginAndRetry('尚未获取到站点认证 Cookie (IAM-ACCESS)')
      if (retried !== null) return retried
      throw new Error(`站点 ${this.siteProfile.id} 尚未登录，无法获取认证 Cookie（请切换至该站点登录一次）`)
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 45000)
    let mainAuthFailReason = ''
    try {
      const resp = await fetch(apiUrl, {
        method: options.method,
        signal: controller.signal,
        headers: {
          accept: 'application/json, text/javascript, */*; q=0.01',
          'accept-language': 'zh-CN',
          'content-type':
            options.method === 'POST' ? 'application/json' : 'application/x-www-form-urlencoded',
          cookie: cookieHeader,
          lang: 'zh-CN',
          'x-requested-with': 'XMLHttpRequest',
          ...apiHeaders,
        },
        body:
          options.method === 'POST' && options.body !== undefined
            ? JSON.stringify(options.body)
            : undefined,
      })
      if (resp.status === 401) {
        mainAuthFailReason = '同步接口返回 401 Unauthorized'
      } else if (resp.redirected && /login|auth/i.test(resp.url || '')) {
        mainAuthFailReason = '同步接口被重定向到登录页'
      } else {
        const rawText = await resp.text()
        const trimmed = (rawText || '').trim()
        if (!trimmed) {
          mainAuthFailReason = `同步接口返回空响应 (HTTP ${resp.status})`
        } else if (trimmed.startsWith('<')) {
          mainAuthFailReason = '同步接口返回 HTML 页面 (疑似登录失效)'
        } else {
          let json: any = null
          try {
            json = JSON.parse(trimmed)
          } catch {
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
            throw new Error(`接口返回非 JSON 内容 (HTTP ${resp.status})`)
          }
          if (json && typeof json === 'object' && Number(json.code) === 401) {
            mainAuthFailReason = '同步接口返回 code=401'
          } else if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}${json?.msg ? ` (${json.msg})` : ''}`)
          } else {
            return json
          }
        }
      }
    } finally {
      clearTimeout(timeout)
    }

    if (mainAuthFailReason) {
      const retried = await tryAutoLoginAndRetry(mainAuthFailReason)
      if (retried !== null) return retried
      throw new Error(mainAuthFailReason)
    }
  }

  /** 养客记录每天的总条数缓存（key = agentId|日期）：今天 30 秒，往日 30 分钟 */
  private patronDayTotalCache = new Map<string, { total: number; at: number }>()

  /** 单日拉取 /v2/user/getUserPatronControlLogList 一页（后端限制查询时间范围不能超过 1 天） */
  private async fetchPatronDayPage(
    day: string,
    page: number,
    size: number
  ): Promise<{ total: number; rows: any[] }> {
    const token = await this.tokenResolver()
    if (!token) {
      throw new Error('窗口 2 尚未登录或未获取到 Token，无法拉取养客记录')
    }
    const queryParams: Record<string, any> = {
      page,
      size,
      agent_id: this.siteProfile.agentId,
      type: 14,
      start_time: Math.floor(Date.parse(`${day}T00:00:00+07:00`) / 1000),
      end_time: Math.floor(Date.parse(`${day}T23:59:59+07:00`) / 1000),
    }
    // 接口异常（请求失败或返回 code 不对）重试，最多 TAB1_RETRY_TIMES 次，每次隔 1 秒
    let body: any = null
    // 后端网关超时 (502/503/504)、限流 (10043 请求太频繁) 多给几次机会并逐步拉长等待；其它异常按原来的 TAB1_RETRY_TIMES 重试
    const SLOW_RETRY_TIMES = 6
    for (let attempt = 0; ; attempt++) {
      let reason = ''
      let gateway = false
      let limited = false
      try {
        await patronThrottleWait()
        const res = await executeTab2EncryptedRequest({
          url: '/v2/user/getUserPatronControlLogList',
          method: 'GET',
          params: queryParams,
          token,
        })
        if (res.ok && res.decryptedData && [0, 1, 200].includes(res.decryptedData.code)) {
          patronThrottleOnSuccess()
          body = res.decryptedData
          break
        }
        gateway = [502, 503, 504, 520, 522, 524].includes(res.status)
        limited = res.decryptedData?.code === 10043 || /频繁/.test(String(res.decryptedData?.msg ?? ''))
        if (limited) patronThrottleOnLimited()
        reason = gateway
          ? `后端超时 HTTP ${res.status}（${day} 第 ${page} 页）`
          : limited
            ? `请求太频繁，已自动降速到每 ${(patronThrottle.intervalMs / 1000).toFixed(1)} 秒 1 个请求`
            : res.error ||
              (res.decryptedData?.msg ? `${res.decryptedData.msg} (code ${res.decryptedData.code})` : '') ||
              `/v2/user/getUserPatronControlLogList ${day} 第 ${page} 页 HTTP ${res.status} 失败`
      } catch (err: any) {
        reason = err?.message || String(err)
        // fetch failed 等网络层错误也按网关超时处理（连接被断开）
        gateway = true
      }
      const slow = gateway || limited
      const maxTimes = slow ? SLOW_RETRY_TIMES : TAB1_RETRY_TIMES
      if (attempt >= maxTimes) throw new Error(reason)
      const delayMs = limited
        ? Math.min(30000, 5000 * (attempt + 1))
        : gateway
          ? Math.min(30000, 3000 * (attempt + 1))
          : TAB1_RETRY_DELAY_MS
      this.pushLog(
        false,
        `${limited ? '[限流]' : '[接口异常]'} 养客记录：${reason}，${Math.round(delayMs / 1000)} 秒后第 ${attempt + 1}/${maxTimes} 次重试`
      )
      await new Promise((r) => setTimeout(r, delayMs))
    }
    const total = Number(body?.data?.total ?? 0)
    this.patronDayTotalCache.set(`${this.siteProfile.agentId}|${day}`, { total, at: Date.now() })
    return {
      total,
      rows: Array.isArray(body?.data?.list) ? body.data.list : [],
    }
  }

  private async getPatronDayTotal(day: string): Promise<number> {
    const today = getUtc7DateString(0)
    const ttl = day >= today ? 30 * 1000 : 30 * 60 * 1000
    const hit = this.patronDayTotalCache.get(`${this.siteProfile.agentId}|${day}`)
    if (hit && Date.now() - hit.at < ttl) return hit.total
    const res = await this.fetchPatronDayPage(day, 1, 1)
    if (TAB5_PAGE_DELAY_MS > 0) await new Promise((r) => setTimeout(r, TAB5_PAGE_DELAY_MS))
    return res.total
  }

  /**
   * 养客记录按日期范围分页：后端现在限制单次查询不能超过 1 天，
   * 这里按天（从 endDate 往 startDate 倒序）逐天查询，再拼成一个虚拟的连续列表，
   * 对外保持原来 (page, size, startDate, endDate) → { total, rows } 的语义。
   */
  private async fetchPatronRangePage(
    pageNumber: number,
    pageSize: number,
    startDate: string,
    endDate: string
  ): Promise<{ total: number; rows: any[] }> {
    // 实际发给后端的每页条数最多 20 行（大页容易 504 超时）；调用方要 100 条就拆成 5 个 20 条请求拼起来
    const chunk = Math.max(1, Math.min(pageSize, TAB5_PATRON_SERVER_PAGE_SIZE))
    const wantFrom = (pageNumber - 1) * pageSize
    const wantTo = wantFrom + pageSize
    const today = getUtc7DateString(0)
    const end = endDate > today ? today : endDate
    if (startDate >= end) {
      return await this.fetchPatronDaySlice(startDate > end ? startDate : end, wantFrom, wantTo, chunk)
    }
    const days: string[] = []
    for (let d = end; d >= startDate && days.length < 3660; d = addDaysToDate(d, -1)) days.push(d)

    const totals: number[] = []
    for (const d of days) {
      totals.push(await this.getPatronDayTotal(d))
    }
    const total = totals.reduce((a, b) => a + b, 0)

    const rows: any[] = []
    let base = 0
    for (let i = 0; i < days.length && base < wantTo; i++) {
      const dayTotal = totals[i]
      const lo = Math.max(wantFrom, base) - base
      const hi = Math.min(wantTo, base + dayTotal) - base
      base += dayTotal
      if (hi <= lo) continue
      rows.push(...(await this.fetchPatronDaySlice(days[i], lo, hi, chunk)).rows)
    }
    return { total, rows }
  }

  /** 取某天养客列表中 [lo, hi) 这段：按 chunk 对齐请求覆盖它的后端页，再截取 */
  private async fetchPatronDaySlice(
    day: string,
    lo: number,
    hi: number,
    chunk: number
  ): Promise<{ total: number; rows: any[] }> {
    const rows: any[] = []
    let total = 0
    const firstPage = Math.floor(lo / chunk) + 1
    const lastPage = Math.floor((hi - 1) / chunk) + 1
    for (let p = firstPage; p <= lastPage; p++) {
      const res = await this.fetchPatronDayPage(day, p, chunk)
      total = res.total
      const pageStart = (p - 1) * chunk
      const from = Math.max(lo, pageStart) - pageStart
      const to = Math.min(hi, pageStart + chunk) - pageStart
      rows.push(...res.rows.slice(from, to))
      if (res.rows.length < chunk) break
    }
    return { total, rows }
  }

  private async fetchSourcePage(
    source: Tab5SyncSource,
    pageNumber: number,
    pageSize: number,
    startDate: string,
    endDate: string,
    offsetStep?: number,
    extraTaskType?: number | '',
    extraIsGet?: number | '',
    sortByGetTimeDesc: boolean | 'asc' = false,
    /**
     * 时间口径。优惠明细 timeType：1 创建时间（默认）/ 2 领取时间；
     * 充值、提现 timeSearchType：1 下单时间 / 2 完成时间（默认）
     */
    timeType?: 1 | 2,
    /** 优惠明细按会员筛选的值，空为不筛 */
    searchValue = '',
    /** 优惠明细 searchType：1 会员 ID / 2 会员账号（默认）/ 3 活动 ID */
    searchType: 1 | 2 | 3 = 2,
    /** 优惠明细按小类 taskSonType 筛选，空为不筛 */
    taskSonType: number | '' = ''
  ): Promise<{ total: number; rows: any[]; sumAmount?: number }> {
    const rewardTimeType = timeType ?? 1
    const orderTimeSearchType = String(timeType ?? 2)
    const step = offsetStep && offsetStep > 0 ? offsetStep : pageSize
    const offset = (pageNumber - 1) * step

    try {
      if (source === 'users') {
        const resp = await this.requestTab1Json({
          pathnameAndSearch: '/user/list',
          method: 'POST',
          body: {
            offset,
            limit: pageSize,
            // 后台会员列表按注册时间筛选的参数名是 registerStartTime/registerEndTime，传 startTime/endTime 会被忽略并返回全部会员
            registerStartTime: startDate,
            registerEndTime: endDate,
            account: '',
            currency: '',
            registerSource: '',
            channelSource: '',
            firstRecharge: '',
            rechargeDaysType: -1,
            registerChannel: '',
            videoBuy: null,
            testTierFilter: '2',
            pageSize,
            pageNumber,
          },
        })
        if (!resp || resp.code !== 200) {
          throw new Error(resp?.msg || `/user/list 第 ${pageNumber} 页请求失败`)
        }
        return {
          total: Number(resp.data?.total ?? 0),
          rows: Array.isArray(resp.data?.result) ? resp.data.result : [],
        }
      }

      if (source === 'recharges') {
        const resp = await this.requestTab1Json({
          pathnameAndSearch: '/transferMoney/list',
          method: 'POST',
          body: {
            offset,
            limit: pageSize,
            userAccount: '',
            orderStatus: '',
            startTime: rangeStartText(startDate),
            endTime: rangeEndText(endDate),
            timeSearchType: orderTimeSearchType,
            tripartiteId: null,
            orderIndex: '',
            rechargeOrderMoney: '',
            // 0 = 全部会员（含测试层级）
            testTierFilter: '0',
            pageNumber,
            pageSize,
          },
        })
        if (!resp || resp.code !== 200) {
          throw new Error(resp?.msg || `/transferMoney/list 第 ${pageNumber} 页请求失败`)
        }
        return {
          total: Number(resp.data?.total ?? 0),
          rows: Array.isArray(resp.data?.result) ? resp.data.result : [],
        }
      }

      if (source === 'withdraws') {
        const qs = `/withdraw/list?offset=${offset}&limit=${pageSize}&userAccount=&orderStatus=&startTime=${encodeURIComponent(
          rangeStartText(startDate)
        )}&endTime=${encodeURIComponent(
          rangeEndText(endDate)
        )}&timeSearchType=${orderTimeSearchType}&tripartiteId=&financeAuditWithdrawType=&withdrawOrderMoney=&testTierFilter=0&pageNumber=${pageNumber}&pageSize=${pageSize}&_=${Date.now()}`
        const resp = await this.requestTab1Json({
          pathnameAndSearch: qs,
          method: 'GET',
        })
        if (!resp || resp.code !== 200) {
          throw new Error(resp?.msg || `/withdraw/list 第 ${pageNumber} 页请求失败`)
        }
        return {
          total: Number(resp.data?.total ?? 0),
          rows: Array.isArray(resp.data?.result) ? resp.data.result : [],
        }
      }

      if (source === 'patrons') {
        return await this.fetchPatronRangePage(pageNumber, pageSize, startDate, endDate)
      }

      const taskTypeParam =
        extraTaskType !== undefined && extraTaskType !== '' ? String(extraTaskType) : ''
      const isGetParam =
        extraIsGet !== undefined && extraIsGet !== '' ? String(extraIsGet) : ''
      // timeType=1 按领取时间筛选（只含已领取记录，用于同步领取状态）；timeType=2 为按创建时间筛选
      const qs = `/rewardRecord/list?offset=${offset}&limit=${pageSize}&startTime=${encodeURIComponent(
        startDate
      )}&endTime=${encodeURIComponent(
        endDate
      )}&searchType=${searchType}&searchValue=${encodeURIComponent(searchValue)}&taskType=${encodeURIComponent(
        taskTypeParam
      )}&currency=&taskSonType=${taskSonType}&isGet=${encodeURIComponent(
        isGetParam
      )}&timeType=${rewardTimeType}&testTierFilter=0${
        // 默认按记录 id 倒序；按领取时间倒序时新领取的记录（无论哪天创建）总在最前面，用于增量；'asc' 正序用于超过 offset 上限时从另一头补拉
        sortByGetTimeDesc
          ? `&sortField=getTime&sortDirection=${sortByGetTimeDesc === 'asc' ? 'asc' : 'desc'}`
          : ''
        }&_=${Date.now()}`
      const resp = await this.requestTab1Json({
        pathnameAndSearch: qs,
        method: 'GET',
      })
      if (!resp || resp.code !== 200) {
        throw new Error(resp?.msg || `/rewardRecord/list 第 ${pageNumber} 页请求失败`)
      }
      const sumRaw = resp.data?.totalPrizeNumFormat
      return {
        total: Number(resp.data?.total ?? 0),
        rows: Array.isArray(resp.data?.list) ? resp.data.list : [],
        // 筛选条件下的彩金合计（和后台列表顶部合计一致）；接口没给就是 undefined
        sumAmount: sumRaw === undefined || sumRaw === null || sumRaw === '' ? undefined : parseMoney(sumRaw),
      }
    } finally {
      // 每次请求完成后统一停顿 100ms (TAB5_PAGE_DELAY_MS)，避免高频刷爆服务器
      if (TAB5_PAGE_DELAY_MS > 0 && !this.shouldStopCurrentCycle) {
        await new Promise((r) => setTimeout(r, TAB5_PAGE_DELAY_MS))
      }
    }
  }

  /**
   * 原始行的本地主键，与 mapAndUpsert 中各表主键规则一致
   */
  private rawRowKey(source: Tab5SyncSource, raw: any): string {
    if (source === 'users') {
      const userId = String(raw?.userId ?? raw?.id ?? '').trim()
      return userId || String(raw?.account ?? raw?.userAccount ?? '').trim()
    }
    if (source === 'recharges') {
      return String(raw?.id ?? raw?.orderNo ?? raw?.orderId ?? raw?.tradeNo ?? raw?.thirdOrderNo ?? '').trim()
    }
    if (source === 'withdraws') {
      return String(raw?.id ?? raw?.orderNo ?? raw?.orderId ?? raw?.tradeNo ?? '').trim()
    }
    if (source === 'patrons') {
      const account3dId = String(raw?.account3d_id ?? '').trim()
      const opType = Number(raw?.op_type ?? 0) || 0
      const saveSec = Number(raw?.save_time_stamp ?? 0) || 0
      return `${String(raw?.id ?? '').trim()}_${account3dId}_${opType}_${saveSec}`
    }
    return String(raw?.id ?? raw?.recordId ?? raw?.orderNo ?? '').trim()
  }

  /**
   * 当前页最后 20 条中是否有本地还没有的记录（必须在写入前调用）。都已存在说明已追平，不必翻下一页
   */
  private tailHasNewRows(source: Tab5SyncSource, rawRows: any[]): boolean {
    const tailKeys = rawRows
      .slice(-INCREMENTAL_TAIL_ROWS)
      .map((r) => this.rawRowKey(source, r))
      .filter(Boolean)
    if (tailKeys.length === 0) return false
    const existing = this.db.maintenance.filterExistingKeys(source, tailKeys)
    return tailKeys.some((k) => !existing.has(k))
  }

  private mapAndUpsert(source: Tab5SyncSource, rawRows: any[]): number {
    if (!rawRows || rawRows.length === 0) return 0

    if (source === 'users') {
      const records: Tab5UserRecord[] = []
      for (const u of rawRows) {
        const userId = String(u?.userId ?? u?.id ?? '').trim()
        const account = String(u?.account ?? u?.userAccount ?? '').trim()
        if (!userId && !account) continue
        const regRaw =
          u?.regTime ?? u?.registerTime ?? u?.createTime ?? u?.registerTimeFormatter ?? ''
        const regTs = parseTimestampMs(regRaw)
        const firstRaw = u?.firstRechargeTime ?? u?.firstRechargeTimeFormatter ?? ''
        const firstTs = parseTimestampMs(firstRaw)
        const loginRaw = u?.lastActiveTime ?? u?.lastLoginTime ?? u?.loginTime ?? ''
        const lastActiveTs = parseTimestampMs(loginRaw)
        const totalRecharge = parseMoney(u?.totalRecharge ?? u?.rechargeMoney ?? u?.rechargeAmount)
        const totalWithdraw = parseMoney(u?.totalWithdraw ?? u?.withdrawMoney ?? u?.withdrawAmount)
        const netDiff =
          u?.totalRechargeSubWithdraw !== undefined && u?.totalRechargeSubWithdraw !== null && u?.totalRechargeSubWithdraw !== ''
            ? parseMoney(u.totalRechargeSubWithdraw)
            : Number((totalRecharge - totalWithdraw).toFixed(2))
        records.push({
          userId: userId || account,
          account,
          channelSource: String(u?.channelSource ?? '').trim(),
          registerChannel: String(u?.registerChannelName ?? u?.registerChannel ?? '').trim(),
          registerSource: String(u?.registerSource ?? u?.registerSourceFormatter ?? '').trim(),
          vipLevel: Number(u?.vipLevel ?? u?.vip ?? 0) || 0,
          currency: String(u?.currency ?? u?.currencyDesc ?? '').trim(),
          balance: parseMoney(u?.totalBalance ?? u?.balance ?? u?.accountBalance ?? u?.money),
          totalRecharge,
          totalWithdraw,
          netDiff,
          rechargeCount: Number(u?.rechargeTimes ?? u?.rechargeCount ?? 0) || 0,
          withdrawCount: Number(u?.withdrawTimes ?? u?.withdrawCount ?? 0) || 0,
          firstRechargeAmount: parseMoney(u?.firstRechargeMoney ?? u?.firstRechargeAmount),
          firstRechargeTime: formatTimeText(firstRaw, firstTs),
          firstRechargeTs: firstTs,
          registerTime: formatTimeText(regRaw, regTs),
          registerTs: regTs,
          registerDate: formatDateFromTsOrText(regTs, regRaw),
          lastLoginTime: formatTimeText(loginRaw, lastActiveTs),
          lastActiveTs,
          parentAccount: String(u?.parentAccount ?? u?.inviteAccount ?? '').trim(),
          agentAccount: String(u?.agentAccount ?? u?.topAgentAccount ?? '').trim(),
          remark: String(u?.remark ?? '').trim(),
          isTest: isTestTierUser(u) ? 1 : 0,
        })
      }
      return this.db.users.upsert(records).insertedOrUpdated
    }

    if (source === 'recharges') {
      const records: Tab5RechargeRecord[] = []
      for (const r of rawRows) {
        // 注意：orderIndex 是「第几次充值」序号，绝对不能用作订单主键！
        const orderKey = String(
          r?.id ?? r?.orderNo ?? r?.orderId ?? r?.tradeNo ?? r?.thirdOrderNo ?? ''
        ).trim()
        if (!orderKey) continue
        const status = Number(r?.orderStatus ?? 0) || 0
        const statusText = String(r?.orderStatusFormatter ?? r?.orderStatusName ?? status).trim()
        const isSuccess = status === 2 || status === 13 || statusText.includes('成功') ? 1 : 0
        const createRaw = r?.createTime ?? r?.createTimeFormatter ?? r?.placeTime ?? ''
        const createTs = parseTimestampMs(createRaw)
        const completeRaw = r?.completeTime ?? r?.completeTimeFormatter ?? r?.callbackTime ?? ''
        const completeTs = parseTimestampMs(completeRaw)
        const eventTs = completeTs || createTs
        const orderMoney = parseMoney(
          r?.rechargeOrderMoney ?? r?.rechargeOrderMoneyFormatter ?? r?.orderMoney
        )
        const actualMoney = parseMoney(
          r?.rechargeMoney ?? r?.rechargeMoneyFormatter ?? r?.actualMoney ?? orderMoney
        )
        records.push({
          orderKey,
          orderNo: String(r?.rechargeOrderNumber ?? r?.orderNo ?? '').trim(),
          userId: String(r?.userId ?? '').trim(),
          userAccount: String(r?.userAccount ?? r?.account ?? '').trim(),
          orderStatus: status,
          orderStatusText: statusText,
          isSuccess,
          tripartiteId: String(r?.tripartiteId ?? '').trim(),
          channelName: String(
            r?.tripartiteName ?? r?.channelName ?? r?.payChannelName ?? r?.tripartiteId ?? ''
          ).trim(),
          orderMoney,
          actualMoney: actualMoney || orderMoney,
          currency: String(r?.currency ?? r?.currencyDesc ?? '').trim(),
          createTime: formatTimeText(createRaw, createTs),
          createTs,
          completeTime: formatTimeText(completeRaw, completeTs),
          completeTs,
          eventTs,
          eventDate: formatDateFromTsOrText(eventTs, completeRaw || createRaw),
        })
      }
      const res = this.db.orders.upsertRecharges(records)
      this.orderStatusChangedTotal += res.statusChangedCount
      // 仅对新增成功单、或状态/金额发生变更（含 0→1 待支付转成功 与 1→0 冲正/撤销）的会员触发幂等重算
      if (res.affectedAccounts.length > 0 || res.affectedUserIds.length > 0) {
        this.db.users.recomputeStats(res.affectedAccounts, res.affectedUserIds)
      }
      return res.insertedOrUpdated
    }

    if (source === 'withdraws') {
      const records: Tab5WithdrawRecord[] = []
      for (const w of rawRows) {
        const orderKey = String(
          w?.id ?? w?.orderNo ?? w?.orderId ?? w?.tradeNo ?? ''
        ).trim()
        if (!orderKey) continue
        const status = Number(w?.orderStatus ?? 0) || 0
        const statusText = String(w?.orderStatusFormatter ?? w?.orderStatusName ?? status).trim()
        const isRejectedOrFailed =
          statusText.includes('拒绝') ||
          statusText.includes('取消') ||
          statusText.includes('失败') ||
          statusText.includes('超时')
        const isSuccess =
          !isRejectedOrFailed &&
            (status === 9 ||
              statusText.includes('成功') ||
              statusText.includes('已出款') ||
              statusText.includes('已打款'))
            ? 1
            : 0
        const createRaw = w?.createTime ?? w?.createTimeFormatter ?? w?.applyTime ?? ''
        const createTs = parseTimestampMs(createRaw)
        const completeRaw = w?.completeTime ?? w?.completeTimeFormatter ?? w?.auditTime ?? ''
        const completeTs = parseTimestampMs(completeRaw)
        const eventTs = completeTs || createTs
        const orderMoney = parseMoney(
          w?.withdrawOrderMoney ?? w?.withdrawOrderMoneyFormatter ?? w?.orderMoney
        )
        const actualMoney = parseMoney(
          w?.withdrawMoney ?? w?.actualMoney ?? w?.realMoney ?? orderMoney
        )
        records.push({
          orderKey,
          orderNo: String(w?.withdrawOrderNumber ?? w?.orderNo ?? '').trim(),
          userId: String(w?.userId ?? '').trim(),
          userAccount: String(w?.userAccount ?? w?.account ?? '').trim(),
          orderStatus: status,
          orderStatusText: statusText,
          isSuccess,
          tripartiteId: String(w?.tripartiteId ?? '').trim(),
          channelName: String(
            w?.tripartiteName ?? w?.channelName ?? w?.bankName ?? w?.tripartiteId ?? ''
          ).trim(),
          withdrawType: String(
            w?.financeAuditWithdrawTypeFormatter ?? w?.withdrawType ?? ''
          ).trim(),
          financeWithdrawType: parseFinanceWithdrawType(w),
          orderMoney,
          actualMoney: actualMoney || orderMoney,
          fee: parseMoney(w?.fee ?? w?.withdrawFee ?? w?.serviceFee),
          currency: String(w?.currency ?? w?.currencyDesc ?? '').trim(),
          createTime: formatTimeText(createRaw, createTs),
          createTs,
          completeTime: formatTimeText(completeRaw, completeTs),
          completeTs,
          eventTs,
          eventDate: formatDateFromTsOrText(eventTs, completeRaw || createRaw),
        })
      }
      const res = this.db.orders.upsertWithdraws(records)
      this.orderStatusChangedTotal += res.statusChangedCount
      // 仅对新增成功单、或状态/金额发生变更（含 0→1 审核通过出款 与 1→0 退单/驳回）的会员触发幂等重算
      if (res.affectedAccounts.length > 0 || res.affectedUserIds.length > 0) {
        this.db.users.recomputeStats(res.affectedAccounts, res.affectedUserIds)
      }
      return res.insertedOrUpdated
    }

    if (source === 'patrons') {
      const OP_MAP: Record<number, string> = {
        0: '自动开启',
        1: '手动开启',
        2: '手动关闭',
        3: '达成条件关闭',
        4: '超时关闭',
      }
      const SPEED_MAP: Record<number, string> = {
        0: '快速养客',
        1: '慢速养客',
        2: '极速养客',
      }
      // TEMP-DEBUG-PATRON-RAW
      try {
        const fs = require('node:fs')
        const f = `C:/Users/galuo/AppData/Local/Temp/claude/s/740122995862/scratchpad/patron_raw_${this.siteProfile.agentId}.json`
        const prev = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : []
        if (prev.length < 60) fs.writeFileSync(f, JSON.stringify([...prev, ...rawRows.slice(0, 20)], null, 1))
      } catch {}
      const records: Tab5PatronRecord[] = []
      for (const item of rawRows) {
        const account3dId = String(item?.account3d_id ?? '').trim()
        const userAccount = String(item?.account3d ?? '').trim()
        const opType = Number(item?.op_type ?? 0) || 0
        const patronType = Number(item?.patron_type ?? 0) || 0
        const saveSec = Number(item?.save_time_stamp ?? 0) || 0
        const saveTs = saveSec > 1e12 ? saveSec : saveSec * 1000
        // 窗口 2 养客 id 为 18 位雪花整数，JSON.parse 会因超出 Number.MAX_SAFE_INTEGER 丢失末两位精度导致主键碰撞覆盖，
        // 必须拼接 account3dId + opType + saveSec 构成唯一复合主键
        const rawId = String(item?.id ?? '').trim()
        const recordKey = `${rawId}_${account3dId}_${opType}_${saveSec}`
        if (!recordKey) continue
        records.push({
          recordKey,
          agentId: Number(item?.agent_id ?? this.siteProfile.agentId) || 0,
          agentName: String(item?.agent_name ?? '').trim(),
          account3dId,
          userAccount,
          userId: String(item?.user_id ?? '').trim(),
          opType,
          opTypeText: OP_MAP[opType] || `状态${opType}`,
          patronType,
          patronTypeText: SPEED_MAP[patronType] || `类型${patronType}`,
          presetAmount: Number((Number(item?.amount ?? 0) / 10000).toFixed(2)),
          giftAmount: Number((Number(item?.patron_gift_amount ?? 0) / 10000).toFixed(2)),
          betCount: Number(item?.patron_bet_count ?? 0) || 0,
          successBetCount: Number(item?.patron_success_bet_count ?? 0) || 0,
          currency: String(item?.currency_name ?? 'IDR').trim(),
          saveTs,
          eventDate: formatDateFromTsOrText(saveTs),
          saveTime: formatTimeText('', saveTs),
        })
      }
      return this.db.patrons.upsert(records).insertedOrUpdated
    }

    return this.db.rewards.upsert(this.mapRewardRecords(rawRows)).insertedOrUpdated
  }

  /**
   * 把 /rewardRecord/list 原始行映射为本地 rewards 记录
   */
  private mapRewardRecords(rawRows: any[]): Tab5RewardRecord[] {
    const TASK_TYPE_NAME_TO_ID: Record<string, number> = {
      VIP领取: 2,
      推荐位: 3,
      任务领取: 4,
      下注奖励: 5,
      活动领取: 6,
      代理佣金: 7,
      返水领取: 8,
      '任务中心-新人': 9,
      '任务中心-每日': 10,
      '任务中心-每周': 11,
      利息宝: 12,
      公告: 13,
      APP下载奖励: 14,
    }
    const pickStr = (...vals: any[]): string => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim()
        if (typeof v === 'number' && Number.isFinite(v)) return String(v)
      }
      return ''
    }

    const records: Tab5RewardRecord[] = []
    for (const rw of rawRows) {
      const userAccount = String(rw?.userAccount ?? rw?.account ?? '').trim()
      const rawTypeStr = pickStr(rw?.taskType)
      const rawSonStr = pickStr(rw?.taskSonType)
      const taskType =
        (Number(rw?.taskType) > 0 ? Number(rw?.taskType) : TASK_TYPE_NAME_TO_ID[rawTypeStr]) || 0
      const taskSonType = parseRewardSonType(rw?.taskSonType)
      const createRaw = rw?.createTime ?? rw?.createTimeFormatter ?? rw?.rewardTime ?? ''
      const createTs = parseTimestampMs(createRaw)
      const getRaw = rw?.getTime ?? rw?.getTimeFormatter ?? ''
      const getTs = parseTimestampMs(getRaw)
      const eventTs = createTs || getTs
      const prizeAmount = parseMoney(
        rw?.prizeNum ?? rw?.prizeAmount ?? rw?.rewardMoney ?? rw?.money,
        4
      )
      const recordKey =
        String(rw?.id ?? rw?.recordId ?? rw?.orderNo ?? '').trim() ||
        `${userAccount}_${taskType}_${taskSonType}_${eventTs}_${prizeAmount}`
      if (!recordKey) continue
      const actName = pickStr(rw?.activityNameFormat, rw?.activityName, rw?.taskName)
      const taskNameParts = [rawTypeStr, rawSonStr, actName].filter(Boolean)
      records.push({
        recordKey,
        userId: String(rw?.userId ?? '').trim(),
        userAccount,
        taskType,
        taskSonType,
        taskName: Array.from(new Set(taskNameParts)).join(' / '),
        prizeAmount,
        isClaimed: Boolean(rw?.getTime) || rw?.isGet === '已领取' || Number(rw?.isGet) === 1 ? 1 : 0,
        getTime: formatTimeText(getRaw, getTs),
        createTime: formatTimeText(createRaw, createTs),
        eventTs,
        eventDate: formatDateFromTsOrText(eventTs, createRaw || getRaw),
        currency: pickStr(rw?.userCurrencyDesc, rw?.currency, rw?.currencyDesc),
        activityId: pickStr(rw?.activityId, rw?.activity_id),
      })
    }
    return records
  }

  /**
   * 日期区间对账：远端与本地条数不一致时二分缩小日期区间，定位到具体某天后交给 onDay 补齐。
   * 相等的区间整段跳过，请求次数约 O(问题天数 × log 天数)；maxDays 限制本次最多处理几个问题日
   */
  private async bisectMismatchedDays(
    startDate: string,
    endDate: string,
    remoteCount: (s: string, e: string) => Promise<number>,
    localCount: (s: string, e: string) => number,
    onDay: (day: string) => Promise<void>,
    budget: { requests: number; daysLeft: number },
    knownRemote?: number,
    skipDay?: (day: string, remote: number) => boolean
  ): Promise<number> {
    if (this.shouldStopCurrentCycle || budget.daysLeft <= 0) return knownRemote ?? 0
    let remote = knownRemote
    if (remote === undefined) {
      remote = await remoteCount(startDate, endDate)
      budget.requests++
    }
    const local = localCount(startDate, endDate)
    if (remote === local) return remote
    if (startDate === endDate) {
      // 本地多于远端（如会员后来被划入测试层级）无需补拉，仅远端多于本地时才处理
      if (remote > local && !skipDay?.(startDate, remote)) {
        budget.daysLeft--
        await onDay(startDate)
      }
      return remote
    }
    const span = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000)
    const mid = addDaysToDate(startDate, Math.floor(span / 2))
    const leftRemote = await remoteCount(startDate, mid)
    budget.requests++
    await this.bisectMismatchedDays(startDate, mid, remoteCount, localCount, onDay, budget, leftRemote, skipDay)
    await this.bisectMismatchedDays(
      addDaysToDate(mid, 1),
      endDate,
      remoteCount,
      localCount,
      onDay,
      budget,
      Math.max(0, remote - leftRemote),
      skipDay
    )
    return remote
  }

  /**
   * 正序（第 1 页 → 末页）按创建时间（timeType=2，含未领取）拉取 rewards 某创建日（tType 为 '' 时整天不分大类，否则为该大类）的记录，按 id 找出本地缺漏记录。
   * - 远端按 id 倒序：同步期间新创建的记录插在表头，正序翻页遇到插入只会重复、不会漏
   * - 后端 offset 硬上限 10000（超过后始终返回 offset=10000 那一页）
   * - stopWhenCaughtUp：本地该桶条数追平远端即停止翻页（增量用）；否则整桶拉完（查缺补漏用）
   */
  private async syncRewardBucket(
    label: string,
    day: string,
    tType: number | '',
    remoteTotal: number,
    localKeys: Set<string>,
    autoRepair: boolean,
    stopWhenCaughtUp: boolean
  ): Promise<{ missingRows: any[]; requests: number }> {
    const missingRows: any[] = []
    let requests = 0
    // 这一天这一类超过上限、已经拉过一遍：自动对账不再重复拉（手动查缺补漏照拉）
    if (tType !== '' && stopWhenCaughtUp && this.getRewardCapDone().has(`${day}|${tType}`)) {
      return { missingRows, requests }
    }
    // 单个大类超过 offset 上限：再按领取状态拆成两半分别拉（两半条数加起来等于这一桶才拆，参数值不对就按原样拉）
    if (tType !== '' && remoteTotal > REWARD_OFFSET_CAP) {
      const split = await this.probeRewardClaimSplit(day, tType, remoteTotal)
      requests += split.requests
      if (split.parts) {
        // 拆开后还有一半超过上限：拉完记下来，之后不再重复拉
        const stillOverCap = split.parts.some((x) => x.total > REWARD_OFFSET_CAP)
        for (const part of split.parts) {
          if (this.shouldStopCurrentCycle) break
          const localPart = () => this.db.rewards.countByCreateDayTaskTypeClaimed(day, tType, part.claimed)
          if (part.total <= localPart()) continue
          const res = await this.pullRewardBucketPages(
            label, day, tType, part.isGet, `大类${tType}${part.claimed ? '已领取' : '未领取'}`,
            part.total, localPart, localKeys, autoRepair, stopWhenCaughtUp
          )
          requests += res.requests
          missingRows.push(...res.missingRows)
        }
        if (stillOverCap && !this.shouldStopCurrentCycle) this.markRewardCapDone(day, tType, label, remoteTotal)
        return { missingRows, requests }
      }
    }
    const localBucketCount = () =>
      tType === ''
        ? this.db.rewards.countByCreateDay(day, day)
        : this.db.rewards.countByCreateDayTaskType(day).get(tType) || 0
    const res = await this.pullRewardBucketPages(
      label, day, tType, '', tType === '' ? '全天' : `大类${tType}`,
      remoteTotal, localBucketCount, localKeys, autoRepair, stopWhenCaughtUp
    )
    // 拆不开、只能拉到前 10000 条：拉完记下来，之后不再重复拉
    if (tType !== '' && remoteTotal > REWARD_OFFSET_CAP && !this.shouldStopCurrentCycle) {
      this.markRewardCapDone(day, tType, label, remoteTotal)
    }
    return { missingRows: [...missingRows, ...res.missingRows], requests: requests + res.requests }
  }

  /**
   * 领取状态对账（按领取日，timeType=1 只含已领取）：最近几天已结束的领取日，远端已领取条数 / 彩金合计和本地对不上时，
   * 按大类找出对不上的，再按领取时间倒序（不够再正序，两头合计最多 2 万条）整页重拉入库，刷新漏掉的领取状态。
   * 创建日对账只比条数，领取前后条数不变，发现不了领取状态漏更新，所以单独对一遍。
   * 某大类整桶拉完仍对不上，记下远端条数 / 金额，没变化就不再重拉。
   */
  private async reconcileRewardsClaimedRecent(label: string, endDate: string, days = 3): Promise<void> {
    const same = (remote: { count: number; amount?: number }, local: { count: number; amount: number }) =>
      remote.count === local.count &&
      // 后台合计保留 2 位、本地按 4 位累加，差半块以内算一致（单条返水远大于这个数）
      (remote.amount === undefined || Math.abs(remote.amount - local.amount) < 0.5)
    for (let i = 1; i <= days && !this.shouldStopCurrentCycle; i++) {
      const day = addDaysToDate(endDate, -i)
      const probe = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, '', '', false, 1)
      const localByType = this.db.rewards.sumByGetDayTaskType(day)
      const localAll = { count: 0, amount: 0 }
      for (const v of localByType.values()) {
        localAll.count += v.count
        localAll.amount += v.amount
      }
      if (same({ count: probe.total, amount: probe.sumAmount }, localAll)) continue
      const dayKey = `${day}|*|${probe.total}|${probe.sumAmount ?? ''}`
      if (this.rewardClaimNoGain.has(dayKey)) continue

      let fixed = 0
      let stillDiff = false
      for (const tType of REWARD_SPLIT_TYPES) {
        if (this.shouldStopCurrentCycle) return
        this.updateSourceStatus('rewards', `[${label}] 领取对账 ${day} 大类${tType}`)
        const tProbe = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, tType, '', false, 1)
        const remote = { count: tProbe.total, amount: tProbe.sumAmount }
        const localNow = () => this.db.rewards.sumByGetDayTaskType(day).get(tType) || { count: 0, amount: 0 }
        if (same(remote, localNow())) continue
        const key = `${day}|${tType}|${remote.count}|${remote.amount ?? ''}`
        if (this.rewardClaimNoGain.has(key)) {
          stillDiff = true
          continue
        }
        const before = localNow()
        const pageSize = 100
        const capPages = Math.floor(REWARD_OFFSET_CAP / pageSize)
        // 先倒序（最多 1 万条），追不平再正序：超过 offset 上限的部分从另一头补；同一秒大量领取时顺序不固定，两头都拉更稳
        const passes: (true | 'asc')[] = [true, 'asc']
        let caughtUp = false
        for (const dir of passes) {
          const pages = Math.min(Math.ceil(remote.count / pageSize), capPages)
          for (let p = 1; p <= pages && !this.shouldStopCurrentCycle; p++) {
            this.updateSourceStatus(
              'rewards',
              `[${label}] 领取对账 ${day} 大类${tType} ${dir === 'asc' ? '正序' : '倒序'}第${p}/${pages}页`
            )
            const res = await this.fetchSourcePage('rewards', p, pageSize, day, day, pageSize, tType, '', dir, 1)
            if (res.rows.length === 0) break
            this.mapAndUpsert('rewards', res.rows)
            if (same(remote, localNow())) {
              caughtUp = true
              break
            }
          }
          if (caughtUp || this.shouldStopCurrentCycle) break
        }
        const after = localNow()
        const gained = after.count - before.count
        if (gained > 0 || Math.abs(after.amount - before.amount) >= 0.01) {
          fixed += Math.max(gained, 0)
          this.pushLog(
            true,
            `[${label}] 领取对账 ${day} 大类${tType}：远端 ${remote.count} 条${remote.amount !== undefined ? `/${remote.amount.toFixed(2)}` : ''}，本地 ${before.count}→${after.count} 条 ${before.amount.toFixed(2)}→${after.amount.toFixed(2)}`
          )
        }
        if (!caughtUp && !this.shouldStopCurrentCycle) {
          stillDiff = true
          this.rewardClaimNoGain.add(key)
          this.pushLog(
            false,
            `[${label}] 领取对账 ${day} 大类${tType} 整桶重拉后仍对不上：远端 ${remote.count} 条${remote.amount !== undefined ? `/${remote.amount.toFixed(2)}` : ''}，本地 ${after.count} 条/${after.amount.toFixed(2)}，远端不变前不再重拉`
          )
        }
      }
      // 整天还是对不上（某大类拉不平，或差在 REWARD_SPLIT_TYPES 以外的大类）：远端不变前不再逐类探测
      if (!this.shouldStopCurrentCycle) {
        const localEnd = { count: 0, amount: 0 }
        for (const v of this.db.rewards.sumByGetDayTaskType(day).values()) {
          localEnd.count += v.count
          localEnd.amount += v.amount
        }
        if (stillDiff || !same({ count: probe.total, amount: probe.sumAmount }, localEnd)) {
          this.rewardClaimNoGain.add(dayKey)
        }
      }
      if (fixed > 0) this.pushLog(true, `[${label}] 领取对账 ${day} 共补上 ${fixed} 条领取状态`)
    }
  }

  /**
   * 试出 /rewardRecord/list 的 isGet 取值：哪一组「已领取 + 未领取」条数加起来等于这一桶总数就用哪组；
   * 两组都对不上返回 null（按原样拉，超出上限的部分拉不到）
   */
  private async probeRewardClaimSplit(
    day: string,
    tType: number,
    remoteTotal: number
  ): Promise<{ parts: { isGet: number; claimed: 0 | 1; total: number }[] | null; requests: number }> {
    let requests = 0
    const candidates: { claimedValue: number; unclaimedValue: number }[] = [
      { claimedValue: 1, unclaimedValue: 0 },
      { claimedValue: 1, unclaimedValue: 2 },
    ]
    for (const c of candidates) {
      if (this.shouldStopCurrentCycle) break
      const claimed = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, tType, c.claimedValue, false, 2)
      const unclaimed = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, tType, c.unclaimedValue, false, 2)
      requests += 2
      const sum = claimed.total + unclaimed.total
      // 拉取期间可能有新记录 / 状态变化，差几条也算对上
      if (claimed.total > 0 && unclaimed.total > 0 && claimed.total < remoteTotal && Math.abs(sum - remoteTotal) <= 20) {
        return {
          parts: [
            { isGet: c.claimedValue, claimed: 1, total: claimed.total },
            { isGet: c.unclaimedValue, claimed: 0, total: unclaimed.total },
          ],
          requests,
        }
      }
    }
    return { parts: null, requests }
  }

  /** 正序翻一个桶（某天 + 大类 + 可选领取状态）的所有页，按 id 找出本地缺漏 */
  private async pullRewardBucketPages(
    label: string,
    day: string,
    tType: number | '',
    isGet: number | '',
    bucketName: string,
    remoteTotal: number,
    localBucketCount: () => number,
    localKeys: Set<string>,
    autoRepair: boolean,
    stopWhenCaughtUp: boolean
  ): Promise<{ missingRows: any[]; requests: number }> {
    const pageSize = 100
    if (remoteTotal > REWARD_OFFSET_CAP) {
      // 同一桶同一条数只提示一次，不每轮刷屏
      const capKey = `${day}|${bucketName}|${remoteTotal}`
      if (!this.rewardCapWarned.has(capKey)) {
        this.rewardCapWarned.add(capKey)
        this.pushLog(
          false,
          `[${label}] ${day} ${bucketName} 共 ${remoteTotal} 条，超过接口 offset 上限 ${REWARD_OFFSET_CAP}，超出部分无法拉取`
        )
      }
    }
    const totalPages = Math.min(
      Math.ceil(remoteTotal / pageSize),
      Math.floor(REWARD_OFFSET_CAP / pageSize)
    )
    const localBefore = localBucketCount()
    const missingRows: any[] = []
    let requests = 0
    for (let p = 1; p <= totalPages && !this.shouldStopCurrentCycle; p++) {
      this.updateSourceStatus('rewards', `[${label}] ${day} ${bucketName} 第${p}/${totalPages}页`)
      const res = await this.fetchSourcePage('rewards', p, pageSize, day, day, pageSize, tType, isGet, false, 2)
      requests++
      if (res.rows.length === 0) break
      for (const r of res.rows) {
        const key = String(r?.id ?? r?.recordId ?? r?.orderNo ?? '').trim()
        if (!key || localKeys.has(key)) continue
        localKeys.add(key)
        missingRows.push(r)
      }
      // 整页入库：已存在的记录领取状态有变化也会一起刷新
      if (autoRepair) this.mapAndUpsert('rewards', res.rows)
      if (stopWhenCaughtUp) {
        const localNow = autoRepair ? localBucketCount() : localBefore + missingRows.length
        if (localNow >= remoteTotal) break
      }
    }
    return { missingRows, requests }
  }

  /**
   * rewards 单日对账（按创建日，含未领取）：先比按天总数，不一致再按大类比，只拉数量对不上的大类
   */
  private async reconcileRewardsDay(
    label: string,
    day: string,
    localKeys: Set<string>,
    autoRepair: boolean,
    stopWhenCaughtUp: boolean
  ): Promise<{ remoteTotal: number; localCount: number; missingRows: any[]; requests: number }> {
    this.updateSourceStatus('rewards', `[${label}] 对账 ${day}`)
    const probe = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, '', '', false, 2)
    let requests = 1
    const localCount = this.db.rewards.countByCreateDay(day, day)
    const missingRows: any[] = []
    if (probe.total <= localCount) {
      return { remoteTotal: probe.total, localCount, missingRows, requests }
    }
    const localByType = this.db.rewards.countByCreateDayTaskType(day)
    let remoteTypeSum = 0
    for (const tType of REWARD_SPLIT_TYPES) {
      if (this.shouldStopCurrentCycle) break
      const tProbe = await this.fetchSourcePage('rewards', 1, 1, day, day, 1, tType, '', false, 2)
      requests++
      remoteTypeSum += tProbe.total
      if (tProbe.total <= (localByType.get(tType) || 0)) continue
      const res = await this.syncRewardBucket(
        label,
        day,
        tType,
        tProbe.total,
        localKeys,
        autoRepair,
        stopWhenCaughtUp
      )
      requests += res.requests
      missingRows.push(...res.missingRows)
    }
    if (!this.shouldStopCurrentCycle && remoteTypeSum < probe.total) {
      this.pushLog(
        false,
        `[${label}] ${day} 远端按天 ${probe.total} 条，大类 ${REWARD_SPLIT_TYPES[0]}~${REWARD_SPLIT_TYPES[REWARD_SPLIT_TYPES.length - 1]
        } 合计仅 ${remoteTypeSum} 条，存在未覆盖的大类，请检查 REWARD_SPLIT_TYPES`
      )
    }
    return { remoteTotal: probe.total, localCount, missingRows, requests }
  }

  /**
   * users 单日补齐：正序翻该注册日的会员，按 userId 找出本地缺漏。
   * - stopWhenCaughtUp：本地该日条数追平远端即停止翻页（自动对账用，缺的通常是最新注册的，在前几页）；否则整天拉完
   * - 整天拉完仍没发现缺漏（条数口径差异，如本地 userId 合并等），记下该日远端条数，自动对账不再反复整天重拉
   */
  private async reconcileUsersDay(
    label: string,
    day: string,
    localKeys: Set<string>,
    autoRepair: boolean,
    stopWhenCaughtUp: boolean
  ): Promise<{ missingRows: any[]; requests: number }> {
    const pageSize = 100
    const missingRows: any[] = []
    const localBefore = this.db.users.countByRegisterDay(day, day)
    this.pushLog(true, `[${label}] ${day} 开始整天对账（本地 ${localBefore}，${stopWhenCaughtUp ? '自动' : '手动'}）`)
    let requests = 0
    let totalPages = 1
    let remoteTotal = 0
    // 测试层级会员也入库（is_test = 1），这里只统计个数写日志
    let testTierSeen = 0
    let reachedEnd = false
    let caughtUp = false
    for (let p = 1; p <= totalPages && !this.shouldStopCurrentCycle; p++) {
      this.updateSourceStatus('users', `[${label}] 补齐 ${day} 第${p}/${totalPages}页`)
      const res = await this.fetchSourcePage('users', p, pageSize, day, day)
      requests++
      remoteTotal = res.total
      totalPages = Math.max(1, Math.ceil(res.total / pageSize))
      if (res.rows.length === 0) {
        reachedEnd = true
        break
      }
      for (const u of res.rows) {
        if (isTestTierUser(u)) testTierSeen++
        const key = this.rawRowKey('users', u)
        if (!key || localKeys.has(key)) continue
        localKeys.add(key)
        missingRows.push(u)
      }
      if (autoRepair) this.mapAndUpsert('users', res.rows)
      if (p >= totalPages) reachedEnd = true
      if (stopWhenCaughtUp) {
        const localNow = autoRepair ? this.db.users.countByRegisterDay(day, day) : localBefore + missingRows.length
        if (localNow >= remoteTotal) {
          caughtUp = true
          break
        }
      }
    }
    const localAfter = this.db.users.countByRegisterDay(day, day)
    this.pushLog(
      true,
      `[${label}] ${day} 对账${reachedEnd ? '整天拉完' : '提前结束'}：请求 ${requests} 页 · 远端 ${remoteTotal} · 本地 ${localBefore}→${localAfter}` +
      ` · 其中测试层级 ${testTierSeen} · 本地没有的 ${missingRows.length}`
    )
    // 整天拉过一遍，或本地已追平远端（缺的已经入库）：
    // 远端、本地条数都不变时再拉也拿不到新东西，记下来以后跳过
    if ((reachedEnd || caughtUp) && !this.shouldStopCurrentCycle) {
      this.markUsersDayNoGain(day, remoteTotal)
    }
    return { missingRows, requests }
  }

  /**
   * 按日期区间二分对账 rewards（创建日）/ users（注册日），定位问题日后补齐
   */
  private async reconcileByDateRange(
    source: 'rewards' | 'users',
    startDate: string,
    endDate: string,
    autoRepair: boolean,
    stopWhenCaughtUp: boolean,
    maxDays = Infinity
  ): Promise<{ remoteTotal: number; missingRows: any[]; requests: number; completed: boolean }> {
    const label = source === 'rewards' ? '优惠明细' : '会员列表'
    const localKeys = this.db.maintenance.getAllKeys(source)
    const missingRows: any[] = []
    const budget = { requests: 0, daysLeft: maxDays }
    const remoteTotal = await this.bisectMismatchedDays(
      startDate,
      endDate,
      async (s, e) => {
        this.updateSourceStatus(source, `[${label}] 对账 ${s}~${e}`)
        return (await this.fetchSourcePage(source, 1, 1, s, e, 1, '', '', false, 2)).total
      },
      (s, e) =>
        source === 'rewards' ? this.db.rewards.countByCreateDay(s, e) : this.db.users.countByRegisterDay(s, e),
      async (day) => {
        const res =
          source === 'rewards'
            ? await this.reconcileRewardsDay(label, day, localKeys, autoRepair, stopWhenCaughtUp)
            : await this.reconcileUsersDay(label, day, localKeys, autoRepair, stopWhenCaughtUp)
        budget.requests += res.requests
        missingRows.push(...res.missingRows)
        if (res.missingRows.length > 0) {
          this.pushLog(true, `[${label}] ${day} 发现缺漏 ${res.missingRows.length} 条${autoRepair ? '，已补齐' : ''}`)
        }
      },
      budget,
      undefined,
      // 自动对账：该日整天拉过一遍没找到缺漏、远端条数也没变，就不再整天重拉（手动查缺补漏不跳过）
      stopWhenCaughtUp && source === 'users'
        ? (day, remote) => this.isUsersDayNoGain(day, remote)
        : undefined
    )
    return {
      remoteTotal,
      missingRows,
      requests: budget.requests,
      completed: !this.shouldStopCurrentCycle && budget.daysLeft > 0,
    }
  }

  /**
   * 定时同步中的自动对账：最近 7 天（不含今天，已结束的日期远端条数不会再变）。
   * 远端总数与上次对账完成时相同则直接跳过（仅 1 次请求）；每次最多补 1 个问题日，避免拖慢同步周期
   */
  private async autoReconcileRecent(source: 'rewards' | 'users', endDate: string): Promise<void> {
    const end = addDaysToDate(endDate, -1)
    const start = addDaysToDate(endDate, -7)
    const cacheKey = `${source}:${start}~${end}`
    try {
      const probe = await this.fetchSourcePage(source, 1, 1, start, end, 1, '', '', false, 2)
      if (this.autoReconcileCache.get(cacheKey) === probe.total) return
      const res = await this.reconcileByDateRange(source, start, end, true, true, 1)
      if (res.completed) this.autoReconcileCache.set(cacheKey, probe.total)
    } catch (err: any) {
      this.pushLog(false, `[${source}] 自动对账 ${start}~${end} 失败: ${err?.message || err}`)
    }
  }

  /**
   * 充值 / 提现查缺补漏：按时间段二分对账
   * 1. 问后台某个时间段有几条（每段 1 次请求，limit=1）
   * 2. 和本地同一时间段的条数比。后台按下单时间还是到账时间筛不确定，本地两种口径各数一遍取小的：
   *    口径对的那个数就是本地真实条数，取小只会多查、不会漏查
   * 3. 后台 ≤ 本地：这一段没缺，跳过；否则对半拆开再比。拆到后台 ≤ ORDER_RECONCILE_LEAF_PAGES 页、
   *    缺得多（超过三分之一）或只剩 1 秒时，整段拉完，本地没有的补进来（整页入库，状态有变化的也一起刷新）
   * 缺漏集中在少数时间段时只请求那几小段；缺得很散时最多和整段拉一遍差不多
   */
  private async reconcileOrdersByTime(
    source: 'recharges' | 'withdraws',
    startDate: string,
    endDate: string,
    autoRepair: boolean
  ): Promise<{
    remoteTotal: number
    localInRange: number
    localInRangeAfter: number
    missingRows: any[]
    requests: number
    pulledPages: number
  }> {
    const label = source === 'recharges' ? '充值列表' : '提现列表'
    const pageSize = TAB5_SYNC_SOURCES.find((s) => s.source === source)?.pageSize || 100
    const localKeys = this.db.maintenance.getAllKeys(source)
    const missingRows: any[] = []
    let requests = 0
    let pulledPages = 0

    // 时间都用秒（UTC+7 文本给后台，毫秒区间给本地）
    const startSec = Math.floor(Date.parse(`${startDate}T00:00:00+07:00`) / 1000)
    const endSec = Math.floor(Date.parse(`${endDate}T23:59:59+07:00`) / 1000)
    const text = (sec: number) => formatTimeText('', sec * 1000)
    const remoteCount = async (s: number, e: number) => {
      this.updateSourceStatus(source, `[${label}] 对账 ${text(s)} ~ ${text(e)}`)
      requests++
      return (await this.fetchSourcePage(source, 1, 1, text(s), text(e), 1)).total
    }
    const localCount = (s: number, e: number) => {
      const c = this.db.orders.countInTimeRange(source, s * 1000, e * 1000 + 999)
      return Math.min(c.byCreate, c.byEvent)
    }
    const pullWindow = async (s: number, e: number, remote: number) => {
      const pages = Math.max(1, Math.ceil(remote / pageSize))
      for (let p = 1; p <= pages && !this.shouldStopCurrentCycle; p++) {
        this.updateSourceStatus(source, `[${label}] 补齐 ${text(s)} ~ ${text(e)} 第${p}/${pages}页`)
        const res = await this.fetchSourcePage(source, p, pageSize, text(s), text(e))
        requests++
        pulledPages++
        if (res.rows.length === 0) break
        for (const r of res.rows) {
          const key = this.rawRowKey(source, r)
          if (!key || localKeys.has(key)) continue
          localKeys.add(key)
          missingRows.push(r)
        }
        if (autoRepair) this.mapAndUpsert(source, res.rows)
      }
    }
    const visit = async (s: number, e: number, remote: number): Promise<void> => {
      if (this.shouldStopCurrentCycle) return
      const local = localCount(s, e)
      if (remote <= local) return
      if (remote <= pageSize * ORDER_RECONCILE_LEAF_PAGES || remote - local > remote / 3 || e <= s) {
        await pullWindow(s, e, remote)
        return
      }
      const mid = Math.floor((s + e) / 2)
      // 右半边也单独问一次：今天的时间段一直有新单，用「总数 - 左半」推算会不准
      const left = await remoteCount(s, mid)
      await visit(s, mid, left)
      if (this.shouldStopCurrentCycle) return
      const right = await remoteCount(mid + 1, e)
      await visit(mid + 1, e, right)
    }

    const localInRange = localCount(startSec, endSec)
    const remoteTotal = await remoteCount(startSec, endSec)
    await visit(startSec, endSec, remoteTotal)
    return {
      remoteTotal,
      localInRange,
      localInRangeAfter: localCount(startSec, endSec),
      missingRows,
      requests,
      pulledPages,
    }
  }

  /**
   * 查缺补漏（rewards / users）：日期区间二分对账，替代旧的 ID 二分跳页
   * （rewards 接口 offset 上限 10000 无法跳页；users 本地主键 userId 与远端排序无关，无法按 ID 二分）
   */
  private async checkMissingByDateRange(
    source: 'rewards' | 'users',
    autoRepair: boolean,
    startDate: string,
    endDate: string
  ): Promise<Awaited<ReturnType<Tab5Controller['checkMissingIds']>>> {
    const label = source === 'rewards' ? '优惠明细' : '会员列表'
    const localCount = () =>
      source === 'rewards'
        ? this.db.rewards.countByCreateDay(startDate, endDate)
        : this.db.users.countByRegisterDay(startDate, endDate)
    const localBefore = localCount()
    this.statusText = `正在按日期二分对账 [${label}] (${startDate} ~ ${endDate})...`
    this.broadcastState()
    try {
      const res = await this.reconcileByDateRange(source, startDate, endDate, autoRepair, false)
      const localAfter = localCount()
      const repairedCount = autoRepair ? res.missingRows.length : 0
      this.db.syncState.update(source, {
        syncedRows: this.db.maintenance.getCounts()[source],
        lastSyncAt: Date.now(),
      })
      const stoppedTag = this.shouldStopCurrentCycle ? '（已手动停止）' : ''
      const msg = `[日期二分对账] ${label} (${startDate}~${endDate}): 请求 ${res.requests} 次 · 区间远端 ${res.remoteTotal} / 本地 ${localBefore}→${localAfter} / 发现缺漏 ${res.missingRows.length} 条${repairedCount > 0 ? `（已自动补齐 ${repairedCount} 条）` : ''
        }${stoppedTag}`
      this.statusText = msg
      this.pushLog(true, msg)
      this.activeSourceStatus.delete(source)
      this.broadcastState()
      return {
        ok: true,
        source,
        remoteTotal: res.remoteTotal,
        localBefore,
        localAfter,
        missingCount: res.missingRows.length,
        repairedCount,
        localOnlyCount: Math.max(0, localAfter - res.remoteTotal),
        scannedPages: res.requests,
        totalPages: Math.ceil(res.remoteTotal / 100),
        missingItems: res.missingRows.slice(0, 200).map((raw) =>
          source === 'rewards'
            ? {
              key: String(raw?.id ?? ''),
              account: String(raw?.userAccount ?? raw?.account ?? ''),
              amount: parseMoney(raw?.prizeNum ?? raw?.prizeAmount ?? raw?.rewardMoney),
              status: raw?.getTime ? '已领取' : '未领取',
              createTime: String(raw?.createTime ?? ''),
              completeTime: String(raw?.getTime ?? ''),
              page: 0,
            }
            : {
              key: String(raw?.userId ?? raw?.id ?? ''),
              account: String(raw?.account ?? raw?.userAccount ?? ''),
              amount: parseMoney(raw?.totalRecharge ?? raw?.rechargeMoney),
              status: String(raw?.channelSource ?? '-'),
              createTime: String(raw?.regTime ?? raw?.registerTime ?? ''),
              completeTime: String(raw?.lastActiveTime ?? raw?.lastLoginTime ?? ''),
              page: 0,
            }
        ),
      }
    } catch (err: any) {
      const msg = err?.message || '核对缺漏失败'
      this.statusText = `[日期二分对账] ${label} 失败: ${msg}`
      this.pushLog(false, this.statusText)
      this.activeSourceStatus.delete(source)
      this.broadcastState()
      return {
        ok: false,
        source,
        remoteTotal: 0,
        localBefore,
        localAfter: localCount(),
        missingCount: 0,
        repairedCount: 0,
        localOnlyCount: 0,
        scannedPages: 0,
        totalPages: 0,
        missingItems: [],
        error: msg,
      }
    }
  }

  /**
   * 优惠明细每分钟增量（不分大类），两种时间口径：
   * - 按创建时间（timeType=2，按 id 倒序）：含未领取记录，新创建的排在最前面
   * - 按领取时间（timeType=1，按领取时间倒序）：只含已领取记录，新领取的记录无论哪天创建都排在最前面，用于更新领取状态
   * 当前页最后 20 条中有新记录或状态更新（领取状态/领取时间/金额变化）才翻下一页，否则结束，平时 1 页即结束；
   * 空窗超过 offset 上限（约 1 万条）时剩余缺口交给最近 7 天自动对账 / 查缺补漏。
   */
  private async syncRewardsIncremental(
    label: string,
    endDate: string,
    timeType: 1 | 2,
    /**
     * 按领取时间增量：至少翻到领取时间早于这个时间点才停（上一轮已入库的最新领取时间 − 5 分钟）。
     * 只看「末尾 20 条有没有变化」会停早：同一秒大量领取时顺序不固定，且按创建时间那遍刚更新过的记录会被当成「没变化」
     */
    stopBeforeGetTs = 0
  ): Promise<{ pages: number; inserted: number; changed: number }> {
    const modeText = timeType === 2 ? '创建时间' : '领取时间'
    const pageSize = 100
    // 昨天 ~ 今天：跨零点时昨天深夜的领取也能翻到
    const rangeStart = addDaysToDate(endDate, -1)
    const maxPages = Math.floor(REWARD_OFFSET_CAP / pageSize)
    let pages = 0
    let inserted = 0
    let changed = 0
    let hitCap = true
    while (pages < maxPages && !this.shouldStopCurrentCycle) {
      const page = pages + 1
      this.updateSourceStatus('rewards', `[${label}] 增量(${modeText})第${page}页`)
      const res = await this.fetchSourcePage(
        'rewards',
        page,
        pageSize,
        rangeStart,
        endDate,
        pageSize,
        '',
        '',
        timeType === 1,
        timeType
      )
      pages++
      const diff = this.db.rewards.upsert(this.mapRewardRecords(res.rows))
      inserted += diff.inserted
      changed += diff.changed
      const tailChanged = res.rows
        .slice(-INCREMENTAL_TAIL_ROWS)
        .some((r) => diff.changedKeys.has(this.rawRowKey('rewards', r)))
      // 本页还没翻过水位线：继续翻（接口没按领取时间倒序返回时退回只看末尾变化）
      let beforeWatermark = false
      if (timeType === 1 && stopBeforeGetTs > 0 && res.rows.length > 0) {
        const firstTs = parseTimestampMs(res.rows[0]?.getTime ?? res.rows[0]?.getTimeFormatter ?? '')
        const last = res.rows[res.rows.length - 1]
        const lastTs = parseTimestampMs(last?.getTime ?? last?.getTimeFormatter ?? '')
        beforeWatermark = lastTs > 0 && firstTs >= lastTs && lastTs >= stopBeforeGetTs
      }
      if (res.rows.length < pageSize || page * pageSize >= res.total || (!tailChanged && !beforeWatermark)) {
        hitCap = false
        break
      }
    }
    if (hitCap && !this.shouldStopCurrentCycle) {
      this.pushLog(
        false,
        `[${label}] 增量(${modeText})已翻到接口上限 ${maxPages} 页仍有新数据，剩余缺口由自动对账/查缺补漏补齐`
      )
    }
    return { pages, inserted, changed }
  }

  /**
   * 优惠明细定时同步（历史已回溯完成，不再做分页回溯）：
   * 每分钟增量（先按创建时间、再按领取时间，不分大类）+ 最近 7 天自动对账（分大类）；更早的缺口用「查缺补漏」或「重同步」处理
   */
  private async syncRewardsByDay(
    label: string,
    startDate: string,
    endDate: string
  ): Promise<{ netAdded: number; localTotal: number; progressText: string }> {
    const beforeCount = this.db.maintenance.getCounts().rewards
    const state = this.db.syncState.get('rewards')

    // 1. 近 90 天真实远端总数 (limit=1 轻量请求)
    let realRemoteTotal = state.totalRemote
    try {
      const totalProbe = await this.fetchSourcePage('rewards', 1, 1, startDate, endDate)
      if (totalProbe.total > 0) realRemoteTotal = totalProbe.total
    } catch { }

    // 2. 每分钟增量（不分大类）：先按创建时间拉（含未领取），再按领取时间查一遍更新领取状态；整页无新增/无状态更新即停
    // 领取时间水位线要在按创建时间那遍之前取：那遍会把刚领取的记录先更新掉，之后再取会把水位线推过还没更新的记录
    const lastGetTs = parseTimestampMs(this.db.rewards.maxGetTime())
    const stopBeforeGetTs = lastGetTs > 0 ? lastGetTs - 5 * 60_000 : 0
    const incCreate = await this.syncRewardsIncremental(label, endDate, 2)
    const incGet = this.shouldStopCurrentCycle
      ? { pages: 0, inserted: 0, changed: 0 }
      : await this.syncRewardsIncremental(label, endDate, 1, stopBeforeGetTs)

    // 3. 自动对账最近 7 天：同步中断/休眠一段时间后自动补齐空窗期（远端总数不变时仅 1 次请求）
    if (!this.shouldStopCurrentCycle) {
      await this.autoReconcileRecent('rewards', endDate)
    }
    // 4. 领取状态对账只对昨天（今天由增量负责，更早的不在每轮同步里重拉）：条数 + 金额都和后台对上（远端没变化时 1 次请求）
    if (!this.shouldStopCurrentCycle) {
      try {
        await this.reconcileRewardsClaimedRecent(label, endDate, 1)
      } catch (err: any) {
        this.pushLog(false, `[${label}] 领取状态对账失败: ${err?.message || err}`)
      }
    }

    const afterCount = this.db.maintenance.getCounts().rewards
    this.db.syncState.update('rewards', {
      backfillDone: true,
      nextPage: 0,
      totalRemote: realRemoteTotal || afterCount,
      syncedRows: afterCount,
      lastSyncAt: Date.now(),
      lastError: '',
      windowStartDate: startDate,
    })
    return {
      netAdded: Math.max(0, afterCount - beforeCount),
      localTotal: afterCount,
      progressText: `增量 创建${incCreate.pages}页/领取${incGet.pages}页 +${incCreate.inserted + incGet.inserted}新 ${incCreate.changed + incGet.changed}更新`,
    }
  }

  private async syncUsersByChunks(
    label: string,
    pageSize: number,
    endDate: string
  ): Promise<{ netAdded: number; localTotal: number; progressText: string }> {
    const beforeCount = this.db.maintenance.getCounts().users
    const state = this.db.syncState.get('users')

    // 1. 先拉近 7 天第 1 页保证新注册会员实时入库且绝不超时
    const recentStart = addDaysToDate(endDate, -7)
    this.updateSourceStatus('users', `[${label}] 近7天增量第1页`)
    const recentP1 = await this.fetchSourcePage('users', 1, pageSize, recentStart, endDate)
    let tailNew = this.tailHasNewRows('users', recentP1.rows)
    this.mapAndUpsert('users', recentP1.rows)

    if (state.backfillDone) {
      // 增量追平：当前页最后 20 条有本地没有的会员才翻下一页，都已入库即停止
      const totalPages = Math.max(1, Math.ceil(recentP1.total / pageSize))
      let catchupPage = 2
      while (tailNew && catchupPage <= totalPages && !this.shouldStopCurrentCycle) {
        this.updateSourceStatus('users', `[${label}] 增量追平第${catchupPage}页`)
        const pRes = await this.fetchSourcePage('users', catchupPage, pageSize, recentStart, endDate)
        if (pRes.rows.length === 0) break
        tailNew = this.tailHasNewRows('users', pRes.rows)
        this.mapAndUpsert('users', pRes.rows)
        catchupPage++
      }

      // 自动对账最近 7 天注册会员：同步中断一段时间后自动补齐空窗期（远端总数不变时仅 1 次请求）
      if (!this.shouldStopCurrentCycle) {
        await this.autoReconcileRecent('users', endDate)
      }

      const afterCount = this.db.maintenance.getCounts().users
      this.db.syncState.update('users', {
        backfillDone: true,
        nextPage: 0,
        syncedRows: afterCount,
        lastSyncAt: Date.now(),
        lastError: '',
      })
      return {
        netAdded: Math.max(0, afterCount - beforeCount),
        localTotal: afterCount,
        progressText: catchupPage > 2 ? `增量追平(${catchupPage - 1}页)` : '增量正常',
      }
    }

    // 2. 按 30 天分段从新往旧回溯全量历史会员（永久保存），连续 2 个 30 天分段为 0 条则认为历史已拉完
    let chunkIdx = 0
    let emptyChunks = 0
    // 断点格式 CHUNK:分段:空段数[:F]，:F 表示正序翻页断点；旧版倒序断点没有 :F，续拉时从该分段第 2 页重来
    const m = /^CHUNK:(\d+):(\d+)(:F)?$/.exec(state.windowStartDate)
    let curPage = 0
    if (m) {
      chunkIdx = Number(m[1]) || 0
      emptyChunks = Number(m[2]) || 0
      curPage = m[3] && state.nextPage > 0 ? state.nextPage : 0
    }
    let pagesBudget = TAB5_BACKFILL_PAGES_PER_TICK
    let backfillDone = false
    let latestRemoteTotal = Math.max(state.totalRemote, recentP1.total)

    while (pagesBudget > 0 && !this.shouldStopCurrentCycle && chunkIdx < 36) {
      const chunkEnd = addDaysToDate(endDate, -(chunkIdx * 30))
      const chunkStart = addDaysToDate(chunkEnd, -29)

      this.updateSourceStatus('users', `[${label}] ${chunkStart}~${chunkEnd}`)
      const cP1 = await this.fetchSourcePage('users', 1, pageSize, chunkStart, chunkEnd)
      if (cP1.total > latestRemoteTotal) latestRemoteTotal = cP1.total
      this.mapAndUpsert('users', cP1.rows)
      pagesBudget--

      if (cP1.total <= 0) {
        emptyChunks++
        chunkIdx++
        curPage = 0
        if (emptyChunks >= 2) {
          backfillDone = true
          break
        }
        continue
      }

      emptyChunks = 0
      const actualStep = cP1.rows.length > 0 ? Math.min(pageSize, cP1.rows.length) : pageSize
      const chunkTotalPages = Math.max(1, Math.ceil(cP1.total / actualStep))

      if (chunkTotalPages <= 1) {
        chunkIdx++
        curPage = 0
        continue
      }

      // 正序翻页：远端按 id 倒序且有新会员插入表头，倒序翻页会在页边界漏单，正序只会重复
      if (curPage < 2) curPage = 2

      while (curPage <= chunkTotalPages && pagesBudget > 0 && !this.shouldStopCurrentCycle) {
        this.updateSourceStatus(
          'users',
          `[${label}] ${chunkStart}~${chunkEnd} 第${curPage}/${chunkTotalPages}页`
        )
        const pRes = await this.fetchSourcePage('users', curPage, pageSize, chunkStart, chunkEnd)
        this.mapAndUpsert('users', pRes.rows)
        curPage++
        pagesBudget--
        // 每拉完一页立即持久化断点，防止中途报错或关闭应用丢失进度
        this.db.syncState.update('users', {
          backfillDone: false,
          nextPage: curPage,
          totalRemote: latestRemoteTotal,
          syncedRows: this.db.maintenance.getCounts().users,
          lastSyncAt: Date.now(),
          lastError: '',
          windowStartDate: `CHUNK:${chunkIdx}:${emptyChunks}:F`,
        })
      }

      if (curPage > chunkTotalPages) {
        chunkIdx++
        curPage = 0
      }
    }

    if (chunkIdx >= 36) backfillDone = true
    const afterCount = this.db.maintenance.getCounts().users
    this.db.syncState.update('users', {
      backfillDone,
      nextPage: backfillDone ? 0 : curPage,
      totalRemote: Math.max(latestRemoteTotal, afterCount),
      syncedRows: afterCount,
      lastSyncAt: Date.now(),
      lastError: '',
      windowStartDate: backfillDone ? 'ALL_DONE' : `CHUNK:${chunkIdx}:${emptyChunks}:F`,
    })
    return {
      netAdded: Math.max(0, afterCount - beforeCount),
      localTotal: afterCount,
      progressText: backfillDone ? '全量完成' : `第${chunkIdx + 1}段第${curPage || 1}页`,
    }
  }

  private async syncSingleSource(
    source: Tab5SyncSource,
    label: string,
    pageSize: number,
    startDate: string,
    endDate: string
  ): Promise<{ netAdded: number; localTotal: number; progressText: string }> {
    if (source === 'rewards') {
      return this.syncRewardsByDay(label, startDate, endDate)
    }
    if (source === 'users') {
      const res = await this.syncUsersByChunks(label, pageSize, endDate)
      // 远端总数统一按同步窗口内注册的会员统计，与面板「本地（窗口内）」口径一致
      if (!this.shouldStopCurrentCycle) {
        const probe = await this.fetchSourcePage('users', 1, 1, startDate, endDate)
        this.db.syncState.update('users', { totalRemote: probe.total })
      }
      return res
    }

    const beforeCount = this.db.maintenance.getCounts()[source]
    const state = this.db.syncState.get(source)

    // 1. 先拉第 1 页：获取当前 90 天总条数 total，并同步最新增量数据
    this.updateSourceStatus(source, `[${label}] 第1页增量`)

    const page1 = await this.fetchSourcePage(source, 1, pageSize, startDate, endDate)
    const page1TailNew = this.tailHasNewRows(source, page1.rows)
    this.mapAndUpsert(source, page1.rows)
    const totalRemote = page1.total
    const actualStep = page1.rows.length > 0 ? Math.min(pageSize, page1.rows.length) : pageSize
    const totalPages = Math.max(1, Math.ceil(totalRemote / actualStep))

    // 2. 判断是「从最后一页往前历史回溯」还是「常规增量」
    if (!state.backfillDone) {
      let cursorPage: number
      if (state.nextPage > 0 && state.windowStartDate === startDate) {
        // 续拉时无论远端总数是否变化，至少多回退 1 页（把上次最后一页再拉一遍）；若总数增长则额外按增长页数补偿，彻底杜绝页边界漏单
        const addedRemote = Math.max(0, totalRemote - state.totalRemote)
        const shiftPages = Math.max(1, addedRemote > 0 ? Math.ceil(addedRemote / actualStep) + 1 : 1)
        cursorPage = Math.min(totalPages, state.nextPage + shiftPages)
      } else {
        cursorPage = totalPages
      }

      if (cursorPage <= 1) {
        const afterCount = this.db.maintenance.getCounts()[source]
        this.db.syncState.update(source, {
          backfillDone: true,
          nextPage: 0,
          totalRemote,
          syncedRows: afterCount,
          lastSyncAt: Date.now(),
          lastError: '',
          windowStartDate: startDate,
        })
        return {
          netAdded: Math.max(0, afterCount - beforeCount),
          localTotal: afterCount,
          progressText: '回溯完成',
        }
      }

      let pagesThisTick = 0
      while (
        cursorPage >= 2 &&
        pagesThisTick < TAB5_BACKFILL_PAGES_PER_TICK &&
        !this.shouldStopCurrentCycle
      ) {
        this.updateSourceStatus(source, `[${label}] 第${cursorPage}/${totalPages}页`)

        const pageRes = await this.fetchSourcePage(source, cursorPage, pageSize, startDate, endDate)
        this.mapAndUpsert(source, pageRes.rows)
        cursorPage--
        pagesThisTick++
        // 每拉完一页立即持久化断点，防止中途报错或关闭应用丢失进度
        this.db.syncState.update(source, {
          backfillDone: cursorPage <= 1,
          nextPage: cursorPage <= 1 ? 0 : cursorPage,
          totalRemote,
          syncedRows: this.db.maintenance.getCounts()[source],
          lastSyncAt: Date.now(),
          lastError: '',
          windowStartDate: startDate,
        })
      }

      const backfillDone = cursorPage <= 1
      const nextPage = backfillDone ? 0 : cursorPage
      const afterCount = this.db.maintenance.getCounts()[source]
      this.db.syncState.update(source, {
        backfillDone,
        nextPage,
        totalRemote,
        syncedRows: afterCount,
        lastSyncAt: Date.now(),
        lastError: '',
        windowStartDate: startDate,
      })
      return {
        netAdded: Math.max(0, afterCount - beforeCount),
        localTotal: afterCount,
        progressText: backfillDone ? '回溯完成' : `回溯至第${nextPage}页`,
      }
    }

    // 已完成回溯：增量追平——当前页最后 20 条有本地没有的记录才翻下一页，都已入库即停止
    // （未完成订单的状态变化由 recheckStalePendingOrders 单独复查）
    const catchup = async (timeType: 1 | 2 | undefined, firstTailNew: boolean, pages: number, tag: string) => {
      let tailNew = firstTailNew
      let page = 2
      while (tailNew && page <= pages && !this.shouldStopCurrentCycle) {
        this.updateSourceStatus(source, `[${label}] ${tag}增量追平第${page}页`)
        const pageRes = await this.fetchSourcePage(
          source, page, pageSize, startDate, endDate, undefined, undefined, undefined, false, timeType
        )
        if (pageRes.rows.length === 0) break
        tailNew = this.tailHasNewRows(source, pageRes.rows)
        this.mapAndUpsert(source, pageRes.rows)
        page++
      }
      return page - 1
    }
    // 充值 / 提现：上面第 1 页是按完成时间（timeSearchType=2）查的，列表却按订单号倒序排，
    // 下单后过很久才出结果的单（如 30 分钟才超时）出现时已被压到第 2、3 页，只看第 1 页会漏。
    // 所以再按下单时间（timeSearchType=1）查一遍：新下的单（含支付中）一定排在最前面
    const pagesByComplete = await catchup(undefined, page1TailNew, totalPages, '')
    let pagesByCreate = 0
    if ((source === 'recharges' || source === 'withdraws') && !this.shouldStopCurrentCycle) {
      this.updateSourceStatus(source, `[${label}] 按下单时间第1页增量`)
      const createP1 = await this.fetchSourcePage(
        source, 1, pageSize, startDate, endDate, undefined, undefined, undefined, false, 1
      )
      const createTailNew = this.tailHasNewRows(source, createP1.rows)
      this.mapAndUpsert(source, createP1.rows)
      const createPages = Math.max(1, Math.ceil(createP1.total / actualStep))
      pagesByCreate = await catchup(1, createTailNew, createPages, '按下单时间')
    }
    // 充值 / 提现：按完成时间窗口（上一轮到现在）整段拉一遍 + 最近 3 天按条数自动对账
    let windowNote = ''
    if ((source === 'recharges' || source === 'withdraws') && !this.shouldStopCurrentCycle) {
      const w = await this.syncOrdersCompletedWindow(source, label, pageSize)
      if (w.statusChanged > 0) windowNote = ` 窗口${w.rows}条/状态更新${w.statusChanged}`
      if (!this.shouldStopCurrentCycle) {
        const added = await this.autoReconcileOrdersRecent(source, label, endDate)
        if (added > 0) windowNote += ` 对账补${added}`
      }
    }
    const catchupPage = Math.max(pagesByComplete, pagesByCreate) + 1

    const afterCount = this.db.maintenance.getCounts()[source]
    this.db.syncState.update(source, {
      backfillDone: true,
      nextPage: 0,
      totalRemote,
      syncedRows: afterCount,
      lastSyncAt: Date.now(),
      lastError: '',
      windowStartDate: startDate,
    })
    return {
      netAdded: Math.max(0, afterCount - beforeCount),
      localTotal: afterCount,
      progressText: (catchupPage > 2 ? `增量追平(${catchupPage - 1}页)` : '增量正常') + windowNote,
    }
  }

  /**
   * 充值 / 提现「完成时间窗口」增量：按完成时间（timeSearchType=2）把「上一轮拉到的时间点 − 5 分钟 ~ 现在」整段翻完。
   * 列表按订单号倒序，下单很久后才出结果的单（支付中转成功、支付超时后补单成功、提现审核很久才出款）在普通增量里
   * 会被压到后面几页翻不到；按完成时间段筛，不管订单号多老，只要这段时间内出了结果就一定在里面。
   * 首轮（应用刚启动）从 6 小时前开始；停机太久最多往回 48 小时，更早的交给最近 3 天自动对账 / 查缺补漏
   */
  private async syncOrdersCompletedWindow(
    source: 'recharges' | 'withdraws',
    label: string,
    pageSize: number
  ): Promise<{ rows: number; statusChanged: number }> {
    const now = Date.now()
    const from = Math.max(this.orderWindowFromTs[source] ?? now - 6 * 3600_000, now - 48 * 3600_000)
    const s = formatTimeText('', from)
    const e = formatTimeText('', now + 60_000)
    const changedBefore = this.orderStatusChangedTotal
    let rows = 0
    let total = 0
    for (let p = 1; p <= 500 && !this.shouldStopCurrentCycle; p++) {
      this.updateSourceStatus(source, `[${label}] 完成时间窗口 ${s.slice(5)} ~ 现在 第${p}页`)
      const res = await this.fetchSourcePage(source, p, pageSize, s, e, undefined, undefined, undefined, false, 2)
      total = res.total
      if (res.rows.length === 0) break
      this.mapAndUpsert(source, res.rows)
      rows += res.rows.length
      if (res.rows.length < pageSize || p * pageSize >= total) break
    }
    if (!this.shouldStopCurrentCycle) this.orderWindowFromTs[source] = now - 5 * 60_000
    return { rows, statusChanged: this.orderStatusChangedTotal - changedBefore }
  }

  /**
   * 充值 / 提现最近 3 个已结束的日子（按完成时间）自动对账：远端条数比本地多就二分定位补齐（reconcileOrdersByTime）；
   * 对完记下远端条数，没变化就只花 1 次请求。返回补进来的条数
   */
  private async autoReconcileOrdersRecent(
    source: 'recharges' | 'withdraws',
    label: string,
    endDate: string
  ): Promise<number> {
    const start = addDaysToDate(endDate, -3)
    const end = addDaysToDate(endDate, -1)
    const key = `${source}:${start}~${end}`
    try {
      const probe = await this.fetchSourcePage(source, 1, 1, start, end, 1)
      if (this.orderReconcileCache.get(key) === probe.total) return 0
      const res = await this.reconcileOrdersByTime(source, start, end, true)
      if (res.missingRows.length > 0) {
        this.pushLog(true, `[${label}] 自动对账 ${start}~${end} 发现缺漏 ${res.missingRows.length} 条，已补齐`)
      }
      if (!this.shouldStopCurrentCycle) this.orderReconcileCache.set(key, probe.total)
      return res.missingRows.length
    } catch (err: any) {
      this.pushLog(false, `[${label}] 自动对账 ${start}~${end} 失败: ${err?.message || err}`)
      return 0
    }
  }

  /**
   * 复查本地超过 60 分钟（STALE_PENDING_MIN_AGE_MS）仍处于「支付中 / 审核中 / 补单中」的充值与提现单：
   * - 优先按 rechargeOrderNumber / withdrawOrderNumber 精准单笔查询（无订单号的旧记录回退按 userAccount 查询）
   * - 查到新状态后自动更新明细表并联动幂等重算会员表（首充/总充/总提/次数/充提差）
   */
  private async recheckStalePendingOrders(): Promise<{ checked: number; updated: number }> {
    let checked = 0
    let updated = 0

    for (const source of ['recharges', 'withdraws'] as const) {
      if (this.shouldStopCurrentCycle) break
      const staleList = this.db.orders.getStalePending(source, STALE_PENDING_MIN_AGE_MS, 10 * 60 * 1000, 15)
      if (staleList.length === 0) continue

      const label = source === 'recharges' ? '充值' : '提现'
      this.statusText = `正在复查超过 ${STALE_PENDING_MIN_AGE_MS / 60_000} 分钟仍为支付中的${label}单 (${staleList.length} 笔)...`
      this.broadcastState()

      for (const item of staleList) {
        if (this.shouldStopCurrentCycle) break
        checked++
        try {
          let rows: any[] = []
          if (source === 'recharges') {
            const body: Record<string, any> = {
              offset: 0,
              limit: 10,
              orderStatus: '',
              startTime: '',
              endTime: '',
              timeSearchType: '2',
              tripartiteId: null,
              orderIndex: '',
              rechargeOrderMoney: '',
              testTierFilter: '0',
              pageNumber: 1,
              pageSize: 10,
            }
            if (item.orderNo) {
              body.rechargeOrderNumber = item.orderNo
            } else if (item.userAccount) {
              body.userAccount = item.userAccount
            } else {
              this.db.orders.touchUpdatedAt(source, item.orderKey)
              continue
            }
            const resp = await this.requestTab1Json({
              pathnameAndSearch: '/transferMoney/list',
              method: 'POST',
              body,
            })
            if (resp && resp.code === 200 && Array.isArray(resp.data?.result)) {
              rows = resp.data.result
            }
          } else {
            let qs = ''
            if (item.orderNo) {
              qs = `/withdraw/list?offset=0&limit=10&withdrawOrderNumber=${encodeURIComponent(
                item.orderNo
              )}&orderStatus=&startTime=&endTime=&timeSearchType=2&tripartiteId=&financeAuditWithdrawType=&withdrawOrderMoney=&testTierFilter=0&pageNumber=1&pageSize=10&_=${Date.now()}`
            } else if (item.userAccount) {
              qs = `/withdraw/list?offset=0&limit=10&userAccount=${encodeURIComponent(
                item.userAccount
              )}&orderStatus=&startTime=&endTime=&timeSearchType=2&tripartiteId=&financeAuditWithdrawType=&withdrawOrderMoney=&testTierFilter=0&pageNumber=1&pageSize=10&_=${Date.now()}`
            } else {
              this.db.orders.touchUpdatedAt(source, item.orderKey)
              continue
            }
            const resp = await this.requestTab1Json({
              pathnameAndSearch: qs,
              method: 'GET',
            })
            if (resp && resp.code === 200 && Array.isArray(resp.data?.result)) {
              rows = resp.data.result
            }
          }

          if (rows.length > 0) {
            this.mapAndUpsert(source, rows)
            updated++
          } else {
            this.db.orders.touchUpdatedAt(source, item.orderKey)
          }
        } catch {
          this.db.orders.touchUpdatedAt(source, item.orderKey)
        }
        if (TAB5_PAGE_DELAY_MS > 0 && !this.shouldStopCurrentCycle) {
          await new Promise((r) => setTimeout(r, TAB5_PAGE_DELAY_MS))
        }
      }
    }

    return { checked, updated }
  }

  /**
   * 提现前流水：新提现单（功能上线之后创建的）查「上次成功充值 → 本次提现」之间的会员综合报表（有效投注）
   * 和游戏平台投注，存 withdraw_flows / withdraw_flow_games。每轮最多 WITHDRAW_FLOW_PER_CYCLE 笔，失败下轮重试，最多 3 次
   */
  private async syncWithdrawFlows(): Promise<string> {
    const pending = this.db.withdrawFlows.listPending(WITHDRAW_FLOW_PER_CYCLE)
    if (pending.length === 0) return ''
    let ok = 0
    let failed = 0
    let firstError = ''
    for (const p of pending) {
      if (this.shouldStopCurrentCycle) break
      let start: WithdrawFlowStart | null = null
      try {
        const found = this.db.withdrawFlows.findStart(p.userId, p.withdrawTs)
        // 没有充值也没有注册时间：从提现当天 0 点 (UTC+7) 算
        const startTs = found.startTs || Date.parse(`${formatTimeText('', p.withdrawTs).slice(0, 10)}T00:00:00+07:00`)
        start = { ...found, startTs, startTime: formatTimeText('', startTs) }
        const endTime = formatTimeText('', p.withdrawTs)

        const rep = await this.requestWithTimeFallback(
          (s, e) =>
            `/report/userAllList?offset=0&limit=10&pageSize=10&pageNumber=1&startTime=${encodeURIComponent(s)}&endTime=${encodeURIComponent(
              e
            )}&channelId=&gamePrefTagId=&searchField=userId&searchValue=${encodeURIComponent(p.userId)}&_=${Date.now()}`,
          start.startTime,
          endTime
        )
        const repRows = findRespRows(rep.resp) ?? []
        const row = repRows.find((r) => String(r?.userId ?? '') === p.userId) ?? repRows[0] ?? null

        const plat = await this.requestWithTimeFallback(
          (s, e) =>
            `/user/bet/platBetList?userId=${encodeURIComponent(p.userId)}&type=2&startTime=${encodeURIComponent(
              s
            )}&endTime=${encodeURIComponent(e)}&_=${Date.now()}`,
          start.startTime,
          endTime
        )
        const platRows = findRespRows(plat.resp)
        const games: WithdrawFlowGame[] = (platRows ?? (plat.resp?.data ? [plat.resp.data] : [])).map((g: any) => ({
          platName: String(g?.platName ?? g?.platformName ?? g?.gameName ?? g?.plat ?? g?.platform ?? g?.name ?? ''),
          betAmount: pickMoney(g, BET_KEYS, BET_RE) ?? 0,
          validBet: pickMoney(g, VALID_BET_KEYS, VALID_BET_RE) ?? 0,
          winLoss: pickMoney(g, WIN_LOSS_KEYS, WIN_LOSS_RE),
          betCount: Number(g?.betCount ?? g?.betTimes ?? g?.betNum ?? 0) || 0,
          raw: g,
        }))

        this.db.withdrawFlows.saveResult({
          pending: p,
          start,
          // 两个接口有一个退回按日期查，这一笔就算按日期
          granularity: rep.granularity === 'time' && plat.granularity === 'time' ? 'time' : 'day',
          // 找不到这个会员的行（可能是返回结构没认出来）记成未知，不当 0；原始返回整个存下来方便排查
          validBet: row ? pickMoney(row, VALID_BET_KEYS, VALID_BET_RE) : null,
          betAmount: row ? pickMoney(row, BET_KEYS, BET_RE) : null,
          winLoss: row ? pickMoney(row, WIN_LOSS_KEYS, WIN_LOSS_RE) : null,
          report: row ?? { _noRow: true, response: rep.resp?.data ?? rep.resp },
          games,
        })
        ok++
      } catch (err: any) {
        const msg = err?.message || String(err)
        if (!firstError) firstError = msg
        failed++
        this.db.withdrawFlows.saveError(p, start, msg)
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    if (failed > 0) this.pushLog(false, `[提现流水] ${failed} 笔查询失败，下轮重试（最多 3 次）：${firstError}`)
    return ` · 提现流水 ${ok} 笔${failed ? `(失败 ${failed})` : ''}`
  }

  /** 先按时分秒查，接口报错就退回按日期查 */
  private async requestWithTimeFallback(
    buildUrl: (start: string, end: string) => string,
    start: string,
    end: string
  ): Promise<{ resp: any; granularity: 'time' | 'day' }> {
    const resp = await this.requestTab1Json({ pathnameAndSearch: buildUrl(start, end), method: 'GET' })
    if (isRespOk(resp)) return { resp, granularity: 'time' }
    const dayResp = await this.requestTab1Json({ pathnameAndSearch: buildUrl(start.slice(0, 10), end.slice(0, 10)), method: 'GET' })
    if (isRespOk(dayResp)) return { resp: dayResp, granularity: 'day' }
    throw new Error(dayResp?.msg || resp?.msg || '后台接口返回异常')
  }

  public async runSyncCycle(trigger: 'auto_start' | 'timer' | 'manual'): Promise<void> {
    if (this.isSyncing || !isSiteAllowed(this.siteProfile.id)) return
    this.isSyncing = true
    this.shouldStopCurrentCycle = false

    const startDate = getUtc7DateString(-this.getSyncWindowDays())
    const endDate = getUtc7DateString(0)
    const triggerLabel =
      trigger === 'manual' ? '手动同步' : trigger === 'auto_start' ? '启动首轮' : '定时同步'

    const summaryParts: string[] = new Array(TAB5_SYNC_SOURCES.length).fill('')
    let hasError = false
    const cycleStartedAt = Date.now()
    const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`
    this.activeSourceStatus.clear()

    try {
      let nextSourceIdx = 0
      const workerCount = Math.min(TAB5_SOURCE_CONCURRENCY, TAB5_SYNC_SOURCES.length)

      const runWorker = async () => {
        while (!this.shouldStopCurrentCycle) {
          const idx = nextSourceIdx++
          if (idx >= TAB5_SYNC_SOURCES.length) break
          const cfg = TAB5_SYNC_SOURCES[idx]
          this.updateSourceStatus(cfg.source, `[${cfg.label}] 启动中...`)
          const sourceStartedAt = Date.now()
          try {
            const res = await this.syncSingleSource(
              cfg.source,
              cfg.label,
              cfg.pageSize,
              startDate,
              endDate
            )
            summaryParts[idx] =
              `${cfg.label} 新增+${res.netAdded}/共${res.localTotal}(${res.progressText}, ${secs(Date.now() - sourceStartedAt)})`
          } catch (err: any) {
            hasError = true
            const msg = err?.message || '请求失败'
            this.db.syncState.update(cfg.source, {
              lastSyncAt: Date.now(),
              lastError: msg,
            })
            summaryParts[idx] = `${cfg.label}:失败(${msg}, ${secs(Date.now() - sourceStartedAt)})`
          } finally {
            this.updateSourceStatus(cfg.source, '')
          }
        }
      }

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
      const incrementalMs = Date.now() - cycleStartedAt

      // 复查超过 60 分钟仍为「支付中」的充值与提现单，按订单号查最新状态并同步更新会员数据
      let recheckNote = ''
      if (!this.shouldStopCurrentCycle) {
        const rc = await this.recheckStalePendingOrders()
        if (rc.checked > 0) {
          recheckNote = ` · 复查超时支付中 ${rc.checked} 笔(更新 ${rc.updated})`
        }
      }

      let flowNote = ''
      if (!this.shouldStopCurrentCycle) flowNote = await this.syncWithdrawFlows()

      // 仅当 retentionDays > 0 时清理超期充值、提现、优惠明细；为 0 则永久保存不删除
      let pruneNote = ''
      if (this.retentionDays > 0) {
        const pruned = this.db.maintenance.pruneOlderThan(startDate)
        const prunedTotal =
          pruned.recharges + pruned.withdraws + pruned.rewards + pruned.patrons
        if (prunedTotal > 0) {
          pruneNote = ` · 已清理超过 ${this.retentionDays} 天数据 ${prunedTotal} 条`
        }
      }

      if (!hasError && !this.shouldStopCurrentCycle) await this.generatePatronSnapshots()

      let channelNote = ''
      if (!this.shouldStopCurrentCycle) channelNote = await this.syncChannelStats()

      let gameStatNote = ''
      if (!this.shouldStopCurrentCycle) gameStatNote = await this.syncGameStats()

      this.lastSyncTimeText = formatNowTimeText()
      const validParts = summaryParts.filter(Boolean)
      const summary = `[${triggerLabel}·并发${workerCount}] ${validParts.join(' | ')}${recheckNote}${flowNote}${pruneNote}${channelNote}${gameStatNote} · 耗时 ${secs(Date.now() - cycleStartedAt)}(各表增量 ${secs(incrementalMs)})`
      this.statusText = this.isAutoSyncEnabled
        ? `${summary}（${TAB5_SYNC_INTERVAL_MS / 60_000} 分钟后继续）`
        : `${summary}（定时已停止）`
      this.pushLog(!hasError, summary)
    } catch (err: any) {
      const msg = err?.message || '同步异常'
      this.statusText = `[${triggerLabel}] 异常: ${msg} · 耗时 ${secs(Date.now() - cycleStartedAt)}`
      this.pushLog(false, this.statusText)
    } finally {
      this.isSyncing = false
      this.broadcastState()
    }
  }

  /**
   * 首充养客统计快照：每天 12:00 (UTC+7) 后生成昨天的一份，已有快照不再变动；
   * 不补历史日期（事后补算的二存/三存已不是当时的数字），错过的日期就空着。
   * 放在同步轮次成功结束后执行，保证快照用的是刚同步完的数据；盈利表依赖当天日运营报表，没有就等下一轮。
   * 每轮都按数据库判断昨天是否已有快照，缺了（如之前同步失败、快照被删）就在本轮立即补生成。
   * 补单成功等晚出结果的订单已由「完成时间窗口」增量实时覆盖，生成前不再整天重拉
   */
  private async generatePatronSnapshots(): Promise<void> {
    if (getUtc7HHMM() < PATRON_SNAPSHOT_TIME) return
    const yesterday = getUtc7DateString(-1)
    if (yesterday < PATRON_SNAPSHOT_START_DATE) return
    if (this.db.patronSnapshots.getDates(yesterday, yesterday).size > 0) return
    if (this.db.dailyOp.getRange(yesterday, yesterday).length === 0) return
    try {
      const created = this.db.report.ensureFirstDepositPatronSnapshots(yesterday, yesterday)
      if (created.length > 0) this.pushLog(true, `已生成首充养客统计快照（${yesterday}）`)
    } catch (err: any) {
      this.pushLog(false, `生成首充养客统计快照失败: ${err?.message || err}`)
    }
  }

  private superDoubleSyncing: Promise<void> | null = null

  /**
   * 超级加倍档次：距上次同步超过 SUPER_DOUBLE_SYNC_INTERVAL_MS（或 force）就从后台重拉一次再返回本地表；
   * 不放进常规同步循环。后台拉取失败时返回本地已有的档次并带上错误
   */
  private async getSuperDoubleRules(force: boolean) {
    let syncError = ''
    const { syncedAt } = this.db.superDoubleRules.list()
    if (force || Date.now() - syncedAt > SUPER_DOUBLE_SYNC_INTERVAL_MS) {
      // 多个人同时打开只拉一次
      if (!this.superDoubleSyncing) {
        this.superDoubleSyncing = this.syncSuperDoubleRules().finally(() => {
          this.superDoubleSyncing = null
        })
      }
      try {
        await this.superDoubleSyncing
      } catch (err: any) {
        syncError = err?.message || String(err)
      }
    }
    return { ...this.db.superDoubleRules.list(), syncError }
  }

  private async syncSuperDoubleRules(): Promise<void> {
    const pageSize = 100
    const rows: any[] = []
    for (let page = 1; page <= 50; page++) {
      const resp = await this.requestTab1Json({
        pathnameAndSearch: `/superDoubleReward/list?searchType=1&searchValue=&pageNumber=${page}&pageSize=${pageSize}`,
        method: 'GET',
      })
      // 106 新系统直接返回分页对象（没有 code / data 外层）
      const data = resp && Array.isArray(resp.result) ? resp : resp?.code === 200 ? resp.data : null
      if (!data) throw new Error(resp?.msg || '超级加倍档次接口请求失败，请确认窗口 1 已登录')
      const list: any[] = Array.isArray(data.result) ? data.result : []
      rows.push(...list)
      const totalPages = Number(data.totalPages ?? 1)
      if (list.length === 0 || page >= totalPages) break
    }
    this.db.superDoubleRules.replaceAll(rows)
    this.pushLog(true, `已同步超级加倍档次 ${rows.length} 条`)
  }

  /**
   * 召回赠送「导入超级加倍档次」：选表格并读出每行的档次名称和 4 阶充值金额 / 倍数（只读文件，不请求后台）
   * 表头按本程序生成的方案表：档次名称（建议）、第N阶 充值金额、第N阶 倍数
   */
  /**
   * 导入配送：选一个 .xlsx，读所有工作表；每个表第一行是表头，「彩金」必须，「会员账号」「会员ID」至少有一个；
   * 没有账号只有 ID 的行按 ID 配送，账号用本地会员库按 ID 补上（查不到就空着）。只解析，不写任何数据
   */
  public async pickGiftImportFile() {
    const picked = await dialog.showOpenDialog({
      title: '选择要配送的会员表格',
      filters: [{ name: 'Excel', extensions: ['xlsx'] }],
      properties: ['openFile'],
    })
    if (picked.canceled || !picked.filePaths[0]) return { ok: true, canceled: true, fileName: '', sheets: [] }
    const file = picked.filePaths[0]
    let sheets: { name: string; rows: string[][] }[]
    try {
      sheets = parseXlsxAllSheets(fs.readFileSync(file))
    } catch (err: any) {
      return { ok: false, error: `读不了这个表格：${err?.message || err}` }
    }
    const num = (v: any) => Number(String(v ?? '').replace(/,/g, '').trim())
    const out = sheets.map((sh) => {
      const header = (sh.rows[0] || []).map((h) => String(h || '').trim())
      const cAcc = header.indexOf('会员账号')
      const cAmt = header.indexOf('彩金')
      const cId = header.indexOf('会员ID')
      const errors: string[] = []
      const rows: { line: number; userId: string; account: string; amount: number; byId: boolean }[] = []
      if (cAmt < 0 || (cAcc < 0 && cId < 0)) {
        errors.push('表头要有「彩金」列，以及「会员账号」或「会员ID」列，整个表跳过')
        return { name: sh.name, rows, errors }
      }
      for (let r = 1; r < sh.rows.length; r++) {
        const line = sh.rows[r] || []
        const account = cAcc >= 0 ? String(line[cAcc] ?? '').trim() : ''
        const userId = cId >= 0 ? String(line[cId] ?? '').trim() : ''
        const amount = num(line[cAmt])
        if (!account && !userId && !String(line[cAmt] ?? '').trim()) continue
        if ((!account && !/^\d+$/.test(userId)) || !(amount > 0)) {
          errors.push(`第 ${r + 1} 行：账号「${account || '空'}」ID「${userId || '空'}」彩金「${line[cAmt] ?? ''}」不对，已跳过`)
          continue
        }
        rows.push({ line: r + 1, userId, account, amount, byId: !account })
      }
      return { name: sh.name, rows, errors: errors.slice(0, 50) }
    })
    // 只有 ID 的行：账号从本地会员库补上（「已送」统计、配送记录按账号算）
    const ids = out.flatMap((sh) => sh.rows.filter((r) => r.byId).map((r) => r.userId))
    if (ids.length) {
      const map = this.db.users.accountsByIds(ids)
      for (const sh of out) for (const r of sh.rows) if (r.byId) r.account = map.get(r.userId) || ''
    }
    return { ok: true, canceled: false, fileName: path.basename(file), sheets: out }
  }

  public async pickSuperDoubleImportFile() {
    const picked = await dialog.showOpenDialog({
      title: '选择超级加倍档次表格',
      filters: [{ name: 'Excel', extensions: ['xlsx'] }],
      properties: ['openFile'],
    })
    if (picked.canceled || !picked.filePaths[0]) return { ok: true, canceled: true, fileName: '', items: [], errors: [] }
    const file = picked.filePaths[0]
    const rows = parseXlsxBufferToRows(fs.readFileSync(file))
    const header = (rows[0] || []).map((h) => String(h || '').trim())
    const cName = header.findIndex((h) => h.startsWith('档次名称'))
    const tierCols: { recharge: number; mult: number }[] = []
    for (let k = 1; k <= 10; k++) {
      const recharge = header.indexOf(`第${k}阶 充值金额`)
      const mult = header.indexOf(`第${k}阶 倍数`)
      if (recharge < 0 || mult < 0) break
      tierCols.push({ recharge, mult })
    }
    if (cName < 0 || tierCols.length === 0) {
      return { ok: false, error: '表头不对：需要「档次名称」「第1阶 充值金额」「第1阶 倍数」…… 列（第一个工作表）' }
    }
    const items: { line: number; name: string; tiers: { rechargeAmount: number; bonusMultiple: number }[] }[] = []
    const errors: string[] = []
    for (let r = 1; r < rows.length; r++) {
      const name = String(rows[r][cName] || '').trim()
      if (!name) continue
      const tiers = tierCols.map((c) => ({
        rechargeAmount: Number(String(rows[r][c.recharge] || '').replace(/,/g, '')),
        bonusMultiple: Number(String(rows[r][c.mult] || '').replace(/,/g, '')),
      }))
      if (tiers.some((t) => !(t.rechargeAmount > 0) || !(t.bonusMultiple > 0))) {
        errors.push(`第 ${r + 1} 行「${name}」充值金额 / 倍数不是正数，已跳过`)
        continue
      }
      items.push({ line: r + 1, name, tiers })
    }
    return { ok: true, canceled: false, fileName: path.basename(file), items, errors }
  }

  /**
   * 在后台新增一个超级加倍档次（/superDoubleReward/saveOrUpdate，id = null），用窗口 1 的登录态；
   * 固定字段照后台「按充值金额阶梯加倍、赠送金额的倍数、玩家自领」的现有档次
   */
  public async createSuperDoubleRule(input: any) {
    const name = String(input?.name ?? '').trim()
    if (!name || name.length > 100) return { ok: false, message: '档次名称为空或太长' }
    const audit = Number(input?.auditMultiple)
    const validDays = Number(input?.validDays)
    const methodIds: number[] = Array.isArray(input?.rechargeMethodIds) ? input.rechargeMethodIds.map(Number) : []
    const tiers: any[] = Array.isArray(input?.tiers) ? input.tiers : []
    if (!(audit > 0)) return { ok: false, message: '稽核倍数要大于 0' }
    if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365) return { ok: false, message: '有效天数要是 1~365 的整数' }
    if (methodIds.length === 0 || methodIds.some((n) => !Number.isInteger(n) || n <= 0)) return { ok: false, message: '充值方式 ID 不对' }
    if (tiers.length === 0 || tiers.length > 10) return { ok: false, message: '阶梯数量不对' }
    const tierBody = tiers.map((t) => ({
      rechargeAmount: String(Number(t?.rechargeAmount)),
      bonusMultiple: String(Number(t?.bonusMultiple)),
      auditMultiple: String(audit),
    }))
    if (tierBody.some((t) => !(Number(t.rechargeAmount) > 0) || !(Number(t.bonusMultiple) > 0))) {
      return { ok: false, message: '阶梯的充值金额 / 倍数要大于 0' }
    }
    const body = {
      id: null,
      name,
      rewardRuleType: 1,
      rechargeMethodIds: methodIds,
      doubleMode: 3,
      minRechargeAmount: null,
      fixedMultiple: null,
      randomMinMultiple: null,
      randomMaxMultiple: null,
      fixedAuditMultiple: null,
      randomAuditMultiple: null,
      tiers: tierBody,
      maxBonusAmount: null,
      auditPlatformType: 1,
      auditPlatforms: null,
      sendWay: 2,
      validDays: String(validDays),
      remark: '',
      status: 1,
    }
    try {
      const resp = await this.requestTab1Json({ pathnameAndSearch: '/superDoubleReward/saveOrUpdate', method: 'POST', body, noRetry: true })
      const ok = !!resp && (resp.code === 200 || resp.code === 0)
      const message = String(resp?.msg ?? resp?.message ?? (resp ? `code ${resp.code}` : '后台没有返回'))
      this.pushLog(ok, `新增超级加倍档次「${name}」${ok ? '成功' : `失败：${message}`}`)
      return { ok, code: resp?.code ?? null, message }
    } catch (err: any) {
      const message = err?.message || String(err)
      this.pushLog(false, `新增超级加倍档次「${name}」失败：${message}`)
      return { ok: false, message }
    }
  }

  /**
   * 召回赠送「立即配送」：调用后台活动配送 /activity/distribute，给一批账号配送同一金额 + 同一超级加倍档次。
   * 只走窗口 1 页面请求、不自动重试，避免重复发钱
   */
  public async distributeActivity(input: any) {
    const activityId = String(input?.activityId ?? '').trim()
    /** byId = 按会员 ID 配送（后台 userType 1），否则按账号（userType 0） */
    const byId = !!input?.byId
    // users: [{ account, userId }]，同一账号（按 ID 时同一 ID）只留一个
    const userSet = new Set<string>()
    for (const u of Array.isArray(input?.users) ? input.users : []) {
      const key = String((byId ? u?.userId : u?.account) ?? '').trim()
      if (key) userSet.add(key)
    }
    const accounts = Array.from(userSet)
    const tag = String(input?.tag ?? '').trim().slice(0, 50)
    const amount = Number(input?.amount)
    const playCodeMul = Number(input?.playCodeMul)
    const playCodeLimit = Number(input?.playCodeLimit ?? 0)
    const ruleId = String(input?.superDoubleRuleId ?? '').trim()
    if (!/^\d+$/.test(activityId)) return { ok: false, message: '活动 ID 要是数字' }
    if (accounts.length === 0 || accounts.length > 200) return { ok: false, message: `${byId ? '会员 ID' : '账号'}数量不对（1~200 个）` }
    if (byId && accounts.some((a) => !/^\d+$/.test(a))) return { ok: false, message: '会员 ID 要是数字' }
    if (accounts.some((a) => /[,，\s]/.test(a))) return { ok: false, message: '账号里不能有逗号或空格' }
    if (!(amount > 0)) return { ok: false, message: '配送金额要大于 0' }
    if (!(playCodeMul >= 0)) return { ok: false, message: '打码倍数不对' }
    if (!(playCodeLimit >= 0)) return { ok: false, message: '打码限制不对' }
    if (ruleId && !/^\d+$/.test(ruleId)) return { ok: false, message: '超级加倍档次 ID 要是数字' }
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const distributeTime = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    const body = {
      activityId,
      distributeType: '0',
      userType: byId ? '1' : '0',
      userTypeContent: accounts.join(','),
      amount: String(amount),
      distributeTime,
      playCodeMul: String(playCodeMul),
      superDoubleEnabled: ruleId ? '1' : '0',
      superDoubleRuleId: ruleId,
      playCodeLimit: String(playCodeLimit),
      platforms: [],
      frontRemark: String(input?.frontRemark ?? ''),
      backendRemark: String(input?.backendRemark ?? ''),
    }
    const label = `活动 ${activityId}${byId ? ' 按 ID' : ''} 配送 ${accounts.length} 人 × ${amount}${ruleId ? `（超级加倍 ${ruleId}）` : ''}`
    try {
      const resp = await this.requestTab1Json({ pathnameAndSearch: '/activity/distribute', method: 'POST', body, noFallback: true })
      const ok = !!resp && (resp.code === 200 || resp.code === 0)
      const message = String(resp?.msg ?? resp?.message ?? (resp ? `code ${resp.code}` : '后台没有返回'))
      this.pushLog(ok, `${label}${tag ? `［${tag}］` : ''} ${ok ? '成功' : `失败：${message}`}`)
      // 配送记录由 Tab6 写到它的数据来源库（可能是远程），这里不写
      return { ok, code: resp?.code ?? null, message, distributeTime, distributeTs: d.getTime() }
    } catch (err: any) {
      const message = err?.message || String(err)
      this.pushLog(false, `${label} 失败：${message}`)
      return { ok: false, message, distributeTime }
    }
  }

  /**
   * 召回赠送配送后的审核：拉后台「奖励审核」里待审核（auditStatus=1）的全部记录，只读
   * 字段名按常见写法取（id / activityId / userAccount / amount），取不到活动 ID 的记录不返回
   */
  public async listPendingRewardAudits() {
    const pick = (o: any, keys: string[]) => {
      for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== '') return o[k]
      return undefined
    }
    const limit = 100
    const items: { id: string; activityId: string; activityName: string; account: string; amount: number; createTime: string }[] = []
    let total = 0
    for (let page = 0; page < 100; page++) {
      const resp = await this.requestTab1Json({
        pathnameAndSearch: `/rewardRecordAudit/list?offset=${page * limit}&limit=${limit}&startTime=&endTime=&timeSearchType=3&searchType=2&searchValue=&auditStatus=1&_=${Date.now()}`,
        method: 'GET',
      })
      if (!resp || resp.code !== 200) return { ok: false, error: resp?.msg || '审核列表接口请求失败，请确认窗口 1 已登录', items: [], total: 0, skipped: 0 }
      const data = resp.data
      const list: any[] = Array.isArray(data) ? data : data?.list || data?.result || data?.rows || data?.records || []
      total = Number(data?.total ?? data?.totalCount ?? total)
      for (const r of list) {
        items.push({
          id: String(pick(r, ['id']) ?? ''),
          activityId: String(pick(r, ['activityId', 'activity_id', 'activityID']) ?? ''),
          activityName: String(pick(r, ['activityName', 'activityTitle', 'name']) ?? ''),
          account: String(pick(r, ['userAccount', 'account', 'userName', 'username', 'loginName']) ?? ''),
          amount: Number(pick(r, ['amount', 'rewardAmount', 'prizeAmount', 'money', 'bonusAmount']) ?? 0),
          createTime: String(pick(r, ['createTime', 'createdTime', 'distributeTime', 'createTimeStr']) ?? ''),
        })
      }
      if (list.length < limit) break
    }
    const valid = items.filter((x) => x.id && x.activityId)
    return { ok: true, items: valid, total: total || items.length, skipped: items.length - valid.length }
  }

  /** 奖励批量审核通过（/rewardRecordAudit/batchAuditByIds，auditStatus=2）；只走窗口 1 页面、不自动重试 */
  public async batchApproveRewardAudits(input: any) {
    const ids: string[] = Array.isArray(input?.ids) ? Array.from(new Set(input.ids.map((x: any) => String(x ?? '').trim()))) : []
    if (ids.length === 0 || ids.length > 200) return { ok: false, message: '审核记录数量不对（1~200 条）' }
    if (ids.some((id) => !/^\d+$/.test(id))) return { ok: false, message: '审核记录 ID 不对' }
    try {
      const resp = await this.requestTab1Json({
        pathnameAndSearch: '/rewardRecordAudit/batchAuditByIds',
        method: 'POST',
        body: { auditStatus: 2, auditRemark: String(input?.remark ?? ''), getMethod: '1', idList: ids },
        noFallback: true,
      })
      const ok = !!resp && (resp.code === 200 || resp.code === 0)
      const message = String(resp?.msg ?? resp?.message ?? (resp ? `code ${resp.code}` : '后台没有返回'))
      this.pushLog(ok, `奖励批量审核通过 ${ids.length} 条 ${ok ? '成功' : `失败：${message}`}`)
      return { ok, message }
    } catch (err: any) {
      const message = err?.message || String(err)
      this.pushLog(false, `奖励批量审核通过 ${ids.length} 条失败：${message}`)
      return { ok: false, message }
    }
  }

  /** 写入召回配送记录（重复的忽略）；字段逐个校验，只接受配送记录这一种数据 */
  private insertRecallRecords(input: any) {
    const list: any[] = Array.isArray(input) ? input.slice(0, 5000) : []
    const records = list
      .map((r) => ({
        source: normalizeSource(r?.source),
        tag: String(r?.tag ?? '').trim().slice(0, 50),
        account: String(r?.account ?? '').trim().slice(0, 100),
        userId: String(r?.userId ?? '').trim().slice(0, 50),
        amount: Number(r?.amount),
        ruleId: String(r?.ruleId ?? '').trim().slice(0, 20),
        activityId: String(r?.activityId ?? '').trim().slice(0, 20),
        distributeTime: String(r?.distributeTime ?? '').trim().slice(0, 30),
        distributeTs: Number(r?.distributeTs),
      }))
      .filter((r) => r.account && Number.isFinite(r.amount) && r.amount > 0 && Number.isFinite(r.distributeTs) && r.distributeTs > 0)
    const added = this.db.recallDistributions.insertRecords(records)
    if (added > 0) this.recallClaimsCache = null
    return { ok: true, received: list.length, valid: records.length, added }
  }

  /** 本机库里的召回配送记录（id > afterId），补传到远程数据来源库用 */
  public getLocalRecallRecords(afterId: number) {
    return { ok: true, ...this.db.recallDistributions.listRecords(Number(afterId) || 0) }
  }

  /** 召回领取：时间范围内的配送记录对上本机优惠明细 / 充值，看领取和回充情况 */
  public getRecallClaims(input: any) {
    const startTs = Number(input?.startTs)
    const endTs = Number(input?.endTs)
    if (!Number.isFinite(startTs) || !Number.isFinite(endTs)) return { ok: false, error: '时间范围不对', rows: [], rewardsLatest: '', tags: [] }
    const tag = input?.tag === null || input?.tag === undefined || String(input.tag).trim() === '' ? null : String(input.tag).trim()
    const windowDays = Number(input?.windowDays) || 7
    const meta = { tags: this.db.recallDistributions.tags(), overview: this.db.recallDistributions.overview() }
    // 不带 page（数据报表 / 旧版本页面）：整段返回
    if (!input?.page) return { ok: true, ...this.db.recallDistributions.claims(startTs, endTs, tag, windowDays), ...meta }

    // 分页：配送要整段时间一起对领取 / 充值，所以整段算好缓存 1 分钟，翻页、换筛选都用缓存；点「查询」(refresh) 重算
    const key = JSON.stringify([startTs, endTs, tag, windowDays])
    const now = Date.now()
    let cached = this.recallClaimsCache
    if (!cached || cached.key !== key || input.page.refresh || now - cached.at > RECALL_CLAIMS_CACHE_MS) {
      cached = { key, at: now, data: this.db.recallDistributions.claims(startTs, endTs, tag, windowDays) }
      this.recallClaimsCache = cached
    }
    return { ok: true, ...pageRecallClaims(cached.data.rows, input.page), rewardsLatest: cached.data.rewardsLatest, ...meta }
  }

  /** 赠送领取分页用的整段结果（只留最近一次查询） */
  private recallClaimsCache: { key: string; at: number; data: ReturnType<RecallDistributionRepository['claims']> } | null = null

  /** 召回赠送配送记录：时间范围内每个账号的配送次数（tag 为 null 不限标识），附带用过的标识 */
  public getRecallDistributionStats(input: any) {
    const startTs = Number(input?.startTs)
    const endTs = Number(input?.endTs)
    if (!Number.isFinite(startTs) || !Number.isFinite(endTs)) return { ok: false, error: '时间范围不对', stats: [], tags: [] }
    const tag = input?.tag === null || input?.tag === undefined ? null : String(input.tag).trim()
    return { ok: true, stats: this.db.recallDistributions.stats(startTs, endTs, tag), tags: this.db.recallDistributions.tags() }
  }

  /** 拉取一天的渠道统计并写入渠道留存 / 转化两张表，返回写入行数 */
  private async syncChannelStatsDay(day: string): Promise<number> {
    const rows: any[] = []
    let total = Infinity
    for (let offset = 0; offset < total; offset += CHANNEL_STATS_PAGE_SIZE) {
      const url = `/register/channel/static/list?offset=${offset}&limit=${CHANNEL_STATS_PAGE_SIZE}&currencyType=&startTime=${encodeURIComponent(
        day
      )}&endTime=${encodeURIComponent(
        day
      )}&channelId=&searchRangeFiled=&searchRangeMax=&searchRangeMin=&sortField=channelId&sortOrder=asc&_=${Date.now()}`
      const resp = await this.requestTab1Json({ pathnameAndSearch: url, method: 'GET' })
      if (!resp || resp.code !== 200) throw new Error(resp?.msg || '渠道统计接口请求失败，请确认窗口 1 已登录')
      const list: any[] = Array.isArray(resp.data?.list) ? resp.data.list : []
      total = Number(resp.data?.total ?? list.length)
      rows.push(...list)
      if (list.length === 0) break
    }
    return this.db.channelStats.upsertRaw(rows)
  }

  /**
   * 渠道留存 / 转化统计同步：每轮刷新今天；每天 00:40 后刷新最近 3 天的最终数据；
   * 近 150 天里本地缺失的日期分批补拉（每轮最多 30 天）。失败只记日志，不影响其他数据的同步
   */
  private async syncChannelStats(): Promise<string> {
    // 手动重同步进行中，本轮跳过
    if (this.isSyncingChannelStats) return ''
    const today = getUtc7DateString(0)
    const days = [today]
    const needRefresh = this.channelStatsRefreshedDay !== today && getUtc7HHMM() >= CHANNEL_STATS_REFRESH_TIME
    if (needRefresh) {
      for (let i = 1; i <= CHANNEL_STATS_REFRESH_DAYS; i++) days.push(getUtc7DateString(-i))
    }
    const have = this.db.channelStats.getDates(getUtc7DateString(-CHANNEL_STATS_BACKFILL_DAYS), today)
    let backfill = 0
    for (let i = 1; i <= CHANNEL_STATS_BACKFILL_DAYS && backfill < CHANNEL_STATS_BACKFILL_PER_CYCLE; i++) {
      const d = getUtc7DateString(-i)
      if (have.has(d) || this.channelStatsBackfillTried.has(d) || days.includes(d)) continue
      days.push(d)
      backfill++
    }

    let written = 0
    try {
      for (const d of days) {
        if (this.shouldStopCurrentCycle) break
        written += await this.syncChannelStatsDay(d)
        this.channelStatsBackfillTried.add(d)
      }
      if (needRefresh && !this.shouldStopCurrentCycle) this.channelStatsRefreshedDay = today
      this.channelStatsLastSyncText = formatNowTimeText()
      this.channelStatsLastError = ''
    } catch (err: any) {
      this.channelStatsLastError = err?.message || String(err)
      this.pushLog(false, `同步渠道统计失败: ${this.channelStatsLastError}`)
      return ' · 渠道统计失败'
    }
    return days.length > 1 ? ` · 渠道统计 ${days.length} 天 ${written} 行` : ''
  }

  /** 拉取某一天的全量游戏输赢统计（/gameStat/listSummary?groupBy=game_id）并覆盖写入 game_daily_stats */
  public async syncGameStatsDay(day: string): Promise<number> {
    const rows: any[] = []
    let total = Infinity
    for (let offset = 0; offset < total; offset += GAME_STATS_PAGE_SIZE) {
      const url = `/gameStat/listSummary?startTime=${encodeURIComponent(
        day
      )}&endTime=${encodeURIComponent(
        day
      )}&groupBy=game_id&gameId=&gameType=&platformId=&sort=betCountFormat&order=desc&offset=${offset}&limit=${GAME_STATS_PAGE_SIZE}`
      const resp = await this.requestTab1Json({ pathnameAndSearch: url, method: 'GET' })
      if (!resp || resp.code !== 200) throw new Error(resp?.msg || '游戏输赢统计接口请求失败，请确认窗口 1 已登录')
      const list: any[] = Array.isArray(resp.data?.list) ? resp.data.list : []
      total = Number(resp.data?.total ?? list.length)
      rows.push(...list)
      if (list.length === 0 || list.length < GAME_STATS_PAGE_SIZE) break
    }
    return this.db.gameStats.replaceDay(day, rows, Number.isFinite(total) ? total : rows.length)
  }

  /**
   * 游戏每日输赢统计同步：每轮刷新今天；每天 00:40 后刷新最近 3 天的最终结算数据；
   * 近 90 天里本地缺失的日期分批补拉（每轮最多 15 天）。失败只记日志，不影响其他数据的同步
   */
  private async syncGameStats(): Promise<string> {
    const today = getUtc7DateString(0)
    const days = [today]
    const needRefresh = this.gameStatsRefreshedDay !== today && getUtc7HHMM() >= GAME_STATS_REFRESH_TIME
    if (needRefresh) {
      for (let i = 1; i <= GAME_STATS_REFRESH_DAYS; i++) days.push(getUtc7DateString(-i))
    }
    const have = this.db.gameStats.getDates(getUtc7DateString(-GAME_STATS_BACKFILL_DAYS), today)
    let backfill = 0
    for (let i = 1; i <= GAME_STATS_BACKFILL_DAYS && backfill < GAME_STATS_BACKFILL_PER_CYCLE; i++) {
      const d = getUtc7DateString(-i)
      if (have.has(d) || this.gameStatsBackfillTried.has(d) || days.includes(d)) continue
      days.push(d)
      backfill++
    }

    let written = 0
    try {
      for (const d of days) {
        if (this.shouldStopCurrentCycle) break
        written += await this.syncGameStatsDay(d)
        this.gameStatsBackfillTried.add(d)
      }
      if (needRefresh && !this.shouldStopCurrentCycle) this.gameStatsRefreshedDay = today
    } catch (err: any) {
      const msg = err?.message || String(err)
      this.pushLog(false, `同步游戏输赢统计失败: ${msg}`)
      return ' · 游戏统计失败'
    }
    return ` · 游戏统计 ${days.length} 天 ${written} 行`
  }

  private getChannelStatsStatus(): Tab5StatePayload['channelStats'] {
    const sum = this.db.channelStats.summary()
    // 缺失天数：本地最早日期到昨天之间没有数据的天数（今天的数据每轮都在刷新，不计入）
    let missingDays = 0
    const yesterday = getUtc7DateString(-1)
    if (sum.minDate && sum.minDate <= yesterday) {
      const have = this.db.channelStats.getDates(sum.minDate, yesterday)
      for (let d = sum.minDate; d <= yesterday; d = addDaysToDate(d, 1)) {
        if (!have.has(d)) missingDays++
      }
    }
    return {
      ...sum,
      missingDays,
      isSyncing: this.isSyncingChannelStats,
      lastSyncText: this.channelStatsLastSyncText,
      lastError: this.channelStatsLastError,
    }
  }

  /** 手动按日期段重新拉取渠道统计（覆盖更新），可用「停止」中止 */
  public async resyncChannelStats(startDate?: string, endDate?: string): Promise<Tab5StatePayload> {
    if (this.isSyncingChannelStats) return this.getPayload()
    const today = getUtc7DateString(0)
    const end = endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate) && endDate <= today ? endDate : today
    const start =
      startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate) && startDate <= end
        ? startDate
        : getUtc7DateString(-CHANNEL_STATS_BACKFILL_DAYS)
    this.isSyncingChannelStats = true
    this.stopChannelStats = false
    this.broadcastState()
    let days = 0
    let written = 0
    try {
      for (let d = end; d >= start && !this.stopChannelStats; d = addDaysToDate(d, -1)) {
        written += await this.syncChannelStatsDay(d)
        this.channelStatsBackfillTried.add(d)
        days++
        if (days % 10 === 0) this.broadcastState()
      }
      this.channelStatsLastSyncText = formatNowTimeText()
      this.channelStatsLastError = ''
      this.pushLog(
        true,
        `渠道统计重同步 ${start} ~ ${end}${this.stopChannelStats ? '（已停止）' : ''}：${days} 天 ${written} 行`
      )
    } catch (err: any) {
      this.channelStatsLastError = err?.message || String(err)
      this.pushLog(false, `渠道统计重同步失败: ${this.channelStatsLastError}`)
    } finally {
      this.isSyncingChannelStats = false
      this.stopChannelStats = false
      this.broadcastState()
    }
    return this.getPayload()
  }

  /** 窗口 5 手动「立即同步会员当日投注」：近 USER_BET_MAX_DAYS 天里没拉过的天 + 最近 3 天，后台跑 */
  public syncUserDailyBetsNow(): Tab5StatePayload {
    void this.syncUserDailyBets(getUtc7DateString(-USER_BET_MAX_DAYS), getUtc7DateString(0), '手动同步')
    return this.getPayload()
  }

  /** 按本地优惠明细里的 VIP 升级奖励，把会员表的 VIP 等级补上（只往上调） */
  public refreshVipLevelsFromRewards(): { ok: boolean; changed: number; error?: string } {
    try {
      const changed = this.db.rewards.raiseVipLevelsFromUpgrades()
      this.pushLog(true, `按优惠明细的 VIP 升级奖励更新会员等级：调高了 ${changed} 个会员`)
      this.broadcastState()
      return { ok: true, changed }
    } catch (err: any) {
      const msg = err?.message || String(err)
      this.pushLog(false, `按 VIP 升级奖励更新会员等级失败: ${msg}`)
      return { ok: false, changed: 0, error: msg }
    }
  }

  public clearChannelStats(): Tab5StatePayload {
    if (this.isSyncingChannelStats) return this.getPayload()
    this.db.channelStats.clear()
    this.channelStatsBackfillTried.clear()
    this.channelStatsRefreshedDay = ''
    this.pushLog(true, '已清空渠道统计本地数据，下一轮同步会重新补拉近 150 天')
    this.broadcastState()
    return this.getPayload()
  }

  public async queryAnalytics(input: {
    menu: 'overview' | 'daily' | 'sameTime' | 'channels' | 'rewards' | 'users' | 'orders' | 'compare' | 'recall' | 'abuse' | 'rechargeTier' | 'retentionUsers' | 'sourceMembers' | 'depositSeq' | 'depositCount' | 'withdrawChannels' | 'betRatio' | 'forecast' | 'sql' | 'ai' | 'local' | 'telegram'
    startDate?: string
    endDate?: string
    sortBy?: 'recharge' | 'withdraw' | 'net' | 'reward'
    keyword?: string
    source?: Tab5SyncSource
    page?: number
    pageSize?: number
    filters?: Record<string, any>
  }) {
    if (!isSiteAllowed(this.siteProfile.id)) {
      return { ok: false as const, error: `这个程序不能查看 ${this.siteProfile.id} 站点的数据` }
    }
    const endDate =
      input.endDate && /^\d{4}-\d{2}-\d{2}$/.test(input.endDate)
        ? input.endDate
        : getUtc7DateString(0)
    const startDate =
      input.startDate && /^\d{4}-\d{2}-\d{2}$/.test(input.startDate)
        ? input.startDate
        : getUtc7DateString(-30)

    const t0 = Date.now()
    let data: any
    switch (input.menu) {
      case 'overview':
        data = this.db.overview.getOverviewAnalytics(startDate, endDate)
        break
      case 'daily':
        data = this.db.overview.getDailyTrends(startDate, endDate)
        break
      case 'sameTime':
        data = this.db.overview.getSameTimeCompare()
        break
      case 'abuse':
        data = this.db.abuse.getAbuseCandidates(startDate, endDate)
        break
      case 'rechargeTier':
        data = this.db.rechargeTier.getRechargeTierReport(startDate, endDate)
        break
      // 留存表点格子：那天那批基准会员 + D+k 有没有再充值
      case 'retentionUsers': {
        const kind = String(input.filters?.kind || 'base')
        data = this.db.rechargeTier.getRetentionUsers(
          (['base', 'newId', 'lostBack', 'firstDeposit'].includes(kind) ? kind : 'base') as RetentionKind,
          startDate,
          Number(input.filters?.k) || 0
        )
        break
      }
      case 'channels':
        data = this.db.channels.getChannelAnalysis(startDate, endDate, getUtc7DateString(0))
        break
      case 'depositSeq':
        data = this.db.channels.getDepositSequence(startDate, endDate)
        break
      case 'depositCount':
        data = this.db.channels.getDepositCount(startDate, endDate)
        break
      case 'withdrawChannels':
        data = this.db.channels.getWithdrawChannels(startDate, endDate)
        break
      case 'betRatio': {
        const res = await this.queryBetRatio(startDate, endDate)
        if ('error' in res) return { ok: false as const, error: res.error }
        data = res
        break
      }
      case 'sourceMembers':
        data = this.db.channels.getSourceMembers(startDate, endDate, {
          sources: Array.isArray(input.filters?.sources) ? input.filters.sources : [],
          inactiveDays: Number(input.filters?.inactiveDays) || 0,
          optionsOnly: !!input.filters?.optionsOnly,
          dateField: input.filters?.dateField === 'first' ? 'first' : 'register',
          deposit: input.filters?.deposit === 'yes' || input.filters?.deposit === 'no' ? input.filters.deposit : 'all',
        })
        break
      case 'rewards':
        data = {
          rows: this.db.ranking.getRewardAnalysis(
            startDate,
            endDate,
            this.db.report.getPatronClaimedTotal(startDate, endDate),
            this.db.report.getRechargeGiftTotal(startDate, endDate)
          ),
          totalRecharge: this.db.ranking.getRechargeTotal(startDate, endDate),
        }
        break
      case 'users':
        data = this.db.ranking.getTopUsers({
          startDate,
          endDate,
          sortBy: input.sortBy,
          keyword: input.keyword,
          limit: 150,
        })
        break
      case 'orders':
        if (
          (input.source || 'recharges') === 'rewards' &&
          input.filters?.testMode === 'onlyTest'
        ) {
          data = await this.queryRemoteTestRewards({
            startDate,
            endDate,
            keyword: input.keyword,
            page: input.page,
            pageSize: input.pageSize,
            filters: input.filters,
          })
        } else {
          data = this.db.sql.queryRawRecords({
            source: input.source || 'recharges',
            startDate,
            endDate,
            keyword: input.keyword,
            page: input.page,
            pageSize: input.pageSize,
            filters: input.filters,
          })
        }
        break
      case 'compare':
        // 新人赠送六存效果：点击某天「首存人数」查看会员明细（Tab6 经共享服务也走这里）
        // 首存养客统计表：点击某天「首存养客人数」查看会员明细
        data = input.filters?.giftCohortUsers
          ? this.db.report.getNewUserGiftCohortUsers(startDate)
          : input.filters?.firstDepositPatronUsers
            ? this.db.report.getFirstDepositPatronUsers(startDate)
            : this.db.report.getFourTabLocalSummary(startDate, endDate)
        break
      case 'recall': {
        // 召回赠送：superDoubleRules = 取超级加倍档次（打开页面时按需同步后台）；
        // recallRecords* / recallClaims = 配送记录（存在这个库，几台电脑共用）；否则筛会员
        const f = input.filters || {}
        if (f.superDoubleRules) data = await this.getSuperDoubleRules(!!f.forceSync)
        else if (f.recallRecordsInsert) data = this.insertRecallRecords(f.recallRecordsInsert)
        else if (f.recallRecordsStats) data = this.getRecallDistributionStats(f.recallRecordsStats)
        else if (f.recallClaims) data = this.getRecallClaims(f.recallClaims)
        else data = this.db.recall.getRecallCandidates(f)
        break
      }
      case 'sql':
        data = { schema: this.db.sql.getSchemaInfo() }
        break
      // 活动预测：会员打码量（VIP 周 / 月俸禄）、每天总充值
      case 'forecast':
        data = this.getForecastData(startDate, endDate, !!input.filters?.sync, !!input.filters?.rechargeOnly, input.filters?.checkin, !!input.filters?.patron, input.filters?.vipUpgrade, input.filters?.dailyBet && typeof input.filters.dailyBet === 'object' ? input.filters.dailyBet : null,
          input.filters?.newbie === true ? 5 : Math.max(0, Number(input.filters?.newbie) || 0),
          input.filters?.skyBox && typeof input.filters.skyBox === 'object' ? input.filters.skyBox : null,
          input.filters?.redPacket && typeof input.filters.redPacket === 'object' ? input.filters.redPacket : null,
          !!input.filters?.agent,
          input.filters?.rebate && typeof input.filters.rebate === 'object' ? input.filters.rebate : null
        )
        break
    }

    return {
      ok: true,
      menu: input.menu,
      startDate,
      endDate,
      queryMs: Date.now() - t0,
      data,
    }
  }

  /**
   * 投注充值比：分页拉后台会员综合报表（日期范围内每个会员的充值、有效投注），只留有充值的会员。
   * 页数多时超过 Tab6 请求超时，所以放后台任务跑：等一会儿还没拉完就先返回进度（pending），前端隔几秒再查
   */
  private async queryBetRatio(startDate: string, endDate: string) {
    const key = `${startDate}|${endDate}`
    let job = this.betRatioJobs.get(key)
    if (job && (job.error || (job.doneAt && Date.now() - job.doneAt > BET_RATIO_CACHE_MS))) {
      this.betRatioJobs.delete(key)
      job = undefined
    }
    if (!job) {
      const created: BetRatioJob = { fetched: 0, total: 0, rows: [], granularity: 'time', doneAt: 0, error: '', promise: Promise.resolve() }
      created.promise = this.runBetRatioJob(created, startDate, endDate).catch((err: any) => {
        created.error = err?.message || String(err)
      })
      this.betRatioJobs.set(key, created)
      job = created
    }
    await Promise.race([job.promise, new Promise((r) => setTimeout(r, BET_RATIO_WAIT_MS))])
    if (job.error) {
      this.betRatioJobs.delete(key)
      return { error: `拉后台会员综合报表失败：${job.error}` }
    }
    if (!job.doneAt) return { pending: true, fetched: job.fetched, total: job.total }
    const { members, testExcluded } = this.db.betRatio.buildReport(job.rows)
    return { pending: false, members, testExcluded, reportRows: job.fetched, granularity: job.granularity, fetchedAt: job.doneAt }
  }

  private async runBetRatioJob(job: BetRatioJob, startDate: string, endDate: string) {
    let limit = BET_RATIO_PAGE_SIZE
    for (let page = 0; page < BET_RATIO_MAX_PAGES; page++) {
      const offset = job.fetched
      const res = await this.requestWithTimeFallback(
        (s, e) =>
          `/report/userAllList?offset=${offset}&limit=${limit}&pageSize=${limit}&pageNumber=${Math.floor(offset / limit) + 1}&startTime=${encodeURIComponent(
            s
          )}&endTime=${encodeURIComponent(e)}&channelId=&gamePrefTagId=&searchField=userId&searchValue=&_=${Date.now()}`,
        `${startDate} 00:00:00`,
        `${endDate} 23:59:59`
      )
      if (res.granularity === 'day') job.granularity = 'day'
      const list = findRespRows(res.resp) ?? []
      const d = res.resp?.data
      job.total = Number(d?.total ?? d?.totalCount ?? d?.count ?? res.resp?.total ?? 0) || job.total
      job.fetched += list.length
      for (const r of list) {
        const recharge = parseMoney(r?.rechargeAmount)
        if (recharge <= 0) continue
        job.rows.push({
          userId: String(r?.userId ?? ''),
          account: String(r?.account ?? ''),
          vipLevel: String(r?.vipLevel ?? ''),
          tiers: String(r?.tiers ?? ''),
          channelName: String(r?.channelName ?? ''),
          recharge,
          rechargeTimes: parseMoney(r?.rechargeTimes, 0),
          withdraw: parseMoney(r?.withdrawAmount),
          validBet: pickMoney(r, VALID_BET_KEYS, VALID_BET_RE) ?? 0,
          bet: pickMoney(r, BET_KEYS, BET_RE) ?? 0,
          winLose: pickMoney(r, WIN_LOSS_KEYS, WIN_LOSS_RE) ?? 0,
          reward: parseMoney(r?.rewardAmount),
        })
      }
      if (list.length === 0 || (job.total > 0 && job.fetched >= job.total)) break
      // 后台限制了每页条数：按实际返回的条数翻页
      if (list.length < limit) {
        if (job.total <= 0) break
        limit = list.length
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    job.doneAt = Date.now()
  }

  private async queryRemoteTestRewards(input: {
    startDate: string
    endDate: string
    keyword?: string
    page?: number
    pageSize?: number
    filters?: Record<string, any>
  }) {
    const page = Math.max(1, Number(input.page) || 1)
    const pageSize = Math.min(100, Math.max(10, Number(input.pageSize) || 50))
    const offset = (page - 1) * pageSize
    const f = input.filters || {}
    const kw = String(input.keyword || '').trim()

    let taskTypeParam = ''
    let taskSonTypeParam = ''
    if (f.taskType === '6-53') {
      taskTypeParam = '6'
      taskSonTypeParam = '53'
    } else if (f.taskType === '6-52') {
      taskTypeParam = '6'
      taskSonTypeParam = '52'
    } else if (f.taskType) {
      taskTypeParam = String(f.taskType)
    }

    const qs = `/rewardRecord/list?offset=${offset}&limit=${pageSize}&startTime=${encodeURIComponent(
      input.startDate
    )}&endTime=${encodeURIComponent(
      input.endDate
    )}&searchType=2&searchValue=${encodeURIComponent(
      kw
    )}&taskType=${encodeURIComponent(taskTypeParam)}&currency=&taskSonType=${encodeURIComponent(
      taskSonTypeParam
    )}&isGet=&timeType=1&testTierFilter=1&_=${Date.now()}`

    try {
      const resp = await this.requestTab1Json({ pathnameAndSearch: qs, method: 'GET' })
      if (!resp || resp.code !== 200) {
        return {
          total: 0,
          summary: { labelA: '测试用户合计赠送', valA: 0, labelB: '本页合计', valB: 0 },
          page,
          pageSize,
          rows: [],
        }
      }
      const list: any[] = Array.isArray(resp.data?.list) ? resp.data.list : []
      const total = Number(resp.data?.total ?? list.length)
      const totalPrize = parseMoney(resp.data?.totalPrizeNumFormat ?? 0)
      const minAmt =
        f.minAmount !== undefined && f.minAmount !== '' && Number.isFinite(Number(f.minAmount))
          ? Number(f.minAmount)
          : null
      const maxAmt =
        f.maxAmount !== undefined && f.maxAmount !== '' && Number.isFinite(Number(f.maxAmount))
          ? Number(f.maxAmount)
          : null

      const TASK_TYPE_NAME_TO_ID: Record<string, number> = {
        VIP领取: 2,
        推荐位: 3,
        任务领取: 4,
        下注奖励: 5,
        活动领取: 6,
        代理佣金: 7,
        返水领取: 8,
        '任务中心-新人': 9,
        '任务中心-每日': 10,
        '任务中心-每周': 11,
        利息宝: 12,
        公告: 13,
        APP下载奖励: 14,
      }

      const mapped = list
        .map((rw) => {
          const rawType = String(rw?.taskType ?? '').trim()
          const rawSon = String(rw?.taskSonType ?? '').trim()
          const taskType =
            (Number(rw?.taskType) > 0 ? Number(rw?.taskType) : TASK_TYPE_NAME_TO_ID[rawType]) || 0
          const taskSonType = parseRewardSonType(rw?.taskSonType)
          const prize = parseMoney(rw?.prizeNum ?? rw?.prizeAmount ?? rw?.rewardMoney, 4)
          const isClaimed =
            Boolean(rw?.getTime) || rw?.isGet === '已领取' || Number(rw?.isGet) === 1 ? 1 : 0
          const parts = [rawType, rawSon, String(rw?.taskName ?? rw?.activityName ?? '').trim()].filter(
            Boolean
          )
          return {
            record_key: String(rw?.id ?? rw?.recordId ?? Math.random()),
            user_account: String(rw?.userAccount ?? rw?.account ?? ''),
            task_type: taskType,
            task_son_type: taskSonType,
            task_name: parts.join(' / '),
            prize_amount: prize,
            is_claimed: isClaimed,
            is_test: 1,
            get_time: String(rw?.getTime ?? ''),
            create_time: String(rw?.createTime ?? ''),
          }
        })
        .filter((r) => {
          if (f.claimed === '1' && r.is_claimed !== 1) return false
          if (f.claimed === '0' && r.is_claimed !== 0) return false
          if (minAmt !== null && r.prize_amount < minAmt) return false
          if (maxAmt !== null && r.prize_amount > maxAmt) return false
          return true
        })

      const pageSum = Number(mapped.reduce((s, r) => s + r.prize_amount, 0).toFixed(2))
      return {
        total,
        summary: {
          labelA: '测试用户合计赠送',
          valA: totalPrize,
          labelB: '本页合计',
          valB: pageSum,
        },
        page,
        pageSize,
        rows: mapped,
      }
    } catch {
      return {
        total: 0,
        summary: { labelA: '测试用户合计赠送', valA: 0, labelB: '本页合计', valB: 0 },
        page,
        pageSize,
        rows: [],
      }
    }
  }

  public executeSql(sql: string, maxRows = 1000) {
    return this.db.sql.executeReadOnlySql(sql, maxRows)
  }

  /** 正在同步 / 补拉时不能替换数据库 */
  public isBusyWritingDb(): boolean {
    return this.isSyncing || this.isSyncingDailyOp || this.isSyncingChannelStats || !!this.resyncingSource
  }

  /**
   * 用下载来的数据库文件整体替换本站点的本地库（Tab6「同步到本地」）。
   * 全程同步执行（关库 → 改名备份 → 换文件 → 重开），中间不会有其他代码访问数据库；
   * 原库保留为 .bak-before-remote，失败时自动还原。
   */
  public replaceDatabaseFile(srcPath: string): { ok: boolean; error?: string; backupPath?: string } {
    if (this.isBusyWritingDb()) return { ok: false, error: `本机 ${this.siteProfile.id} 库正在同步，请先在 Tab5 停止同步后再试` }
    const dbPath = this.db.dbPath
    const backupPath = `${dbPath}.bak-before-remote`
    const sidecars = (p: string) => [`${p}-wal`, `${p}-shm`]
    this.db.close()
    try {
      fs.rmSync(backupPath, { force: true })
      for (const f of sidecars(backupPath)) fs.rmSync(f, { force: true })
      if (fs.existsSync(dbPath)) fs.renameSync(dbPath, backupPath)
      // 关库时 SQLite 已把 WAL 合并进主文件，剩下的旁路文件属于旧库，不能留给新库
      for (const f of sidecars(dbPath)) {
        if (fs.existsSync(f)) fs.renameSync(f, f.replace(dbPath, backupPath))
      }
      fs.renameSync(srcPath, dbPath)
      this.db = new Tab5Database(dbPath)
    } catch (err: any) {
      // 还原旧库
      try {
        if (fs.existsSync(backupPath)) {
          fs.rmSync(dbPath, { force: true })
          fs.renameSync(backupPath, dbPath)
          for (const f of sidecars(backupPath)) {
            if (fs.existsSync(f)) fs.renameSync(f, f.replace(backupPath, dbPath))
          }
        }
      } catch {
        // 还原失败时备份文件仍在，日志里提示
      }
      this.db = new Tab5Database(dbPath)
      const msg = `替换本地库失败：${err?.message || err}（可能有程序正占用数据库文件，如 AI 查询，请稍后重试）`
      this.pushLog(false, msg)
      this.broadcastState()
      return { ok: false, error: msg }
    }
    this.autoReconcileCache.clear()
    this.orderReconcileCache.clear()
    this.orderWindowFromTs = {}
    this.rewardClaimNoGain.clear()
    this.channelStatsBackfillTried.clear()
    this.channelStatsRefreshedDay = ''
    this.lastSyncTimeText = `${formatNowTimeText()}（从远程同步整库）`
    this.statusText = '已从远程电脑同步整库到本地'
    this.pushLog(true, `已用远程电脑的 ${this.siteProfile.id} 库替换本地库，原库备份为 ${path.basename(backupPath)}`)
    this.broadcastState()
    return { ok: true, backupPath }
  }

  /** AI 数据分析所需的站点信息与表结构 */
  public getAiContext(): Tab5AiContext {
    return {
      siteLabel: this.siteProfile.label,
      currency: this.siteProfile.id === '106' ? '越南盾' : '印尼盾',
      dbPath: this.db.dbPath,
      schema: this.db.sql.getSchemaInfo(),
    }
  }

  public destroy(): void {
    this.isAutoSyncEnabled = false
    this.shouldStopCurrentCycle = true
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer)
      this.syncTimer = null
    }
    if (this.dailyOpScheduleTimer) {
      clearInterval(this.dailyOpScheduleTimer)
      this.dailyOpScheduleTimer = null
    }
    this.db.close()
  }
}

