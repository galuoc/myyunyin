import { DatabaseSync } from 'node:sqlite'

/**
 * 每日 AI 日报的数据部分：程序按固定口径把「昨天」的数据从本地库算好（数字以这里为准），
 * AI 只负责挑重点、写结论。口径改这里。
 *
 * 对比基准：前一天、前 7 天均值（D-8 ~ D-2）、上周同日（D-7）。
 */

const DAY_MS = 86400_000

function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10)
}

/** UTC+7 的某天 0 点（毫秒） */
function dayStartTs(date: string): number {
  return Date.parse(`${date}T00:00:00+07:00`)
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六']
export function weekdayOf(date: string): string {
  return `周${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]}`
}

function fmt(n: number, digits = 0): string {
  if (!Number.isFinite(n)) return '-'
  return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 })
}

function pct(n: number, digits = 2): string {
  return Number.isFinite(n) ? `${n.toFixed(digits)}%` : '-'
}

function change(cur: number, base: number): string {
  if (!Number.isFinite(base) || base === 0) return '-'
  const v = ((cur - base) / Math.abs(base)) * 100
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`
}

/** 比例类指标的变化用百分点 */
function changePp(cur: number, base: number): string {
  if (!Number.isFinite(base) || !Number.isFinite(cur)) return '-'
  const v = cur - base
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}pp`
}

function avg(list: number[]): number {
  const ok = list.filter((v) => Number.isFinite(v))
  return ok.length ? ok.reduce((s, v) => s + v, 0) / ok.length : NaN
}

type OpRow = Record<string, any> & { date: string; updateTime: string; adjusted: boolean }

/** 日运营报表一天的指标（套上人工调整，口径同 Tab5） */
function readOpRows(db: DatabaseSync, from: string, to: string): Map<string, OpRow> {
  const rows = db.prepare(`SELECT * FROM daily_op_reports WHERE report_date BETWEEN ? AND ?`).all(from, to) as any[]
  let adj = new Map<string, any>()
  try {
    adj = new Map(
      (db.prepare(`SELECT * FROM daily_op_adjustments WHERE report_date BETWEEN ? AND ?`).all(from, to) as any[]).map((a) => [
        String(a.report_date),
        a,
      ])
    )
  } catch {
    // 旧库没有调整表
  }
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
      manualAdd: Number(r.manual_add),
      manualSub: Number(r.manual_sub),
    })
  }
  return out
}

const OP_METRICS: { key: string; label: string; ratio?: boolean; digits?: number }[] = [
  { key: 'deposit', label: '充值金额' },
  { key: 'withdraw', label: '提现金额' },
  { key: 'diff', label: '充提差' },
  { key: 'withdrawRatio', label: '提现/充值', ratio: true },
  { key: 'profit', label: '平台游戏输赢' },
  { key: 'bet', label: '有效投注' },
  { key: 'killRate', label: '杀率', ratio: true },
  { key: 'gift', label: '彩金（不含测试）' },
  { key: 'giftRatio', label: '彩金/充值', ratio: true },
  { key: 'register', label: '注册人数' },
  { key: 'firstDeposit', label: '首充人数' },
  { key: 'firstRate', label: '首充率（首充÷注册）', ratio: true },
  { key: 'regAndFirst', label: '当日注册且首充' },
  { key: 'firstAmount', label: '首充金额' },
  { key: 'depositMembers', label: '充值人数' },
  { key: 'withdrawMembers', label: '提现人数' },
  { key: 'loginMembers', label: '登录人数' },
  { key: 'betMembers', label: '投注人数' },
]

export interface SiteDigestData {
  siteId: string
  date: string
  /** 给 AI 的数据（Markdown） */
  text: string
  /** 后台报表最后更新时间；早于第二天 0 点说明数据可能没跑完 */
  updateTime: string
  complete: boolean
}

/** 算好某站点某天的日报数据；没有这天的日运营报表时返回 null */
export function buildSiteDigest(dbPath: string, siteId: string, currency: string, date: string): SiteDigestData | null {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return build(db, siteId, currency, date)
  } finally {
    db.close()
  }
}

