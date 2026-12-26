import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { Tab1SiteId } from '../tab1/config'
import { weekdayOf } from './dailyDigest'
import { preTable, truncateWidth } from './telegramFormat'
import { RankingAnalytics } from './db/analytics/rankingAnalytics'
import { RechargeTierAnalytics, type RetentionKind } from './db/analytics/rechargeTierAnalytics'
import { ReportAnalytics } from './db/analytics/reportAnalytics'
import { DailyOpReportRepository } from './db/repositories/dailyOpReportRepository'
import { FirstDepositPatronSnapshotRepository } from './db/repositories/firstDepositPatronSnapshotRepository'

/**
 * Tab5 群机器人（201 / 106 公共群）底部快捷键盘 + 多层级内联菜单 + 毫秒级本地 SQLite 查询
 *
 * 交互方式：
 * - 底部常驻 2×4 主菜单（ReplyKeyboardMarkup），点击直接触发二级功能菜单或常用秒查；
 * - 二级菜单与每张查询结果卡片底部附带 InlineKeyboard，支持原地切换站点（双站 / 仅201 / 仅106）、
 *   切换时间（今日 / 昨日 / 近7天 / 近30天）、一键刷新、或调用 AI 深度解读，不刷屏。
 */

export type RbSiteScope = 'all' | '201' | '106'

export interface RbSiteDbInfo {
  id: Tab1SiteId
  label: string
  currency: string
  dbPath: string
}

export interface TgInlineButton {
  text: string
  callback_data: string
}

export interface RbMenuPayload {
  html: string
  inlineKeyboard: TgInlineButton[][]
}

export const RB_MENU_BTN = {
  OVERVIEW: '📊 经营概览',
  PAY: '💳 充提与通道',
  USERS: '👥 会员与排行',
  CHANNEL: '🎯 渠道与彩金',
  LOOKUP: '🔎 查会员 / 查单',
  SYSTEM: '🤖 AI 报表与系统',
  REALTIME: '⚡ 今日实时',
  SITE: '🌐 切换站点',
} as const

export const RB_MENU_BTN_SET = new Set<string>(Object.values(RB_MENU_BTN))

const DAY_MS = 86_400_000

export function utc7NowDate(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
}

export function utc7NowText(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
}

function addDays(date: string, delta: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10)
}

function dayStartTs(date: string): number {
  return Date.parse(`${date}T00:00:00+07:00`)
}

export function escHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function fmt(n: number, digits = 0): string {
  if (!Number.isFinite(n)) return '-'
  return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 })
}

/** 紧凑数字（适合表格列宽）：千万/百万/千简写 */
function fmtCompact(n: number): string {
  if (!Number.isFinite(n)) return '-'
  const abs = Math.abs(n)
  const sign = n < 0 ? '-' : ''
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`
  if (abs >= 1e4) return `${sign}${(abs / 1e3).toFixed(1)}K`
  return fmt(n, 0)
}

function pct(n: number, digits = 2): string {
  return Number.isFinite(n) ? `${n.toFixed(digits)}%` : '-'
}

function deltaPct(cur: number, base: number): string {
  if (!Number.isFinite(base) || base === 0) return '-'
  const v = ((cur - base) / Math.abs(base)) * 100
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`
}

