import type { DatabaseSync } from 'node:sqlite'
import { getRewardTypeLabel } from '../types'
import {
  ACTIVITY_COL_KEY_SQL,
  ACTIVITY_SPLIT_SON_TYPES,
  REWARD_NOT_TEST_SQL,
  RECHARGE_NOT_TEST_SQL,
  PATRON_NOT_TEST_SQL,
  DAILY_TASK_SPLIT_SON_TYPES,
  RECHARGE_GIFT_COL_KEY,
} from './reportAnalytics'

/** 活动领取拆出来的子类型名（和报表二的列名一致） */
const ACTIVITY_SON_LABELS: Record<number, string> = {
  8: '打码',
  11: '自定义活动',
  12: '抢红包活动',
  13: '签到活动',
  15: '救援金活动',
  16: '幸运注单活动',
  17: '分享转盘活动',
  52: '超级加倍',
  53: '天降宝箱',
  55: '回归彩金',
}

/**
 * VIP 领取（taskType=2）没有子类型，按来源文案（任务名，如「VIP领取 / VIP升级」）再拆成多行；
 * 打码（6-8）下面有好几个活动（每日投注、每周打码回馈…），也按任务名拆
 */
const SUB_SQL = `CASE WHEN task_type = 2 OR task_type = 6 AND task_son_type = 8 THEN task_name ELSE '' END`

/** 没拆的「活动领取」/ 拆出来的每日任务：行名要列出实际任务名，分组时顺便收集（省掉单独扫一遍） */
const NAMES_SQL = `json_group_array(DISTINCT CASE
  WHEN task_type = 6 AND task_son_type NOT IN (${ACTIVITY_SPLIT_SON_TYPES.join(',')})
    OR task_type = 10 AND task_son_type IN (${DAILY_TASK_SPLIT_SON_TYPES.join(',')})
  THEN task_name END)`

