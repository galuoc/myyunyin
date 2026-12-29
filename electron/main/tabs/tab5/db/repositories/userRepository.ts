import type { DatabaseSync } from 'node:sqlite'
import type { Tab5UserRecord } from '../types'
import { withTransaction } from '../transaction'

/**
 * 会员表 users：写入、充提统计重算、按注册日计数
 */
export class UserRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsert(
    records: Tab5UserRecord[],
    snapshotAtMs?: number
  ): { insertedOrUpdated: number } {
    if (records.length === 0) return { insertedOrUpdated: 0 }
    const now = Date.now()
    const snapBase = snapshotAtMs && snapshotAtMs > 0 ? Math.floor(snapshotAtMs) : now
    const stmt = this.db.prepare(`
      INSERT INTO users (
        user_id, account, channel_source, register_channel, register_source,
        vip_level, currency, balance, total_recharge, total_withdraw, net_diff,
        recharge_count, withdraw_count, first_recharge_amount, first_recharge_time, first_recharge_ts,
        register_time, register_ts, register_date, last_login_time, last_active_ts,
        parent_account, agent_account, remark,
        snapshot_ts, base_total_recharge, base_total_withdraw,
        base_recharge_count, base_withdraw_count,
        base_first_recharge_amount, base_first_recharge_time, base_first_recharge_ts,
        updated_at, is_test
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        account = excluded.account,
        channel_source = excluded.channel_source,
        register_channel = excluded.register_channel,
        register_source = excluded.register_source,
        vip_level = excluded.vip_level,
        currency = excluded.currency,
        balance = excluded.balance,
        total_recharge = excluded.total_recharge,
        total_withdraw = excluded.total_withdraw,
        net_diff = excluded.net_diff,
        recharge_count = excluded.recharge_count,
        withdraw_count = excluded.withdraw_count,
        first_recharge_amount = excluded.first_recharge_amount,
        first_recharge_time = excluded.first_recharge_time,
        first_recharge_ts = excluded.first_recharge_ts,
        register_time = excluded.register_time,
        register_ts = excluded.register_ts,
        register_date = excluded.register_date,
        last_login_time = excluded.last_login_time,
        last_active_ts = excluded.last_active_ts,
        parent_account = excluded.parent_account,
        agent_account = excluded.agent_account,
        remark = excluded.remark,
        snapshot_ts = excluded.snapshot_ts,
        base_total_recharge = excluded.base_total_recharge,
        base_total_withdraw = excluded.base_total_withdraw,
        base_recharge_count = excluded.base_recharge_count,
        base_withdraw_count = excluded.base_withdraw_count,
        base_first_recharge_amount = excluded.base_first_recharge_amount,
        base_first_recharge_time = excluded.base_first_recharge_time,
        base_first_recharge_ts = excluded.base_first_recharge_ts,
        updated_at = excluded.updated_at,
        -- 手动标成测试的会员一直是测试
        is_test = CASE WHEN EXISTS (SELECT 1 FROM manual_test_users m WHERE m.user_id = excluded.user_id)
          THEN 1 ELSE excluded.is_test END
    `)
    // 快照里一笔充提都没有的会员：写入后立即用本地订单重算一次
    const emptySnapshotIds: string[] = []
    withTransaction(this.db, () => {
      for (const r of records) {
        // 快照水位取「本次接口/报表导出时间 / 最后活跃时间 / 首充时间」三者最大值，确保已计入快照的历史流水绝不重复累加。
        // 例外：快照里充值、提现都是 0（后台还没算进任何充提）时水位记 0，本地所有成功充提都要算。
        // 后台会员列表的最后活跃时间常比充值统计先更新：刚首充完就被同步到的会员，快照里充值还是 0，
        // 最后活跃时间却已是首充到账时间，水位落在首充上，这笔首充就既不在快照里、也不会被累加
        const emptySnapshot =
          !(r.rechargeCount > 0) && !(r.totalRecharge > 0) && !(r.firstRechargeAmount > 0) &&
          !(r.withdrawCount > 0) && !(r.totalWithdraw > 0)
        const snapshotTs = emptySnapshot ? 0 : Math.max(snapBase, r.lastActiveTs || 0, r.firstRechargeTs || 0)
        if (emptySnapshot && r.userId) emptySnapshotIds.push(r.userId)
        stmt.run(
          r.userId,
          r.account,
          r.channelSource,
          r.registerChannel,
          r.registerSource,
          r.vipLevel,
          r.currency,
          r.balance,
          r.totalRecharge,
          r.totalWithdraw,
          r.netDiff,
          r.rechargeCount,
          r.withdrawCount,
          r.firstRechargeAmount,
          r.firstRechargeTime,
          r.firstRechargeTs,
          r.registerTime,
          r.registerTs,
          r.registerDate,
          r.lastLoginTime,
          r.lastActiveTs,
          r.parentAccount,
          r.agentAccount,
          r.remark,
          snapshotTs,
          r.totalRecharge,
          r.totalWithdraw,
          r.rechargeCount,
          r.withdrawCount,
          r.firstRechargeAmount,
          r.firstRechargeTime,
          r.firstRechargeTs,
          now,
          r.isTest ? 1 : 0
        )
      }
    })
    // 充值单可能比会员先入库（当时找不到会员没重算），这里补算；本地没有订单的会员不会被改动
    if (emptySnapshotIds.length > 0) this.recomputeStats([], emptySnapshotIds)
    return { insertedOrUpdated: records.length }
  }

  /**
   * 根据快照水位 (snapshot_ts) 幂等重算指定会员的最新累计数据：
   * - 仅将 event_ts > users.snapshot_ts 且 is_success = 1 的充值/提现订单累加到 base_* 上
   * - 若接口快照时尚无首充 (base_first_recharge_amount <= 0)，自动取水位后最早一笔成功充值作为首充
   * - 无论隔几天打开、无论重复拉取多少次，均 100% 幂等，绝不重复计算
   */
  public recomputeStats(accounts: string[], userIds: string[] = []): number {
    const uniqAccounts = Array.from(new Set(accounts.map((a) => a.trim()).filter(Boolean)))
    const uniqIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)))
    if (uniqAccounts.length === 0 && uniqIds.length === 0) return 0

    const findByAccount = this.db.prepare(
      `SELECT user_id, account, snapshot_ts, last_active_ts, last_login_time,
              base_total_recharge, base_total_withdraw, base_recharge_count, base_withdraw_count,
              base_first_recharge_amount, base_first_recharge_time, base_first_recharge_ts
       FROM users WHERE account = ?`
    )
    const findByUid = this.db.prepare(
      `SELECT user_id, account, snapshot_ts, last_active_ts, last_login_time,
              base_total_recharge, base_total_withdraw, base_recharge_count, base_withdraw_count,
              base_first_recharge_amount, base_first_recharge_time, base_first_recharge_ts
       FROM users WHERE user_id = ?`
    )

    const targetUsers = new Map<string, any>()
    for (const acc of uniqAccounts) {
      const u: any = findByAccount.get(acc)
      if (u?.user_id) targetUsers.set(String(u.user_id), u)
    }
    for (const uid of uniqIds) {
      if (targetUsers.has(uid)) continue
      const u: any = findByUid.get(uid)
      if (u?.user_id) targetUsers.set(String(u.user_id), u)
    }
    if (targetUsers.size === 0) return 0

    const aggRechargeStmt = this.db.prepare(`
      SELECT COUNT(*) AS cnt,
             COALESCE(SUM(actual_money), 0) AS amt,
             COALESCE(MAX(event_ts), 0) AS maxTs
      FROM recharges
      WHERE is_success = 1
        AND event_ts > ?
        AND (user_account = ? OR (user_id != '' AND user_id = ?))
    `)
    const firstRechargeStmt = this.db.prepare(`
      SELECT actual_money, complete_time, create_time, event_ts
      FROM recharges
      WHERE is_success = 1
        AND event_ts > ?
        AND (user_account = ? OR (user_id != '' AND user_id = ?))
      ORDER BY event_ts ASC
      LIMIT 1
    `)
    const aggWithdrawStmt = this.db.prepare(`
      SELECT COUNT(*) AS cnt,
             COALESCE(SUM(actual_money), 0) AS amt,
             COALESCE(MAX(event_ts), 0) AS maxTs
      FROM withdraws
      WHERE is_success = 1
        AND event_ts > ?
        AND (user_account = ? OR (user_id != '' AND user_id = ?))
    `)
    const updateUserStmt = this.db.prepare(`
      UPDATE users SET
        total_recharge = ?,
        total_withdraw = ?,
        net_diff = ?,
        recharge_count = ?,
        withdraw_count = ?,
        first_recharge_amount = ?,
        first_recharge_time = ?,
        first_recharge_ts = ?,
        last_active_ts = ?,
        last_login_time = ?,
        updated_at = ?
      WHERE user_id = ?
    `)

    const formatTs = (ts: number) => {
      const d = new Date(ts + 7 * 3600 * 1000)
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
        d.getUTCHours()
      )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
    }

    const now = Date.now()
    let updatedCount = 0
    withTransaction(this.db, () => {
      for (const u of targetUsers.values()) {
        const uid = String(u.user_id)
        const acc = String(u.account || '')
        const snapTs = Number(u.snapshot_ts ?? 0)

        const rAgg: any = aggRechargeStmt.get(snapTs, acc, uid)
        const wAgg: any = aggWithdrawStmt.get(snapTs, acc, uid)

        const deltaRCount = Number(rAgg?.cnt ?? 0)
        const deltaRAmt = Number(rAgg?.amt ?? 0)
        const deltaWCount = Number(wAgg?.cnt ?? 0)
        const deltaWAmt = Number(wAgg?.amt ?? 0)

        const totalRecharge = Number((Number(u.base_total_recharge ?? 0) + deltaRAmt).toFixed(2))
        const totalWithdraw = Number((Number(u.base_total_withdraw ?? 0) + deltaWAmt).toFixed(2))
        const netDiff = Number((totalRecharge - totalWithdraw).toFixed(2))
        const rechargeCount = Number(u.base_recharge_count ?? 0) + deltaRCount
        const withdrawCount = Number(u.base_withdraw_count ?? 0) + deltaWCount

        let firstAmt = Number(u.base_first_recharge_amount ?? 0)
        let firstTime = String(u.base_first_recharge_time ?? '')
        let firstTs = Number(u.base_first_recharge_ts ?? 0)
        if (firstAmt <= 0 && deltaRCount > 0) {
          const fr: any = firstRechargeStmt.get(snapTs, acc, uid)
          if (fr) {
            firstAmt = Number(Number(fr.actual_money ?? 0).toFixed(2))
            firstTs = Number(fr.event_ts ?? 0)
            firstTime = String(fr.complete_time || fr.create_time || (firstTs ? formatTs(firstTs) : ''))
          }
        }

        const latestOrderTs = Math.max(Number(rAgg?.maxTs ?? 0), Number(wAgg?.maxTs ?? 0))
        let lastActiveTs = Number(u.last_active_ts ?? 0)
        let lastLoginTime = String(u.last_login_time ?? '')
        if (latestOrderTs > lastActiveTs) {
          lastActiveTs = latestOrderTs
          lastLoginTime = formatTs(latestOrderTs)
        }

        updateUserStmt.run(
          totalRecharge,
          totalWithdraw,
          netDiff,
          rechargeCount,
          withdrawCount,
          firstAmt,
          firstTime,
          firstTs,
          lastActiveTs,
          lastLoginTime,
          now,
          uid
        )
        updatedCount++
      }
    })
    return updatedCount
  }

  /**
   * 批量用本地 recharges 表最早一笔成功充值记录，补全所有缺少首充时间 (first_recharge_time) 的会员（如 Excel 导入的会员）
   */
  public backfillMissingFirstRechargeTimes(): number {
    const stmt = this.db.prepare(`
      WITH earliest AS (
        SELECT user_account,
               actual_money,
               COALESCE(NULLIF(complete_time, ''), create_time) AS first_time,
               event_ts AS first_ts,
               ROW_NUMBER() OVER (PARTITION BY user_account ORDER BY event_ts ASC) AS rn
        FROM recharges
        WHERE is_success = 1 AND user_account != '' AND event_ts > 0
      )
      UPDATE users
      SET
        first_recharge_amount = CASE
          WHEN first_recharge_amount > 0 THEN first_recharge_amount
          ELSE (SELECT e.actual_money FROM earliest e WHERE e.rn = 1 AND e.user_account = users.account)
        END,
        first_recharge_time = (SELECT e.first_time FROM earliest e WHERE e.rn = 1 AND e.user_account = users.account),
        first_recharge_ts = (SELECT e.first_ts FROM earliest e WHERE e.rn = 1 AND e.user_account = users.account),
        base_first_recharge_amount = CASE
          WHEN base_first_recharge_amount > 0 THEN base_first_recharge_amount
          ELSE (SELECT e.actual_money FROM earliest e WHERE e.rn = 1 AND e.user_account = users.account)
        END,
        base_first_recharge_time = CASE
          WHEN base_first_recharge_time != '' THEN base_first_recharge_time
          ELSE (SELECT e.first_time FROM earliest e WHERE e.rn = 1 AND e.user_account = users.account)
        END,
        base_first_recharge_ts = CASE
          WHEN base_first_recharge_ts > 0 THEN base_first_recharge_ts
          ELSE (SELECT e.first_ts FROM earliest e WHERE e.rn = 1 AND e.user_account = users.account)
        END
      WHERE (first_recharge_time = '' OR first_recharge_ts = 0)
        AND EXISTS (SELECT 1 FROM earliest e WHERE e.rn = 1 AND e.user_account = users.account)
    `)
    const res = stmt.run()
    return Number(res.changes ?? 0)
  }

  /** 按会员 ID 查账号（导入配送只有 ID 时补账号用），查不到的不在结果里 */
  public accountsByIds(ids: string[]): Map<string, string> {
    const out = new Map<string, string>()
    const list = [...new Set(ids.map((x) => String(x).trim()).filter(Boolean))]
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500)
      const rows: any[] = this.db
        .prepare(`SELECT user_id, account FROM users WHERE user_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk)
      for (const r of rows) if (r.account) out.set(String(r.user_id), String(r.account))
    }
    return out
  }

  /**
   * 手动把会员标成测试（只改本地库）：按会员 ID 或账号找，is_test = 1，并记进 manual_test_users，以后同步也不变
   */
  public markAsTest(keyword: string): { ok: boolean; error?: string; user?: { userId: string; account: string; wasTest: boolean } } {
    const kw = String(keyword || '').trim()
    if (!kw) return { ok: false, error: '请填写会员账号或 ID' }
    const u: any = this.db
      .prepare(`SELECT user_id, account, is_test FROM users WHERE user_id = ? OR account = ? LIMIT 1`)
      .get(kw, kw)
    if (!u) return { ok: false, error: `本地库里没有会员「${kw}」，请先同步会员` }
    const userId = String(u.user_id)
    const account = String(u.account || '')
    this.db.prepare(`UPDATE users SET is_test = 1 WHERE user_id = ?`).run(userId)
    this.db
      .prepare(
        `INSERT INTO manual_test_users (user_id, account, created_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET account = excluded.account`
      )
      .run(userId, account, Date.now())
    return { ok: true, user: { userId, account, wasTest: Number(u.is_test) === 1 } }
  }

  /**
   * users 按注册日期统计本地条数，与远端 registerStartTime/registerEndTime 口径一致
   */
  /** 含测试层级会员（与远端会员列表的 total 口径一致，用于对账） */
  public countByRegisterDay(startDate: string, endDate: string): number {
    const row: any = this.db
      .prepare(`SELECT COUNT(*) AS c FROM users WHERE register_date >= ? AND register_date <= ?`)
      .get(startDate, endDate)
    return Number(row?.c ?? 0)
  }
}