function deltaPp(cur: number, base: number): string {
  if (!Number.isFinite(cur) || !Number.isFinite(base)) return '-'
  const v = cur - base
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}pp`
}

function avg(nums: number[]): number {
  const ok = nums.filter((v) => Number.isFinite(v))
  return ok.length ? ok.reduce((s, v) => s + v, 0) / ok.length : NaN
}

function fmtTs(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '-'
  return new Date(ts + 7 * 3600_000).toISOString().slice(5, 16).replace('T', ' ')
}

export function scopeLabel(scope: RbSiteScope): string {
  if (scope === '201') return '201 站点'
  if (scope === '106') return '106 站点'
  return '201 + 106 双站'
}

export function normalizeScope(raw?: string): RbSiteScope {
  if (raw === '201' || raw === '106' || raw === 'all') return raw
  return 'all'
}

/** 底部常驻主键盘（2列 × 4行） */
export function buildMainReplyKeyboard() {
  return {
    keyboard: [
      [{ text: RB_MENU_BTN.OVERVIEW }, { text: RB_MENU_BTN.PAY }],
      [{ text: RB_MENU_BTN.USERS }, { text: RB_MENU_BTN.CHANNEL }],
      [{ text: RB_MENU_BTN.LOOKUP }, { text: RB_MENU_BTN.SYSTEM }],
      [{ text: RB_MENU_BTN.REALTIME }, { text: RB_MENU_BTN.SITE }],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: '请选择功能，或直接 @机器人 提问',
  }
}

/** 通用站点切换行（自动高亮当前选中的站点） */
function buildSiteSwitchRow(
  availableSites: RbSiteDbInfo[],
  currentScope: RbSiteScope,
  cbFor: (site: RbSiteScope) => string
): TgInlineButton[] {
  const ids = availableSites.map((s) => s.id)
  const row: TgInlineButton[] = []
  if (ids.length > 1) {
    row.push({
      text: currentScope === 'all' ? '✅ 双站' : '双站',
      callback_data: cbFor('all'),
    })
  }
  for (const id of ids) {
    row.push({
      text: currentScope === id ? `✅ ${id}` : `只看 ${id}`,
      callback_data: cbFor(id),
    })
  }
  return row
}

function pickSites(available: RbSiteDbInfo[], scope: RbSiteScope): RbSiteDbInfo[] {
  if (scope === 'all') return available
  const hit = available.filter((s) => s.id === scope)
  return hit.length ? hit : available
}

function openRoDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T | null {
  if (!dbPath || !fs.existsSync(dbPath)) return null
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

interface OpRow {
  date: string
  updateTime: string
  adjusted: boolean
  deposit: number
  withdraw: number
  diff: number
  withdrawRatio: number
  profit: number
  bet: number
  killRate: number
  gift: number
  giftRatio: number
  register: number
  firstDeposit: number
  firstRate: number
  firstAmount: number
  regAndFirst: number
  depositMembers: number
  withdrawMembers: number
  loginMembers: number
  betMembers: number
}

function readOpRows(db: DatabaseSync, from: string, to: string): Map<string, OpRow> {
  const rows = db
    .prepare(`SELECT * FROM daily_op_reports WHERE report_date BETWEEN ? AND ?`)
    .all(from, to) as any[]
  let adj = new Map<string, any>()
  try {
    adj = new Map(
      (
        db
          .prepare(`SELECT * FROM daily_op_adjustments WHERE report_date BETWEEN ? AND ?`)
          .all(from, to) as any[]
      ).map((a) => [String(a.report_date), a])
    )
  } catch {}
  const out = new Map<string, OpRow>()
  for (const r of rows) {
    const a = adj.get(String(r.report_date))
    const profit = Number(r.game_profit_loss) + Number(a?.member_win || 0)
    const bet = Number(r.game_effective_bet) - Number(a?.effective_bet || 0)
    const deposit = Number(r.total_deposit)
    const withdraw = Number(r.total_withdraw)
    const gift = Number(r.gift_total) - Number(r.test_gift_total || 0)
    const reg = Number(r.new_members_registered)
    const first = Number(r.first_deposit_members)
    out.set(String(r.report_date), {
      date: String(r.report_date),
      updateTime: String(r.raw_update_time || ''),
      adjusted: !!a,
      deposit,
      withdraw,
      diff: deposit - withdraw,
      withdrawRatio: deposit > 0 ? (withdraw / deposit) * 100 : NaN,
      profit,
      bet,
      killRate: bet > 0 ? (profit / bet) * 100 : NaN,
      gift,
      giftRatio: deposit > 0 ? (gift / deposit) * 100 : NaN,
      register: reg,
      firstDeposit: first,
      firstRate: reg > 0 ? (first / reg) * 100 : NaN,
      firstAmount: Number(r.first_deposit_amount),
      regAndFirst: Number(r.first_recharge_and_register_count),
      depositMembers: Number(r.deposit_members),
      withdrawMembers: Number(r.withdraw_members),
      loginMembers: Number(r.login_members),
      betMembers: Number(r.game_bet_members),
    })
  }
  return out
}

/**
 * 后台日运营报表这一行是否已经是完整的一天：后台算这一行的时间在次日 0 点之后。
 * 每天 00:30 同步时会顺带拉到「今天」那一行，那时今天才过半小时，数字远小于实际，不能当今天的数据用
 */
export function isCompleteOp(r: { date: string; updateTime: string }): boolean {
  return !!r.updateTime && r.updateTime >= `${addDays(r.date, 1)} 00:00`
}

interface DayRow extends OpRow {
  /** true = 后台日报还没跑完，这一行是用订单 / 会员 / 彩金明细实时汇总的 */
  live: boolean
  /** live 时：最新一笔充值的时间（UTC+7 HH:MM） */
  asOf?: string
  /** live 时输赢 / 投注来自游戏统计（实时）；没有游戏统计时这两项为 NaN */
  gameLive?: boolean
}

/** 某天的实时汇总（订单 / 会员 / 彩金明细 + 游戏统计），口径尽量和后台日运营报表一致 */
/**
 * 已领取彩金的口径（和后台日报一致）：按**领取时间** get_time 算日期（event_date 是创建日期，创建后隔几天才领的会算错天），
 * 测试账号看会员表 users.is_test（彩金表自己的 is_test 一直是 0，不能用）。参数：开始日期、结束日期的次日
 */
const CLAIMED_REWARDS = `FROM rewards r WHERE r.is_claimed = 1 AND r.get_time >= ? AND r.get_time < ? AND NOT EXISTS (SELECT 1 FROM users tu WHERE tu.user_id = r.user_id AND tu.is_test = 1)`

function liveDayRow(db: DatabaseSync, date: string): DayRow {
  const fromTs = dayStartTs(date)
  const toTs = dayStartTs(addDays(date, 1))
  const rc = db
    .prepare(
      `SELECT SUM(actual_money) AS amt, COUNT(DISTINCT user_id) AS users, MAX(event_ts) AS last
       FROM recharges WHERE event_date = ? AND is_success = 1`
    )
    .get(date) as any
  const wd = db
    .prepare(`SELECT SUM(actual_money) AS amt, COUNT(DISTINCT user_id) AS users FROM withdraws WHERE event_date = ? AND is_success = 1`)
    .get(date) as any
  const reg = db
    .prepare(
      `SELECT COUNT(*) AS n, SUM(CASE WHEN first_recharge_ts >= ? AND first_recharge_ts < ? THEN 1 ELSE 0 END) AS rf
       FROM users WHERE register_date = ? AND COALESCE(is_test, 0) = 0`
    )
    .get(fromTs, toTs, date) as any
  const first = db
    .prepare(
      `SELECT COUNT(*) AS n, SUM(first_recharge_amount) AS amt
       FROM users WHERE first_recharge_ts >= ? AND first_recharge_ts < ? AND COALESCE(is_test, 0) = 0`
    )
    .get(fromTs, toTs) as any
  const rew = db.prepare(`SELECT SUM(r.prize_amount) AS amt ${CLAIMED_REWARDS}`).get(date, addDays(date, 1)) as any
  let game: any = null
  try {
    game = db.prepare(`SELECT SUM(valid_bet) AS bet, SUM(bet_win) AS bw, COUNT(*) AS n FROM game_daily_stats WHERE report_date = ?`).get(date)
  } catch {
    // 旧库没有游戏统计表
  }
  const gameLive = Number(game?.n || 0) > 0
  const deposit = Number(rc?.amt || 0)
  const withdraw = Number(wd?.amt || 0)
  const register = Number(reg?.n || 0)
  const firstDeposit = Number(first?.n || 0)
  const gift = Number(rew?.amt || 0)
  const profit = gameLive ? Number(game.bw || 0) : NaN
  const bet = gameLive ? Number(game.bet || 0) : NaN
  return {
    date,
    updateTime: '',
    adjusted: false,
    live: true,
    asOf: rc?.last ? new Date(Number(rc.last) + 7 * 3600_000).toISOString().slice(11, 16) : undefined,
    gameLive,
    deposit,
    withdraw,
    diff: deposit - withdraw,
    withdrawRatio: deposit > 0 ? (withdraw / deposit) * 100 : NaN,
    profit,
    bet,
    killRate: bet > 0 ? (profit / bet) * 100 : NaN,
    gift,
    giftRatio: deposit > 0 ? (gift / deposit) * 100 : NaN,
    register,
    firstDeposit,
    firstRate: register > 0 ? (firstDeposit / register) * 100 : NaN,
    firstAmount: Number(first?.amt || 0),
    regAndFirst: Number(reg?.rf || 0),
    depositMembers: Number(rc?.users || 0),
    withdrawMembers: Number(wd?.users || 0),
    loginMembers: NaN,
    betMembers: NaN,
  }
}

/** 一段日期的每日数据：后台日报已跑完的日期用日报，没跑完的（今天 / 刚过 0 点的昨天）用明细实时汇总 */
function readDays(db: DatabaseSync, from: string, to: string): Map<string, DayRow> {
  const ops = readOpRows(db, from, to)
  const today = utc7NowDate()
  const out = new Map<string, DayRow>()
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const op = ops.get(d)
    if (op && isCompleteOp(op)) out.set(d, { ...op, live: false })
    else if (d <= today) out.set(d, liveDayRow(db, d))
  }
  return out
}

/** 实时行的说明：数据截至几点、输赢来源 */
function liveNote(r: DayRow): string {
  if (!r.live) return `后台日报 · 更新于 ${r.updateTime || '-'}`
  return `订单明细实时汇总 · 截至 ${r.asOf || '-'}${r.gameLive ? ' · 输赢来自游戏统计' : ' · 暂无实时输赢'}`
}

/** 限制单条 Telegram HTML 消息长度，避免触发 4096 字符上限 */
function clampHtml(lines: string[], maxLen = 3850): string {
  let out = ''
  for (const line of lines) {
    if (out.length + line.length + 1 > maxLen) {
      out += '\n<i>…内容较长已截断，可切单站查看完整明细</i>'
      break
    }
    out += (out ? '\n' : '') + line
  }
  return out
}

// ==================== 二级菜单面板 ====================

export function buildCategoryMenu(
  cat: 'ov' | 'pay' | 'usr' | 'ch' | 'find' | 'sys' | 'site',
  scope: RbSiteScope,
  available: RbSiteDbInfo[]
): RbMenuPayload {
  const siteRow = (c: string) =>
    buildSiteSwitchRow(available, scope, (s) => `rbm:m:${c}:${s}`)

  if (cat === 'ov') {
    return {
      html: [
        `📊 <b>经营概览</b> · 当前范围：<b>${escHtml(scopeLabel(scope))}</b>`,
        `点击下方按钮秒查本地库（点击站点行可随时切单站 / 双站）：`,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: '⚡ 今日实时', callback_data: `rbm:q:rt:${scope}` },
          { text: '📅 昨日总盘对比', callback_data: `rbm:q:yd:${scope}` },
        ],
        [
          { text: '📈 近7天趋势', callback_data: `rbm:q:t7:${scope}` },
          { text: '⚖️ 201 vs 106 对比', callback_data: `rbm:q:cmp:all:today` },
        ],
        [
          { text: '⚠️ 今日风控预警', callback_data: `rbm:q:risk:${scope}:today` },
          { text: '🎮 游戏输赢排行', callback_data: `rbm:q:gstat:${scope}:today_loss` },
        ],
        siteRow('ov'),
      ],
    }
  }

  if (cat === 'pay') {
    return {
      html: [
        `💳 <b>充提与通道监控</b> · 当前范围：<b>${escHtml(scopeLabel(scope))}</b>`,
        `快速查看三方通道成功率、待审出款与大额充提：`,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: '📡 充值通道成功率', callback_data: `rbm:q:chpay:${scope}:today` },
          { text: '⏳ 当前待审提现', callback_data: `rbm:q:wdpend:${scope}` },
        ],
        [
          { text: '💸 今日大额提现 Top10', callback_data: `rbm:q:wdbig:${scope}:today` },
          { text: '💰 今日大额充值 Top10', callback_data: `rbm:q:rcbig:${scope}:today` },
        ],
        siteRow('pay'),
      ],
    }
  }

  if (cat === 'usr') {
    return {
      html: [
        `👥 <b>会员与排行分析</b> · 当前范围：<b>${escHtml(scopeLabel(scope))}</b>`,
        `排查杀率大户、高价值净贡献会员、异常新号与待召回老客：`,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: '🏆 会员赢钱榜（杀率排查）', callback_data: `rbm:q:win:${scope}:yesterday` },
          { text: '💎 会员净贡献榜', callback_data: `rbm:q:net:${scope}:7d` },
        ],
        [
          { text: '🆕 新注册大额提现', callback_data: `rbm:q:newwd:${scope}` },
          { text: '🎣 待召回高价值老客', callback_data: `rbm:q:recall:${scope}` },
        ],
        [{ text: '📅 留存统计 · D+1~D+15 再充值', callback_data: `rbm:q:ret:${scope}:firstDeposit` }],
        siteRow('usr'),
      ],
    }
  }

  if (cat === 'ch') {
    return {
      html: [
        `🎯 <b>渠道与彩金监控</b> · 当前范围：<b>${escHtml(scopeLabel(scope))}</b>`,
        `查看各注册渠道首充转化、彩金活动领取与首充复充情况：`,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: '🔀 注册渠道首充排行', callback_data: `rbm:q:chreg:${scope}:today` },
          { text: '🎁 优惠彩金结构', callback_data: `rbm:q:rew:${scope}:today` },
        ],
        [
          { text: '📊 首充复充 / 养客概况', callback_data: `rbm:q:redep:${scope}` },
          { text: '🎮 游戏输赢排行', callback_data: `rbm:q:gstat:${scope}:today_loss` },
        ],
        siteRow('ch'),
      ],
    }
  }

  if (cat === 'find') {
    return {
      html: [
        `🔎 <b>查会员 / 查单号</b> · 当前范围：<b>${escHtml(scopeLabel(scope))}</b>`,
        `点击下方按钮后直接发账号或单号即可；也可随时直接输入快捷命令：`,
        `• <code>/u 会员账号</code>（查会员档案与近7天充提）`,
        `• <code>/o 订单号</code>（查充值/提现订单详情）`,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: '👤 查会员档案', callback_data: `rbm:ask:user:${scope}` },
          { text: '🧾 查充提订单号', callback_data: `rbm:ask:order:${scope}` },
        ],
        siteRow('find'),
      ],
    }
  }

  if (cat === 'site') {
    const ids = available.map((s) => s.id)
    const buttons: TgInlineButton[] = []
    if (ids.length > 1) {
      buttons.push({
        text: scope === 'all' ? '✅ 🌐 201 + 106 双站' : '🌐 201 + 106 双站',
        callback_data: 'rbm:setsite:all',
      })
    }
    for (const id of ids) {
      buttons.push({
        text: scope === id ? `✅ 🏷️ 仅 ${id} 站点` : `🏷️ 仅 ${id} 站点`,
        callback_data: `rbm:setsite:${id}`,
      })
    }
    return {
      html: [
        `🌐 <b>切换你的默认查询站点</b>`,
        `当前默认：<b>${escHtml(scopeLabel(scope))}</b>`,
        `<i>说明：每个人独立记住自己的默认站点，互不影响；任何报表卡片底部也可以随时临时切单站。</i>`,
      ].join('\n'),
      inlineKeyboard: [buttons],
    }
  }

  // cat === 'sys'
  const rows: TgInlineButton[][] = []
  if (available.length > 1) {
    rows.push([{ text: '🤖 生成昨日 AI 日报（201 + 106）', callback_data: 'rbm:act:digest:all' }])
  }
  rows.push(
    available.map((s) => ({
      text: `🤖 仅 ${s.id} 昨日日报`,
      callback_data: `rbm:act:digest:${s.id}`,
    }))
  )
  rows.push([
    { text: '📑 本群最近报表清单', callback_data: 'rbm:act:reports' },
    { text: '🔄 本地库同步状态', callback_data: 'rbm:act:syncstatus' },
  ])
  rows.push([
    { text: '⚡ 立即同步日运营报表', callback_data: `rbm:act:syncnow:${scope}` },
    { text: '🧹 收起底部菜单', callback_data: 'rbm:act:hidekb' },
  ])
  return {
    html: [
      `🤖 <b>AI 报表与系统控制</b>`,
      `可一键触发每日 AI 日报、重分析群里最近收到的表格、查看或触发本地数据同步：`,
    ].join('\n'),
    inlineKeyboard: rows,
  }
}

// ==================== 各类本地 SQL 快捷查询 ====================

function buildRealtime(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope): RbMenuPayload {
  const today = utc7NowDate()
  const nowText = utc7NowText()
  const lines: string[] = [
    `⚡ <b>今日实时经营概览</b>（${today} ${weekdayOf(today)}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 截至 ${nowText} (UTC+7)</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      // 今天的后台日报只是 00:30 的快照，只有跑完的才用；平时全部用明细实时汇总
      const opRaw = readOpRows(db, today, today).get(today)
      const op = opRaw && isCompleteOp(opRaw) ? opRaw : undefined
      const live = op ? null : liveDayRow(db, today)
      const rc = db
        .prepare(
          `SELECT COUNT(*) AS total_n,
                  SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS ok_n,
                  COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_id END) AS ok_users,
                  SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END) AS ok_amt
           FROM recharges WHERE event_date = ?`
        )
        .get(today) as any
      const wd = db
        .prepare(
          `SELECT SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS ok_n,
                  COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_id END) AS ok_users,
                  SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END) AS ok_amt,
                  SUM(CASE WHEN is_success = 0
                            AND order_status_text NOT LIKE '%拒绝%'
                            AND order_status_text NOT LIKE '%取消%'
                            AND order_status_text NOT LIKE '%失败%'
                            AND order_status_text NOT LIKE '%超时%'
                            AND order_status_text NOT LIKE '%退回%'
                           THEN 1 ELSE 0 END) AS pend_n,
                  SUM(CASE WHEN is_success = 0
                            AND order_status_text NOT LIKE '%拒绝%'
                            AND order_status_text NOT LIKE '%取消%'
                            AND order_status_text NOT LIKE '%失败%'
                            AND order_status_text NOT LIKE '%超时%'
                            AND order_status_text NOT LIKE '%退回%'
                           THEN order_money ELSE 0 END) AS pend_amt
           FROM withdraws WHERE event_date = ?`
        )
        .get(today) as any
      const reg = db
        .prepare(
          `SELECT COUNT(*) AS reg_n,
                  SUM(CASE WHEN first_recharge_ts >= ? AND first_recharge_ts < ? THEN 1 ELSE 0 END) AS reg_first
           FROM users WHERE register_date = ? AND COALESCE(is_test, 0) = 0`
        )
        .get(dayStartTs(today), dayStartTs(addDays(today, 1)), today) as any
      const firstAll = db
        .prepare(
          `SELECT COUNT(*) AS n, SUM(first_recharge_amount) AS amt
           FROM users WHERE first_recharge_ts >= ? AND first_recharge_ts < ? AND COALESCE(is_test, 0) = 0`
        )
        .get(dayStartTs(today), dayStartTs(addDays(today, 1))) as any
      const rew = { amt: live ? live.gift : 0 }

      const deposit = op ? op.deposit : Number(rc?.ok_amt || 0)
      const withdraw = op ? op.withdraw : Number(wd?.ok_amt || 0)
      const diff = deposit - withdraw
      const wdRatio = deposit > 0 ? (withdraw / deposit) * 100 : NaN
      const regN = op ? op.register : Number(reg?.reg_n || 0)
      const firstN = op ? op.firstDeposit : Number(firstAll?.n || 0)
      const firstAmt = op ? op.firstAmount : Number(firstAll?.amt || 0)
      const firstRate = regN > 0 ? (firstN / regN) * 100 : NaN
      const giftAmt = op ? op.gift : Number(rew?.amt || 0)
      const giftRatio = deposit > 0 ? (giftAmt / deposit) * 100 : NaN
      const rcRate = Number(rc?.total_n || 0) > 0 ? (Number(rc?.ok_n || 0) / Number(rc?.total_n || 0)) * 100 : NaN

      const sub: string[] = [
        ``,
        `🏷️ <b>【${s.id} 站点】</b>（${escHtml(s.currency)}）`,
        `• 充值：<b>${fmt(deposit)}</b>（${fmt(Number(rc?.ok_n || 0))}笔/${fmt(Number(rc?.ok_users || 0))}人 · 通道成功率 ${pct(rcRate, 1)}）`,
        `• 提现：<b>${fmt(withdraw)}</b>（${fmt(Number(wd?.ok_n || 0))}笔/${fmt(Number(wd?.ok_users || 0))}人 · 提充比 ${pct(wdRatio, 1)}）`,
        `• 充提差：<b>${diff >= 0 ? '+' : ''}${fmt(diff)}</b>${diff < 0 ? ' ⚠️' : ''}`,
      ]
      if (op) {
        sub.push(
          `• 输赢 / 杀率：<b>${fmt(op.profit)}</b> / <b>${pct(op.killRate)}</b>（有效投注 ${fmt(op.bet)}）`
        )
      } else if (live?.gameLive) {
        sub.push(
          `• 游戏输赢 / 杀率：<b>${fmt(live.profit)}</b> / <b>${pct(live.killRate)}</b>（有效投注 ${fmt(live.bet)} · 游戏统计实时）`
        )
      } else {
        sub.push(`• 输赢 / 杀率：<i>今天还没有实时数据（后台日报次日 00:08 左右出）</i>`)
      }
      sub.push(
        `• 注册 / 首充：<b>${fmt(regN)}</b> / <b>${fmt(firstN)}</b>（首充率 ${pct(firstRate, 1)} · 首充额 ${fmt(firstAmt)}）`,
        `• 彩金（不含测试）：<b>${fmt(giftAmt)}</b>（占充值 ${pct(giftRatio, 1)}）`
      )
      if (Number(wd?.pend_n || 0) > 0) {
        sub.push(
          `• 待审/处理中提现：<b>${fmt(Number(wd.pend_n))}</b> 笔 / <b>${fmt(Number(wd.pend_amt || 0))}</b>`
        )
      }
      sub.push(`<i>${escHtml(op ? `后台日报 · 更新于 ${op.updateTime}` : liveNote(live!))}</i>`)
      return sub
    })
    if (block) lines.push(...block)
    else lines.push(``, `🏷️ <b>【${s.id} 站点】</b> 暂无本地数据库文件`)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:rt:${ns}`),
      [
        { text: '🔄 刷新', callback_data: `rbm:q:rt:${scope}` },
        { text: '📅 看昨日', callback_data: `rbm:q:yd:${scope}` },
        { text: '⚠️ 风控预警', callback_data: `rbm:q:risk:${scope}:today` },
        { text: '🤖 AI解读', callback_data: `rbm:act:ai:rt:${scope}` },
      ],
      [{ text: '« 返回经营概览', callback_data: `rbm:m:ov:${scope}` }],
    ],
  }
}

function buildYesterday(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope): RbMenuPayload {
  const yest = addDays(utc7NowDate(), -1)
  const prev = addDays(yest, -1)
  const base7 = Array.from({ length: 7 }, (_, i) => addDays(yest, -2 - i))
  const lines: string[] = [
    `📅 <b>昨日总盘对比</b>（${yest} ${weekdayOf(yest)}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 括号内依次为「较前日 / 较前7天均值」</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const ops = readDays(db, addDays(yest, -8), yest)
      const cur = ops.get(yest)
      if (!cur) return [``, `🏷️ <b>【${s.id} 站点】</b> 尚未同步 ${yest} 的日运营报表`]
      const p = ops.get(prev)
      const a = (k: keyof OpRow) => avg(base7.map((d) => Number(ops.get(d)?.[k] ?? NaN)))
      const sub: string[] = [
        ``,
        `🏷️ <b>【${s.id} 站点】</b>（${escHtml(s.currency)}）${cur.adjusted ? ' <i>(已套人工调整)</i>' : ''}`,
        `• 充值：<b>${fmt(cur.deposit)}</b>（${deltaPct(cur.deposit, p?.deposit ?? NaN)} / ${deltaPct(cur.deposit, a('deposit'))}）`,
        `• 提现：<b>${fmt(cur.withdraw)}</b>（${deltaPct(cur.withdraw, p?.withdraw ?? NaN)} / ${deltaPct(cur.withdraw, a('withdraw'))}）`,
        `• 充提差：<b>${cur.diff >= 0 ? '+' : ''}${fmt(cur.diff)}</b> · 提充比 <b>${pct(cur.withdrawRatio, 1)}</b>（${deltaPp(cur.withdrawRatio, a('withdrawRatio'))}）`,
        `• 输赢 / 杀率：<b>${fmt(cur.profit)}</b> / <b>${pct(cur.killRate)}</b>（较7日均值 ${deltaPp(cur.killRate, a('killRate'))}）`,
        `• 有效投注：<b>${fmt(cur.bet)}</b>（${deltaPct(cur.bet, a('bet'))}）`,
        `• 注册 / 首充：<b>${fmt(cur.register)}</b> / <b>${fmt(cur.firstDeposit)}</b>（首充率 ${pct(cur.firstRate, 1)} · 较均值 ${deltaPct(cur.firstDeposit, a('firstDeposit'))}）`,
        `• 彩金：<b>${fmt(cur.gift)}</b>（占充值 ${pct(cur.giftRatio, 1)}）· 登录 ${fmt(cur.loginMembers)} / 投注 ${fmt(cur.betMembers)}`,
        `<i>${escHtml(liveNote(cur))}${cur.live ? ' · ⚠️ 后台日报还没出完整数据' : ''}</i>`,
      ]
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:yd:${ns}`),
      [
        { text: '🔄 刷新', callback_data: `rbm:q:yd:${scope}` },
        { text: '⚡ 看今日', callback_data: `rbm:q:rt:${scope}` },
        { text: '📈 近7天', callback_data: `rbm:q:t7:${scope}` },
        { text: '🤖 发AI日报', callback_data: `rbm:act:digest:${scope}` },
      ],
      [{ text: '« 返回经营概览', callback_data: `rbm:m:ov:${scope}` }],
    ],
  }
}

function buildTrend7(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope): RbMenuPayload {
  const today = utc7NowDate()
  const from = addDays(today, -6)
  const days = Array.from({ length: 7 }, (_, i) => addDays(from, i))
  const lines: string[] = [
    `📈 <b>近 7 天经营趋势</b>（${from.slice(5)} ~ ${today.slice(5)}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 带 * 的日期后台日报还没出，用订单明细实时汇总（杀率要有游戏统计才有）</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const ops = readDays(db, from, today)
      const tableLines: string[] = ['日期   充值     提现     充提差   杀率    首充']
      let sumDep = 0
      let sumWd = 0
      let sumFirst = 0
      let cnt = 0
      for (const d of days) {
        const r = ops.get(d)
        if (!r) {
          tableLines.push(`${d.slice(5)}  -`)
          continue
        }
        cnt++
        sumDep += r.deposit
        sumWd += r.withdraw
        sumFirst += r.firstDeposit
        const col = (v: string, w: number) => v.padEnd(w, ' ')
        tableLines.push(
          `${d.slice(5)}${r.live ? '*' : ' '} ${col(fmtCompact(r.deposit), 8)} ${col(fmtCompact(r.withdraw), 8)} ${col(fmtCompact(r.diff), 8)} ${col(pct(r.killRate, 1), 7)} ${fmt(r.firstDeposit)}`
        )
      }
      const sub = [
        ``,
        `🏷️ <b>【${s.id} 站点】</b>（${escHtml(s.currency)}）`,
        `<pre>${escHtml(tableLines.join('\n'))}</pre>`,
      ]
      if (cnt > 0) {
        sub.push(
          `7日合计：充值 <b>${fmt(sumDep)}</b> · 提现 <b>${fmt(sumWd)}</b> · 差 <b>${fmt(sumDep - sumWd)}</b> · 首充 <b>${fmt(sumFirst)}</b>`
        )
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:t7:${ns}`),
      [
        { text: '🔄 刷新', callback_data: `rbm:q:t7:${scope}` },
        { text: '⚖️ 201 vs 106 对比', callback_data: `rbm:q:cmp:all:today` },
      ],
      [{ text: '« 返回经营概览', callback_data: `rbm:m:ov:${scope}` }],
    ],
  }
}

function buildCompareSites(available: RbSiteDbInfo[], period: string): RbMenuPayload {
  const today = utc7NowDate()
  const p = period === 'yesterday' || period === 'month' ? period : 'today'
  const from = p === 'month' ? `${today.slice(0, 7)}-01` : p === 'yesterday' ? addDays(today, -1) : today
  const to = p === 'yesterday' ? addDays(today, -1) : today
  const title = p === 'month' ? `本月累计（${from} ~ ${to}）` : p === 'yesterday' ? `昨日（${to}）` : `今日实时（${to}）`

  const stats = available.map((s) => {
    const agg = openRoDb(s.dbPath, (db) => {
      const ops = readDays(db, from, to)
      let deposit = 0, withdraw = 0, profit = 0, bet = 0, gift = 0, register = 0, firstDeposit = 0, firstAmount = 0
      let liveNoGame = false
      let gameDays = 0
      let liveAsOf = ''
      for (const r of ops.values()) {
        deposit += r.deposit
        withdraw += r.withdraw
        // 实时汇总的日子没有游戏统计时，输赢 / 投注拿不到，不计入（下面注明）
        if (Number.isFinite(r.profit) && Number.isFinite(r.bet)) {
          profit += r.profit
          bet += r.bet
          gameDays++
        } else liveNoGame = true
        if (r.live && r.asOf) liveAsOf = r.asOf
        gift += r.gift
        register += r.register
        firstDeposit += r.firstDeposit
        firstAmount += r.firstAmount
      }
      // 一天输赢都没有（如今天没有游戏统计）：显示「-」，不显示 0
      if (!gameDays) profit = bet = NaN
      return { count: ops.size, deposit, withdraw, diff: deposit - withdraw, profit, bet, gift, register, firstDeposit, firstAmount, liveNoGame, liveAsOf }
    })
    return { site: s, agg }
  })

  const lines: string[] = [`⚖️ <b>201 vs 106 对比</b> · ${title}`, ``]
  const rows: string[] = []
  const hdr = ['指标      ', ...stats.map((x) => `${x.site.id}站点`.padStart(10, ' ')), ...(stats.length > 1 ? ['合计'.padStart(10, ' ')] : [])].join(' ')
  rows.push(hdr)
  const addRow = (name: string, vals: number[], isPct = false) => {
    const sum = vals.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)
    const cells = vals.map((v) => (isPct ? pct(v, 1) : fmtCompact(v)).padStart(10, ' '))
    if (stats.length > 1) {
      cells.push((isPct ? '-' : fmtCompact(sum)).padStart(10, ' '))
    }
    rows.push(`${name.padEnd(8, ' ')} ${cells.join(' ')}`)
  }
  addRow('充值金额', stats.map((x) => x.agg?.deposit ?? 0))
  addRow('提现金额', stats.map((x) => x.agg?.withdraw ?? 0))
  addRow('充提差  ', stats.map((x) => x.agg?.diff ?? 0))
  addRow('提充比  ', stats.map((x) => (x.agg && x.agg.deposit > 0 ? (x.agg.withdraw / x.agg.deposit) * 100 : NaN)), true)
  addRow('平台输赢', stats.map((x) => x.agg?.profit ?? NaN))
  addRow('有效投注', stats.map((x) => x.agg?.bet ?? NaN))
  addRow('杀率    ', stats.map((x) => (x.agg && x.agg.bet > 0 ? (x.agg.profit / x.agg.bet) * 100 : NaN)), true)
  addRow('彩金    ', stats.map((x) => x.agg?.gift ?? 0))
  addRow('注册人数', stats.map((x) => x.agg?.register ?? 0))
  addRow('首充人数', stats.map((x) => x.agg?.firstDeposit ?? 0))
  addRow('首充率  ', stats.map((x) => (x.agg && x.agg.register > 0 ? (x.agg.firstDeposit / x.agg.register) * 100 : NaN)), true)

  lines.push(`<pre>${escHtml(rows.join('\n'))}</pre>`)
  const notes: string[] = []
  for (const x of stats) {
    if (x.agg?.liveAsOf) notes.push(`${x.site.id} 今日为订单明细实时汇总（截至 ${x.agg.liveAsOf}）`)
    if (x.agg?.liveNoGame) notes.push(`${x.site.id} 今日暂无实时游戏统计，平台输赢 / 有效投注 / 杀率不含今日`)
  }
  if (notes.length) lines.push(`<i>${escHtml(notes.join('；'))}</i>`)

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      [
        { text: p === 'today' ? '✅ 今日' : '今日', callback_data: 'rbm:q:cmp:all:today' },
        { text: p === 'yesterday' ? '✅ 昨日' : '昨日', callback_data: 'rbm:q:cmp:all:yesterday' },
        { text: p === 'month' ? '✅ 本月累计' : '本月累计', callback_data: 'rbm:q:cmp:all:month' },
      ],
      [
        { text: '🔄 刷新', callback_data: `rbm:q:cmp:all:${p}` },
        { text: '« 返回经营概览', callback_data: 'rbm:m:ov:all' },
      ],
    ],
  }
}

function buildRiskAlert(
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  period: string
): RbMenuPayload {
  const today = utc7NowDate()
  const isYest = period === 'yesterday'
  const D = isYest ? addDays(today, -1) : today
  const baseFrom = addDays(D, -8)
  const prev = addDays(D, -1)
  const lines: string[] = [
    `⚠️ <b>风控与异动预警</b>（${D} ${isYest ? '昨日' : '今日实时'}）`,
    `<i>范围：${escHtml(scopeLabel(scope))}</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const alerts: string[] = []
      const op = readDays(db, D, D).get(D)
      if (op) {
        if (op.diff < 0) alerts.push(`🔴 充提差为负：<b>${fmt(op.diff)}</b>（充值 ${fmt(op.deposit)} / 提现 ${fmt(op.withdraw)}）`)
        else if (Number.isFinite(op.withdrawRatio) && op.withdrawRatio > 85) {
          alerts.push(`🟠 提现/充值偏高：<b>${pct(op.withdrawRatio, 1)}</b>`)
        }
        if (Number.isFinite(op.killRate) && op.killRate < 2 && op.bet > 0) {
          alerts.push(`🔴 杀率偏低：<b>${pct(op.killRate)}</b>（输赢 ${fmt(op.profit)} / 投注 ${fmt(op.bet)}）`)
        }
        if (Number.isFinite(op.giftRatio) && op.giftRatio > 20) {
          alerts.push(`🟠 彩金占比偏高：<b>${pct(op.giftRatio, 1)}</b>（彩金 ${fmt(op.gift)}）`)
        }
      }

      // 充值通道成功率暴跌检测（拉单 >= 10 且较前7天跌 > 10pp）
      const chRows = db
        .prepare(
          `SELECT channel_name AS ch,
                  SUM(CASE WHEN event_date = ? THEN 1 ELSE 0 END) AS n,
                  SUM(CASE WHEN event_date = ? AND is_success = 1 THEN 1 ELSE 0 END) AS ok,
                  SUM(CASE WHEN event_date < ? THEN 1 ELSE 0 END) AS bn,
                  SUM(CASE WHEN event_date < ? AND is_success = 1 THEN 1 ELSE 0 END) AS bok
           FROM recharges WHERE event_date BETWEEN ? AND ?
           GROUP BY channel_name`
        )
        .all(D, D, prev, prev, baseFrom, D) as any[]
      for (const r of chRows) {
        const n = Number(r.n || 0)
        const bn = Number(r.bn || 0)
        if (n < 10 || bn < 20) continue
        const rate = (Number(r.ok || 0) / n) * 100
        const brate = (Number(r.bok || 0) / bn) * 100
        if (brate - rate >= 10) {
          alerts.push(`🟠 通道 <code>${escHtml(r.ch || '(空)')}</code> 成功率骤降：<b>${pct(rate, 1)}</b>（前7天 ${pct(brate, 1)}，${n}单）`)
        }
      }

      // 单会员大额提现占比 > 15%：分母和分子都用提现明细，口径一致
      const totalWd = Number((db.prepare(`SELECT SUM(actual_money) AS a FROM withdraws WHERE event_date = ? AND is_success = 1`).get(D) as any)?.a || 0)
      if (totalWd > 0) {
        const bigWd = db
          .prepare(
            `SELECT w.user_account AS acc, SUM(w.actual_money) AS amt, MAX(u.register_date) AS reg
             FROM withdraws w LEFT JOIN users u ON u.user_id = w.user_id
             WHERE w.event_date = ? AND w.is_success = 1 AND COALESCE(u.is_test, 0) = 0
             GROUP BY w.user_account ORDER BY amt DESC LIMIT 3`
          )
          .all(D) as any[]
        for (const r of bigWd) {
          const share = (Number(r.amt) / totalWd) * 100
          if (share >= 15) {
            alerts.push(`🟠 大额出款：<code>${escHtml(r.acc)}</code> 提现 <b>${fmt(Number(r.amt))}</b>（占全站 ${pct(share, 1)}，注册 ${escHtml(r.reg || '-')}）`)
          }
        }
      }

      // 近3天注册的新号当天成功提现 Top 3
      const newCutoff = addDays(D, -2)
      const newWd = db
        .prepare(
          `SELECT w.user_account AS acc, SUM(w.actual_money) AS amt, MAX(u.total_recharge) AS rech, MAX(u.register_date) AS reg
           FROM withdraws w INNER JOIN users u ON u.user_id = w.user_id
           WHERE w.event_date = ? AND w.is_success = 1 AND COALESCE(u.is_test, 0) = 0
             AND u.register_date >= ?
           GROUP BY w.user_account ORDER BY amt DESC LIMIT 3`
        )
        .all(D, newCutoff) as any[]
      if (newWd.length) {
        alerts.push(
          `🟡 新号出款（${newCutoff.slice(5)}起注册）：` +
            newWd.map((r) => `<code>${escHtml(r.acc)}</code> 提${fmtCompact(Number(r.amt))}/充${fmtCompact(Number(r.rech || 0))}`).join('；')
        )
      }

      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (alerts.length) {
        sub.push(...alerts.map((a) => `• ${a}`))
      } else {
        sub.push(`• ✅ 暂无触发风控预警的指标`)
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:risk:${ns}:${isYest ? 'yesterday' : 'today'}`),
      [
        { text: !isYest ? '✅ 今日' : '今日', callback_data: `rbm:q:risk:${scope}:today` },
        { text: isYest ? '✅ 昨日' : '昨日', callback_data: `rbm:q:risk:${scope}:yesterday` },
        { text: '🔄 刷新', callback_data: `rbm:q:risk:${scope}:${isYest ? 'yesterday' : 'today'}` },
        { text: '🤖 AI诊断', callback_data: `rbm:act:ai:risk:${scope}` },
      ],
      [{ text: '« 返回经营概览', callback_data: `rbm:m:ov:${scope}` }],
    ],
  }
}

function buildChannelPay(
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  period: string
): RbMenuPayload {
  const today = utc7NowDate()
  const isYest = period === 'yesterday'
  const D = isYest ? addDays(today, -1) : today
  const prev = addDays(D, -1)
  const baseFrom = addDays(D, -8)
  const lines: string[] = [
    `📡 <b>充值通道成功率</b>（${D} ${isYest ? '昨日' : '今日实时'}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 对比前 7 天均值，掉超 10pp 标 ⚠️</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rows = db
        .prepare(
          `SELECT channel_name AS ch,
                  SUM(CASE WHEN event_date = ? THEN 1 ELSE 0 END) AS n,
                  SUM(CASE WHEN event_date = ? AND is_success = 1 THEN 1 ELSE 0 END) AS ok,
                  SUM(CASE WHEN event_date = ? AND is_success = 1 THEN actual_money ELSE 0 END) AS amt,
                  SUM(CASE WHEN event_date < ? THEN 1 ELSE 0 END) AS bn,
                  SUM(CASE WHEN event_date < ? AND is_success = 1 THEN 1 ELSE 0 END) AS bok
           FROM recharges WHERE event_date BETWEEN ? AND ?
           GROUP BY channel_name
           HAVING SUM(CASE WHEN event_date = ? THEN 1 ELSE 0 END) > 0
           ORDER BY amt DESC LIMIT 12`
        )
        .all(D, D, D, prev, prev, baseFrom, D, D) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.length) {
        sub.push(`暂无 ${D} 充值订单记录`)
        return sub
      }
      for (const r of rows) {
        const n = Number(r.n || 0)
        const ok = Number(r.ok || 0)
        const rate = n > 0 ? (ok / n) * 100 : NaN
        const brate = Number(r.bn || 0) > 0 ? (Number(r.bok || 0) / Number(r.bn || 0)) * 100 : NaN
        const warn = Number.isFinite(rate) && Number.isFinite(brate) && n >= 10 && brate - rate >= 10 ? ' ⚠️' : ''
        sub.push(
          `• <code>${escHtml(r.ch || '(空)')}</code>：<b>${pct(rate, 1)}</b>${warn}（${ok}/${n}单 · 7日 ${pct(brate, 1)}）· 额 <b>${fmt(Number(r.amt || 0))}</b>`
        )
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:chpay:${ns}:${isYest ? 'yesterday' : 'today'}`),
      [
        { text: !isYest ? '✅ 今日' : '今日', callback_data: `rbm:q:chpay:${scope}:today` },
        { text: isYest ? '✅ 昨日' : '昨日', callback_data: `rbm:q:chpay:${scope}:yesterday` },
        { text: '🔄 刷新', callback_data: `rbm:q:chpay:${scope}:${isYest ? 'yesterday' : 'today'}` },
      ],
      [{ text: '« 返回充提与通道', callback_data: `rbm:m:pay:${scope}` }],
    ],
  }
}

function buildPendingWithdraws(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope): RbMenuPayload {
  const today = utc7NowDate()
  const from = addDays(today, -3)
  const lines: string[] = [
    `⏳ <b>当前待审 / 处理中提现</b>（近3天 ${from.slice(5)} ~ ${today.slice(5)}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 统计时间 ${utc7NowText()}</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const where = `event_date >= ? AND is_success = 0
        AND order_status_text NOT LIKE '%拒绝%'
        AND order_status_text NOT LIKE '%取消%'
        AND order_status_text NOT LIKE '%失败%'
        AND order_status_text NOT LIKE '%超时%'
        AND order_status_text NOT LIKE '%退回%'`
      const byStatus = db
        .prepare(`SELECT order_status_text AS st, COUNT(*) AS n, SUM(order_money) AS amt FROM withdraws WHERE ${where} GROUP BY 1 ORDER BY n DESC`)
        .all(from) as any[]
      const rows = db
        .prepare(
          `SELECT user_account AS acc, order_money AS amt, order_status_text AS st, create_time AS ct
           FROM withdraws WHERE ${where} ORDER BY create_ts DESC LIMIT 10`
        )
        .all(from) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!byStatus.length) {
        sub.push(`✅ 当前没有待审或处理中的提现单`)
        return sub
      }
      const totalN = byStatus.reduce((a, r) => a + Number(r.n || 0), 0)
      const totalAmt = byStatus.reduce((a, r) => a + Number(r.amt || 0), 0)
      sub.push(`合计：<b>${fmt(totalN)}</b> 笔 / <b>${fmt(totalAmt)}</b>（${byStatus.map((r) => `${escHtml(r.st || '未知')} ${r.n}`).join('；')}）`)
      for (const r of rows) {
        sub.push(`• <code>${escHtml(r.acc)}</code> · <b>${fmt(Number(r.amt || 0))}</b> · ${escHtml(r.st || '-')} · ${escHtml(String(r.ct || '').slice(5, 16))}`)
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:wdpend:${ns}`),
      [
        { text: '🔄 刷新', callback_data: `rbm:q:wdpend:${scope}` },
        { text: '💸 今日大额提现', callback_data: `rbm:q:wdbig:${scope}:today` },
      ],
      [{ text: '« 返回充提与通道', callback_data: `rbm:m:pay:${scope}` }],
    ],
  }
}

function buildBigOrders(
  kind: 'wdbig' | 'rcbig',
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  period: string
): RbMenuPayload {
  const today = utc7NowDate()
  const p = period === 'yesterday' || period === '7d' ? period : 'today'
  const from = p === '7d' ? addDays(today, -6) : p === 'yesterday' ? addDays(today, -1) : today
  const to = p === 'yesterday' ? addDays(today, -1) : today
  const pText = p === '7d' ? '近7天' : p === 'yesterday' ? `昨日 ${to}` : `今日 ${to}`
  const isWd = kind === 'wdbig'
  const table = isWd ? 'withdraws' : 'recharges'
  const limit = sites.length > 1 ? 6 : 10

  const lines: string[] = [
    `${isWd ? '💸' : '💰'} <b>大额${isWd ? '提现' : '充值'} Top${limit}</b>（${pText}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 已排除测试账号</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rows = db
        .prepare(
          `SELECT o.user_account AS acc, COUNT(*) AS n, SUM(o.actual_money) AS amt,
                  MAX(u.total_recharge) AS rech, MAX(u.total_withdraw) AS wd, MAX(u.register_date) AS reg
           FROM ${table} o LEFT JOIN users u ON u.user_id = o.user_id
           WHERE o.event_date BETWEEN ? AND ? AND o.is_success = 1 AND COALESCE(u.is_test, 0) = 0
           GROUP BY o.user_account ORDER BY amt DESC LIMIT ?`
        )
        .all(from, to, limit) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.length) {
        sub.push(`暂无成功${isWd ? '提现' : '充值'}记录`)
        return sub
      }
      rows.forEach((r, idx) => {
        sub.push(
          `${idx + 1}. <code>${escHtml(r.acc)}</code> · <b>${fmt(Number(r.amt || 0))}</b>（${r.n}笔）· 累充 ${fmtCompact(Number(r.rech || 0))}/累提 ${fmtCompact(Number(r.wd || 0))} · 注 ${escHtml(String(r.reg || '-').slice(5))}`
        )
      })
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:${kind}:${ns}:${p}`),
      [
        { text: p === 'today' ? '✅ 今日' : '今日', callback_data: `rbm:q:${kind}:${scope}:today` },
        { text: p === 'yesterday' ? '✅ 昨日' : '昨日', callback_data: `rbm:q:${kind}:${scope}:yesterday` },
        { text: p === '7d' ? '✅ 近7天' : '近7天', callback_data: `rbm:q:${kind}:${scope}:7d` },
        { text: '🔄 刷新', callback_data: `rbm:q:${kind}:${scope}:${p}` },
      ],
      [{ text: '« 返回充提与通道', callback_data: `rbm:m:pay:${scope}` }],
    ],
  }
}

function buildWinners(
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  period: string
): RbMenuPayload {
  const today = utc7NowDate()
  const is7d = period === '7d'
  const to = addDays(today, -1)
  const from = is7d ? addDays(today, -7) : to
  const limit = sites.length > 1 ? 6 : 10
  const lines: string[] = [
    `🏆 <b>会员赢钱榜（杀率排查）</b>（${is7d ? `近7天 ${from.slice(5)}~${to.slice(5)}` : `昨日 ${to}`}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 会员视角：正数 = 会员赢钱 / 平台亏损 · 充 / 提 = 当期成功充提，括号里是没成功的申请和之后已提走的</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rows = db
        .prepare(
          `SELECT b.user_id AS uid, b.account AS acc, MAX(b.vip_level) AS vip,
                  SUM(b.win_lose) AS wl, SUM(b.valid_bet) AS bet,
                  SUM(b.recharge) AS rech, SUM(b.withdraw) AS wd
           FROM user_daily_bets b LEFT JOIN users u ON u.user_id = b.user_id
           WHERE b.date BETWEEN ? AND ? AND COALESCE(u.is_test, 0) = 0
           GROUP BY b.user_id, b.account
           HAVING SUM(b.win_lose) > 0
           ORDER BY wl DESC LIMIT ?`
        )
        .all(from, to, limit) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.length) {
        const last = db.prepare(`SELECT MAX(date) AS d FROM user_daily_bet_days`).get() as any
        sub.push(`暂无该时段会员投注明细（库内最新投注日期：${escHtml(last?.d || '尚未同步')}）`)
        return sub
      }
      // 赢钱后的提现：当天申请没成功的（超时 / 失败 / 拒绝）、之后（到现在）已成功提走的，「提0」不代表没提
      const wdStmt = db.prepare(
        `SELECT SUM(CASE WHEN event_date BETWEEN ? AND ? AND is_success = 0 THEN 1 ELSE 0 END) AS fail_n,
                -- 没成功的常是同一笔钱反复申请，加起来会夸大，只看最大一笔
                MAX(CASE WHEN event_date BETWEEN ? AND ? AND is_success = 0 THEN order_money END) AS fail_max,
                SUM(CASE WHEN event_date > ? AND is_success = 1 THEN actual_money ELSE 0 END) AS later_amt,
                MAX(CASE WHEN event_date > ? AND is_success = 1 THEN complete_time END) AS later_at,
                SUM(CASE WHEN event_date > ? AND is_success = 0
                          AND order_status_text NOT LIKE '%拒绝%' AND order_status_text NOT LIKE '%取消%'
                          AND order_status_text NOT LIKE '%失败%' AND order_status_text NOT LIKE '%超时%'
                          AND order_status_text NOT LIKE '%退回%' THEN order_money ELSE 0 END) AS pend_amt
         FROM withdraws WHERE user_id = ? AND event_date >= ?`
      )
      const reg = db.prepare(`SELECT register_date AS d FROM users WHERE user_id = ?`)
      rows.forEach((r, idx) => {
        const w = wdStmt.get(from, to, from, to, to, to, to, r.uid, from) as any
        const extra: string[] = []
        if (Number(w?.fail_n || 0) > 0) extra.push(`申请${w.fail_n}笔未成功（最大 ${fmtCompact(Number(w.fail_max || 0))}）`)
        if (Number(w?.later_amt || 0) > 0) {
          extra.push(`之后已提 <b>${fmtCompact(Number(w.later_amt))}</b>${w.later_at ? `(${escHtml(String(w.later_at).slice(5, 16))})` : ''}`)
        }
        if (Number(w?.pend_amt || 0) > 0) extra.push(`待审 ${fmtCompact(Number(w.pend_amt))}`)
        const bet = Number(r.bet)
        const multiple = bet > 0 ? Number(r.wl) / bet : 0
        const regDate = String((reg.get(r.uid) as any)?.d || '')
        const flags: string[] = []
        // 赢的钱是投注的 3 倍以上（单把爆奖 / 异常），或注册不到 7 天的新号
        if (multiple >= 3) flags.push(`赢/投 ${multiple.toFixed(1)}倍`)
        if (regDate && regDate >= addDays(to, -6)) flags.push(`新号 ${regDate.slice(5)}注册`)
        sub.push(
          `${idx + 1}. <code>${escHtml(r.acc)}</code>(V${r.vip}) · 赢 <b>+${fmt(Number(r.wl))}</b> · 投注 ${fmtCompact(bet)} · 充${fmtCompact(Number(r.rech))}/提${fmtCompact(Number(r.wd))}` +
            (extra.length ? `（${extra.join('，')}）` : '') +
            (flags.length ? ` ⚠️ ${escHtml(flags.join('、'))}` : '')
        )
      })
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:win:${ns}:${is7d ? '7d' : 'yesterday'}`),
      [
        { text: !is7d ? '✅ 昨日' : '昨日', callback_data: `rbm:q:win:${scope}:yesterday` },
        { text: is7d ? '✅ 近7天' : '近7天', callback_data: `rbm:q:win:${scope}:7d` },
        { text: '🔄 刷新', callback_data: `rbm:q:win:${scope}:${is7d ? '7d' : 'yesterday'}` },
      ],
      [{ text: '« 返回会员与排行', callback_data: `rbm:m:usr:${scope}` }],
    ],
  }
}

function buildNetContribution(
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  period: string
): RbMenuPayload {
  const today = utc7NowDate()
  const is30d = period === '30d'
  const from = addDays(today, is30d ? -29 : -6)
  const limit = sites.length > 1 ? 6 : 10
  const lines: string[] = [
    `💎 <b>会员净贡献榜（充值 - 提现）</b>（${is30d ? '近30天' : '近7天'}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · ${from.slice(5)} ~ ${today.slice(5)}</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rows = db
        .prepare(
          `WITH r AS (
             SELECT user_id, MAX(user_account) AS acc, SUM(actual_money) AS rc
             FROM recharges WHERE event_date BETWEEN ? AND ? AND is_success = 1
             GROUP BY user_id
           ), w AS (
             SELECT user_id, SUM(actual_money) AS wd
             FROM withdraws WHERE event_date BETWEEN ? AND ? AND is_success = 1
             GROUP BY user_id
           )
           SELECT r.acc AS acc, COALESCE(u.vip_level, 0) AS vip,
                  r.rc AS rc, COALESCE(w.wd, 0) AS wd, (r.rc - COALESCE(w.wd, 0)) AS net
           FROM r
           LEFT JOIN w ON w.user_id = r.user_id
           LEFT JOIN users u ON u.user_id = r.user_id
           WHERE COALESCE(u.is_test, 0) = 0
           ORDER BY net DESC LIMIT ?`
        )
        .all(from, today, from, today, limit) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.length) {
        sub.push(`暂无该时段充值数据`)
        return sub
      }
      rows.forEach((r, idx) => {
        sub.push(
          `${idx + 1}. <code>${escHtml(r.acc)}</code>(V${r.vip}) · 净 <b>+${fmt(Number(r.net))}</b>（充 ${fmtCompact(Number(r.rc))} / 提 ${fmtCompact(Number(r.wd))}）`
        )
      })
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:net:${ns}:${is30d ? '30d' : '7d'}`),
      [
        { text: !is30d ? '✅ 近7天' : '近7天', callback_data: `rbm:q:net:${scope}:7d` },
        { text: is30d ? '✅ 近30天' : '近30天', callback_data: `rbm:q:net:${scope}:30d` },
        { text: '🔄 刷新', callback_data: `rbm:q:net:${scope}:${is30d ? '30d' : '7d'}` },
      ],
      [{ text: '« 返回会员与排行', callback_data: `rbm:m:usr:${scope}` }],
    ],
  }
}

function buildNewRegWithdraw(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope): RbMenuPayload {
  const today = utc7NowDate()
  const from = addDays(today, -2)
  const limit = sites.length > 1 ? 6 : 10
  const lines: string[] = [
    `🆕 <b>新注册大额提现排查</b>（${from.slice(5)} ~ ${today.slice(5)} 注册）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 近3天注册且已有成功提现的非测试会员</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rows = db
        .prepare(
          `SELECT u.account AS acc, u.register_date AS reg,
                  CASE WHEN u.register_channel <> '' THEN u.register_channel ELSE u.channel_source END AS ch,
                  u.total_recharge AS rech, SUM(w.actual_money) AS wd, COUNT(*) AS wn
           FROM withdraws w INNER JOIN users u ON u.user_id = w.user_id
           WHERE w.event_date >= ? AND w.is_success = 1
             AND u.register_date >= ? AND COALESCE(u.is_test, 0) = 0
           GROUP BY u.user_id, u.account
           ORDER BY wd DESC LIMIT ?`
        )
        .all(from, from, limit) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.length) {
        sub.push(`✅ 近 3 天新注册会员暂无成功提现`)
        return sub
      }
      rows.forEach((r, idx) => {
        const diff = Number(r.rech || 0) - Number(r.wd || 0)
        sub.push(
          `${idx + 1}. <code>${escHtml(r.acc)}</code> · 提 <b>${fmt(Number(r.wd))}</b>(${r.wn}笔) / 充 ${fmt(Number(r.rech || 0))}${diff < 0 ? ' ⚠️' : ''} · ${escHtml(r.ch || '-')} · 注${escHtml(String(r.reg || '').slice(5))}`
        )
      })
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:newwd:${ns}`),
      [
        { text: '🔄 刷新', callback_data: `rbm:q:newwd:${scope}` },
        { text: '⚠️ 风控预警', callback_data: `rbm:q:risk:${scope}:today` },
      ],
      [{ text: '« 返回会员与排行', callback_data: `rbm:m:usr:${scope}` }],
    ],
  }
}

function buildRecallCandidates(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope): RbMenuPayload {
  const cutoffTs = Date.now() - 7 * DAY_MS
  const cutoffDate = addDays(utc7NowDate(), -7)
  const limit = sites.length > 1 ? 6 : 10
  const lines: string[] = [
    `🎣 <b>待召回高价值老客</b>（≥7天未充值）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 历史充值 ≥ 2 笔且近 7 天无成功充值，按历史净贡献排序</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rows = db
        .prepare(
          `SELECT u.account AS acc, u.vip_level AS vip,
                  u.total_recharge AS rc, u.total_withdraw AS wd,
                  (u.total_recharge - u.total_withdraw) AS net,
                  u.recharge_count AS rcnt, u.last_login_time AS login
           FROM users u
           WHERE COALESCE(u.is_test, 0) = 0
             AND u.recharge_count >= 2
             AND u.total_recharge > u.total_withdraw
             AND (u.last_active_ts = 0 OR u.last_active_ts < ?)
             AND NOT EXISTS (
               SELECT 1 FROM recharges r
               WHERE r.user_id = u.user_id AND r.is_success = 1 AND r.event_date > ?
             )
           ORDER BY net DESC LIMIT ?`
        )
        .all(cutoffTs, cutoffDate, limit) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.length) {
        sub.push(`暂无符合条件的待召回老客`)
        return sub
      }
      rows.forEach((r, idx) => {
        sub.push(
          `${idx + 1}. <code>${escHtml(r.acc)}</code>(V${r.vip}) · 净 <b>${fmtCompact(Number(r.net))}</b> · 累充 ${fmtCompact(Number(r.rc))}(${r.rcnt}笔) · 登录 ${escHtml(String(r.login || '-').slice(5, 16))}`
        )
      })
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:recall:${ns}`),
      [{ text: '🔄 刷新', callback_data: `rbm:q:recall:${scope}` }],
      [{ text: '« 返回会员与排行', callback_data: `rbm:m:usr:${scope}` }],
    ],
  }
}

function buildChannelRegister(
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  period: string
): RbMenuPayload {
  const today = utc7NowDate()
  const p = period === 'yesterday' || period === '7d' ? period : 'today'
  const from = p === '7d' ? addDays(today, -6) : p === 'yesterday' ? addDays(today, -1) : today
  const to = p === 'yesterday' ? addDays(today, -1) : today
  const fromTs = dayStartTs(from)
  const toTs = dayStartTs(addDays(to, 1))
  const limit = sites.length > 1 ? 6 : 10
  const pText = p === '7d' ? `近7天 ${from.slice(5)}~${to.slice(5)}` : p === 'yesterday' ? `昨日 ${to}` : `今日 ${to}`

  const lines: string[] = [
    `🔀 <b>注册渠道首充排行</b>（${pText}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 展示当期注册数、当期首充人数与首充额</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rows = db
        .prepare(
          `SELECT CASE WHEN register_channel <> '' THEN register_channel ELSE channel_source END AS ch,
                  SUM(CASE WHEN register_date BETWEEN ? AND ? THEN 1 ELSE 0 END) AS reg_n,
                  SUM(CASE WHEN first_recharge_ts >= ? AND first_recharge_ts < ? THEN 1 ELSE 0 END) AS first_n,
                  SUM(CASE WHEN first_recharge_ts >= ? AND first_recharge_ts < ? THEN first_recharge_amount ELSE 0 END) AS first_amt
           FROM users
           WHERE COALESCE(is_test, 0) = 0
             AND (register_date BETWEEN ? AND ? OR (first_recharge_ts >= ? AND first_recharge_ts < ?))
           GROUP BY 1
           ORDER BY first_n DESC, reg_n DESC LIMIT ?`
        )
        .all(from, to, fromTs, toTs, fromTs, toTs, from, to, fromTs, toTs, limit) as any[]
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.length) {
        sub.push(`暂无该时段渠道数据`)
        return sub
      }
      rows.forEach((r, idx) => {
        const regN = Number(r.reg_n || 0)
        const firstN = Number(r.first_n || 0)
        const rate = regN > 0 ? (firstN / regN) * 100 : NaN
        sub.push(
          `${idx + 1}. <code>${escHtml(r.ch || '(自然/空)')}</code>：注册 <b>${fmt(regN)}</b> · 首充 <b>${fmt(firstN)}</b>（${pct(rate, 1)}）· 额 ${fmtCompact(Number(r.first_amt || 0))}`
        )
      })
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:chreg:${ns}:${p}`),
      [
        { text: p === 'today' ? '✅ 今日' : '今日', callback_data: `rbm:q:chreg:${scope}:today` },
        { text: p === 'yesterday' ? '✅ 昨日' : '昨日', callback_data: `rbm:q:chreg:${scope}:yesterday` },
        { text: p === '7d' ? '✅ 近7天' : '近7天', callback_data: `rbm:q:chreg:${scope}:7d` },
        { text: '🔄 刷新', callback_data: `rbm:q:chreg:${scope}:${p}` },
      ],
      [{ text: '« 返回渠道与彩金', callback_data: `rbm:m:ch:${scope}` }],
    ],
  }
}

/**
 * 🎁 优惠彩金结构：和 Tab6「优惠彩金结构 · 类型拆解」用同一个统计（RankingAnalytics.getRewardAnalysis），分类、口径、数字完全一致：
 * - 按报表二的列分类（活动领取拆出打码 / 救援金 / 红包…，VIP 按来源拆，每日任务拆出累计充值等），另加笔笔充值笔笔送和养客
 * - 赠送 = 按发布日期，所选日期内发的（含未领取）；领取 = 按领取时间，所选日期内领的（前几天发、这几天领的也算）
 * - 已排除测试账号
 */
function buildRewardsBreakdown(
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  period: string
): RbMenuPayload {
  const today = utc7NowDate()
  const p = period === 'yesterday' || period === '7d' ? period : 'today'
  const from = p === '7d' ? addDays(today, -6) : p === 'yesterday' ? addDays(today, -1) : today
  const to = p === 'yesterday' ? addDays(today, -1) : today
  const pText = p === '7d' ? `近7天 ${from.slice(5)}~${to.slice(5)}` : p === 'yesterday' ? `昨日 ${to}` : `今日 ${to}`
  // 两个站点一起看时消息会很长，金额用 K / M 缩写
  const money = (v: number) => (sites.length > 1 ? fmtCompact(v) : fmt(v))
  const ratio = (v: number | null) => (v === null || !Number.isFinite(v) ? '-' : pct(v * 100, 2))

  const lines: string[] = [
    `🎁 <b>优惠彩金结构</b>（${pText}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 和 Tab6「优惠彩金结构」同口径 · 已排除测试账号</i>`,
    `<i>赠送 = 按发布日期（含未领取）；领取 = 按领取时间（前几天发、这几天领的也算）；领取率 = 已领条数 ÷ 发放条数；占比 = 占总赠送</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const dailyOp = new DailyOpReportRepository(db)
      const report = new ReportAnalytics(db, dailyOp, new FirstDepositPatronSnapshotRepository(db))
      const ranking = new RankingAnalytics(db)
      let patronClaimed: { amount: number; users: number } | undefined
      try {
        patronClaimed = report.getPatronClaimedTotal(from, to)
      } catch {
        patronClaimed = undefined
      }
      const rechargeGift = report.getRechargeGiftTotal(from, to)
      const rows = ranking.getRewardAnalysis(from, to, patronClaimed, rechargeGift)
      const totalRecharge = ranking.getRechargeTotal(from, to)
      const totalBonus = rows.reduce((acc, r) => acc + Number(r.totalAmount || 0), 0)
      const totalClaimed = rows.reduce((acc, r) => acc + Number(r.claimedAmount || 0), 0)

      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>（${escHtml(s.currency)}）`]
      const shown = rows.filter((r) => Number(r.totalAmount) > 0 || Number(r.claimedAmount) > 0)
      if (!shown.length) {
        sub.push(`暂无优惠彩金数据`)
        return sub
      }
      sub.push(
        `总赠送 <b>${money(totalBonus)}</b> · 总领取 <b>${money(totalClaimed)}</b> · 总充值 ${money(totalRecharge)}`,
        `赠送占总充值 <b>${ratio(totalRecharge > 0 ? totalBonus / totalRecharge : null)}</b> · 领取占总充值 <b>${ratio(totalRecharge > 0 ? totalClaimed / totalRecharge : null)}</b>`
      )
      // 表格（等宽代码块，手机上超宽可左右滑动）：类型名去掉报表二的列号、太长的截断；金额用 K / M 缩写让表格窄一些
      const shortLabel = (r: (typeof shown)[number]) => {
        if (r.isPatron) return '养客'
        if (r.isRechargeGift) return '笔笔充值笔笔送'
        // 「VIP领取 · VIP每周」→「VIP每周」，「打码 · 每日投注」→「打码·每日投注」，「活动领取（有奖反馈）」→「活动·有奖反馈」
        const name = String(r.label)
          .replace(/\s*\([^()]*\)\s*$/, '')
          .replace(/^VIP领取\s*·\s*/, '')
          .replace(/^打码\s*·\s*/, '打码·')
          .replace(/^活动领取（(.*)）$/, '活动·$1')
          .replace(/^任务中心-新人$/, '新人福利')
          .replace(/^任务中心-/, '')
          .trim()
        return truncateWidth(name, 16)
      }
      const body = shown.map((r, idx) => {
        const noRecord = r.isPatron || r.isRechargeGift || !(Number(r.totalCount) > 0)
        return [
          `${idx + 1}.${shortLabel(r)}`,
          fmtCompact(Number(r.totalAmount)),
          fmtCompact(Number(r.claimedAmount)),
          fmt(Number(r.claimedUsers)),
          noRecord ? '-' : `${(Number(r.claimRate) * 100).toFixed(0)}%`,
          `${(Number(r.share) * 100).toFixed(1)}%`,
        ]
      })
      sub.push(
        preTable(['类型', '赠送', '领取', '领取人', '领取率', '占比'], body, {
          rightAlign: [false, true, true, true, true, true],
          footer: ['合计', fmtCompact(totalBonus), fmtCompact(totalClaimed), '', '', '100%'] // 领取人数各类会重复，不加总,
        })
      )      // 笔笔充值笔笔送取自后台日报：今天的日报还没跑完时只是快照，注明截至时间
      if (to === today && shown.some((r) => r.isRechargeGift)) {
        const op = readOpRows(db, today, today).get(today)
        if (op && !isCompleteOp(op)) sub.push(`<i>笔笔充值笔笔送取自后台日报，今天的数只到 ${escHtml(op.updateTime.slice(11, 16) || '-')}</i>`)
      }
      // 后台日报的彩金合计作对照（所选日期的日报都已出完才显示）
      const opDays = [...readOpRows(db, from, to).values()].filter(isCompleteOp)
      const dayCount = Math.round((dayStartTs(addDays(to, 1)) - dayStartTs(from)) / 86400_000)
      if (opDays.length === dayCount) {
        sub.push(`<i>对照：后台日报彩金合计 ${money(opDays.reduce((acc, r) => acc + r.gift, 0))}</i>`)
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:rew:${ns}:${p}`),
      [
        { text: p === 'today' ? '✅ 今日' : '今日', callback_data: `rbm:q:rew:${scope}:today` },
        { text: p === 'yesterday' ? '✅ 昨日' : '昨日', callback_data: `rbm:q:rew:${scope}:yesterday` },
        { text: p === '7d' ? '✅ 近7天' : '近7天', callback_data: `rbm:q:rew:${scope}:7d` },
        { text: '🔄 刷新', callback_data: `rbm:q:rew:${scope}:${p}` },
      ],
      [{ text: '« 返回渠道与彩金', callback_data: `rbm:m:ch:${scope}` }],
    ],
  }
}
/** 留存的四种基准（和 Tab6「📅 留存统计」的四个分类一致） */
const RETENTION_KINDS: { id: RetentionKind; btn: string; title: string; baseLabel: string; desc: string }[] = [
  { id: 'base', btn: '🔵 基准', title: '基准留存', baseLabel: '充值ID', desc: '基准 = 当天有充值的会员；D+N = 第 N 天有没有再充值' },
  { id: 'newId', btn: '🟢 新增ID', title: '新增ID留存', baseLabel: '新增ID', desc: '基准 = 当天有充值、前一天没充值的会员（不等于首充）' },
  { id: 'lostBack', btn: '🟠 流失回流', title: '隔天流失回流', baseLabel: '隔天流失', desc: '基准 = 当天有充值、次日没充值的会员；D+2 起看哪天回来充值（D+1 固定为 0）' },
  { id: 'firstDeposit', btn: '🟣 首充', title: '首充留存', baseLabel: '首充ID', desc: '基准 = 当天首充的会员；D+N = 第 N 天有没有再充值' },
]
/** 表格里放的几列（手机屏幕窄，放关键的几天；下面另列 D+1 ~ D+15 的平均） */
const RET_COLS = [1, 2, 3, 7, 14]
// 看最近 16 天（到昨天）：最早一天刚好满 15 天，D+15 也有数
const RET_RANGE_DAYS = 16