/** 领取时间落在 [startDate, endDate] 内：用字符串区间比较走 idx_rewards_cov_get（substr 会让索引失效） */
const GET_TIME_RANGE_SQL = `get_time >= ? AND get_time < ?`
const getTimeRangeArgs = (startDate: string, endDate: string) => [startDate, `${endDate}~`]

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
         WHERE is_success = 1 AND event_date >= ? AND event_date <= ? AND ${RECHARGE_NOT_TEST_SQL}`
      )
      .get(startDate, endDate)
    return Number(Number(row?.total ?? 0).toFixed(2))
  }

  /**
   * 按报表二的列拆分：活动领取拆出 6-11/12/13/15/17/52/53，任务中心-每日拆出 10-29/31/36，其余子类型并回大类；
   * 另加「笔笔充值笔笔送」（日运营报表的充值优惠）和养客
   * @param patronClaimed 养客的领取：区间内关闭的养客实际使用金额 / 会员数（和报表二同口径，由 ReportAnalytics 算好传进来）
   * @param rechargeGift 笔笔充值笔笔送：充值优惠合计 / 区间内充值会员数，充值时自动到账，赠送 = 领取
   */
  public getRewardAnalysis(
    startDate: string,
    endDate: string,
    patronClaimed?: { amount: number; users: number },
    rechargeGift?: { amount: number; users: number }
  ) {
    const rows: any[] = this.db
      .prepare(
        `SELECT
           ${ACTIVITY_COL_KEY_SQL} AS colKey,
           ${SUB_SQL} AS sub,
           COUNT(*) AS totalCount,
           SUM(CASE WHEN is_claimed = 1 THEN 1 ELSE 0 END) AS claimedCount,
           COUNT(DISTINCT user_account) AS uniqueUsers,
           COALESCE(SUM(prize_amount), 0) AS totalAmount,
           ${NAMES_SQL} AS names
         FROM rewards
         WHERE event_date >= ? AND event_date <= ? AND ${REWARD_NOT_TEST_SQL}
         GROUP BY colKey, sub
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
         WHERE op_type = 1 AND event_date >= ? AND event_date <= ? AND ${PATRON_NOT_TEST_SQL}`
      )
      .get(startDate, endDate)
    const patronTotal = Number(Number(patron?.totalAmount ?? 0).toFixed(2))
    const giftTotal = Number((rechargeGift?.amount ?? 0).toFixed(2))

    const grandTotal = rows.reduce((s, r) => s + Number(r.totalAmount ?? 0), 0) + patronTotal + giftTotal

    // 领取金额 / 领取人数：按领取时间（get_time）落在区间内算，前几天发、区间内领的也算
    const claimedRows: any[] = this.db
      .prepare(
        `SELECT ${ACTIVITY_COL_KEY_SQL} AS colKey,
                ${SUB_SQL} AS sub,
                COUNT(DISTINCT NULLIF(COALESCE(NULLIF(user_id, ''), user_account), '')) AS claimedUsers,
                COALESCE(SUM(prize_amount), 0) AS claimedAmount,
                ${NAMES_SQL} AS names
         FROM rewards
         WHERE is_claimed = 1 AND ${GET_TIME_RANGE_SQL} AND ${REWARD_NOT_TEST_SQL}
         GROUP BY colKey, sub`
      )
      .all(...getTimeRangeArgs(startDate, endDate))
    const keyOf = (r: any) => `${Number(r.colKey)}|${String(r.sub ?? '')}`
    const claimedByKey = new Map(claimedRows.map((r) => [keyOf(r), r]))
    // 区间内没发、只有领取的类型也要列出来
    for (const c of claimedRows) {
      if (!rows.some((r) => keyOf(r) === keyOf(c)))
        rows.push({ colKey: c.colKey, sub: c.sub, totalCount: 0, claimedCount: 0, uniqueUsers: 0, totalAmount: 0 })
    }

    // 没拆的「活动领取」/ 拆出来的每日任务，名字取库里实际的任务名（发放或领取在区间内，两个查询分组时已收集）
    const namesByKey = new Map<number, string[]>()
    for (const r of [...rows, ...claimedRows]) {
      let names: unknown[] = []
      try {
        names = r.names ? JSON.parse(String(r.names)) : []
      } catch {}
      for (const raw of names) {
        // 「活动领取 / 幸运转盘活动 / 幸运转盘」取最后一段，去掉「任务中心-」
        const name = String(raw ?? '').split('/').pop()!.trim().replace(/^任务中心-/, '')
        if (!name) continue
        const list = namesByKey.get(Number(r.colKey)) ?? []
        if (!list.includes(name)) list.push(name)
        namesByKey.set(Number(r.colKey), list)
      }
    }
    const labelOf = (colKey: number, sub: string) => {
      // VIP 领取按来源文案拆：「VIP领取 / VIP升级」→「VIP领取 · VIP升级」
      if (colKey === 2 && sub) return `VIP领取 · ${sub.split('/').pop()!.trim()} (2)`
      // 打码按活动名拆：「活动领取 / 打码 / 每日投注」→「打码 · 每日投注」
      if (colKey === 608 && sub) return `打码 · ${sub.split('/').pop()!.trim()} (6-8)`
      const names = namesByKey.get(colKey) || []
      if (colKey === 6) return `活动领取（${names.length ? names.join('、') : '其他'}） (6)`
      if (colKey === 10) return '任务中心-每日（其他） (10)'
      if (colKey > 1000) return `${names.length ? names.join('、') : '每日任务'} (10-${colKey - 1000})`
      if (colKey > 600) return `${ACTIVITY_SON_LABELS[colKey - 600] || '活动领取'} (6-${colKey - 600})`
      return getRewardTypeLabel(colKey, 0)
    }

    const result = rows.map((r) => {
      const colKey = Number(r.colKey ?? 0)
      const taskType = colKey > 1000 ? 10 : colKey > 600 ? 6 : colKey
      const taskSonType = colKey > 1000 ? colKey - 1000 : colKey > 600 ? colKey - 600 : 0
      const totalCount = Number(r.totalCount ?? 0)
      const claimedCount = Number(r.claimedCount ?? 0)
      const uniqueUsers = Number(r.uniqueUsers ?? 0)
      const totalAmount = Number(Number(r.totalAmount ?? 0).toFixed(2))
      const c = claimedByKey.get(keyOf(r))
      return {
        /** 行的稳定键（时段对比按它配对；活动名列在 label 里，两段时间可能不同） */
        key: keyOf(r),
        taskType,
        taskSonType,
        label: labelOf(colKey, String(r.sub ?? '')),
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
        isRechargeGift: false,
      }
    })
    // 笔笔充值笔笔送：没有逐条记录，总记录数 / 已领取数前端显示 -
    if (rechargeGift) {
      const users = rechargeGift.users
      result.push({
        key: 'rechargeGift',
        taskType: RECHARGE_GIFT_COL_KEY,
        taskSonType: 0,
        label: '笔笔充值笔笔送 (充值优惠)',
        totalCount: 0,
        claimedCount: 0,
        claimRate: 1,
        uniqueUsers: users,
        totalAmount: giftTotal,
        avgPerUser: users > 0 ? Number((giftTotal / users).toFixed(2)) : 0,
        share: grandTotal > 0 ? giftTotal / grandTotal : 0,
        claimedAmount: giftTotal,
        claimedUsers: users,
        isPatron: false,
        isRechargeGift: true,
      })
    }
    const patronCount = Number(patron?.totalCount ?? 0)
    // 没有养客记录也列出来（金额 0），方便确认这一类有没有算进去
    {
      const uniqueUsers = Number(patron?.uniqueUsers ?? 0)
      result.push({
        key: 'patron',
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
        isRechargeGift: false,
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
