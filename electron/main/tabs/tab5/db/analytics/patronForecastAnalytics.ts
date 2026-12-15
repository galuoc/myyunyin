import type { DatabaseSync } from 'node:sqlite'

/**
 * 活动预测 · 养客：日期段内新会员的首存 / 二存 / 三存（按充值完成时间排第几笔），
 * 带上注册来源（channel_source：Facebook / Instagram…）和这笔之前有没有成功提现；赠送金额规则在前端算。
 * 只算首存也在本地充值记录里的会员（第几笔才数得准）；测试会员不算。
 * 另外给出同期实际手动开启的养客（patrons op_type = 1，按会员账号对上注册来源）做对照
 */
export class PatronForecastAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  public getDeposits(startDate: string, endDate: string) {
    const TS = `COALESCE(NULLIF(r.complete_ts, 0), r.create_ts)`
    const rows: any[] = this.db
      .prepare(
        `WITH nu AS (
           -- 首存在这段时间或之前 60 天内的会员（二存 / 三存可能落在这段时间里）
           SELECT user_id, account, channel_source, substr(first_recharge_time, 1, 10) AS fd
           FROM users
           WHERE is_test = 0 AND first_recharge_time <> ''
             AND substr(first_recharge_time, 1, 10) >= date(?, '-60 day') AND substr(first_recharge_time, 1, 10) <= ?
         ),
         dep AS (
           SELECT r.user_id, r.actual_money AS amt, ${TS} AS ts, r.event_date AS d,
                  ROW_NUMBER() OVER (PARTITION BY r.user_id ORDER BY ${TS}) AS nth,
                  MIN(r.event_date) OVER (PARTITION BY r.user_id) AS firstLocal
           FROM recharges r JOIN nu ON nu.user_id = r.user_id
           WHERE r.is_success = 1
         )
         SELECT dep.user_id AS userId, nu.account, nu.channel_source AS source, dep.nth, dep.amt, dep.d AS date,
                dep.firstLocal, nu.fd,
                EXISTS (
                  SELECT 1 FROM withdraws w
                  WHERE w.user_id = dep.user_id AND w.is_success = 1
                    AND COALESCE(NULLIF(w.complete_ts, 0), w.create_ts) < dep.ts
                ) AS wdBefore
         FROM dep JOIN nu ON nu.user_id = dep.user_id
         WHERE dep.nth <= 3 AND dep.d >= ? AND dep.d <= ?`
      )
      .all(startDate, endDate, startDate, endDate)
    // 本地第一笔不是后台记的首存那天：更早的充值没在本地，第几笔数不准，不算
    const deposits = rows
      .filter((r) => String(r.firstLocal) === String(r.fd))
      .map((r) => ({
        userId: String(r.userId),
        account: String(r.account ?? ''),
        source: String(r.source ?? ''),
        nth: Number(r.nth),
        amount: Number(Number(r.amt ?? 0).toFixed(2)),
        date: String(r.date),
        withdrewBefore: Number(r.wdBefore) === 1,
      }))

    // 同期实际手动开启的养客
    const actualRows: any[] = this.db
      .prepare(
        `SELECT COALESCE(u.channel_source, '') AS source, COUNT(*) AS n, COALESCE(SUM(p.preset_amount), 0) AS amt
         FROM patrons p LEFT JOIN users u ON u.account = p.user_account AND p.user_account <> ''
         WHERE p.op_type = 1 AND p.event_date >= ? AND p.event_date <= ?
         GROUP BY 1`
      )
      .all(startDate, endDate)
    const actualBySource = actualRows.map((r) => ({ source: String(r.source), count: Number(r.n), amount: Number(Number(r.amt).toFixed(2)) }))
    return { deposits, actualBySource }
  }

  /**
   * 活动预测 · 新人存款：日期段内每一笔成功充值是会员的第几笔（按充值完成时间排，只要前 maxNth 笔）；
   * 只算首存也在本地充值记录里的会员（第几笔才数得准），测试会员不算。
   * 另外给出同期实际发的新人福利充值（优惠明细 9-0，充值时马上发，按发放日期 + 金额分组）
   */
  public getNthDeposits(startDate: string, endDate: string, maxNth: number) {
    const TS = `COALESCE(NULLIF(r.complete_ts, 0), r.create_ts)`
    const rows: any[] = this.db
      .prepare(
        `WITH p AS (
           SELECT DISTINCT r.user_id FROM recharges r
           WHERE r.is_success = 1 AND r.event_date >= ? AND r.event_date <= ?
             AND r.user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         ),
         dep AS (
           SELECT r.user_id, r.actual_money AS amt, r.event_date AS d,
                  ROW_NUMBER() OVER (PARTITION BY r.user_id ORDER BY ${TS}) AS nth,
                  MIN(r.event_date) OVER (PARTITION BY r.user_id) AS firstLocal
           FROM recharges r JOIN p ON p.user_id = r.user_id
           WHERE r.is_success = 1
         )
         SELECT dep.user_id AS userId, u.account, dep.nth, dep.amt, dep.d AS date
         FROM dep JOIN users u ON u.user_id = dep.user_id
         WHERE dep.nth <= ? AND dep.d >= ? AND dep.d <= ?
           AND dep.firstLocal = substr(u.first_recharge_time, 1, 10)`
      )
      .all(startDate, endDate, maxNth, startDate, endDate)
    const deposits = rows.map((r) => ({
      userId: String(r.userId),
      account: String(r.account ?? ''),
      nth: Number(r.nth),
      amount: Number(Number(r.amt ?? 0).toFixed(2)),
      date: String(r.date),
    }))
    const actualRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, prize_amount AS amt, COUNT(*) AS n FROM rewards
         WHERE task_type = 9 AND prize_amount > 0 AND event_date >= ? AND event_date <= ?
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1, 2`
      )
      .all(startDate, endDate)
    const actual = actualRows.map((r) => ({ date: String(r.d), amount: Number(r.amt), count: Number(r.n) }))
    return { deposits, actual }
  }
}