/**
 * 📅 留存统计 · D+1 ~ D+15 再充值：和 Tab6「运营数据分析 · 留存统计」用同一个统计（RechargeTierAnalytics），口径一致：
 * 充值按到账日期、只算成功充值、测试号不算；还没到的 D+N 显示空。arg = 种类，后缀 _n 表示看人数（默认看占比）
 */
function buildRetention(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope, arg: string): RbMenuPayload {
  const showCount = arg.endsWith('_n')
  const kindId = (showCount ? arg.slice(0, -2) : arg) as RetentionKind
  // 默认首充留存（群里最常看新会员的留存质量）
  const kind = RETENTION_KINDS.find((k) => k.id === kindId) ?? RETENTION_KINDS[3]
  const today = utc7NowDate()
  const to = addDays(today, -1)
  const from = addDays(to, -(RET_RANGE_DAYS - 1))
  const cell = (n: number | null | undefined, base: number) => {
    if (n === null || n === undefined) return ''
    if (showCount) return String(n)
    return base > 0 ? `${((n / base) * 100).toFixed(1)}%` : '-'
  }

  const lines: string[] = [
    `📅 <b>留存统计 · ${kind.title}</b>（${from.slice(5)} ~ ${to.slice(5)}，D+1 ~ D+15 再充值）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 和 Tab6「留存统计」同口径：成功充值、按到账日期、不含测试号</i>`,
    `<i>${escHtml(kind.desc)}；${showCount ? '数字 = 再充值人数' : '占比 = 再充值人数 ÷ 基准人数'}；空白 = 那天还没到</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const report = new RechargeTierAnalytics(db).getRechargeTierReport(from, to, { retentionOnly: true })
      const rows = report.retention[kind.id] ?? []
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!rows.some((r) => r.base > 0)) {
        sub.push('这段时间没有充值数据')
        return sub
      }
      const pad = (v: string, w: number) => (v.length >= w ? v : ' '.repeat(w - v.length) + v)
      const header = `日期  ${pad(kind.baseLabel.length > 3 ? '基准' : kind.baseLabel, 5)}` + RET_COLS.map((k) => pad(`D+${k}`, 7)).join('')
      const table = [header]
      for (const r of [...rows].reverse()) {
        table.push(`${r.date.slice(5)} ${pad(String(r.base), 5)}` + RET_COLS.map((k) => pad(cell(r.days[k - 1], r.base), 7)).join(''))
      }
      // 平均：每个 D+N 只算已经到了的日期，按人数加权（和 Tab6 表格底部的平均行一样）
      const avg = Array.from({ length: 15 }, (_, i) => {
        let n = 0
        let base = 0
        for (const r of rows) {
          const v = r.days[i]
          if (v === null || v === undefined) continue
          n += v
          base += r.base
        }
        return base > 0 ? (showCount ? n / rows.filter((r) => r.days[i] !== null && r.days[i] !== undefined).length : n / base) : null
      })
      const avgText = (v: number | null) => (v === null ? '' : showCount ? v.toFixed(0) : `${(v * 100).toFixed(1)}%`)
      const totalBase = rows.reduce((acc, r) => acc + r.base, 0)
      table.push(`平均  ${pad(String(Math.round(totalBase / rows.length)), 5)}` + RET_COLS.map((k) => pad(avgText(avg[k - 1]), 7)).join(''))
      sub.push(`<pre>${escHtml(table.join('\n'))}</pre>`)
      // D+1 ~ D+15 全部的平均，3 行 × 5 列
      const grid: string[] = []
      for (let i = 0; i < 15; i += 5) {
        grid.push(
          Array.from({ length: 5 }, (_, j) => `${pad(`D+${i + j + 1}`, 5)} ${pad(avgText(avg[i + j]) || '-', 6)}`).join(' ')
        )
      }
      sub.push(`<i>D+1 ~ D+15 平均${showCount ? '人数' : '留存'}：</i>`, `<pre>${escHtml(grid.join('\n'))}</pre>`)
      return sub
    })
    if (block) lines.push(...block)
  }

  const btn = (k: (typeof RETENTION_KINDS)[number]) => ({
    text: k.id === kind.id ? `✅ ${k.btn.slice(2).trim()}` : k.btn,
    callback_data: `rbm:q:ret:${scope}:${k.id}${showCount ? '_n' : ''}`,
  })
  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:ret:${ns}:${arg || 'firstDeposit'}`),
      [btn(RETENTION_KINDS[3]), btn(RETENTION_KINDS[0])],
      [btn(RETENTION_KINDS[1]), btn(RETENTION_KINDS[2])],
      [
        { text: showCount ? '看占比 %' : '看人数', callback_data: `rbm:q:ret:${scope}:${kind.id}${showCount ? '' : '_n'}` },
        { text: '🔄 刷新', callback_data: `rbm:q:ret:${scope}:${arg || 'firstDeposit'}` },
      ],
      [{ text: '« 返回会员与排行', callback_data: `rbm:m:usr:${scope}` }],
    ],
  }
}
function buildRedepositOverview(sites: RbSiteDbInfo[], available: RbSiteDbInfo[], scope: RbSiteScope): RbMenuPayload {
  const today = utc7NowDate()
  const from = addDays(today, -6)
  const fromTs = dayStartTs(from)
  const toTs = dayStartTs(addDays(today, 1))
  const lines: string[] = [
    `📊 <b>近 7 天首充复充概况</b>（${from.slice(5)} ~ ${today.slice(5)}）`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 统计近7天首充会员后续 2存 / 3存 转化</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const r = db
        .prepare(
          `WITH cohort AS (
             SELECT user_id, first_recharge_amount
             FROM users
             WHERE first_recharge_ts >= ? AND first_recharge_ts < ? AND COALESCE(is_test, 0) = 0
           ), cnt AS (
             SELECT c.user_id, COUNT(r.order_key) AS rc_cnt, COALESCE(SUM(r.actual_money), 0) AS rc_sum
             FROM cohort c
             LEFT JOIN recharges r ON r.user_id = c.user_id AND r.is_success = 1 AND r.event_date >= ?
             GROUP BY c.user_id
           )
           SELECT COUNT(*) AS first_n,
                  SUM(CASE WHEN rc_cnt >= 2 THEN 1 ELSE 0 END) AS dep2_n,
                  SUM(CASE WHEN rc_cnt >= 3 THEN 1 ELSE 0 END) AS dep3_n,
                  SUM(rc_sum) AS total_rc
           FROM cnt`
        )
        .get(fromTs, toTs, from) as any
      const firstN = Number(r?.first_n || 0)
      const dep2 = Number(r?.dep2_n || 0)
      const dep3 = Number(r?.dep3_n || 0)
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>`]
      if (!firstN) {
        sub.push(`近 7 天暂无首充会员数据`)
        return sub
      }
      sub.push(
        `• 近7天首充人数：<b>${fmt(firstN)}</b>`,
        `• 二存转化：<b>${fmt(dep2)}</b> 人（<b>${pct((dep2 / firstN) * 100, 1)}</b>）`,
        `• 三存转化：<b>${fmt(dep3)}</b> 人（<b>${pct((dep3 / firstN) * 100, 1)}</b>）`,
        `• 该批会员累计充值：<b>${fmt(Number(r?.total_rc || 0))}</b>（人均 ${fmt(Number(r?.total_rc || 0) / firstN)}）`
      )
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:redep:${ns}`),
      [{ text: '🔄 刷新', callback_data: `rbm:q:redep:${scope}` }],
      [{ text: '« 返回渠道与彩金', callback_data: `rbm:m:ch:${scope}` }],
    ],
  }
}