function build(db: DatabaseSync, siteId: string, currency: string, D: string): SiteDigestData | null {
  const prev = addDays(D, -1)
  const lastWeek = addDays(D, -7)
  const base7 = Array.from({ length: 7 }, (_, i) => addDays(D, -2 - i)) // D-2 ~ D-8
  const next = addDays(D, 1)
  const ops = readOpRows(db, addDays(D, -8), D)
  const cur = ops.get(D)
  if (!cur) return null
  const complete = cur.updateTime >= `${addDays(D, 1)} 00:00`
  const out: string[] = []

  // ===== 1. 总盘 =====
  out.push(`## 1. 总盘（后台日运营报表，${currency}）`)
  out.push(`后台报表更新时间：${cur.updateTime || '未知'}${complete ? '' : '（早于次日 0 点，这天的数据可能还没跑完）'}${cur.adjusted ? '；这天有人工调整（剔除异常会员输赢），输赢 / 投注 / 杀率已按调整后算' : ''}`)
  out.push(`指标 | ${D} | 前一天 | 较前一天 | 前7天均值 | 较均值 | 上周同日 | 较上周`)
  out.push(`---|---|---|---|---|---|---|---`)
  for (const m of OP_METRICS) {
    // 这个站点不提供的指标（整段都是 0）不列
    if (!m.ratio && [D, ...base7, prev].every((d) => !ops.get(d)?.[m.key])) continue
    const v = cur[m.key]
    const p = ops.get(prev)?.[m.key] ?? NaN
    const a = avg(base7.map((d) => ops.get(d)?.[m.key] ?? NaN))
    const w = ops.get(lastWeek)?.[m.key] ?? NaN
    const show = (x: number) => (m.ratio ? pct(x) : fmt(x))
    const cmp = (x: number) => (m.ratio ? changePp(v, x) : change(v, x))
    out.push(`${m.label} | ${show(v)} | ${show(p)} | ${cmp(p)} | ${show(a)} | ${cmp(a)} | ${show(w)} | ${cmp(w)}`)
  }
  if (cur.manualAdd || cur.manualSub) out.push(`人工加款 ${fmt(cur.manualAdd)}，人工扣款 ${fmt(cur.manualSub)}`)
  // 近 8 天走势，看连续变化
  const trendDays = [...base7.slice().reverse(), prev, D].filter((d) => ops.has(d))
  out.push(``)
  out.push(`近 ${trendDays.length} 天走势（充值 / 提现 / 杀率 / 首充）：`)
  out.push(
    trendDays
      .map((d) => {
        const r = ops.get(d)!
        return `${d.slice(5)} ${fmt(r.deposit)} / ${fmt(r.withdraw)} / ${pct(r.killRate)} / ${fmt(r.firstDeposit)}`
      })
      .join('；')
  )

  const dFrom = dayStartTs(D)
  const dTo = dayStartTs(addDays(D, 1))
  const bFrom = dayStartTs(base7[base7.length - 1])
  const bTo = dayStartTs(prev)

  // ===== 2. 充值渠道 =====
  try {
    const rows = db
      .prepare(
        `SELECT channel_name AS ch,
                SUM(CASE WHEN event_date = ? THEN 1 ELSE 0 END) AS n,
                SUM(CASE WHEN event_date = ? AND is_success = 1 THEN 1 ELSE 0 END) AS ok,
                SUM(CASE WHEN event_date = ? AND is_success = 1 THEN actual_money ELSE 0 END) AS amt,
                SUM(CASE WHEN event_date < ? THEN 1 ELSE 0 END) AS bn,
                SUM(CASE WHEN event_date < ? AND is_success = 1 THEN 1 ELSE 0 END) AS bok,
                SUM(CASE WHEN event_date < ? AND is_success = 1 THEN actual_money ELSE 0 END) AS bamt
         FROM recharges WHERE event_date BETWEEN ? AND ?
         GROUP BY channel_name ORDER BY amt DESC`
      )
      .all(D, D, D, prev, prev, prev, base7[base7.length - 1], D) as any[]
    // 两段时间都没有成功单的渠道（关了 / 测试）不列
    const used = rows.filter((r) => Number(r.ok) > 0 || Number(r.bok) > 0)
    if (used.length) {
      out.push(``, `## 2. 充值渠道（本地订单；成功率 = 成功单 ÷ 拉单）`)
      out.push(`渠道 | 拉单 | 成功 | 成功率 | 前7天成功率 | 成功金额 | 前7天日均成功金额 | 较均值`)
      out.push(`---|---|---|---|---|---|---|---`)
      for (const r of used) {
        const rate = Number(r.n) ? (Number(r.ok) / Number(r.n)) * 100 : NaN
        const brate = Number(r.bn) ? (Number(r.bok) / Number(r.bn)) * 100 : NaN
        const bAvg = Number(r.bamt) / 7
        out.push(`${r.ch || '(空)'} | ${fmt(Number(r.n))} | ${fmt(Number(r.ok))} | ${pct(rate, 1)} | ${pct(brate, 1)} | ${fmt(Number(r.amt))} | ${fmt(bAvg)} | ${change(Number(r.amt), bAvg)}`)
      }
    }
  } catch {}

  // ===== 3. 提现 =====
  try {
    const status = db
      .prepare(`SELECT order_status_text AS s, COUNT(*) AS n, SUM(order_money) AS amt FROM withdraws WHERE event_date = ? GROUP BY 1 ORDER BY n DESC`)
      .all(D) as any[]
    if (status.length) {
      out.push(``, `## 3. 提现`)
      out.push(`订单状态：${status.map((r) => `${r.s} ${fmt(Number(r.n))} 单 ${fmt(Number(r.amt))}`).join('；')}`)
      const big = db
        .prepare(
          `SELECT w.user_account AS acc, COUNT(*) AS n, SUM(w.actual_money) AS amt,
                  MAX(u.total_recharge) AS rech, MAX(u.total_withdraw) AS wd, MAX(u.register_date) AS reg
           FROM withdraws w LEFT JOIN users u ON u.user_id = w.user_id
           WHERE w.event_date = ? AND w.is_success = 1 AND COALESCE(u.is_test, 0) = 0
           GROUP BY w.user_account ORDER BY amt DESC LIMIT 5`
        )
        .all(D) as any[]
      if (big.length) {
        const total = cur.withdraw || 1
        out.push(`当天成功提现最多的 5 个会员（累计充值 / 累计提现为全部历史）：`)
        for (const r of big) {
          out.push(`- ${r.acc}：${fmt(Number(r.n))} 笔 ${fmt(Number(r.amt))}（占当天提现 ${pct((Number(r.amt) / total) * 100, 1)}），累计充值 ${fmt(Number(r.rech || 0))}、累计提现 ${fmt(Number(r.wd || 0))}，注册 ${r.reg || '-'}`)
        }
      }
    }
  } catch {}

  // ===== 4. 会员输赢 =====
  try {
    const has = db.prepare(`SELECT COUNT(*) AS n FROM user_daily_bets WHERE date = ?`).get(D) as any
    if (Number(has?.n) > 0) {
      const q = (order: 'DESC' | 'ASC') =>
        db
          .prepare(
            `SELECT b.account AS acc, b.win_lose AS wl, b.valid_bet AS bet, b.recharge AS rech, b.withdraw AS wd, b.vip_level AS vip
             FROM user_daily_bets b LEFT JOIN users u ON u.user_id = b.user_id
             WHERE b.date = ? AND COALESCE(u.is_test, 0) = 0
             ORDER BY b.win_lose ${order} LIMIT 5`
          )
          .all(D) as any[]
      const winners = q('DESC').filter((r) => Number(r.wl) > 0)
      const losers = q('ASC').filter((r) => Number(r.wl) < 0)
      const sum = db.prepare(`SELECT SUM(CASE WHEN win_lose > 0 THEN win_lose ELSE 0 END) AS win FROM user_daily_bets WHERE date = ?`).get(D) as any
      out.push(``, `## 4. 会员输赢（会员视角：正数 = 会员赢、平台亏）`)
      const line = (r: any) => `- ${r.acc}（VIP${r.vip}）：输赢 ${fmt(Number(r.wl))}，有效投注 ${fmt(Number(r.bet))}，当天充值 ${fmt(Number(r.rech))}、提现 ${fmt(Number(r.wd))}`
      if (winners.length) {
        const top = winners.reduce((s, r) => s + Number(r.wl), 0)
        out.push(`赢最多的 5 个会员，合计赢 ${fmt(top)}，占所有赢钱会员合计 ${pct((top / (Number(sum?.win) || 1)) * 100, 1)}：`)
        winners.forEach((r) => out.push(line(r)))
      }
      if (losers.length) {
        out.push(`输最多的 5 个会员：`)
        losers.forEach((r) => out.push(line(r)))
      }
    } else {
      out.push(``, `## 4. 会员输赢`, `这天的会员投注明细还没拉到，不分析单个会员输赢。`)
    }
  } catch {}

  // ===== 5. 彩金 =====
  try {
    const rows = db
      .prepare(
        // 按领取时间算日期（和后台日报一致），测试账号看会员表（彩金表的 is_test 一直是 0）
        `SELECT r.task_name AS t,
                SUM(CASE WHEN r.get_time >= ? THEN r.prize_amount ELSE 0 END) AS amt,
                SUM(CASE WHEN r.get_time >= ? THEN 1 ELSE 0 END) AS n,
                SUM(CASE WHEN r.get_time < ? THEN r.prize_amount ELSE 0 END) AS bamt
         FROM rewards r
         WHERE r.is_claimed = 1 AND r.get_time >= ? AND r.get_time < ?
           AND NOT EXISTS (SELECT 1 FROM users tu WHERE tu.user_id = r.user_id AND tu.is_test = 1)
         GROUP BY r.task_name ORDER BY amt DESC LIMIT 10`
      )
      .all(D, D, prev, base7[base7.length - 1], next) as any[]
    if (rows.length) {
      out.push(``, `## 5. 彩金按活动（已领取，本地明细，前 10）`)
      out.push(`活动 | 当天领取 | 人次 | 前7天日均 | 较均值`)
      out.push(`---|---|---|---|---`)
      for (const r of rows) {
        const bAvg = Number(r.bamt) / 7
        out.push(`${r.t} | ${fmt(Number(r.amt))} | ${fmt(Number(r.n))} | ${fmt(bAvg)} | ${change(Number(r.amt), bAvg)}`)
      }
    }
  } catch {}

  // ===== 6. 首充渠道 =====
  try {
    const rows = db
      .prepare(
        `SELECT CASE WHEN register_channel <> '' THEN register_channel ELSE channel_source END AS ch,
                SUM(CASE WHEN first_recharge_ts >= ? AND first_recharge_ts < ? THEN 1 ELSE 0 END) AS n,
                SUM(CASE WHEN first_recharge_ts >= ? AND first_recharge_ts < ? THEN 1 ELSE 0 END) AS bn
         FROM users WHERE first_recharge_ts >= ? AND first_recharge_ts < ? AND COALESCE(is_test, 0) = 0
         GROUP BY 1 ORDER BY n DESC LIMIT 8`
      )
      .all(dFrom, dTo, bFrom, bTo, bFrom, dTo) as any[]
    if (rows.length) {
      out.push(``, `## 6. 首充人数按渠道（前 8）`)
      out.push(rows.map((r) => `${r.ch || '(空)'} ${fmt(Number(r.n))}（前7天日均 ${fmt(Number(r.bn) / 7, 1)}，${change(Number(r.n), Number(r.bn) / 7)}）`).join('；'))
    }
  } catch {}

  // ===== 7. 游戏输赢（按厂商 & 平台亏/赢 Top5） =====
  try {
    const gCnt = db.prepare(`SELECT COUNT(*) AS n FROM game_daily_stats WHERE report_date = ?`).get(D) as any
    if (Number(gCnt?.n) > 0) {
      const providers = db
        .prepare(
          `SELECT platform_name AS p, SUM(bet) AS bet, SUM(bet_win) AS bw, SUM(bet_count) AS cnt
           FROM game_daily_stats WHERE report_date = ?
           GROUP BY platform_name ORDER BY bet DESC LIMIT 8`
        )
        .all(D) as any[]
      const worstGames = db
        .prepare(
          `SELECT game_name AS g, platform_name AS p, bet, bet_win AS bw, user_count AS u
           FROM game_daily_stats WHERE report_date = ? AND bet_win < 0
           ORDER BY bet_win ASC LIMIT 5`
        )
        .all(D) as any[]
      const bestGames = db
        .prepare(
          `SELECT game_name AS g, platform_name AS p, bet, bet_win AS bw, user_count AS u
           FROM game_daily_stats WHERE report_date = ? AND bet_win > 0
           ORDER BY bet_win DESC LIMIT 5`
        )
        .all(D) as any[]
      out.push(``, `## 7. 游戏输赢（平台视角：正数 = 平台赢、负数 = 平台亏）`)
      if (providers.length) {
        out.push(`按厂商汇总（前 8）：`)
        out.push(`厂商 | 投注额 | 平台输赢 | 杀率 | 注单数`)
        out.push(`---|---|---|---|---`)
        for (const r of providers) {
          const b = Number(r.bet || 0)
          const bw = Number(r.bw || 0)
          const kr = b > 0 ? (bw / b) * 100 : NaN
          out.push(`${r.p || '(空)'} | ${fmt(b)} | ${fmt(bw)} | ${pct(kr)} | ${fmt(Number(r.cnt || 0))}`)
        }
      }
      if (worstGames.length) {
        out.push(`平台亏最多的 5 款游戏：`)
        for (const r of worstGames) {
          const b = Number(r.bet || 0)
          const bw = Number(r.bw || 0)
          out.push(`- [${r.p || '-'}] ${r.g}：平台输赢 ${fmt(bw)}（杀率 ${pct(b > 0 ? (bw / b) * 100 : NaN)}），投注 ${fmt(b)}，${fmt(Number(r.u || 0))}人`)
        }
      }
      if (bestGames.length) {
        out.push(`平台赢最多的 5 款游戏：`)
        for (const r of bestGames) {
          const b = Number(r.bet || 0)
          const bw = Number(r.bw || 0)
          out.push(`- [${r.p || '-'}] ${r.g}：平台输赢 +${fmt(bw)}（杀率 ${pct(b > 0 ? (bw / b) * 100 : NaN)}），投注 ${fmt(b)}，${fmt(Number(r.u || 0))}人`)
        }
      }
    }
  } catch {}

  return { siteId, date: D, text: out.join('\n'), updateTime: cur.updateTime, complete }
}
