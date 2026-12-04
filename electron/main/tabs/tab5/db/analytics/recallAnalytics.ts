import type { DatabaseSync } from 'node:sqlite'

/**
 * 召回赠送（超级加倍活动）：筛出首充过、但已经一段时间没充值 / 没登录的会员
 * - 最后充值时间：本地成功充值记录里最晚的一笔；本地没有记录（首充早于同步起点）就用首充时间，表格里标「早于本地记录」
 * - 最后登录时间：users.last_active_ts（后台「最后登录时间」）
 * - 天数两种算法：hours = 满 24 小时算一天；calendar = 按日历（UTC+7 自然日）差几天，昨天充的今天就是 1 天
 * - 近两天平均充值：最后一次充值那天和前一天（UTC+7 自然日）的成功充值，平均每笔金额；本地没有记录的用首充金额
 * - 赠送金额方案在前端按档位计算，这里只负责筛人和给出指标
 */

export interface RecallFilters {
  /** 距今未充值天数 ≥ */
  minNoRechargeDays?: number | null
  /** 距今未充值天数 ≤ */
  maxNoRechargeDays?: number | null
  /** 距今未登录天数 ≥ */
  minNoLoginDays?: number | null
  /** 距今未登录天数 ≤ */
  maxNoLoginDays?: number | null
  /** 天数算法：hours 满 24 小时算一天（默认）；calendar 按 UTC+7 日历日相差几天 */
  dayMode?: 'hours' | 'calendar'
  /** 累计充值 ≥ */
  minTotalRecharge?: number | null
  /** 只处理这段时间首充 / 注册的会员（YYYY-MM-DD，含首尾） */
  dateType?: 'firstRecharge' | 'register'
  startDate?: string | null
  endDate?: string | null
}

const isDate = (v: any): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

const MAX_ROWS = 50000
const DAY_MS = 86_400_000
/** 后台时间是 UTC+7，按这个算自然日 */
const TZ_MS = 7 * 3_600_000

