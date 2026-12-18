import type { DatabaseSync } from 'node:sqlite'
import type { Tab5RechargeRecord, Tab5WithdrawRecord } from '../types'
import { withTransaction } from '../transaction'

/**
 * 充值 recharges / 提现 withdraws 订单：写入与未完成订单复查
 */
export class OrderRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsertRecharges(records: Tab5RechargeRecord[]): {
    insertedOrUpdated: number
    statusChangedCount: number
    affectedAccounts: string[]
    affectedUserIds: string[]
  } {
    if (records.length === 0) {
      return {
        insertedOrUpdated: 0,
        statusChangedCount: 0,
        affectedAccounts: [],
        affectedUserIds: [],
      }
    }
    const now = Date.now()
    const checkStmt = this.db.prepare(
      `SELECT order_status, is_success, actual_money FROM recharges WHERE order_key = ?`
    )
    const stmt = this.db.prepare(`
      INSERT INTO recharges (
        order_key, order_no, user_id, user_account, order_status, order_status_text, is_success,
        tripartite_id, channel_name, order_money, actual_money, currency,
        create_time, create_ts, complete_time, complete_ts, event_ts, event_date, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_key) DO UPDATE SET
        order_no = CASE WHEN excluded.order_no != '' THEN excluded.order_no ELSE recharges.order_no END,
        user_id = excluded.user_id,
        user_account = excluded.user_account,
        order_status = excluded.order_status,
        order_status_text = excluded.order_status_text,
        is_success = excluded.is_success,
        tripartite_id = excluded.tripartite_id,
        channel_name = excluded.channel_name,
        order_money = excluded.order_money,
        actual_money = excluded.actual_money,
        currency = excluded.currency,
        create_time = excluded.create_time,
        create_ts = excluded.create_ts,
        complete_time = excluded.complete_time,
        complete_ts = excluded.complete_ts,
        event_ts = excluded.event_ts,
        event_date = excluded.event_date,
        updated_at = excluded.updated_at
    `)
    let statusChangedCount = 0
    const affectedAccounts: string[] = []
    const affectedUserIds: string[] = []

    withTransaction(this.db, () => {
      for (const r of records) {
        const prev: any = checkStmt.get(r.orderKey)
        const isNewSuccess = !prev && r.isSuccess === 1
        const statusChanged =
          Boolean(prev) &&
          (Number(prev.order_status) !== r.orderStatus ||
            Number(prev.is_success) !== r.isSuccess ||
            Number(prev.actual_money) !== r.actualMoney)
        if (statusChanged) statusChangedCount++
        // 新增成功单，或订单状态/成功标记/金额发生变更（含 0→1 与 1→0），都需要重算对应会员累计数据
        if (isNewSuccess || statusChanged) {
          if (r.userAccount) affectedAccounts.push(r.userAccount)
          if (r.userId) affectedUserIds.push(r.userId)
        }
        stmt.run(
          r.orderKey,
          r.orderNo,
          r.userId,
          r.userAccount,
          r.orderStatus,
          r.orderStatusText,
          r.isSuccess,
          r.tripartiteId,
          r.channelName,
          r.orderMoney,
          r.actualMoney,
          r.currency,
          r.createTime,
          r.createTs,
          r.completeTime,
          r.completeTs,
          r.eventTs,
          r.eventDate,
          now
        )
      }
    })
    return {
      insertedOrUpdated: records.length,
      statusChangedCount,
      affectedAccounts,
      affectedUserIds,
    }
  }

  public upsertWithdraws(records: Tab5WithdrawRecord[]): {
    insertedOrUpdated: number
    statusChangedCount: number
    affectedAccounts: string[]
    affectedUserIds: string[]
  } {
    if (records.length === 0) {
      return {
        insertedOrUpdated: 0,
        statusChangedCount: 0,
        affectedAccounts: [],
        affectedUserIds: [],
      }
    }
    const now = Date.now()
    const checkStmt = this.db.prepare(
      `SELECT order_status, is_success, actual_money FROM withdraws WHERE order_key = ?`
    )
    const stmt = this.db.prepare(`
      INSERT INTO withdraws (
        order_key, order_no, user_id, user_account, order_status, order_status_text, is_success,
        tripartite_id, channel_name, withdraw_type, finance_withdraw_type, order_money, actual_money, fee, currency,
        create_time, create_ts, complete_time, complete_ts, event_ts, event_date, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_key) DO UPDATE SET
        order_no = CASE WHEN excluded.order_no != '' THEN excluded.order_no ELSE withdraws.order_no END,
        user_id = excluded.user_id,
        user_account = excluded.user_account,
        order_status = excluded.order_status,
        order_status_text = excluded.order_status_text,
        is_success = excluded.is_success,
        tripartite_id = excluded.tripartite_id,
        channel_name = excluded.channel_name,
        withdraw_type = excluded.withdraw_type,
        finance_withdraw_type = CASE WHEN excluded.finance_withdraw_type > 0 THEN excluded.finance_withdraw_type ELSE withdraws.finance_withdraw_type END,
        order_money = excluded.order_money,
        actual_money = excluded.actual_money,
        fee = excluded.fee,
        currency = excluded.currency,
        create_time = excluded.create_time,
        create_ts = excluded.create_ts,
        complete_time = excluded.complete_time,
        complete_ts = excluded.complete_ts,
        event_ts = excluded.event_ts,
        event_date = excluded.event_date,
        updated_at = excluded.updated_at
    `)
    let statusChangedCount = 0
    const affectedAccounts: string[] = []
    const affectedUserIds: string[] = []

    withTransaction(this.db, () => {
      for (const r of records) {
        const prev: any = checkStmt.get(r.orderKey)
        const isNewSuccess = !prev && r.isSuccess === 1
        const statusChanged =
          Boolean(prev) &&
          (Number(prev.order_status) !== r.orderStatus ||
            Number(prev.is_success) !== r.isSuccess ||
            Number(prev.actual_money) !== r.actualMoney)
        if (statusChanged) statusChangedCount++
        // 新增成功单，或订单状态/成功标记/金额发生变更（含 0→1 与 1→0 退单/驳回），都需要重算对应会员累计数据
        if (isNewSuccess || statusChanged) {
          if (r.userAccount) affectedAccounts.push(r.userAccount)
          if (r.userId) affectedUserIds.push(r.userId)
        }
        stmt.run(
          r.orderKey,
          r.orderNo,
          r.userId,
          r.userAccount,
          r.orderStatus,
          r.orderStatusText,
          r.isSuccess,
          r.tripartiteId,
          r.channelName,
          r.withdrawType,
          r.financeWithdrawType || 0,
          r.orderMoney,
          r.actualMoney,
          r.fee,
          r.currency,
          r.createTime,
          r.createTs,
          r.completeTime,
          r.completeTs,
          r.eventTs,
          r.eventDate,
          now
        )
      }
    })
    return {
      insertedOrUpdated: records.length,
      statusChangedCount,
      affectedAccounts,
      affectedUserIds,
    }
  }

  /**
   * 查出超过 minAgeMs (默认 60 分钟) 仍处于「支付中 / 审核中 / 补单中」且距离上次复查超过 cooldownMs 的充值或提现单
   */
  public getStalePending(
    source: 'recharges' | 'withdraws',
    minAgeMs = 60 * 60 * 1000,
    cooldownMs = 10 * 60 * 1000,
    limit = 20
  ): { orderKey: string; orderNo: string; userAccount: string; orderStatusText: string }[] {
    const now = Date.now()
    const createCutoff = now - minAgeMs
    const recheckCutoff = now - cooldownMs
    const pendingCond =
      source === 'recharges'
        ? `(order_status_text LIKE '%支付中%' OR order_status_text LIKE '%待支付%' OR order_status_text LIKE '%补单%' OR order_status_text LIKE '%审核中%' OR order_status IN (0, 1, 5, 12))`
        : `(order_status_text LIKE '%支付中%' OR order_status_text LIKE '%审核中%' OR order_status_text LIKE '%待审核%' OR order_status_text LIKE '%出款中%' OR order_status IN (0, 1, 4, 7))`

    const rows: any[] = this.db
      .prepare(
        `SELECT order_key, order_no, user_account, order_status_text
         FROM ${source}
         WHERE is_success = 0
           AND ${pendingCond}
           AND create_ts > 0
           AND create_ts <= ?
           AND updated_at <= ?
         ORDER BY updated_at ASC, create_ts DESC
         LIMIT ?`
      )
      .all(createCutoff, recheckCutoff, limit)

    return rows.map((r) => ({
      orderKey: String(r.order_key),
      orderNo: String(r.order_no || ''),
      userAccount: String(r.user_account || ''),
      orderStatusText: String(r.order_status_text || ''),
    }))
  }

  /**
   * 时间段 [startTs, endTs]（毫秒，含首尾）内的本地订单数，两种口径各数一遍：
   * byCreate 按下单时间，byEvent 按到账/完成时间（没有就用下单时间）。查缺补漏时和后台同一时间段的条数比
   */
  public countInTimeRange(
    source: 'recharges' | 'withdraws',
    startTs: number,
    endTs: number
  ): { byCreate: number; byEvent: number } {
    const byCreate: any = this.db
      .prepare(`SELECT COUNT(*) AS c FROM ${source} WHERE create_ts >= ? AND create_ts <= ?`)
      .get(startTs, endTs)
    const byEvent: any = this.db
      .prepare(`SELECT COUNT(*) AS c FROM ${source} WHERE event_ts >= ? AND event_ts <= ?`)
      .get(startTs, endTs)
    return { byCreate: Number(byCreate?.c ?? 0), byEvent: Number(byEvent?.c ?? 0) }
  }

  public touchUpdatedAt(source: 'recharges' | 'withdraws', orderKey: string): void {
    this.db
      .prepare(`UPDATE ${source} SET updated_at = ? WHERE order_key = ?`)
      .run(Date.now(), orderKey)
  }
}
