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
   * 日期段内每个会员的打码量合计（排除测试会员）；VIP 等级取这段时间最后一天的
   */
  public getPeriodUsers(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT b.user_id AS userId,
                MAX(b.account) AS account,
                (SELECT x.vip_level FROM user_daily_bets x
                  WHERE x.user_id = b.user_id AND x.date >= ? AND x.date <= ? ORDER BY x.date DESC LIMIT 1) AS vipLevel,
                SUM(b.bet) AS bet, SUM(b.valid_bet) AS validBet, SUM(b.recharge) AS recharge,
                SUM(b.vip_reward) AS vipReward, COUNT(*) AS days,
                (SELECT u.vip_level FROM users u WHERE u.user_id = b.user_id) AS curLevel
         FROM user_daily_bets b
         WHERE b.date >= ? AND b.date <= ?
           AND b.user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY b.user_id
         HAVING SUM(b.bet) > 0 OR SUM(b.valid_bet) > 0`
      )
      .all(startDate, endDate, startDate, endDate)
    return rows.map((r) => ({
      userId: String(r.userId),
      account: String(r.account ?? ''),
      vipLevel: Number(r.vipLevel ?? 0),
      bet: Number(Number(r.bet ?? 0).toFixed(2)),
      validBet: Number(Number(r.validBet ?? 0).toFixed(2)),
      recharge: Number(Number(r.recharge ?? 0).toFixed(2)),
      vipReward: Number(Number(r.vipReward ?? 0).toFixed(2)),
      days: Number(r.days ?? 0),
      /** 会员表里现在的 VIP 等级（没有这个会员时用这段时间最后一天的） */
      curLevel: r.curLevel === null || r.curLevel === undefined ? Number(r.vipLevel ?? 0) : Number(r.curLevel),
    }))
  }
}
