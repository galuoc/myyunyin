import type { DatabaseSync } from 'node:sqlite'
import { getRewardTypeLabel } from '../types'

/**
 * 优惠类型分布与会员排行
 */
export class RankingAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  /** 区间成功充值总额（优惠彩金结构右上角「彩金占总充值」用） */
  public getRechargeTotal(startDate: string, endDate: string): number {
    const row: any = this.db
      .prepare(
        `SELECT COALESCE(SUM(actual_money), 0) AS total FROM recharges
         WHERE is_success = 1 AND event_date >= ? AND event_date <= ?`
      )
      .get(startDate, endDate)
    return Number(Number(row?.total ?? 0).toFixed(2))
  }

  /**
   * @param patronClaimed 养客的领取：区间内关闭的养客实际使用金额 / 会员数（和报表二同口径，由 ReportAnalytics 算好传进来）
   */
  public getRewardAnalysis(startDate: string, endDate: string, patronClaimed?: { amount: number; users: number }) {
    const rows: any[] = this.db
      .prepare(
        `SELECT
           task_type AS taskType,
           task_son_type AS taskSonType,
           COUNT(*) AS totalCount,
           SUM(CASE WHEN is_claimed = 1 THEN 1 ELSE 0 END) AS claimedCount,
           COUNT(DISTINCT user_account) AS uniqueUsers,
           COALESCE(SUM(prize_amount), 0) AS totalAmount
         FROM rewards
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY task_type, task_son_type
         ORDER BY totalAmount DESC`
      )
      .all(startDate, endDate)

    // 养客：patrons 表当日「手动开启 (op_type=1)」的预设养客金额，和运营报表的「养客」列同口径（人数按会员去重）
    const patron: any = this.db
      .prepare(
        `SELECT COUNT(*) AS totalCount,
                COUNT(DISTINCT NULLIF(COALESCE(NULLIF(account3d_id, ''), NULLIF(user_id, ''), user_account), '')) AS uniqueUsers,
                COALESCE(SUM(preset_amount), 0) AS totalAmount
         FROM patrons
         WHERE op_type = 1 AND event_date >= ? AND event_date <= ?`
      )
      .get(startDate, endDate)
    const patronTotal = Number(Number(patron?.totalAmount ?? 0).toFixed(2))

    const grandTotal = rows.reduce((s, r) => s + Number(r.totalAmount ?? 0), 0) + patronTotal

    // 领取金额 / 领取人数：按领取时间（get_time）落在区间内算，前几天发、区间内领的也算
    const claimedRows: any[] = this.db
      .prepare(
        `SELECT task_type AS taskType, task_son_type AS taskSonType,
                COUNT(DISTINCT NULLIF(COALESCE(NULLIF(user_id, ''), user_account), '')) AS claimedUsers,
                COALESCE(SUM(prize_amount), 0) AS claimedAmount
         FROM rewards
         WHERE is_claimed = 1 AND get_time != '' AND substr(get_time, 1, 10) >= ? AND substr(get_time, 1, 10) <= ?
         GROUP BY task_type, task_son_type`
      )
      .all(startDate, endDate)
    const claimedByKey = new Map(claimedRows.map((r) => [`${r.taskType}-${r.taskSonType}`, r]))
    // 区间内没发、只有领取的类型也要列出来
    for (const c of claimedRows) {
      if (!rows.some((r) => `${r.taskType}-${r.taskSonType}` === `${c.taskType}-${c.taskSonType}`))
        rows.push({ taskType: c.taskType, taskSonType: c.taskSonType, totalCount: 0, claimedCount: 0, uniqueUsers: 0, totalAmount: 0 })
    }

    const result = rows.map((r) => {
      const taskType = Number(r.taskType ?? 0)
      const taskSonType = Number(r.taskSonType ?? 0)
      const totalCount = Number(r.totalCount ?? 0)
      const claimedCount = Number(r.claimedCount ?? 0)
      const uniqueUsers = Number(r.uniqueUsers ?? 0)
      const totalAmount = Number(Number(r.totalAmount ?? 0).toFixed(2))
      const c = claimedByKey.get(`${r.taskType}-${r.taskSonType}`)
      return {
        taskType,
        taskSonType,
        label: getRewardTypeLabel(taskType, taskSonType),
        totalCount,
        claimedCount,
        claimRate: totalCount > 0 ? claimedCount / totalCount : 0,
        uniqueUsers,
        totalAmount,
        avgPerUser: uniqueUsers > 0 ? Number((totalAmount / uniqueUsers).toFixed(2)) : 0,
        share: grandTotal > 0 ? totalAmount / grandTotal : 0,
        claimedAmount: Number(Number(c?.claimedAmount ?? 0).toFixed(2)),
        claimedUsers: Number(c?.claimedUsers ?? 0),
        isPatron: false,
      }
    })
    const patronCount = Number(patron?.totalCount ?? 0)
    // 没有养客记录也列出来（金额 0），方便确认这一类有没有算进去
    {
      const uniqueUsers = Number(patron?.uniqueUsers ?? 0)
      result.push({
        taskType: 15,
        taskSonType: 0,
        label: '养客（手动开启预设金额）',
        totalCount: patronCount,
        // 养客没有领取的概念，已领取 / 领取率前端显示 -
        claimedCount: patronCount,
        claimRate: 1,
        uniqueUsers,
        totalAmount: patronTotal,
        avgPerUser: uniqueUsers > 0 ? Number((patronTotal / uniqueUsers).toFixed(2)) : 0,
        share: grandTotal > 0 ? patronTotal / grandTotal : 0,
        claimedAmount: Number((patronClaimed?.amount ?? 0).toFixed(2)),
        claimedUsers: patronClaimed?.users ?? 0,
        isPatron: true,
      })
      result.sort((a, b) => b.totalAmount - a.totalAmount)
    }
    return result
  }

  public getTopUsers(input: {
    startDate: string
    endDate: string
    sortBy?: 'recharge' | 'withdraw' | 'net' | 'reward'
    keyword?: string
    limit?: number
  }) {
    const { startDate, endDate, sortBy = 'recharge', keyword = '', limit = 100 } = input
    const safeLimit = Math.min(300, Math.max(10, Number(limit) || 100))
    const kw = keyword.trim()
    const kwLike = kw ? `%${kw}%` : ''

    const orderCol =
      sortBy === 'withdraw'
        ? 'withdrawAmount DESC'
        : sortBy === 'net'
          ? 'netDiff DESC'
          : sortBy === 'reward'
            ? 'rewardAmount DESC'
            : 'rechargeAmount DESC'

    const sql = `
      WITH r_agg AS (
        SELECT user_account,
               COUNT(*) AS rechargeCount,
               COALESCE(SUM(actual_money), 0) AS rechargeAmount
        FROM recharges
        WHERE is_success = 1 AND event_date >= ? AND event_date <= ?
        GROUP BY user_account
      ),
      w_agg AS (
        SELECT user_account,
               COUNT(*) AS withdrawCount,
               COALESCE(SUM(actual_money), 0) AS withdrawAmount
        FROM withdraws
        WHERE is_success = 1 AND event_date >= ? AND event_date <= ?
        GROUP BY user_account
      ),
      rw_agg AS (
        SELECT user_account,
               COUNT(*) AS rewardCount,
               COALESCE(SUM(prize_amount), 0) AS rewardAmount
        FROM rewards
        WHERE event_date >= ? AND event_date <= ?
        GROUP BY user_account
      ),
      all_accounts AS (
        SELECT user_account FROM r_agg
        UNION
        SELECT user_account FROM w_agg
        UNION
        SELECT user_account FROM rw_agg
      )
      SELECT
        a.user_account AS account,
        COALESCE(u.user_id, '') AS userId,
        COALESCE(u.channel_source, '') AS channelSource,
        COALESCE(u.vip_level, 0) AS vipLevel,
        COALESCE(u.register_time, '') AS registerTime,
        COALESCE(r.rechargeCount, 0) AS rechargeCount,
        COALESCE(r.rechargeAmount, 0) AS rechargeAmount,
        COALESCE(w.withdrawCount, 0) AS withdrawCount,
        COALESCE(w.withdrawAmount, 0) AS withdrawAmount,
        (COALESCE(r.rechargeAmount, 0) - COALESCE(w.withdrawAmount, 0)) AS netDiff,
        COALESCE(rw.rewardCount, 0) AS rewardCount,
        COALESCE(rw.rewardAmount, 0) AS rewardAmount
      FROM all_accounts a
      LEFT JOIN users u ON u.account = a.user_account
      LEFT JOIN r_agg r ON r.user_account = a.user_account
      LEFT JOIN w_agg w ON w.user_account = a.user_account
      LEFT JOIN rw_agg rw ON rw.user_account = a.user_account
      WHERE a.user_account != ''
        ${kw ? 'AND (a.user_account LIKE ? OR u.user_id LIKE ? OR u.channel_source LIKE ?)' : ''}
      ORDER BY ${orderCol}
      LIMIT ?
    `
    const params: any[] = [startDate, endDate, startDate, endDate, startDate, endDate]
    if (kw) params.push(kwLike, kwLike, kwLike)
    params.push(safeLimit)

    const rows: any[] = this.db.prepare(sql).all(...params)
    return rows.map((r) => ({
      account: String(r.account),
      userId: String(r.userId),
      channelSource: String(r.channelSource || '-'),
      vipLevel: Number(r.vipLevel ?? 0),
      registerTime: String(r.registerTime || '-'),
      rechargeCount: Number(r.rechargeCount ?? 0),
      rechargeAmount: Number(Number(r.rechargeAmount ?? 0).toFixed(2)),
      withdrawCount: Number(r.withdrawCount ?? 0),
      withdrawAmount: Number(Number(r.withdrawAmount ?? 0).toFixed(2)),
      netDiff: Number(Number(r.netDiff ?? 0).toFixed(2)),
      rewardCount: Number(r.rewardCount ?? 0),
      rewardAmount: Number(Number(r.rewardAmount ?? 0).toFixed(2)),
    }))
  }
}
