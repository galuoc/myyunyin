import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

/**
 * 提现前流水 withdraw_flows / withdraw_flow_games
 * 每笔新提现查「上次成功充值 → 本次提现」之间的有效投注（/report/userAllList）和各游戏平台投注（/user/bet/platBetList），
 * 用于分析刷子（拿优惠打码就提）。只处理功能上线（withdraw_flow_meta.since_ts）之后创建的提现单，以前的不管
 */

export interface WithdrawFlowPending {
  orderKey: string
  userId: string
  userAccount: string
  withdrawTime: string
  withdrawTs: number
  withdrawAmount: number
  statusText: string
  attempts: number
}

export interface WithdrawFlowStart {
  startTs: number
  startTime: string
  /** recharge 上次成功充值 / register 没有充值用注册时间 / none 都没有，从提现当天 0 点算 */
  startSource: 'recharge' | 'register' | 'none'
  lastRechargeAmount: number
}

export interface WithdrawFlowGame {
  platName: string
  betAmount: number
  validBet: number
  winLoss: number | null
  betCount: number
  raw: any
}

export interface WithdrawFlowResult {
  pending: WithdrawFlowPending
  start: WithdrawFlowStart
  /** time 按时分秒查 / day 接口不认时间，退回按日期查 */
  granularity: 'time' | 'day'
  validBet: number | null
  betAmount: number | null
  winLoss: number | null
  report: any
  games: WithdrawFlowGame[]
}

/** 同一笔提现失败几次后不再重试 */
const MAX_ATTEMPTS = 3