// ==================== 查会员 / 查订单 ====================

export function buildUserLookup(
  queryRaw: string,
  available: RbSiteDbInfo[],
  scope: RbSiteScope
): RbMenuPayload {
  const q = queryRaw.trim()
  const sites = pickSites(available, scope)
  const today = utc7NowDate()
  const from7 = addDays(today, -6)
  const lines: string[] = [
    `👤 <b>会员档案查询</b>：<code>${escHtml(q)}</code>`,
    `<i>范围：${escHtml(scopeLabel(scope))}</i>`,
  ]
  let foundAny = false

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const users = db
        .prepare(
          `SELECT * FROM users
           WHERE account = ? COLLATE NOCASE OR user_id = ?
           ORDER BY total_recharge DESC LIMIT 3`
        )
        .all(q, q) as any[]
      const fuzzy =
        users.length > 0
          ? users
          : (db
              .prepare(
                `SELECT * FROM users
                 WHERE account LIKE ? COLLATE NOCASE
                 ORDER BY total_recharge DESC LIMIT 3`
              )
              .all(`%${q}%`) as any[])
      if (!fuzzy.length) return null
      foundAny = true
      const sub: string[] = []
      for (const u of fuzzy) {
        const rc7 = db
          .prepare(`SELECT COUNT(*) AS n, SUM(actual_money) AS amt FROM recharges WHERE user_id = ? AND is_success = 1 AND event_date >= ?`)
          .get(u.user_id, from7) as any
        const wd7 = db
          .prepare(`SELECT COUNT(*) AS n, SUM(actual_money) AS amt FROM withdraws WHERE user_id = ? AND is_success = 1 AND event_date >= ?`)
          .get(u.user_id, from7) as any
        const rew7 = db
          .prepare(`SELECT SUM(prize_amount) AS amt FROM rewards WHERE user_id = ? AND is_claimed = 1 AND get_time >= ?`)
          .get(u.user_id, from7) as any
        const recentOrders = db
          .prepare(
            `SELECT '充' AS kind, actual_money AS amt, order_status_text AS st, create_time AS ct, channel_name AS ch
             FROM recharges WHERE user_id = ?
             UNION ALL
             SELECT '提' AS kind, actual_money AS amt, order_status_text AS st, create_time AS ct, channel_name AS ch
             FROM withdraws WHERE user_id = ?
             ORDER BY ct DESC LIMIT 4`
          )
          .all(u.user_id, u.user_id) as any[]
        const diff = Number(u.total_recharge || 0) - Number(u.total_withdraw || 0)
        const ch = u.register_channel || u.channel_source || '-'
        sub.push(
          ``,
          `🏷️ <b>【${s.id}】<code>${escHtml(u.account)}</code></b>（ID: <code>${escHtml(u.user_id)}</code> · VIP${u.vip_level}${u.is_test ? ' · 测试号' : ''}）`,
          `• 渠道：${escHtml(ch)} · 注册：${escHtml(String(u.register_time || u.register_date || '-').slice(0, 16))}`,
          `• 余额：<b>${fmt(Number(u.balance || 0))}</b> · 最近登录：${escHtml(String(u.last_login_time || '-').slice(0, 16))}`,
          `• 历史充提：充 <b>${fmt(Number(u.total_recharge || 0))}</b>(${u.recharge_count}笔) / 提 <b>${fmt(Number(u.total_withdraw || 0))}</b>(${u.withdraw_count}笔) · 净差 <b>${diff >= 0 ? '+' : ''}${fmt(diff)}</b>`,
          `• 近7天：充 ${fmt(Number(rc7?.amt || 0))}(${rc7?.n || 0}笔) / 提 ${fmt(Number(wd7?.amt || 0))}(${wd7?.n || 0}笔) / 彩金 ${fmt(Number(rew7?.amt || 0))}`
        )
        if (recentOrders.length) {
          sub.push(
            `• 最近流水：` +
              recentOrders
                .map((o) => `[${o.kind}]${fmt(Number(o.amt || 0))}(${escHtml(o.st || '-')},${escHtml(String(o.ct || '').slice(5, 16))})`)
                .join('；')
          )
        }
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  if (!foundAny) {
    lines.push(``, `未在 ${escHtml(scopeLabel(scope))} 本地库找到匹配的会员（请核对账号/ID，或切换到另一站点）。`)
  }

  const canCarryQuery = Buffer.byteLength(`rbm:lu:u:all:${q}`, 'utf8') <= 64
  const kb: TgInlineButton[][] = []
  if (canCarryQuery) {
    kb.push(buildSiteSwitchRow(available, scope, (ns) => `rbm:lu:u:${ns}:${q}`))
  }
  kb.push([
    { text: '👤 再查一个会员', callback_data: `rbm:ask:user:${scope}` },
    { text: '« 返回查询菜单', callback_data: `rbm:m:find:${scope}` },
  ])

  return { html: clampHtml(lines), inlineKeyboard: kb }
}

export function buildOrderLookup(
  queryRaw: string,
  available: RbSiteDbInfo[],
  scope: RbSiteScope
): RbMenuPayload {
  const q = queryRaw.trim()
  const sites = pickSites(available, scope)
  const lines: string[] = [
    `🧾 <b>订单查询</b>：<code>${escHtml(q)}</code>`,
    `<i>范围：${escHtml(scopeLabel(scope))}</i>`,
  ]
  let foundAny = false

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const rcRows = db
        .prepare(
          `SELECT order_no, order_key, user_account, order_status_text, is_success, channel_name, order_money, actual_money, create_time, complete_time
           FROM recharges WHERE order_no = ? OR order_key = ? OR order_no LIKE ? LIMIT 5`
        )
        .all(q, q, `%${q}%`) as any[]
      const wdRows = db
        .prepare(
          `SELECT order_no, order_key, user_account, order_status_text, is_success, channel_name, withdraw_type, order_money, actual_money, fee, create_time, complete_time
           FROM withdraws WHERE order_no = ? OR order_key = ? OR order_no LIKE ? LIMIT 5`
        )
        .all(q, q, `%${q}%`) as any[]
      if (!rcRows.length && !wdRows.length) return null
      foundAny = true
      const sub: string[] = []
      for (const r of rcRows) {
        sub.push(
          ``,
          `📥 <b>【${s.id} 充值单】</b><code>${escHtml(r.order_no || r.order_key)}</code>`,
          `• 会员：<code>${escHtml(r.user_account)}</code> · 状态：<b>${escHtml(r.order_status_text || (r.is_success ? '成功' : '未完成'))}</b>`,
          `• 金额：下单 ${fmt(Number(r.order_money || 0))} / 实付 <b>${fmt(Number(r.actual_money || 0))}</b> · 通道：${escHtml(r.channel_name || '-')}`,
          `• 创建：${escHtml(r.create_time || '-')} · 完成：${escHtml(r.complete_time || '-')}`
        )
      }
      for (const w of wdRows) {
        sub.push(
          ``,
          `📤 <b>【${s.id} 提现单】</b><code>${escHtml(w.order_no || w.order_key)}</code>`,
          `• 会员：<code>${escHtml(w.user_account)}</code> · 状态：<b>${escHtml(w.order_status_text || (w.is_success ? '成功' : '未完成'))}</b>`,
          `• 金额：申请 ${fmt(Number(w.order_money || 0))} / 实出 <b>${fmt(Number(w.actual_money || 0))}</b>（手续费 ${fmt(Number(w.fee || 0))}）`,
          `• 方式/通道：${escHtml(w.withdraw_type || '-')} / ${escHtml(w.channel_name || '-')}`,
          `• 创建：${escHtml(w.create_time || '-')} · 完成：${escHtml(w.complete_time || '-')}`
        )
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  if (!foundAny) {
    lines.push(``, `未在 ${escHtml(scopeLabel(scope))} 本地库找到匹配的充值/提现订单（可能尚未同步或单号有误）。`)
  }

  const canCarryQuery = Buffer.byteLength(`rbm:lu:o:all:${q}`, 'utf8') <= 64
  const kb: TgInlineButton[][] = []
  if (canCarryQuery) {
    kb.push(buildSiteSwitchRow(available, scope, (ns) => `rbm:lu:o:${ns}:${q}`))
  }
  kb.push([
    { text: '🧾 再查一个单号', callback_data: `rbm:ask:order:${scope}` },
    { text: '« 返回查询菜单', callback_data: `rbm:m:find:${scope}` },
  ])

  return { html: clampHtml(lines), inlineKeyboard: kb }
}

// ==================== 同步状态 ====================

export function buildSyncStatus(available: RbSiteDbInfo[]): RbMenuPayload {
  const lines: string[] = [
    `🔄 <b>Tab5 本地数据库同步状态</b>`,
    `<i>查询时间：${utc7NowText()} (UTC+7)</i>`,
  ]
  const srcName: Record<string, string> = {
    users: '会员',
    recharges: '充值',
    withdraws: '提现',
    rewards: '彩金',
    patrons: '养客',
  }

  for (const s of available) {
    const block = openRoDb(s.dbPath, (db) => {
      const states = db.prepare(`SELECT source, synced_rows, last_sync_at, last_error FROM sync_state`).all() as any[]
      const lastOp = db
        .prepare(`SELECT report_date, raw_update_time FROM daily_op_reports ORDER BY report_date DESC LIMIT 1`)
        .get() as any
      const lastBet = db.prepare(`SELECT MAX(date) AS d FROM user_daily_bet_days`).get() as any
      let lastGame: any = null
      try {
        lastGame = db
          .prepare(`SELECT report_date AS d, rows FROM game_daily_stat_days ORDER BY report_date DESC LIMIT 1`)
          .get()
      } catch {}
      const sub = [
        ``,
        `🏷️ <b>【${s.id} 站点】</b>`,
        `• 日运营报表最新：<b>${escHtml(lastOp?.report_date || '-')}</b>（后台更新 ${escHtml(lastOp?.raw_update_time || '-')}）`,
        `• 会员投注最新日：<b>${escHtml(lastBet?.d || '-')}</b> · 游戏输赢最新：<b>${escHtml(lastGame?.d || '-')}</b>${lastGame?.rows ? `(${lastGame.rows}款)` : ''}`,
      ]
      for (const st of states) {
        const name = srcName[st.source] || st.source
        const err = st.last_error ? ` ⚠️ ${escHtml(String(st.last_error).slice(0, 40))}` : ''
        sub.push(`• ${name}：${fmt(Number(st.synced_rows || 0))} 条 · ${fmtTs(Number(st.last_sync_at || 0))}${err}`)
      }
      return sub
    })
    if (block) lines.push(...block)
    else lines.push(``, `🏷️ <b>【${s.id} 站点】</b> 未初始化数据库`)
  }

  const syncRow: TgInlineButton[] = available.map((s) => ({
    text: `⚡ 同步 ${s.id} 报表`,
    callback_data: `rbm:act:syncnow:${s.id}`,
  }))
  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      syncRow,
      [
        { text: '🔄 刷新状态', callback_data: 'rbm:act:syncstatus' },
        { text: '« 返回系统菜单', callback_data: 'rbm:m:sys:all' },
      ],
    ],
  }
}

