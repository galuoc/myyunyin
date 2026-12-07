import type { DatabaseSync } from 'node:sqlite'

/**
 * 概览与每日趋势统计
 */
export class OverviewAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  public getOverviewAnalytics(startDate: string, endDate: string) {
    const userRow: any = this.db
      .prepare(
        `SELECT COUNT(*) AS newUsers
         FROM users
         WHERE is_test = 0 AND register_date >= ? AND register_date <= ?`
      )
      .get(startDate, endDate)

    const firstDepRow: any = this.db
      .prepare(
        `SELECT
           COUNT(*) AS firstDepositUsers,
           COALESCE(SUM(first_recharge_amount), 0) AS firstDepositAmount
         FROM users
         WHERE is_test = 0 AND first_recharge_time != ''
           AND substr(first_recharge_time, 1, 10) >= ?
           AND substr(first_recharge_time, 1, 10) <= ?`
      )
      .get(startDate, endDate)

    const rechargeRow: any = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalOrders,
           SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successOrders,
           COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_account END) AS depositUsers,
           COALESCE(SUM(order_money), 0) AS totalOrderMoney,
           COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS successAmount
         FROM recharges
         WHERE event_date >= ? AND event_date <= ?`
      )
      .get(startDate, endDate)

    const withdrawRow: any = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalOrders,
           SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successOrders,
           COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_account END) AS withdrawUsers,
           COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS successAmount,
           COALESCE(SUM(CASE WHEN is_success = 1 THEN fee ELSE 0 END), 0) AS totalFee
         FROM withdraws
         WHERE event_date >= ? AND event_date <= ?`
      )
      .get(startDate, endDate)

    const rewardRow: any = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalRecords,
           SUM(CASE WHEN is_claimed = 1 THEN 1 ELSE 0 END) AS claimedRecords,
           COUNT(DISTINCT CASE WHEN is_claimed = 1 THEN user_account END) AS rewardUsers,
           COALESCE(SUM(CASE WHEN is_claimed = 1 THEN prize_amount ELSE 0 END), 0) AS claimedAmount,
           COALESCE(SUM(prize_amount), 0) AS totalPrizeAmount
         FROM rewards
         WHERE event_date >= ? AND event_date <= ?`
      )
      .get(startDate, endDate)

    // 养客：和运营报表「数据分类」的养客一致，取 patrons 里手动开启（op_type=1）的预设养客金额
    const patronRow: any = this.db
      .prepare(
        `SELECT
           COUNT(DISTINCT NULLIF(COALESCE(NULLIF(account3d_id, ''), NULLIF(user_id, ''), user_account), '')) AS patronUsers,
           COALESCE(SUM(preset_amount), 0) AS patronAmount
         FROM patrons
         WHERE op_type = 1 AND event_date >= ? AND event_date <= ?`
      )
      .get(startDate, endDate)

    const rechargeAmount = Number(rechargeRow?.successAmount ?? 0)
    const withdrawAmount = Number(withdrawRow?.successAmount ?? 0)
    const netDiff = Number((rechargeAmount - withdrawAmount).toFixed(2))
    const rewardOnlyAmount = Number(rewardRow?.totalPrizeAmount ?? 0)
    const patronAmount = Number(patronRow?.patronAmount ?? 0)
    // 优惠彩金总额 = 优惠明细 + 养客
    const rewardAmount = rewardOnlyAmount + patronAmount
    const totalRechargeOrders = Number(rechargeRow?.totalOrders ?? 0)
    const successRechargeOrders = Number(rechargeRow?.successOrders ?? 0)
    const totalWithdrawOrders = Number(withdrawRow?.totalOrders ?? 0)
    const successWithdrawOrders = Number(withdrawRow?.successOrders ?? 0)

    return {
      startDate,
      endDate,
      newUsers: Number(userRow?.newUsers ?? 0),
      firstDepositUsers: Number(firstDepRow?.firstDepositUsers ?? 0),
      firstDepositAmount: Number(Number(firstDepRow?.firstDepositAmount ?? 0).toFixed(2)),
      rechargeOrders: totalRechargeOrders,
      rechargeSuccessOrders: successRechargeOrders,
      rechargeSuccessRate:
        totalRechargeOrders > 0 ? successRechargeOrders / totalRechargeOrders : 0,
      rechargeUsers: Number(rechargeRow?.depositUsers ?? 0),
      rechargeAmount: Number(rechargeAmount.toFixed(2)),
      withdrawOrders: totalWithdrawOrders,
      withdrawSuccessOrders: successWithdrawOrders,
      withdrawSuccessRate:
        totalWithdrawOrders > 0 ? successWithdrawOrders / totalWithdrawOrders : 0,
      withdrawUsers: Number(withdrawRow?.withdrawUsers ?? 0),
      withdrawAmount: Number(withdrawAmount.toFixed(2)),
      withdrawFee: Number(Number(withdrawRow?.totalFee ?? 0).toFixed(2)),
      netDiff,
      surplusRate: rechargeAmount > 0 ? netDiff / rechargeAmount : 0,
      rewardRecords: Number(rewardRow?.totalRecords ?? 0),
      rewardClaimedRecords: Number(rewardRow?.claimedRecords ?? 0),
      rewardUsers: Number(rewardRow?.rewardUsers ?? 0),
      rewardAmount: Number(rewardAmount.toFixed(2)),
      /** 优惠明细（不含养客） */
      rewardOnlyAmount: Number(rewardOnlyAmount.toFixed(2)),
      /** 养客（手动开启的预设养客金额） */
      patronAmount: Number(patronAmount.toFixed(2)),
      patronUsers: Number(patronRow?.patronUsers ?? 0),
      rewardToDepositRatio: rechargeAmount > 0 ? rewardAmount / rechargeAmount : 0,
      dailyRebateStats: this.getDailyRebateToDepositStats(startDate, endDate, 7),
    }
  }

  /**
   * 统计近 N 日（默认最多 7 日）全体用户 vs 新用户（截至当天提现次数 <= 2 次）的每日充值、返水及返水占充值比例
   */
  public getDailyRebateToDepositStats(startDate: string, endDate: string, maxDays = 7) {
    const endMs = Date.parse(`${endDate}T00:00:00Z`)
    const minStartDate = Number.isFinite(endMs)
      ? new Date(endMs - (Math.max(1, maxDays) - 1) * 86400 * 1000).toISOString().slice(0, 10)
      : startDate
    const effectiveStart = startDate > minStartDate ? startDate : minStartDate

    const recRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, user_account AS acct, COALESCE(SUM(actual_money), 0) AS amt
         FROM recharges
         WHERE is_success = 1 AND event_date >= ? AND event_date <= ? AND user_account != ''
         GROUP BY event_date, user_account`
      )
      .all(effectiveStart, endDate)

    const rebRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, user_account AS acct, COALESCE(SUM(prize_amount), 0) AS amt
         FROM rewards
         WHERE task_type = 8 AND is_test = 0 AND event_date >= ? AND event_date <= ? AND user_account != ''
         GROUP BY event_date, user_account`
      )
      .all(effectiveStart, endDate)

    const userWdRows: any[] = this.db
      .prepare(`SELECT account, withdraw_count FROM users WHERE is_test = 0 AND withdraw_count > 0`)
      .all()
    const totalWdMap = new Map<string, number>()
    for (const u of userWdRows) {
      const a = String(u.account || '').trim().toLowerCase()
      if (a) totalWdMap.set(a, Number(u.withdraw_count ?? 0))
    }

    const wdAfterRows: any[] = this.db
      .prepare(
        `SELECT user_account AS acct, event_date AS d, COUNT(*) AS cnt
         FROM withdraws
         WHERE is_success = 1 AND event_date > ? AND user_account != ''
         GROUP BY user_account, event_date`
      )
      .all(effectiveStart)
    const wdDaysByUser = new Map<string, { d: string; cnt: number }[]>()
    for (const w of wdAfterRows) {
      const a = String(w.acct || '').trim().toLowerCase()
      if (!a) continue
      const arr = wdDaysByUser.get(a) || []
      arr.push({ d: String(w.d), cnt: Number(w.cnt ?? 0) })
      wdDaysByUser.set(a, arr)
    }

    const isNewUserOnDay = (acctLower: string, day: string): boolean => {
      const curTotal = totalWdMap.get(acctLower) ?? 0
      if (curTotal <= 2) return true
      const afterList = wdDaysByUser.get(acctLower)
      let afterCnt = 0
      if (afterList) {
        for (const item of afterList) {
          if (item.d > day) afterCnt += item.cnt
        }
      }
      return Math.max(0, curTotal - afterCnt) <= 2
    }

    interface DayAcc {
      date: string
      depositUsers: number
      depositAmount: number
      rebateUsers: number
      rebateAmount: number
      newDepositUsers: number
      newDepositAmount: number
      newRebateUsers: number
      newRebateAmount: number
      oldDepositUsers: number
      oldDepositAmount: number
      oldRebateUsers: number
      oldRebateAmount: number
    }

    const dayMap = new Map<string, DayAcc>()
    const getDay = (d: string): DayAcc => {
      let acc = dayMap.get(d)
      if (!acc) {
        acc = {
          date: d,
          depositUsers: 0,
          depositAmount: 0,
          rebateUsers: 0,
          rebateAmount: 0,
          newDepositUsers: 0,
          newDepositAmount: 0,
          newRebateUsers: 0,
          newRebateAmount: 0,
          oldDepositUsers: 0,
          oldDepositAmount: 0,
          oldRebateUsers: 0,
          oldRebateAmount: 0,
        }
        dayMap.set(d, acc)
      }
      return acc
    }

    for (const r of recRows) {
      const d = String(r.d || '')
      const acct = String(r.acct || '').trim().toLowerCase()
      const amt = Number(r.amt ?? 0)
      if (!d || !acct) continue
      const acc = getDay(d)
      acc.depositUsers++
      acc.depositAmount += amt
      if (isNewUserOnDay(acct, d)) {
        acc.newDepositUsers++
        acc.newDepositAmount += amt
      } else {
        acc.oldDepositUsers++
        acc.oldDepositAmount += amt
      }
    }

    for (const r of rebRows) {
      const d = String(r.d || '')
      const acct = String(r.acct || '').trim().toLowerCase()
      const amt = Number(r.amt ?? 0)
      if (!d || !acct) continue
      const acc = getDay(d)
      acc.rebateUsers++
      acc.rebateAmount += amt
      if (isNewUserOnDay(acct, d)) {
        acc.newRebateUsers++
        acc.newRebateAmount += amt
      } else {
        acc.oldRebateUsers++
        acc.oldRebateAmount += amt
      }
    }

    return Array.from(dayMap.values())
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, maxDays)
      .map((a) => {
        const depositAmount = Number(a.depositAmount.toFixed(2))
        const rebateAmount = Number(a.rebateAmount.toFixed(2))
        const newDepositAmount = Number(a.newDepositAmount.toFixed(2))
        const newRebateAmount = Number(a.newRebateAmount.toFixed(2))
        const oldDepositAmount = Number(a.oldDepositAmount.toFixed(2))
        const oldRebateAmount = Number(a.oldRebateAmount.toFixed(2))
        return {
          date: a.date,
          depositUsers: a.depositUsers,
          depositAmount,
          rebateUsers: a.rebateUsers,
          rebateAmount,
          rebateRatio: depositAmount > 0 ? rebateAmount / depositAmount : 0,
          newDepositUsers: a.newDepositUsers,
          newDepositAmount,
          newRebateUsers: a.newRebateUsers,
          newRebateAmount,
          newRebateRatio: newDepositAmount > 0 ? newRebateAmount / newDepositAmount : 0,
          oldDepositUsers: a.oldDepositUsers,
          oldDepositAmount,
          oldRebateUsers: a.oldRebateUsers,
          oldRebateAmount,
          oldRebateRatio: oldDepositAmount > 0 ? oldRebateAmount / oldDepositAmount : 0,
        }
      })
  }

  /**
   * 同时段对比：今天 0 点到现在，和昨天、上周同日 0 点到同一时刻（UTC+7）比，避免拿没过完的今天去比整天。
   * 字段和 getDailyTrends 每天一行一样
   */
  public getSameTimeCompare(nowMs = Date.now()) {
    const TZ = 7 * 3_600_000
    const DAY = 86_400_000
    const todayStart = Math.floor((nowMs + TZ) / DAY) * DAY - TZ
    const elapsed = nowMs - todayStart
    const period = (offsetDays: number) => {
      const start = todayStart - offsetDays * DAY
      return { date: new Date(start + TZ).toISOString().slice(0, 10), ...this.periodTotals(start, start + elapsed) }
    }
    return {
      cutoff: new Date(nowMs + TZ).toISOString().slice(11, 16),
      today: period(0),
      yesterday: period(1),
      lastWeek: period(7),
    }
  }

  /** [startTs, endTs) 之间的注册、充值、提现、优惠合计 */
  private periodTotals(startTs: number, endTs: number) {
    const u: any = this.db
      .prepare(
        `SELECT COUNT(*) AS newUsers,
                SUM(CASE WHEN first_recharge_amount > 0 AND first_recharge_ts > 0 AND first_recharge_ts < ? THEN 1 ELSE 0 END) AS firstDepositUsers
         FROM users WHERE is_test = 0 AND register_ts >= ? AND register_ts < ?`
      )
      .get(endTs, startTs, endTs)
    const money = (table: string) =>
      this.db
        .prepare(
          `SELECT COUNT(*) AS orders,
                  SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successOrders,
                  COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_account END) AS users,
                  COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS amount
           FROM ${table} WHERE event_ts >= ? AND event_ts < ?`
        )
        .get(startTs, endTs) as any
    const r = money('recharges')
    const w = money('withdraws')
    const rw: any = this.db
      .prepare(`SELECT COALESCE(SUM(prize_amount), 0) AS amount FROM rewards WHERE event_ts >= ? AND event_ts < ?`)
      .get(startTs, endTs)
    // 养客：和概览一致，手动开启（op_type=1）的预设养客金额
    const pt: any = this.db
      .prepare(`SELECT COALESCE(SUM(preset_amount), 0) AS amount FROM patrons WHERE op_type = 1 AND save_ts >= ? AND save_ts < ?`)
      .get(startTs, endTs)
    const rechargeAmt = Number(Number(r?.amount ?? 0).toFixed(2))
    const withdrawAmt = Number(Number(w?.amount ?? 0).toFixed(2))
    const rewardOnlyAmt = Number(Number(rw?.amount ?? 0).toFixed(2))
    const patronAmt = Number(Number(pt?.amount ?? 0).toFixed(2))
    // 优惠金额 = 优惠明细 + 养客
    const rewardAmt = Number((rewardOnlyAmt + patronAmt).toFixed(2))
    const netDiff = Number((rechargeAmt - withdrawAmt).toFixed(2))
    const rOrders = Number(r?.orders ?? 0)
    const wOrders = Number(w?.orders ?? 0)
    return {
      newUsers: Number(u?.newUsers ?? 0),
      firstDepositUsers: Number(u?.firstDepositUsers ?? 0),
      rechargeOrders: rOrders,
      rechargeSuccessOrders: Number(r?.successOrders ?? 0),
      rechargeSuccessRate: rOrders > 0 ? Number(r?.successOrders ?? 0) / rOrders : 0,
      rechargeUsers: Number(r?.users ?? 0),
      rechargeAmount: rechargeAmt,
      withdrawOrders: wOrders,
      withdrawSuccessOrders: Number(w?.successOrders ?? 0),
      withdrawSuccessRate: wOrders > 0 ? Number(w?.successOrders ?? 0) / wOrders : 0,
      withdrawUsers: Number(w?.users ?? 0),
      withdrawAmount: withdrawAmt,
      netDiff,
      surplusRate: rechargeAmt > 0 ? netDiff / rechargeAmt : 0,
      rewardAmount: rewardAmt,
      rewardOnlyAmount: rewardOnlyAmt,
      patronAmount: patronAmt,
      rewardRatio: rechargeAmt > 0 ? rewardAmt / rechargeAmt : 0,
    }
  }

  public getDailyTrends(startDate: string, endDate: string) {
    const userDays: any[] = this.db
      .prepare(
        `SELECT register_date AS d, COUNT(*) AS newUsers,
                SUM(CASE WHEN first_recharge_amount > 0 THEN 1 ELSE 0 END) AS firstDepositUsers
         FROM users
         WHERE is_test = 0 AND register_date >= ? AND register_date <= ?
         GROUP BY register_date`
      )
      .all(startDate, endDate)

    const rechargeDays: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                COUNT(*) AS orders,
                SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successOrders,
                COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_account END) AS users,
                COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS amount
         FROM recharges
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    const withdrawDays: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                COUNT(*) AS orders,
                SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successOrders,
                COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_account END) AS users,
                COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS amount
         FROM withdraws
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    const rewardDays: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                COUNT(*) AS records,
                COALESCE(SUM(prize_amount), 0) AS amount
         FROM rewards
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    // 养客：和概览一致，手动开启（op_type=1）的预设养客金额
    const patronDays: any[] = this.db
      .prepare(
        `SELECT event_date AS d, COALESCE(SUM(preset_amount), 0) AS amount
         FROM patrons
         WHERE op_type = 1 AND event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    const dateSet = new Set<string>()
    for (const r of userDays) if (r.d) dateSet.add(String(r.d))
    for (const r of rechargeDays) if (r.d) dateSet.add(String(r.d))
    for (const r of withdrawDays) if (r.d) dateSet.add(String(r.d))
    for (const r of rewardDays) if (r.d) dateSet.add(String(r.d))
    for (const r of patronDays) if (r.d) dateSet.add(String(r.d))

    const uMap = new Map(userDays.map((r) => [String(r.d), r]))
    const rMap = new Map(rechargeDays.map((r) => [String(r.d), r]))
    const wMap = new Map(withdrawDays.map((r) => [String(r.d), r]))
    const rwMap = new Map(rewardDays.map((r) => [String(r.d), r]))
    const ptMap = new Map(patronDays.map((r) => [String(r.d), r]))

    return Array.from(dateSet)
      .sort((a, b) => b.localeCompare(a))
      .map((d) => {
        const u = uMap.get(d)
        const r = rMap.get(d)
        const w = wMap.get(d)
        const rw = rwMap.get(d)
        const pt = ptMap.get(d)
        const rechargeAmt = Number(Number(r?.amount ?? 0).toFixed(2))
        const withdrawAmt = Number(Number(w?.amount ?? 0).toFixed(2))
        const rewardOnlyAmt = Number(Number(rw?.amount ?? 0).toFixed(2))
        const patronAmt = Number(Number(pt?.amount ?? 0).toFixed(2))
        // 优惠总额 = 优惠明细 + 养客
        const rewardAmt = Number((rewardOnlyAmt + patronAmt).toFixed(2))
        const netDiff = Number((rechargeAmt - withdrawAmt).toFixed(2))
        const rOrders = Number(r?.orders ?? 0)
        const rSucc = Number(r?.successOrders ?? 0)
        const wOrders = Number(w?.orders ?? 0)
        const wSucc = Number(w?.successOrders ?? 0)
        return {
          date: d,
          newUsers: Number(u?.newUsers ?? 0),
          firstDepositUsers: Number(u?.firstDepositUsers ?? 0),
          rechargeOrders: rOrders,
          rechargeSuccessOrders: rSucc,
          rechargeSuccessRate: rOrders > 0 ? rSucc / rOrders : 0,
          rechargeUsers: Number(r?.users ?? 0),
          rechargeAmount: rechargeAmt,
          withdrawOrders: wOrders,
          withdrawSuccessOrders: wSucc,
          withdrawSuccessRate: wOrders > 0 ? wSucc / wOrders : 0,
          withdrawUsers: Number(w?.users ?? 0),
          withdrawAmount: withdrawAmt,
          netDiff,
          surplusRate: rechargeAmt > 0 ? netDiff / rechargeAmt : 0,
          rewardAmount: rewardAmt,
          rewardOnlyAmount: rewardOnlyAmt,
          patronAmount: patronAmt,
          rewardRatio: rechargeAmt > 0 ? rewardAmt / rechargeAmt : 0,
        }
      })
  }
}
