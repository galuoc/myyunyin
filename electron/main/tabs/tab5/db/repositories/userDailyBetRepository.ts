import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

/** 后台会员综合报表（/report/userAllList）某一天一个会员的一行 */
export interface UserDailyBetRecord {
  userId: string
  account: string
  vipLevel: number
  bet: number
  validBet: number
  winLose: number
  recharge: number
  withdraw: number
  reward: number
  vipReward: number
}

/**
 * 会员每日投注 user_daily_bets：日运营报表同步时按天拉后台会员综合报表，存每个会员当天的打码量（bet）、有效投注等，
 * 活动预测（VIP 周 / 月俸禄）按周 / 月汇总用；user_daily_bet_days 记哪些天拉过、拉了多少行
 */
export class UserDailyBetRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** 整天替换：先删这天再写入（后台这天的数据会更新，不留旧行） */
  public replaceDay(date: string, records: UserDailyBetRecord[], total: number): number {
    const now = Date.now()
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO user_daily_bets (
        date, user_id, account, vip_level, bet, valid_bet, win_lose, recharge, withdraw, reward, vip_reward
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    withTransaction(this.db, () => {
      this.db.prepare(`DELETE FROM user_daily_bets WHERE date = ?`).run(date)
      for (const r of records) {
        if (!r.userId) continue
        stmt.run(date, r.userId, r.account, r.vipLevel, r.bet, r.validBet, r.winLose, r.recharge, r.withdraw, r.reward, r.vipReward)
      }
      this.db
        .prepare(`INSERT OR REPLACE INTO user_daily_bet_days (date, rows, total, synced_at) VALUES (?, ?, ?, ?)`)
        .run(date, records.length, total, now)
    })
    return records.length
  }

  /** 整体替换历史总打码底数（开站 startDate ~ asOf 的累计） */
  public replaceBaseline(startDate: string, asOf: string, totals: Map<string, { bet: number; validBet: number }>): number {
    const stmt = this.db.prepare(`INSERT OR REPLACE INTO user_bet_baseline (user_id, bet, valid_bet) VALUES (?, ?, ?)`)
    withTransaction(this.db, () => {
      this.db.exec(`DELETE FROM user_bet_baseline`)
      for (const [userId, t] of totals) if (userId) stmt.run(userId, t.bet, t.validBet)
      this.db
        .prepare(`INSERT OR REPLACE INTO user_bet_baseline_meta (id, start_date, as_of, rows, fetched_at) VALUES (1, ?, ?, ?, ?)`)
        .run(startDate, asOf, totals.size, Date.now())
    })
    return totals.size
  }

  public getBaselineMeta(): { startDate: string; asOf: string; rows: number; fetchedAt: number } | null {
    const r: any = this.db.prepare(`SELECT * FROM user_bet_baseline_meta WHERE id = 1`).get()
    return r ? { startDate: String(r.start_date), asOf: String(r.as_of), rows: Number(r.rows), fetchedAt: Number(r.fetched_at) } : null
  }

  /**
   * 日期段 [startDate, endDate] 里有每日记录的会员，在 startDate 之前的累计存款（VIP 晋级的存款要求用）：
   * 成功充值订单 startDate 之前的合计；订单没拉全时用 会员表累计充值 − startDate 起的订单，取大的
   */
  public rechargeBefore(startDate: string, endDate: string): Record<string, number> {
    const rows: any[] = this.db
      .prepare(
        `WITH p AS (SELECT DISTINCT user_id FROM user_daily_bets WHERE date >= ? AND date <= ?),
         o AS (
           SELECT user_id,
                  SUM(CASE WHEN substr(create_time, 1, 10) < ? THEN actual_money ELSE 0 END) AS before,
                  SUM(CASE WHEN substr(create_time, 1, 10) >= ? THEN actual_money ELSE 0 END) AS since
           FROM recharges WHERE is_success = 1 AND user_id IN (SELECT user_id FROM p)
           GROUP BY user_id
         )
         SELECT p.user_id AS u, MAX(COALESCE(o.before, 0), COALESCE(u.total_recharge, 0) - COALESCE(o.since, 0)) AS t
         FROM p LEFT JOIN o ON o.user_id = p.user_id LEFT JOIN users u ON u.user_id = p.user_id`
      )
      .all(startDate, endDate, startDate, startDate)
    const out: Record<string, number> = {}
    for (const r of rows) {
      const t = Number(r.t ?? 0)
      if (t > 0) out[String(r.u)] = Number(t.toFixed(2))
    }
    return out
  }

  /**
   * 日期段 [startDate, endDate] 里有打码的会员，在 startDate 之前的历史总打码 = 底数 + 底数之后到 startDate 前一天的每日投注；
   * 返回 userId → 总打码，以及中间缺了几天每日投注（缺了会偏少）
   */
  public lifetimeBefore(startDate: string, endDate: string, betField: 'bet' | 'validBet') {
    const meta = this.getBaselineMeta()
    if (!meta) return null
    const col = betField === 'validBet' ? 'valid_bet' : 'bet'
    const rows: any[] = this.db
      .prepare(
        `WITH p AS (SELECT DISTINCT user_id FROM user_daily_bets WHERE date >= ? AND date <= ?),
         d AS (
           SELECT user_id, SUM(${col}) AS s FROM user_daily_bets
           WHERE date > ? AND date < ? AND user_id IN (SELECT user_id FROM p)
           GROUP BY user_id
         )
         SELECT p.user_id AS u, COALESCE(b.${col}, 0) + COALESCE(d.s, 0) AS t
         FROM p LEFT JOIN user_bet_baseline b ON b.user_id = p.user_id LEFT JOIN d ON d.user_id = p.user_id`
      )
      .all(startDate, endDate, meta.asOf, startDate)
    // 底数之后到 startDate 前一天应该有几天每日投注、实际拉了几天
    const expected = Math.max(0, Math.round((Date.parse(`${startDate}T00:00:00Z`) - Date.parse(`${meta.asOf}T00:00:00Z`)) / 86_400_000) - 1)
    const got: any = this.db
      .prepare(`SELECT COUNT(*) AS c FROM user_daily_bet_days WHERE date > ? AND date < ?`)
      .get(meta.asOf, startDate)
    return {
      ...meta,
      /** startDate 早于底数截止日：底数里已经含了这段时间的打码，不能用 */
      usable: startDate > meta.asOf,
      gapDays: Math.max(0, expected - Number(got?.c ?? 0)),
      before: Object.fromEntries(rows.map((r) => [String(r.u), Number(Number(r.t ?? 0).toFixed(2))])) as Record<string, number>,
    }
  }

  /** 开站日期（最早的注册日期） */
  public siteStartDate(): string {
    const r: any = this.db.prepare(`SELECT MIN(register_date) AS d FROM users WHERE register_date <> ''`).get()
    return String(r?.d ?? '')
  }

  /** 最早拉过每日投注的日期 */
  public firstSyncedDay(): string {
    const r: any = this.db.prepare(`SELECT MIN(date) AS d FROM user_daily_bet_days`).get()
    return String(r?.d ?? '')
  }

  /** 拉过多少天 */
  public countDays(): number {
    const row: any = this.db.prepare(`SELECT COUNT(*) AS c FROM user_daily_bet_days`).get()
    return Number(row?.c ?? 0)
  }

  /** 日期段内拉过的日期 → 拉的时间 */
  public syncedDays(startDate: string, endDate: string): Map<string, number> {
    const rows: any[] = this.db
      .prepare(`SELECT date, synced_at FROM user_daily_bet_days WHERE date >= ? AND date <= ?`)
      .all(startDate, endDate)
    return new Map(rows.map((r) => [String(r.date), Number(r.synced_at || 0)]))
  }

  /**
   * 每日累计亏损 / 充值测算用：日期段内每个会员每天的亏损（= −输赢）或充值，只要 ≥ minValue 的天，
   * days = 「日期:0:数值,…」（和 getPeriodDaily 一样的格式）；排除测试会员
   */
  public getPeriodDailyLoss(startDate: string, endDate: string, minValue: number, metric: 'loss' | 'recharge' = 'loss') {
    const expr = metric === 'recharge' ? 'recharge' : '-win_lose'
    const rows: any[] = this.db
      .prepare(
        `SELECT user_id AS userId, MAX(account) AS account, MAX(vip_level) AS vipLevel,
                GROUP_CONCAT(date || ':0:' || ROUND(${expr}, 2)) AS days
         FROM (
           SELECT * FROM user_daily_bets
           WHERE date >= ? AND date <= ? AND ${expr} >= ?
             AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
           ORDER BY user_id, date
         )
         GROUP BY user_id`
      )
      .all(startDate, endDate, minValue)
    return rows.map((r) => ({
      userId: String(r.userId),
      account: String(r.account ?? ''),
      vipLevel: Number(r.vipLevel ?? 0),
      days: String(r.days ?? ''),
    }))
  }

  /**
   * 返水测算用：日期段内每天按会员当天有效投注落在哪一档（thresholds 从小到大，下标 = 档）汇总人数和有效投注；排除测试会员
   */
  public getRebateBuckets(startDate: string, endDate: string, thresholds: number[]) {
    const list = thresholds.map((t) => Number(t) || 0)
    // 从高到低判断：够哪一档算哪一档，一档都不够 = -1
    const order = list.map((t, i) => ({ t, i })).sort((a, b) => b.t - a.t)
    const caseSql = `CASE ${order.map(() => 'WHEN valid_bet >= ? THEN ?').join(' ')} ELSE -1 END`
    const rows: any[] = this.db
      .prepare(
        `SELECT date AS d, ${caseSql} AS k, COUNT(*) AS n, SUM(valid_bet) AS vb FROM user_daily_bets
         WHERE date >= ? AND date <= ? AND valid_bet > 0
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1, 2`
      )
      .all(...order.flatMap((o) => [o.t, o.i]), startDate, endDate)
    return rows.map((r) => ({ date: String(r.d), tier: Number(r.k), users: Number(r.n), validBet: Number(Number(r.vb ?? 0).toFixed(2)) }))
  }

  /**
   * 全民代理测算用：每个代理每天直属下级（users.agent_account = 代理账号）的有效投注合计，和代理自己当天有没有投注；排除测试会员
   */
  public getAgentDaily(startDate: string, endDate: string) {
    // 会员表 account ↔ agent_account 直接 JOIN 很慢（几分钟），分几步查再在这里拼
    const agentAccounts = `SELECT DISTINCT agent_account FROM users WHERE agent_account <> ''`
    const agents: any[] = this.db.prepare(`SELECT user_id, account FROM users WHERE is_test = 0 AND account IN (${agentAccounts})`).all()
    const agentByAccount = new Map(agents.map((r) => [String(r.account), { id: String(r.user_id), account: String(r.account) }]))
    const kids: any[] = this.db.prepare(`SELECT user_id, agent_account FROM users WHERE agent_account <> '' AND is_test = 0`).all()
    const agentOfKid = new Map<string, { id: string; account: string }>()
    for (const k of kids) {
      const ag = agentByAccount.get(String(k.agent_account))
      if (ag) agentOfKid.set(String(k.user_id), ag)
    }
    const bets: any[] = this.db
      .prepare(
        `SELECT user_id, date, valid_bet FROM user_daily_bets
         WHERE date >= ? AND date <= ? AND valid_bet > 0
           AND user_id IN (SELECT user_id FROM users WHERE agent_account <> '' AND is_test = 0)`
      )
      .all(startDate, endDate)
    const selfDays: any[] = this.db
      .prepare(
        `SELECT user_id, date FROM user_daily_bets
         WHERE date >= ? AND date <= ? AND user_id IN (SELECT user_id FROM users WHERE account IN (${agentAccounts}))`
      )
      .all(startDate, endDate)
    const self = new Set(selfDays.map((r) => `${r.user_id}|${r.date}`))
    const out = new Map<string, { agentId: string; account: string; date: string; teamBet: number; kids: number; self: boolean }>()
    for (const r of bets) {
      const ag = agentOfKid.get(String(r.user_id))
      if (!ag) continue
      const key = `${ag.id}|${r.date}`
      const row = out.get(key) ?? { agentId: ag.id, account: ag.account, date: String(r.date), teamBet: 0, kids: 0, self: self.has(key) }
      row.teamBet += Number(r.valid_bet) || 0
      row.kids++
      out.set(key, row)
    }
    return [...out.values()].map((r) => ({ ...r, teamBet: Number(r.teamBet.toFixed(2)) }))
  }

  /**
   * 签到测算用：日期段内每个会员每天的充值和打码（只要充值 ≥ minRecharge 且打码 ≥ minBet 的天，达不到最低要求的天签不了到），
   * days = 「日期:充值:打码,…」从早到晚；排除测试会员
   */
  public getPeriodDaily(startDate: string, endDate: string, minRecharge: number, minBet: number, betField: 'bet' | 'validBet') {
    const betCol = betField === 'validBet' ? 'valid_bet' : 'bet'
    const rows: any[] = this.db
      .prepare(
        `SELECT user_id AS userId, MAX(account) AS account, MAX(vip_level) AS vipLevel,
                GROUP_CONCAT(date || ':' || ROUND(recharge, 2) || ':' || ROUND(${betCol}, 2)) AS days
         FROM (
           SELECT * FROM user_daily_bets
           WHERE date >= ? AND date <= ? AND recharge >= ? AND ${betCol} >= ?
             AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
           ORDER BY user_id, date
         )
         GROUP BY user_id`
      )
      .all(startDate, endDate, minRecharge, minBet)
    return rows.map((r) => ({
      userId: String(r.userId),
      account: String(r.account ?? ''),
      vipLevel: Number(r.vipLevel ?? 0),
      days: String(r.days ?? ''),
    }))
  }

  /**
   * 日期段内每个会员的打码量合计（排除测试会员）。
   * VIP 等级取「这段时间最后一天（endDate）结束时的等级」：每日投注里记的等级是拉数据那一刻的（补拉的旧日期会是拉的时候的等级，不准），
   * 所以用 现在的等级（会员表 / 最近一次拉到的，取大的）− endDate 之后领到的「VIP升级」奖励条数（每升一级发一条，保级 0 不会降级）
   */
  public getPeriodUsers(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `WITH up AS (
           SELECT user_id, COUNT(*) AS n FROM rewards
           WHERE task_type = 2 AND task_name LIKE '%VIP升级%' AND prize_amount > 0 AND event_date > ? AND user_id <> ''
           GROUP BY user_id
         )
         SELECT b.user_id AS userId,
                MAX(b.account) AS account,
                (SELECT x.vip_level FROM user_daily_bets x
                  WHERE x.user_id = b.user_id AND x.date >= ? AND x.date <= ? ORDER BY x.date DESC LIMIT 1) AS snapLevel,
                (SELECT x.vip_level FROM user_daily_bets x WHERE x.user_id = b.user_id ORDER BY x.date DESC LIMIT 1) AS latestLevel,
                SUM(b.bet) AS bet, SUM(b.valid_bet) AS validBet, SUM(b.recharge) AS recharge,
                SUM(b.vip_reward) AS vipReward, COUNT(*) AS days,
                (SELECT u.vip_level FROM users u WHERE u.user_id = b.user_id) AS curLevel,
                COALESCE(MAX(up.n), 0) AS upAfter
         FROM user_daily_bets b LEFT JOIN up ON up.user_id = b.user_id
         WHERE b.date >= ? AND b.date <= ?
           AND b.user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY b.user_id
         HAVING SUM(b.bet) > 0 OR SUM(b.valid_bet) > 0`
      )
      .all(endDate, startDate, endDate, startDate, endDate)
    return rows.map((r) => {
      /** 会员表里现在的 VIP 等级（没有这个会员时用最近一次拉到的） */
      const curLevel = Math.max(Number(r.curLevel ?? 0), Number(r.latestLevel ?? 0))
      const upAfter = Number(r.upAfter ?? 0)
      return {
        userId: String(r.userId),
        account: String(r.account ?? ''),
        /** endDate 结束时的等级 */
        vipLevel: Math.max(0, curLevel - upAfter),
        /** 每日投注里记的等级（拉数据那一刻的，对照用） */
        snapLevel: Number(r.snapLevel ?? 0),
        /** endDate 之后升了几级 */
        upAfter,
        bet: Number(Number(r.bet ?? 0).toFixed(2)),
        validBet: Number(Number(r.validBet ?? 0).toFixed(2)),
        recharge: Number(Number(r.recharge ?? 0).toFixed(2)),
        vipReward: Number(Number(r.vipReward ?? 0).toFixed(2)),
        days: Number(r.days ?? 0),
        curLevel,
      }
    })
  }
}