function buildGameStats(
  sites: RbSiteDbInfo[],
  available: RbSiteDbInfo[],
  scope: RbSiteScope,
  arg: string
): RbMenuPayload {
  const [pRaw, mRaw] = String(arg || 'today_loss').split('_')
  const p = pRaw === 'yesterday' || pRaw === '7d' ? pRaw : 'today'
  const mode = mRaw === 'win' || mRaw === 'prov' ? mRaw : 'loss'
  const today = utc7NowDate()
  const from = p === '7d' ? addDays(today, -6) : p === 'yesterday' ? addDays(today, -1) : today
  const to = p === 'yesterday' ? addDays(today, -1) : today
  const pText = p === '7d' ? `近7天 ${from.slice(5)}~${to.slice(5)}` : p === 'yesterday' ? `昨日 ${to}` : `今日 ${to}`
  const modeText = mode === 'prov' ? '按厂商汇总' : mode === 'win' ? '平台盈利 Top' : '平台亏损 Top'
  const limit = sites.length > 1 ? 6 : 10

  const lines: string[] = [
    `🎮 <b>游戏输赢统计（${modeText}）</b> · ${pText}`,
    `<i>范围：${escHtml(scopeLabel(scope))} · 正数=平台赢、负数=平台亏</i>`,
  ]

  for (const s of sites) {
    const block = openRoDb(s.dbPath, (db) => {
      const sub = [``, `🏷️ <b>【${s.id} 站点】</b>（${escHtml(s.currency)}）`]
      try {
        const sum = db
          .prepare(
            `SELECT COUNT(DISTINCT game_id) AS games, SUM(bet) AS bet, SUM(valid_bet) AS vbet, SUM(bet_win) AS bw, SUM(bet_count) AS cnt
             FROM game_daily_stats WHERE report_date BETWEEN ? AND ?`
          )
          .get(from, to) as any
        if (!sum || !Number(sum.games)) {
          const latest = db.prepare(`SELECT MAX(report_date) AS d FROM game_daily_stat_days`).get() as any
          sub.push(`暂无该时段游戏统计（库内最新日期：${escHtml(latest?.d || '尚未同步')}）`)
          return sub
        }
        const totalBet = Number(sum.bet || 0)
        const totalBw = Number(sum.bw || 0)
        const totalKr = totalBet > 0 ? (totalBw / totalBet) * 100 : NaN
        sub.push(
          `总计：${fmt(Number(sum.games))}款 · 投注 <b>${fmtCompact(totalBet)}</b> · 输赢 <b>${totalBw >= 0 ? '+' : ''}${fmt(totalBw)}</b>（杀率 <b>${pct(totalKr)}</b>）`
        )

        if (mode === 'prov') {
          const rows = db
            .prepare(
              `SELECT platform_name AS p, SUM(bet) AS bet, SUM(bet_win) AS bw, SUM(bet_count) AS cnt
               FROM game_daily_stats WHERE report_date BETWEEN ? AND ?
               GROUP BY platform_name ORDER BY bet DESC LIMIT ?`
            )
            .all(from, to, limit) as any[]
          rows.forEach((r, idx) => {
            const b = Number(r.bet || 0)
            const bw = Number(r.bw || 0)
            const kr = b > 0 ? (bw / b) * 100 : NaN
            sub.push(
              `${idx + 1}. <b>${escHtml(r.p || '(空)')}</b>：输赢 <b>${bw >= 0 ? '+' : ''}${fmt(bw)}</b>（${pct(kr, 1)}）· 投注 ${fmtCompact(b)} · ${fmtCompact(Number(r.cnt || 0))}单`
            )
          })
        } else {
          const order = mode === 'win' ? 'DESC' : 'ASC'
          const rows = db
            .prepare(
              `SELECT game_name AS g, MAX(platform_name) AS p, SUM(bet) AS bet, SUM(bet_win) AS bw, SUM(user_count) AS u
               FROM game_daily_stats WHERE report_date BETWEEN ? AND ?
               GROUP BY game_id, game_name
               ORDER BY bw ${order} LIMIT ?`
            )
            .all(from, to, limit) as any[]
          rows.forEach((r, idx) => {
            const b = Number(r.bet || 0)
            const bw = Number(r.bw || 0)
            const kr = b > 0 ? (bw / b) * 100 : NaN
            sub.push(
              `${idx + 1}. [${escHtml(r.p || '-')}] ${escHtml(r.g)}：<b>${bw >= 0 ? '+' : ''}${fmt(bw)}</b>（${pct(kr, 1)}）· 投 ${fmtCompact(b)}`
            )
          })
        }
      } catch {
        sub.push(`本地库尚未初始化游戏统计表，待下一轮同步自动建表`)
      }
      return sub
    })
    if (block) lines.push(...block)
  }

  return {
    html: clampHtml(lines),
    inlineKeyboard: [
      buildSiteSwitchRow(available, scope, (ns) => `rbm:q:gstat:${ns}:${p}_${mode}`),
      [
        { text: p === 'today' ? '✅ 今日' : '今日', callback_data: `rbm:q:gstat:${scope}:today_${mode}` },
        { text: p === 'yesterday' ? '✅ 昨日' : '昨日', callback_data: `rbm:q:gstat:${scope}:yesterday_${mode}` },
        { text: p === '7d' ? '✅ 近7天' : '近7天', callback_data: `rbm:q:gstat:${scope}:7d_${mode}` },
        { text: '🔄 刷新', callback_data: `rbm:q:gstat:${scope}:${p}_${mode}` },
      ],
      [
        { text: mode === 'loss' ? '✅ 平台亏Top' : '平台亏Top', callback_data: `rbm:q:gstat:${scope}:${p}_loss` },
        { text: mode === 'win' ? '✅ 平台赢Top' : '平台赢Top', callback_data: `rbm:q:gstat:${scope}:${p}_win` },
        { text: mode === 'prov' ? '✅ 按厂商' : '按厂商', callback_data: `rbm:q:gstat:${scope}:${p}_prov` },
      ],
      [{ text: '« 返回经营概览', callback_data: `rbm:m:ov:${scope}` }],
    ],
  }
}