export class WithdrawFlowRepository {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS withdraw_flows (
        order_key TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT '',
        user_account TEXT NOT NULL DEFAULT '',
        withdraw_time TEXT NOT NULL DEFAULT '',
        withdraw_ts INTEGER NOT NULL DEFAULT 0,
        withdraw_amount REAL NOT NULL DEFAULT 0,
        withdraw_status_text TEXT NOT NULL DEFAULT '',
        start_time TEXT NOT NULL DEFAULT '',
        start_ts INTEGER NOT NULL DEFAULT 0,
        start_source TEXT NOT NULL DEFAULT '',
        last_recharge_amount REAL NOT NULL DEFAULT 0,
        time_granularity TEXT NOT NULL DEFAULT '',
        valid_bet REAL,
        bet_amount REAL,
        win_loss REAL,
        game_count INTEGER NOT NULL DEFAULT 0,
        report_json TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        fetched_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_withdraw_flows_user ON withdraw_flows(user_id, withdraw_ts);
      CREATE TABLE IF NOT EXISTS withdraw_flow_games (
        order_key TEXT NOT NULL,
        idx INTEGER NOT NULL,
        user_id TEXT NOT NULL DEFAULT '',
        plat_name TEXT NOT NULL DEFAULT '',
        bet_amount REAL NOT NULL DEFAULT 0,
        valid_bet REAL NOT NULL DEFAULT 0,
        win_loss REAL,
        bet_count INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (order_key, idx)
      );
      CREATE TABLE IF NOT EXISTS withdraw_flow_meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_withdraws_create_ts ON withdraws(create_ts);
    `)
    // 旧版本找不到会员报表行时把有效投注记成 0、报表留空，删掉让它重新查
    this.db.exec(`DELETE FROM withdraw_flows WHERE status = 'done' AND report_json = ''`)
    // 第一次建表时记下起点，之前创建的提现单不处理
    this.db.prepare(`INSERT OR IGNORE INTO withdraw_flow_meta (k, v) VALUES ('since_ts', ?)`).run(String(Date.now()))
  }

  public sinceTs(): number {
    const row: any = this.db.prepare(`SELECT v FROM withdraw_flow_meta WHERE k = 'since_ts'`).get()
    return Number(row?.v) || Date.now()
  }

  /** 还没查过（或失败次数没到上限）的新提现单，按提现时间先后 */
  public listPending(limit: number): WithdrawFlowPending[] {
    const rows: any[] = this.db
      .prepare(
        `SELECT w.order_key, w.user_id, w.user_account, w.create_time, w.create_ts, w.order_money, w.order_status_text,
                COALESCE(f.attempts, 0) AS attempts
         FROM withdraws w
         LEFT JOIN withdraw_flows f ON f.order_key = w.order_key
         WHERE w.create_ts >= ? AND w.user_id <> ''
           AND (f.order_key IS NULL OR (f.status = 'error' AND f.attempts < ?))
         ORDER BY w.create_ts ASC
         LIMIT ?`
      )
      .all(this.sinceTs(), MAX_ATTEMPTS, limit)
    return rows.map((r) => ({
      orderKey: String(r.order_key),
      userId: String(r.user_id),
      userAccount: String(r.user_account ?? ''),
      withdrawTime: String(r.create_time ?? ''),
      withdrawTs: Number(r.create_ts) || 0,
      withdrawAmount: Number(r.order_money) || 0,
      statusText: String(r.order_status_text ?? ''),
      attempts: Number(r.attempts) || 0,
    }))
  }

  /** 流水起点：本次提现之前最后一笔成功充值；没有就用注册时间 */
  public findStart(userId: string, withdrawTs: number): Omit<WithdrawFlowStart, 'startTime'> {
    const rc: any = this.db
      .prepare(
        `SELECT event_ts, actual_money FROM recharges
         WHERE user_id = ? AND is_success = 1 AND event_ts > 0 AND event_ts <= ?
         ORDER BY event_ts DESC LIMIT 1`
      )
      .get(userId, withdrawTs)
    if (rc) return { startTs: Number(rc.event_ts), startSource: 'recharge', lastRechargeAmount: Number(rc.actual_money) || 0 }
    const u: any = this.db.prepare(`SELECT register_ts FROM users WHERE user_id = ?`).get(userId)
    const regTs = Number(u?.register_ts) || 0
    if (regTs > 0 && regTs <= withdrawTs) return { startTs: regTs, startSource: 'register', lastRechargeAmount: 0 }
    return { startTs: 0, startSource: 'none', lastRechargeAmount: 0 }
  }

  public saveResult(r: WithdrawFlowResult): void {
    const p = r.pending
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO withdraw_flows
           (order_key, user_id, user_account, withdraw_time, withdraw_ts, withdraw_amount, withdraw_status_text,
            start_time, start_ts, start_source, last_recharge_amount, time_granularity,
            valid_bet, bet_amount, win_loss, game_count, report_json, status, error, attempts, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', '', ?, ?)`
        )
        .run(
          p.orderKey, p.userId, p.userAccount, p.withdrawTime, p.withdrawTs, p.withdrawAmount, p.statusText,
          r.start.startTime, r.start.startTs, r.start.startSource, r.start.lastRechargeAmount, r.granularity,
          r.validBet, r.betAmount, r.winLoss, r.games.length, r.report ? JSON.stringify(r.report) : '',
          p.attempts + 1, Date.now()
        )
      this.db.prepare(`DELETE FROM withdraw_flow_games WHERE order_key = ?`).run(p.orderKey)
      const stmt = this.db.prepare(
        `INSERT INTO withdraw_flow_games (order_key, idx, user_id, plat_name, bet_amount, valid_bet, win_loss, bet_count, raw_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      r.games.forEach((g, i) =>
        stmt.run(p.orderKey, i, p.userId, g.platName, g.betAmount, g.validBet, g.winLoss, g.betCount, JSON.stringify(g.raw))
      )
    })
  }

  public saveError(p: WithdrawFlowPending, start: WithdrawFlowStart | null, error: string): void {
    this.db
      .prepare(
        `INSERT INTO withdraw_flows
         (order_key, user_id, user_account, withdraw_time, withdraw_ts, withdraw_amount, withdraw_status_text,
          start_time, start_ts, start_source, last_recharge_amount, status, error, attempts, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'error', ?, 1, ?)
         ON CONFLICT(order_key) DO UPDATE SET
           status = 'error', error = excluded.error, attempts = withdraw_flows.attempts + 1, fetched_at = excluded.fetched_at`
      )
      .run(
        p.orderKey, p.userId, p.userAccount, p.withdrawTime, p.withdrawTs, p.withdrawAmount, p.statusText,
        start?.startTime ?? '', start?.startTs ?? 0, start?.startSource ?? '', start?.lastRechargeAmount ?? 0,
        error.slice(0, 500), Date.now()
      )
  }
}