const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export class RecallAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  public getRecallCandidates(filters: RecallFilters = {}, nowMs = Date.now()) {
    const where: string[] = []
    const params: any[] = []
    // hours：天数 = (现在 - 时间戳) / 一天，向下取整；calendar：今天的日期 - 那天的日期（UTC+7）
    const daysExpr = (col: string) =>
      filters.dayMode === 'calendar'
        ? `(CAST((? + ${TZ_MS}) / ${DAY_MS} AS INTEGER) - CAST((${col} + ${TZ_MS}) / ${DAY_MS} AS INTEGER))`
        : `CAST((? - ${col}) / ${DAY_MS} AS INTEGER)`
    const noRechargeDays = daysExpr('last_recharge_ts')
    const noLoginDays = daysExpr('last_login_ts')

    const minNR = num(filters.minNoRechargeDays)
    const maxNR = num(filters.maxNoRechargeDays)
    const minNL = num(filters.minNoLoginDays)
    const maxNL = num(filters.maxNoLoginDays)
    const minTR = num(filters.minTotalRecharge)
    if (minNR !== null) where.push(`${noRechargeDays} >= ?`), params.push(nowMs, minNR)
    if (maxNR !== null) where.push(`${noRechargeDays} <= ?`), params.push(nowMs, maxNR)
    // 没有登录时间的会员：只要设了「未登录 ≥」就算满足（从没登录过），设了「≤」则排除
    if (minNL !== null) where.push(`(last_login_ts IS NULL OR ${noLoginDays} >= ?)`), params.push(nowMs, minNL)
    if (maxNL !== null) where.push(`(last_login_ts IS NOT NULL AND ${noLoginDays} <= ?)`), params.push(nowMs, maxNL)
    if (minTR !== null) where.push(`total_recharge >= ?`), params.push(minTR)
    const dateCol = filters.dateType === 'register' ? 'register_date' : 'first_recharge_date'
    if (isDate(filters.startDate)) where.push(`${dateCol} >= ?`), params.push(filters.startDate)
    if (isDate(filters.endDate)) where.push(`${dateCol} <= ?`), params.push(filters.endDate)

    const sql = `
      WITH lr AS (
        SELECT user_id,
               MAX(COALESCE(NULLIF(complete_ts, 0), create_ts)) AS ts,
               COUNT(*) AS cnt
        FROM recharges
        WHERE is_success = 1
        GROUP BY user_id
      ),
      ra AS (
        SELECT r.user_id, SUM(r.actual_money) AS amt, COUNT(*) AS cnt
        FROM recharges r
        JOIN lr ON lr.user_id = r.user_id
        WHERE r.is_success = 1
          AND CAST((COALESCE(NULLIF(r.complete_ts, 0), r.create_ts) + ${TZ_MS}) / ${DAY_MS} AS INTEGER)
              >= CAST((lr.ts + ${TZ_MS}) / ${DAY_MS} AS INTEGER) - 1
        GROUP BY r.user_id
      ),
      base AS (
        SELECT
          u.user_id, u.account, u.register_channel, u.vip_level, u.register_time, u.register_date,
          substr(u.first_recharge_time, 1, 10) AS first_recharge_date,
          u.first_recharge_time, u.first_recharge_amount,
          COALESCE(u.total_recharge, 0) AS total_recharge,
          COALESCE(u.total_withdraw, 0) AS total_withdraw,
          COALESCE(u.recharge_count, 0) AS recharge_count,
          COALESCE(u.balance, 0) AS balance,
          u.last_login_time,
          NULLIF(u.last_active_ts, 0) AS last_login_ts,
          CASE WHEN lr.ts IS NULL THEN 1 ELSE 0 END AS recharge_from_first,
          ra.amt AS recent_amt, ra.cnt AS recent_cnt,
          COALESCE(lr.ts, NULLIF(u.first_recharge_ts, 0)) AS last_recharge_ts
        FROM users u
        LEFT JOIN lr ON lr.user_id = u.user_id
        LEFT JOIN ra ON ra.user_id = u.user_id
        WHERE u.is_test = 0 AND u.first_recharge_amount > 0
      )
      SELECT *,
             ${noRechargeDays} AS no_recharge_days,
             ${noLoginDays} AS no_login_days
      FROM base
      WHERE last_recharge_ts IS NOT NULL ${where.length ? `AND ${where.join(' AND ')}` : ''}
      ORDER BY (total_recharge - total_withdraw) DESC
      LIMIT ${MAX_ROWS + 1}`

    const raw: any[] = this.db.prepare(sql).all(nowMs, nowMs, ...params)
    const truncated = raw.length > MAX_ROWS
    const fmtTs = (ts: number | null) => {
      if (!ts) return ''
      // 后台时间是 UTC+7
      const d = new Date(Number(ts) + 7 * 3600_000)
      return d.toISOString().slice(0, 19).replace('T', ' ')
    }
    const rows = raw.slice(0, MAX_ROWS).map((r) => {
      const totalRecharge = Number(Number(r.total_recharge).toFixed(2))
      const totalWithdraw = Number(Number(r.total_withdraw).toFixed(2))
      const netDiff = Number((totalRecharge - totalWithdraw).toFixed(2))
      const recentCnt = Number(r.recent_cnt ?? 0)
      return {
        userId: String(r.user_id),
        account: String(r.account ?? ''),
        registerChannel: String(r.register_channel ?? ''),
        vipLevel: Number(r.vip_level ?? 0),
        registerTime: String(r.register_time ?? ''),
        firstRechargeTime: String(r.first_recharge_time ?? ''),
        firstRechargeAmount: Number(r.first_recharge_amount ?? 0),
        totalRecharge,
        totalWithdraw,
        rechargeCount: Number(r.recharge_count ?? 0),
        balance: Number(r.balance ?? 0),
        netDiff,
        /** 盈余率 = 充提差 / 累计充值（平台视角，正数 = 会员输了） */
        surplusRate: totalRecharge > 0 ? netDiff / totalRecharge : 0,
        lastRechargeTime: fmtTs(r.last_recharge_ts),
        lastRechargeFromFirst: Number(r.recharge_from_first) === 1,
        noRechargeDays: Number(r.no_recharge_days ?? 0),
        lastLoginTime: String(r.last_login_time ?? '') || fmtTs(r.last_login_ts),
        noLoginDays: r.last_login_ts ? Number(r.no_login_days ?? 0) : null,
        /** 最后充值那天 + 前一天的平均每笔充值；本地没有充值记录时用首充金额 */
        recentAvgRecharge:
          recentCnt > 0 ? Number((Number(r.recent_amt) / recentCnt).toFixed(2)) : Number(r.first_recharge_amount ?? 0),
        recentRechargeCount: recentCnt > 0 ? recentCnt : 1,
      }
    })
    return { rows, truncated, maxRows: MAX_ROWS, nowMs, dayMode: filters.dayMode === 'calendar' ? 'calendar' : 'hours' }
  }
}