// ==================== 统一路由入口 ====================

export function runQuickQuery(
  kind: string,
  scope: RbSiteScope,
  arg: string,
  available: RbSiteDbInfo[]
): RbMenuPayload {
  const sites = pickSites(available, scope)
  if (!sites.length) {
    return {
      html: '❌ Tab5 尚未启用任何站点数据库，无法查询。',
      inlineKeyboard: [],
    }
  }
  switch (kind) {
    case 'rt':
      return buildRealtime(sites, available, scope)
    case 'yd':
      return buildYesterday(sites, available, scope)
    case 't7':
      return buildTrend7(sites, available, scope)
    case 'cmp':
      return buildCompareSites(available, arg || 'today')
    case 'risk':
      return buildRiskAlert(sites, available, scope, arg || 'today')
    case 'gstat':
      return buildGameStats(sites, available, scope, arg || 'today_loss')
    case 'chpay':
      return buildChannelPay(sites, available, scope, arg || 'today')
    case 'wdpend':
      return buildPendingWithdraws(sites, available, scope)
    case 'wdbig':
      return buildBigOrders('wdbig', sites, available, scope, arg || 'today')
    case 'rcbig':
      return buildBigOrders('rcbig', sites, available, scope, arg || 'today')
    case 'win':
      return buildWinners(sites, available, scope, arg || 'yesterday')
    case 'net':
      return buildNetContribution(sites, available, scope, arg || '7d')
    case 'newwd':
      return buildNewRegWithdraw(sites, available, scope)
    case 'recall':
      return buildRecallCandidates(sites, available, scope)
    case 'chreg':
      return buildChannelRegister(sites, available, scope, arg || 'today')
    case 'rew':
      return buildRewardsBreakdown(sites, available, scope, arg || 'today')
    case 'redep':
      return buildRedepositOverview(sites, available, scope)
    case 'ret':
      return buildRetention(sites, available, scope, arg || 'firstDeposit')
    default:
      return buildCategoryMenu('ov', scope, available)
  }
}

