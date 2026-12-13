import type { DatabaseSync } from 'node:sqlite'

/**
 * 召回赠送（超级加倍活动）：筛出首充过、但已经一段时间没充值 / 没登录的会员
 * - 最后充值时间：本地成功充值记录里最晚的一笔；本地没有记录（首充早于同步起点）就用首充时间，表格里标「早于本地记录」
 * - 最后登录时间：users.last_active_ts（后台「最后登录时间」）
 * - 天数两种算法：hours = 满 24 小时算一天；calendar = 按日历（UTC+7 自然日）差几天，昨天充的今天就是 1 天
 * - 区间充值：填了 rechargeStartDate / rechargeEndDate 就只要这几天（UTC+7 充值日期，含首尾）有成功充值的会员，并给出区间内充值笔数和金额
 * - 充值日期：每个会员最近 RECHARGE_DATES_DAYS 天里每天的成功充值金额（UTC+7，日期:金额），给档位「按充值日期细分」用
 * - 近两天平均充值：最后一次充值那天和前一天（UTC+7 自然日）的成功充值，平均每笔金额；本地没有记录的用首充金额
 * - 最后充值日总额：最后一次充值那天（UTC+7 自然日）的成功充值合计；本地没有记录的用首充金额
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
  /** 只要这几天有成功充值的会员（YYYY-MM-DD，含首尾；只填一头 = 不限另一头） */
  rechargeStartDate?: string | null
  rechargeEndDate?: string | null
  /** 累计充值 ≥ */
  minTotalRecharge?: number | null
  /** 只处理这段时间首充 / 注册的会员（YYYY-MM-DD，含首尾） */
  dateType?: 'firstRecharge' | 'register'
  startDate?: string | null
  endDate?: string | null
}

const isDate = (v: any): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

const MAX_ROWS = 50000
/** 返回最近多少天的充值日期 */
const RECHARGE_DATES_DAYS = 120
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

    // 区间充值：按充值日期（event_date，UTC+7）统计；没填区间时是空表、不参与筛选
    const rangeParams: any[] = []
    const rangeConds: string[] = []
    if (isDate(filters.rechargeStartDate)) rangeConds.push('event_date >= ?'), rangeParams.push(filters.rechargeStartDate)
    if (isDate(filters.rechargeEndDate)) rangeConds.push('event_date <= ?'), rangeParams.push(filters.rechargeEndDate)
    const useRange = rangeConds.length > 0
    const rangeCte = useRange
      ? `SELECT user_id, SUM(actual_money) AS amt, COUNT(*) AS cnt
         FROM recharges
         WHERE is_success = 1 AND ${rangeConds.join(' AND ')}
         GROUP BY user_id`
      : `SELECT '' AS user_id, 0 AS amt, 0 AS cnt WHERE 0`
    if (useRange) where.push('range_cnt > 0')

    const datesFrom = new Date(nowMs + TZ_MS - RECHARGE_DATES_DAYS * DAY_MS).toISOString().slice(0, 10)

    const sql = `
      WITH rr AS (${rangeCte}),
      rd AS (
        SELECT user_id, GROUP_CONCAT(d || ':' || amt) AS dates
        FROM (
          SELECT user_id, event_date AS d, ROUND(SUM(actual_money), 2) AS amt
          FROM recharges
          WHERE is_success = 1 AND event_date >= ?
          GROUP BY user_id, event_date
          ORDER BY user_id, d
        )
        GROUP BY user_id
      ),
      wd AS (
        SELECT user_id, GROUP_CONCAT(d || ':' || amt) AS dates
        FROM (
          SELECT user_id, event_date AS d, ROUND(SUM(order_money), 2) AS amt
          FROM withdraws
          WHERE is_success = 1 AND event_date >= ?
          GROUP BY user_id, event_date
          ORDER BY user_id, d
        )
        GROUP BY user_id
      ),
      lr AS (
        SELECT user_id,
               MAX(COALESCE(NULLIF(complete_ts, 0), create_ts)) AS ts,
               COUNT(*) AS cnt
        FROM recharges
        WHERE is_success = 1
        GROUP BY user_id
      ),
      ra AS (
        SELECT r.user_id, SUM(r.actual_money) AS amt, COUNT(*) AS cnt,
               SUM(CASE WHEN CAST((COALESCE(NULLIF(r.complete_ts, 0), r.create_ts) + ${TZ_MS}) / ${DAY_MS} AS INTEGER)
                             = CAST((lr.ts + ${TZ_MS}) / ${DAY_MS} AS INTEGER) THEN r.actual_money ELSE 0 END) AS last_day_amt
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
          ra.amt AS recent_amt, ra.cnt AS recent_cnt, ra.last_day_amt,
          COALESCE(rr.amt, 0) AS range_amt, COALESCE(rr.cnt, 0) AS range_cnt,
          COALESCE(rd.dates, '') AS recharge_dates,
          COALESCE(wd.dates, '') AS withdraw_dates,
          COALESCE(lr.ts, NULLIF(u.first_recharge_ts, 0)) AS last_recharge_ts
        FROM users u
        LEFT JOIN lr ON lr.user_id = u.user_id
        LEFT JOIN ra ON ra.user_id = u.user_id
        LEFT JOIN rr ON rr.user_id = u.user_id
        LEFT JOIN rd ON rd.user_id = u.user_id
        LEFT JOIN wd ON wd.user_id = u.user_id
        WHERE u.is_test = 0 AND u.first_recharge_amount > 0
      )
      SELECT *,
             ${noRechargeDays} AS no_recharge_days,
             ${noLoginDays} AS no_login_days
      FROM base
      WHERE last_recharge_ts IS NOT NULL ${where.length ? `AND ${where.join(' AND ')}` : ''}
      ORDER BY (total_recharge - total_withdraw) DESC
      LIMIT ${MAX_ROWS + 1}`

    const raw: any[] = this.db.prepare(sql).all(...rangeParams, datesFrom, datesFrom, nowMs, nowMs, ...params)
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
        /** 最后一次充值那天（UTC+7 自然日）的成功充值合计；本地没有充值记录时用首充金额 */
        lastDayRecharge:
          recentCnt > 0 ? Number(Number(r.last_day_amt ?? 0).toFixed(2)) : Number(r.first_recharge_amount ?? 0),
        /** 区间（rechargeStartDate ~ rechargeEndDate）内的成功充值；没填区间时为 0 */
        rangeRechargeCount: Number(r.range_cnt ?? 0),
        rangeRechargeAmount: Number(Number(r.range_amt ?? 0).toFixed(2)),
        /** 最近 RECHARGE_DATES_DAYS 天每天的成功充值：日期:金额，逗号分隔、从早到晚 */
        rechargeDates: String(r.recharge_dates ?? ''),
        /** 同期每天的成功提现：日期:金额（档位按时间段算充提差用） */
        withdrawDates: String(r.withdraw_dates ?? ''),
      }
    })
    return {
      rows,
      truncated,
      maxRows: MAX_ROWS,
      nowMs,
      dayMode: filters.dayMode === 'calendar' ? 'calendar' : 'hours',
      rechargeRange: useRange,
      rechargeDatesFrom: datesFrom,
      /** rechargeDates 带每天金额（日期:金额） */
      rechargeDateAmounts: true,
    }
  }
}
