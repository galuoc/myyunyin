import type { DatabaseSync } from 'node:sqlite'
import type { DailyOpReportRepository } from '../repositories/dailyOpReportRepository'
import type { FirstDepositPatronSnapshotRepository } from '../repositories/firstDepositPatronSnapshotRepository'

/**
 * 四表汇总报表与首充养客分析（依赖日运营报表）
 */
/** 活动领取（taskType=6）里单独成列的子类型 taskSonType：52 超级加倍、53 天降宝箱，以及打码 / 自定义 / 抢红包 / 签到 / 救援金 / 幸运注单 / 分享转盘 / 回归彩金 */
export const ACTIVITY_SPLIT_SON_TYPES = [8, 11, 12, 13, 15, 16, 17, 52, 53, 55]
/** 任务中心-每日（taskType=10）里单独成列的子类型 taskSonType */
export const DAILY_TASK_SPLIT_SON_TYPES = [29, 31, 36]
/** 数据分类的列键：拆出来的子类型 = taskType × 100 + taskSonType（如 6-11 → 611、10-29 → 1029），其余 = taskType */
export const ACTIVITY_COL_KEY_SQL = `CASE
  WHEN task_type = 6 AND task_son_type IN (${ACTIVITY_SPLIT_SON_TYPES.join(',')}) THEN 600 + task_son_type
  WHEN task_type = 10 AND task_son_type IN (${DAILY_TASK_SPLIT_SON_TYPES.join(',')}) THEN 1000 + task_son_type
  ELSE task_type END`

/** rewards 排除测试会员（users.is_test = 1，含手动标的）；记录可能只有 ID 或只有账号，两个都比 */
export const REWARD_NOT_TEST_SQL = `user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
  AND user_account NOT IN (SELECT account FROM users WHERE is_test = 1 AND account <> '')`

/** recharges 排除测试会员：同样有 user_id / user_account 两列，口径同 rewards */
export const RECHARGE_NOT_TEST_SQL = REWARD_NOT_TEST_SQL

/** patrons 排除测试会员：会员 ID 在 account3d_id（patrons.user_id 不是会员 ID），账号有时也有，两个都比 */
export const PATRON_NOT_TEST_SQL = `TRIM(account3d_id) NOT IN (SELECT user_id FROM users WHERE is_test = 1)
  AND user_account NOT IN (SELECT account FROM users WHERE is_test = 1 AND account <> '')`

/** 数据分类里「笔笔充值笔笔送」（日运营报表的充值优惠 rechargeGift）的列键 */
export const RECHARGE_GIFT_COL_KEY = 900

export class ReportAnalytics {
  constructor(
    private readonly db: DatabaseSync,
    private readonly dailyOp: DailyOpReportRepository,
    private readonly patronSnapshots: FirstDepositPatronSnapshotRepository
  ) {}

  /**
   * 从本地 SQLite 聚合出与 Tab 3「4-Tab 运营报表」同口径的日运营、数据分类、4大充值渠道数据，
   * 用于在窗口 5 中与 Tab 3 缓存做逐日/逐项对账核验
   */
  public getFourTabLocalSummary(startDate: string, endDate: string) {
    // 1. 每日注册人数 & 首充人数（按首充时间当天统计，与 Tab3 首充口径对齐）
    const regRows: any[] = this.db
      .prepare(
        `SELECT register_date AS d, COUNT(*) AS registerCount
         FROM users
         WHERE is_test = 0 AND register_date >= ? AND register_date <= ?
         GROUP BY register_date`
      )
      .all(startDate, endDate)

    const firstDepRows: any[] = this.db
      .prepare(
        `SELECT substr(first_recharge_time, 1, 10) AS d,
                COUNT(*) AS firstDepositCount,
                COALESCE(SUM(first_recharge_amount), 0) AS firstDepositAmount
         FROM users
         WHERE is_test = 0 AND first_recharge_time != ''
           AND substr(first_recharge_time, 1, 10) >= ?
           AND substr(first_recharge_time, 1, 10) <= ?
         GROUP BY substr(first_recharge_time, 1, 10)`
      )
      .all(startDate, endDate)

    const rechargeDayRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                COUNT(*) AS orderCount,
                SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successCount,
                COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_account END) AS depositUsers,
                COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS totalDeposit
         FROM recharges
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    const withdrawDayRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                COUNT(*) AS orderCount,
                SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successCount,
                COUNT(DISTINCT CASE WHEN is_success = 1 THEN user_account END) AS withdrawUsers,
                COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS totalWithdraw
         FROM withdraws
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    const opReportRows = this.dailyOp.getRange(startDate, endDate)
    const opReportMap = new Map(opReportRows.map((r) => [r.reportDate, r]))

    const dateSet = new Set<string>()
    for (const r of regRows) if (r.d) dateSet.add(String(r.d))
    for (const r of firstDepRows) if (r.d) dateSet.add(String(r.d))
    for (const r of rechargeDayRows) if (r.d) dateSet.add(String(r.d))
    for (const r of withdrawDayRows) if (r.d) dateSet.add(String(r.d))
    for (const r of opReportRows) if (r.reportDate) dateSet.add(r.reportDate)

    const regMap = new Map(regRows.map((r) => [String(r.d), r]))
    const fdMap = new Map(firstDepRows.map((r) => [String(r.d), r]))
    const rcMap = new Map(rechargeDayRows.map((r) => [String(r.d), r]))
    const wdMap = new Map(withdrawDayRows.map((r) => [String(r.d), r]))

    const dailyOps = Array.from(dateSet)
      .sort((a, b) => b.localeCompare(a))
      .map((d) => {
        const totalDeposit = Number(Number(rcMap.get(d)?.totalDeposit ?? 0).toFixed(2))
        const totalWithdraw = Number(Number(wdMap.get(d)?.totalWithdraw ?? 0).toFixed(2))
        const diff = Number((totalDeposit - totalWithdraw).toFixed(2))
        const op = opReportMap.get(d)
        return {
          reportDate: d,
          registerCount: Number(regMap.get(d)?.registerCount ?? 0),
          firstDepositCount: Number(fdMap.get(d)?.firstDepositCount ?? 0),
          firstDepositAmount: Number(Number(fdMap.get(d)?.firstDepositAmount ?? 0).toFixed(2)),
          depositUsers: Number(rcMap.get(d)?.depositUsers ?? 0),
          depositOrders: Number(rcMap.get(d)?.successCount ?? 0),
          totalDeposit,
          withdrawUsers: Number(wdMap.get(d)?.withdrawUsers ?? 0),
          withdrawOrders: Number(wdMap.get(d)?.successCount ?? 0),
          totalWithdraw,
          depositWithdrawDiff: diff,
          surplusRate: totalDeposit > 0 ? diff / totalDeposit : 0,
          hasDailyOpReport: Boolean(op),
          currencyDesc: op?.currencyDesc || '印尼盾',
          accountBalance: op?.accountBalance ?? 0,
          balanceChange: op?.balanceChange ?? 0,
          channelLinkUniqueIpCount: op?.channelUniqueIp ?? 0,
          newAgents: op?.newAgents ?? 0,
          bigPlayers: op?.bigPlayers ?? 0,
          loginMembers: op?.loginMembers ?? 0,
          transferDeposit: op?.transferDeposit ?? 0,
          transferWithdraw: op?.transferWithdraw ?? 0,
          manualAdd: op?.manualAdd ?? 0,
          manualSub: op?.manualSub ?? 0,
          gameBetMembers: op?.gameBetMembers ?? 0,
          gameEffectiveBet: op?.gameEffectiveBet ?? 0,
          gameKillRate: op?.gameKillRate || '0.00%',
          gameProfitLoss: op?.gameProfitLoss ?? 0,
          gameBetSettlementNo: op?.gameBetSettlementNo ?? 0,
          gameCapital: op?.gameCapital ?? 0,
          betToDepositRatio: op?.betToDepositRatio ?? 0,
          commission: op?.commission ?? 0,
          giftTotal: op?.giftTotal ?? 0,
          activityRewards: op?.activityRewards ?? 0,
          vipBackwater: op?.vipBackwater ?? 0,
          vipRewards: op?.vipRewards ?? 0,
          rechargeGift: op?.rechargeGift ?? 0,
          firstRechargeAndRegisterUserCount: op?.firstRechargeAndRegisterCount ?? 0,
          rawUpdateTime: op?.rawUpdateTime || '',
          /** 人工调整（剔除异常会员输赢）：上面的游戏输赢 / 有效投注 / 杀率已经是调整后的 */
          opAdjustment: op?.adjustment ?? null,
        }
      })

    // 2. 数据分类（按日 + colKey 聚合，活动领取的子类型 6-xx 独立成键 600+xx，见 ACTIVITY_COL_KEY_SQL；人数按 user_id 去重）
    //    赠送金额 / 参与人数按发放（创建）那天；领取金额 / 领取人数按领取时间算在领取那天
    const rewardRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                ${ACTIVITY_COL_KEY_SQL} AS colKey,
                COUNT(DISTINCT NULLIF(COALESCE(NULLIF(user_id, ''), user_account), '')) AS participantCount,
                COALESCE(SUM(prize_amount), 0) AS prizeAmount
         FROM rewards
         WHERE event_date >= ? AND event_date <= ? AND ${REWARD_NOT_TEST_SQL}
         GROUP BY event_date, colKey`
      )
      .all(startDate, endDate)

    const catByDate = new Map<
      string,
      Record<number, { prizeAmount: number; claimedCount: number; participantCount: number; claimedAmount: number }>
    >()
    const cellOf = (d: string, colKey: number) => {
      if (!catByDate.has(d)) catByDate.set(d, {})
      const bucket = catByDate.get(d)!
      return (bucket[colKey] ??= { prizeAmount: 0, claimedCount: 0, participantCount: 0, claimedAmount: 0 })
    }
    for (const r of rewardRows) {
      const d = String(r.d || '')
      if (!d) continue
      const cell = cellOf(d, Number(r.colKey ?? 0))
      cell.prizeAmount = Number(Number(r.prizeAmount ?? 0).toFixed(2))
      cell.participantCount = Number(r.participantCount ?? 0)
    }

    // 领取金额 / 领取人数：按领取时间（get_time）算在领取那天，前几天发、这天领的也算这天
    const claimedRows: any[] = this.db
      .prepare(
        `SELECT substr(get_time, 1, 10) AS d,
                ${ACTIVITY_COL_KEY_SQL} AS colKey,
                COUNT(DISTINCT NULLIF(COALESCE(NULLIF(user_id, ''), user_account), '')) AS claimedCount,
                COALESCE(SUM(prize_amount), 0) AS claimedAmount
         FROM rewards
         WHERE is_claimed = 1 AND get_time != '' AND substr(get_time, 1, 10) >= ? AND substr(get_time, 1, 10) <= ?
           AND ${REWARD_NOT_TEST_SQL}
         GROUP BY d, colKey`
      )
      .all(startDate, endDate)
    for (const r of claimedRows) {
      const d = String(r.d || '')
      if (!d) continue
      const cell = cellOf(d, Number(r.colKey ?? 0))
      cell.claimedAmount = Number(Number(r.claimedAmount ?? 0).toFixed(2))
      cell.claimedCount = Number(r.claimedCount ?? 0)
    }

    // 合并本地 patrons 表的当日「手动开启 (op_type=1)」预设养客总额作为 taskType=15「养客」（人数按 userId 去重）
    const patronDayRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                COUNT(DISTINCT NULLIF(COALESCE(NULLIF(account3d_id, ''), NULLIF(user_id, ''), user_account), '')) AS cnt,
                COALESCE(SUM(preset_amount), 0) AS presetTotal
         FROM patrons
         WHERE op_type = 1 AND event_date >= ? AND event_date <= ? AND ${PATRON_NOT_TEST_SQL}
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    for (const pr of patronDayRows) {
      const d = String(pr.d || '')
      if (!d) continue
      const cell = cellOf(d, 15)
      cell.prizeAmount = Number(Number(pr.presetTotal ?? 0).toFixed(2))
      cell.participantCount = Number(pr.cnt ?? 0)
    }
    // 养客的领取金额 / 领取人数 = 这天关闭的养客实际使用金额 / 人数（和首存养客统计表同口径）
    for (const [d, v] of this.getPatronUsedByCloseDate(startDate, endDate)) {
      const cell = cellOf(d, 15)
      cell.claimedAmount = Number((v.first + v.second + v.third).toFixed(2))
      cell.claimedCount = v.users.size
    }
    // 笔笔充值笔笔送 = 日运营报表的「充值优惠」(rechargeGift)，充值时自动到账：赠送金额 = 领取金额；
    // 参与人数 / 领取人数 = 当日成功充值的全部会员
    for (const op of opReportRows) {
      const gift = Number(op.rechargeGift ?? 0)
      if (!op.reportDate || !gift) continue
      const cell = cellOf(op.reportDate, RECHARGE_GIFT_COL_KEY)
      const users = Number(rcMap.get(op.reportDate)?.depositUsers ?? 0)
      cell.prizeAmount = Number(gift.toFixed(2))
      cell.claimedAmount = cell.prizeAmount
      cell.claimedCount = users
      cell.participantCount = users
    }

    const dataCategories = Array.from(catByDate.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([reportDate, tasks]) => {
        const totalAmount = Number(
          Object.values(tasks)
            .reduce((s, v) => s + v.prizeAmount, 0)
            .toFixed(2)
        )
        const totalClaimedAmount = Number(
          Object.values(tasks)
            .reduce((s, v) => s + v.claimedAmount, 0)
            .toFixed(2)
        )
        return { reportDate, totalAmount, totalClaimedAmount, tasks }
      })

    // 3. 充值渠道按日聚合（与 Tab3 报表四对齐，渠道按实际订单动态生成）
    const chRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                tripartite_id AS tripartiteId,
                channel_name AS channelName,
                COUNT(*) AS orderCount,
                COALESCE(SUM(order_money), 0) AS orderAmount,
                SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successCount,
                COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS successAmount
         FROM recharges
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date, tripartite_id, channel_name`
      )
      .all(startDate, endDate)

    const chDates = new Set<string>()
    for (const r of chRows) if (r.d) chDates.add(String(r.d))

    // 渠道不写死：当天订单里出现的渠道都输出，同名渠道（忽略大小写）合并，渠道名为空时用 tripartiteId
    const rechargeChannels = Array.from(chDates)
      .sort((a, b) => b.localeCompare(a))
      .map((reportDate) => {
        const merged = new Map<
          string,
          { tripartiteId: string; channelName: string; orderCount: number; orderAmount: number; successCount: number; successAmount: number }
        >()
        for (const r of chRows) {
          if (String(r.d) !== reportDate) continue
          const tripartiteId = String(r.tripartiteId ?? '').trim()
          const channelName = String(r.channelName ?? '').trim() || tripartiteId || '未知渠道'
          const key = channelName.toUpperCase()
          const prev = merged.get(key) ?? {
            tripartiteId,
            channelName,
            orderCount: 0,
            orderAmount: 0,
            successCount: 0,
            successAmount: 0,
          }
          prev.orderCount += Number(r.orderCount ?? 0)
          prev.orderAmount += Number(r.orderAmount ?? 0)
          prev.successCount += Number(r.successCount ?? 0)
          prev.successAmount += Number(r.successAmount ?? 0)
          merged.set(key, prev)
        }
        const channels = Array.from(merged.values())
          .sort((a, b) => b.orderCount - a.orderCount)
          .map((c) => ({
            ...c,
            orderAmount: Number(c.orderAmount.toFixed(2)),
            successAmount: Number(c.successAmount.toFixed(2)),
            successRate: c.orderCount > 0 ? c.successCount / c.orderCount : 0,
          }))
        return { reportDate, channels }
      })

    // 首充养客统计直接读每日快照（每天 12:00 后生成昨天的数据，之后不再变动）
    // 三存养客金额、四存比例只有加这两项之后生成的快照才有，旧快照不重算（页面上显示 -）
    const firstDepositPatron = this.patronSnapshots.getRange(startDate, endDate)

    const newUserGiftCohort = this.getNewUserGiftCohort(startDate, endDate)
    // 养客 vs 非养客 留存对比：实时算，会随会员后续充值变化
    const patronRetention = this.getPatronRetention(startDate, endDate)

    // 「活动领取」列里剩下没拆的活动名（如 幸运转盘、首存），前端拼进列名
    const otherActivityNames = (
      this.db
        .prepare(
          `SELECT DISTINCT task_name AS name FROM rewards
           WHERE task_type = 6 AND task_son_type NOT IN (${ACTIVITY_SPLIT_SON_TYPES.join(',')})
             AND ((event_date >= ? AND event_date <= ?)
               OR (is_claimed = 1 AND get_time != '' AND substr(get_time, 1, 10) >= ? AND substr(get_time, 1, 10) <= ?))`
        )
        .all(startDate, endDate, startDate, endDate) as any[]
    )
      // 「活动领取 / 幸运转盘活动 / 幸运转盘」取最后一段
      .map((r) => String(r.name || '').split('/').pop()!.trim())
      .filter((v, i, arr) => v && arr.indexOf(v) === i)

    // 每日任务拆出来的列（10-29 / 10-31 / 10-36）实际的任务名，前端当列名（如「每日累计充值」）
    const splitColNames: Record<number, string[]> = {}
    for (const r of this.db
      .prepare(
        `SELECT DISTINCT 1000 + task_son_type AS colKey, task_name AS name FROM rewards
         WHERE task_type = 10 AND task_son_type IN (${DAILY_TASK_SPLIT_SON_TYPES.join(',')})
           AND ((event_date >= ? AND event_date <= ?)
             OR (is_claimed = 1 AND get_time != '' AND substr(get_time, 1, 10) >= ? AND substr(get_time, 1, 10) <= ?))`
      )
      .all(startDate, endDate, startDate, endDate) as any[]) {
      // 「任务中心-每日 / 任务中心-每日累计充值」取最后一段，去掉「任务中心-」
      const name = String(r.name || '').split('/').pop()!.trim().replace(/^任务中心-/, '')
      const list = (splitColNames[Number(r.colKey)] ??= [])
      if (name && !list.includes(name)) list.push(name)
    }

    return {
      dailyOps,
      dataCategories,
      rechargeChannels,
      firstDepositPatron,
      newUserGiftCohort,
      patronRetention,
      otherActivityNames,
      splitColNames,
    }
  }

  /**
   * 区间内笔笔充值笔笔送合计（优惠彩金类型拆解用，和报表二同口径）：
   * 金额 = 日运营报表「充值优惠」(rechargeGift) 之和；人数 = 区间内成功充值的会员（去重）
   */
  public getRechargeGiftTotal(startDate: string, endDate: string): { amount: number; users: number } {
    const amount = this.dailyOp.getRange(startDate, endDate).reduce((s, r) => s + Number(r.rechargeGift ?? 0), 0)
    const row: any = this.db
      .prepare(
        `SELECT COUNT(DISTINCT user_account) AS users FROM recharges
         WHERE is_success = 1 AND event_date >= ? AND event_date <= ?`
      )
      .get(startDate, endDate)
    return { amount: Number(amount.toFixed(2)), users: Number(row?.users ?? 0) }
  }

  /**
   * 新人赠送六存效果（按首存日期分组，实时计算，随用户后续充值持续变化）：
   * - 新人赠送 = rewards 中「任务中心-新人福利充值」（task_type=9），每人最多 5 次，在触发它的那笔充值后约 1 秒生成；
   *   并非每笔充值都触发（如金额不达标），所以「第 n 次赠送」不一定对应第 n 存
   * - 只算首存当天发放（创建）的新人赠送，之后几天发的不计入领赠送人数和分阶段漏斗的赠送列
   * - 统计对象 = 当天首存且当天至少触发过 1 次新人赠送的会员；第 n 存 = recharges 成功订单按时间排第 n 笔
   * - 赠送结束后的效果：五存→六存转化；领满 5 次赠送后是否还有新的充值
   */
  public getNewUserGiftCohort(startDate: string, endDate: string) {
    const MAX_STAGE = 6
    const FULL_GIFT_TIMES = 5

    const cohortUsers: any[] = this.db
      .prepare(
        `SELECT user_id, substr(first_recharge_time, 1, 10) AS d
         FROM users
         WHERE is_test = 0 AND first_recharge_ts > 0 AND first_recharge_time != ''
           AND substr(first_recharge_time, 1, 10) >= ? AND substr(first_recharge_time, 1, 10) <= ?`
      )
      .all(startDate, endDate)
    const dateOf = new Map<string, string>()
    for (const u of cohortUsers) if (u.user_id) dateOf.set(String(u.user_id), String(u.d))

    // 赠送只取首存当天发放的；充值发生在首存当天及以后，按 event_date >= startDate 收窄扫描范围
    const giftsByUser = new Map<string, { amount: number; claimed: boolean; ts: number }[]>()
    const giftRows: any[] = this.db
      .prepare(
        `SELECT user_id, prize_amount, is_claimed, event_ts, event_date
         FROM rewards
         WHERE event_date >= ? AND event_date <= ? AND task_type = 9 AND task_name LIKE '%新人福利充值%'
         ORDER BY event_ts ASC, record_key ASC`
      )
      .all(startDate, endDate)
    for (const g of giftRows) {
      const uid = String(g.user_id || '')
      if (dateOf.get(uid) !== String(g.event_date)) continue
      const arr = giftsByUser.get(uid) || []
      arr.push({ amount: Number(g.prize_amount ?? 0), claimed: Number(g.is_claimed) === 1, ts: Number(g.event_ts ?? 0) })
      giftsByUser.set(uid, arr)
    }

    const depsByUser = new Map<string, { amount: number; ts: number }[]>()
    const depRows: any[] = this.db
      .prepare(
        `SELECT user_id, actual_money, event_ts
         FROM recharges
         WHERE event_date >= ? AND is_success = 1
         ORDER BY event_ts ASC, order_key ASC`
      )
      .all(startDate)
    for (const r of depRows) {
      const uid = String(r.user_id || '')
      if (!giftsByUser.has(uid)) continue
      const arr = depsByUser.get(uid) || []
      arr.push({ amount: Number(r.actual_money ?? 0), ts: Number(r.event_ts ?? 0) })
      depsByUser.set(uid, arr)
    }

    const newStages = () =>
      Array.from({ length: MAX_STAGE }, (_, i) => ({
        stage: i + 1,
        depositUsers: 0,
        depositAmount: 0,
        giftUsers: 0,
        giftClaimedUsers: 0,
        giftClaimedAmount: 0,
      }))
    const byDate = new Map<
      string,
      { firstDepositCount: number; giftUserCount: number; fullGiftUsers: number; fullGiftThenDepositUsers: number; stages: ReturnType<typeof newStages> }
    >()
    const bucket = (d: string) => {
      let b = byDate.get(d)
      if (!b) {
        b = { firstDepositCount: 0, giftUserCount: 0, fullGiftUsers: 0, fullGiftThenDepositUsers: 0, stages: newStages() }
        byDate.set(d, b)
      }
      return b
    }

    for (const [uid, d] of dateOf) {
      const b = bucket(d)
      b.firstDepositCount++
      const gifts = giftsByUser.get(uid)
      if (!gifts) continue
      b.giftUserCount++
      gifts.forEach((g, i) => {
        const st = b.stages[Math.min(i, MAX_STAGE - 1)]
        st.giftUsers++
        if (g.claimed) {
          st.giftClaimedUsers++
          st.giftClaimedAmount += g.amount
        }
      })
      const deps = depsByUser.get(uid) || []
      deps.forEach((dp, i) => {
        const st = b.stages[Math.min(i, MAX_STAGE - 1)]
        if (i < MAX_STAGE) st.depositUsers++
        st.depositAmount += dp.amount
      })
      if (gifts.length >= FULL_GIFT_TIMES) {
        b.fullGiftUsers++
        const lastGiftTs = gifts[FULL_GIFT_TIMES - 1].ts
        if (deps.some((dp) => dp.ts > lastGiftTs)) b.fullGiftThenDepositUsers++
      }
    }

    const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10)
    return Array.from(byDate.entries())
      .sort((x, y) => y[0].localeCompare(x[0]))
      .map(([d, b]) => {
        const stages = b.stages.map((st) => ({
          ...st,
          depositAmount: Number(st.depositAmount.toFixed(2)),
          giftClaimedAmount: Number(st.giftClaimedAmount.toFixed(2)),
        }))
        return {
          targetDate: d,
          daysSince: Math.max(0, Math.round((Date.parse(today) - Date.parse(d)) / 86400000)),
          firstDepositCount: b.firstDepositCount,
          giftUserCount: b.giftUserCount,
          stages,
          fullGiftUsers: b.fullGiftUsers,
          fullGiftThenDepositUsers: b.fullGiftThenDepositUsers,
          giftClaimedAmount: Number(stages.reduce((s, x) => s + x.giftClaimedAmount, 0).toFixed(2)),
          totalDepositAmount: Number(stages.reduce((s, x) => s + x.depositAmount, 0).toFixed(2)),
          // 六存及以上的充值
          afterGiftDepositAmount: stages[MAX_STAGE - 1].depositAmount,
        }
      })
  }

  /**
   * 新人赠送六存效果 - 某首存日的会员明细（点击「首存人数」查看）：
   * 优惠发布 = 首存当天发放过「新人福利充值」赠送（与 getNewUserGiftCohort 口径一致）；存数 = 全部成功充值笔数
   */
  public getNewUserGiftCohortUsers(day: string) {
    const users: any[] = this.db
      .prepare(
        `SELECT user_id, account, register_time, register_channel, first_recharge_time, first_recharge_amount
         FROM users
         WHERE is_test = 0 AND first_recharge_ts > 0 AND substr(first_recharge_time, 1, 10) = ?
         ORDER BY first_recharge_time ASC`
      )
      .all(day)
    if (users.length === 0) return []
    const ids = new Set(users.map((u) => String(u.user_id)))

    // 按时间排序，第 n 条即「第 n 次赠送」（与分阶段漏斗同口径）
    const gifts = new Map<string, { count: number; claimedCount: number; claimedAmount: number; claims: boolean[] }>()
    const giftRows: any[] = this.db
      .prepare(
        `SELECT user_id, prize_amount, is_claimed FROM rewards
         WHERE event_date = ? AND task_type = 9 AND task_name LIKE '%新人福利充值%'
         ORDER BY event_ts ASC, record_key ASC`
      )
      .all(day)
    for (const g of giftRows) {
      const uid = String(g.user_id || '')
      if (!ids.has(uid)) continue
      const it = gifts.get(uid) || { count: 0, claimedCount: 0, claimedAmount: 0, claims: [] }
      it.count++
      it.claims.push(Number(g.is_claimed) === 1)
      if (Number(g.is_claimed) === 1) {
        it.claimedCount++
        it.claimedAmount += Number(g.prize_amount ?? 0)
      }
      gifts.set(uid, it)
    }

    const deps = new Map<string, { count: number; amount: number; lastTime: string }>()
    const depRows: any[] = this.db
      .prepare(
        `SELECT user_id, actual_money, create_time FROM recharges
         WHERE event_date >= ? AND is_success = 1
         ORDER BY event_ts ASC`
      )
      .all(day)
    for (const r of depRows) {
      const uid = String(r.user_id || '')
      if (!ids.has(uid)) continue
      const it = deps.get(uid) || { count: 0, amount: 0, lastTime: '' }
      it.count++
      it.amount += Number(r.actual_money ?? 0)
      it.lastTime = String(r.create_time || '')
      deps.set(uid, it)
    }

    return users.map((u) => {
      const uid = String(u.user_id)
      const g = gifts.get(uid)
      const d = deps.get(uid)
      return {
        userId: uid,
        account: String(u.account || ''),
        registerTime: String(u.register_time || ''),
        registerChannel: String(u.register_channel || ''),
        firstRechargeTime: String(u.first_recharge_time || ''),
        firstRechargeAmount: Number(u.first_recharge_amount ?? 0),
        giftCount: g?.count ?? 0,
        giftClaimedCount: g?.claimedCount ?? 0,
        giftClaimedAmount: Number((g?.claimedAmount ?? 0).toFixed(2)),
        // 第 1、2、3… 次赠送是否已领
        giftClaims: g?.claims ?? [],
        // 与 getNewUserGiftCohort 同口径：本地成功充值笔数（缺充值记录时为 0）
        depositCount: d?.count ?? 0,
        totalDeposit: Number((d?.amount ?? 0).toFixed(2)),
        lastDepositTime: d?.lastTime || '',
      }
    })
  }

  /**
   * 养客记录的编号 → 会员账号（小写）：有的记录带账号，同一个编号的其他记录就能借来用。
   * 106 从 2026-12-10 起 account3d_id 变成 15 位的另一种编号，不再等于会员 ID，只能靠账号对
   */
  private patronAccountMap(): Map<string, string> {
    const out = new Map<string, string>()
    for (const r of this.db
      .prepare(
        `SELECT TRIM(account3d_id) AS a3, MAX(TRIM(user_account)) AS acc FROM patrons
         WHERE TRIM(COALESCE(user_account, '')) != '' GROUP BY TRIM(account3d_id)`
      )
      .all() as any[])
      if (r.a3 && r.acc) out.set(String(r.a3), String(r.acc))
    return out
  }

  /**
   * 一天的养客记录建索引，拿首充会员去对：先按会员 ID（account3d_id = user_id），对不上再按账号。
   * 同一会员优先保留手动开启（op_type = 1）那条
   */
  private buildPatronMatcher(dayPatrons: any[], accOf: Map<string, string>) {
    const byId = new Map<string, any>()
    const byAcc = new Map<string, any>()
    const keep = (m: Map<string, any>, k: string, p: any) => {
      const prev = m.get(k)
      if (!prev || (Number(prev.op_type) !== 1 && Number(p.op_type) === 1)) m.set(k, p)
    }
    for (const p of dayPatrons) {
      const a3 = String(p.account3d_id || '').trim()
      if (a3) keep(byId, a3, p)
      const acc = (String(p.user_account || '').trim() || (a3 ? accOf.get(a3) || '' : '')).toLowerCase()
      if (acc) keep(byAcc, acc, p)
    }
    return (u: any): any =>
      byId.get(String(u.user_id || '').trim()) || byAcc.get(String(u.account || '').trim().toLowerCase())
  }

  /**
   * 养客 vs 非养客 留存对比（实时算，不进快照）：每个首充日期的首充会员分两组，
   * 养客 = 首充当天进过养客表（任意操作类型，匹配口径同统计表），其余为非养客。
   * 复充按充值成功日期（UTC+7）和首充日期的天数差算：当天复充 = 首充当天充了 2 笔及以上；
   * 次日 / 3 日内 / 7 日内 = 首充后第 1 天 / 第 1~3 天 / 第 1~7 天有成功充值；观察期还没过完的为 null
   */
  public getPatronRetention(startDate: string, endDate: string) {
    const users: any[] = this.db
      .prepare(
        `SELECT user_id, account, recharge_count, withdraw_count, total_recharge, net_diff,
                substr(first_recharge_time, 1, 10) AS fd
         FROM users
         WHERE first_recharge_ts >= ? AND first_recharge_ts < ?
           AND +is_test = 0 AND first_recharge_time != ''
           AND substr(first_recharge_time, 1, 10) >= ? AND substr(first_recharge_time, 1, 10) <= ?`
      )
      // 先用首充时间戳索引圈个大概（前后各放宽 1 天防时区差），再按日期文本精确筛
      .all(
        Date.parse(`${startDate}T00:00:00+07:00`) - 86400_000,
        Date.parse(`${endDate}T00:00:00+07:00`) + 2 * 86400_000,
        startDate,
        endDate
      )
    if (users.length === 0) return []

    const patronsByDate = new Map<string, any[]>()
    for (const p of this.db
      .prepare(
        `SELECT account3d_id, user_account, op_type, event_date FROM patrons WHERE event_date >= ? AND event_date <= ?`
      )
      .all(startDate, endDate) as any[]) {
      const arr = patronsByDate.get(String(p.event_date)) || []
      arr.push(p)
      patronsByDate.set(String(p.event_date), arr)
    }
    const accOf = this.patronAccountMap()

    // 每个会员每天的成功充值笔数
    const daysOf = new Map<string, Map<string, number>>()
    const ids = [...new Set(users.map((u) => String(u.user_id || '').trim()).filter(Boolean))]
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500)
      for (const r of this.db
        .prepare(
          `SELECT user_id, event_date AS d, COUNT(*) AS n FROM recharges
           WHERE is_success = 1 AND event_date >= ? AND user_id IN (${part.map(() => '?').join(',')})
           GROUP BY user_id, event_date`
        )
        .all(startDate, ...part) as any[]) {
        const m = daysOf.get(String(r.user_id)) || new Map<string, number>()
        m.set(String(r.d), Number(r.n) || 0)
        daysOf.set(String(r.user_id), m)
      }
    }

    const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
    const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400_000)
    const emptyGroup = () => ({
      users: 0,
      sameDayRepeat: 0,
      d1: 0 as number | null,
      d3: 0 as number | null,
      d7: 0 as number | null,
      deposit2: 0,
      deposit3: 0,
      deposit4: 0,
      withdrawUsers: 0,
      totalRechargeAmount: 0,
      netAmount: 0,
    })

    const usersByDate = new Map<string, any[]>()
    for (const u of users) {
      const arr = usersByDate.get(String(u.fd)) || []
      arr.push(u)
      usersByDate.set(String(u.fd), arr)
    }
    const out: any[] = []
    for (const fd of [...usersByDate.keys()].sort().reverse()) {
      const match = this.buildPatronMatcher(patronsByDate.get(fd) || [], accOf)
      // 观察期过完（那几天都已经结束）才算，否则 null
      const elapsed = dayDiff(fd, today) - 1
      const patron = emptyGroup()
      const nonPatron = emptyGroup()
      for (const u of usersByDate.get(fd)!) {
        const g = match(u) ? patron : nonPatron
        const days = daysOf.get(String(u.user_id || '').trim()) || new Map<string, number>()
        let d1 = false
        let d3 = false
        let d7 = false
        for (const [d, n] of days) {
          const k = dayDiff(fd, d)
          if (k === 1 && n > 0) d1 = true
          if (k >= 1 && k <= 3 && n > 0) d3 = true
          if (k >= 1 && k <= 7 && n > 0) d7 = true
        }
        const rc = Number(u.recharge_count ?? 0)
        g.users++
        if ((days.get(fd) || 0) >= 2) g.sameDayRepeat++
        if (d1) g.d1!++
        if (d3) g.d3!++
        if (d7) g.d7!++
        if (rc >= 2) g.deposit2++
        if (rc >= 3) g.deposit3++
        if (rc >= 4) g.deposit4++
        if (Number(u.withdraw_count ?? 0) >= 1) g.withdrawUsers++
        g.totalRechargeAmount += Number(u.total_recharge ?? 0)
        g.netAmount += Number(u.net_diff ?? 0)
      }
      for (const g of [patron, nonPatron]) {
        if (elapsed < 1) g.d1 = null
        if (elapsed < 3) g.d3 = null
        if (elapsed < 7) g.d7 = null
        g.totalRechargeAmount = Number(g.totalRechargeAmount.toFixed(2))
        g.netAmount = Number(g.netAmount.toFixed(2))
      }
      out.push({ targetDate: fd, patron, nonPatron })
    }
    return out
  }

  /**
   * 首存养客会员明细（点「首存养客人数」弹窗用，实时查，会员数据是最新的）：
   * 当天首充、当天进过养客表的会员（和统计表「首存养客人数」同一匹配口径：account3d_id = user_id，任意操作类型都算）
   * 附养客情况（手动开启次数 / 金额、最后状态）和充值情况（第 2、3 笔充值、最近充提）
   */
  public getFirstDepositPatronUsers(day: string) {
    const users: any[] = this.db
      .prepare(
        `SELECT user_id, account, channel_source, register_channel, register_time,
                first_recharge_time, first_recharge_amount, recharge_count, withdraw_count,
                total_recharge, total_withdraw, net_diff, balance, last_login_time
         FROM users
         WHERE is_test = 0 AND first_recharge_time != '' AND substr(first_recharge_time, 1, 10) = ?
         ORDER BY first_recharge_ts ASC`
      )
      .all(day)

    const used = this.getClosedAmountByOpen(day)
    const patrons = new Map<
      string,
      { type: string; openCount: number; presetAmount: number; usedAmount: number; openNotClosed: number; lastStatus: string; lastTime: string }
    >()
    const dayPatrons: any[] = []
    for (const p of this.db
      .prepare(
        `SELECT record_key, account3d_id, user_account, op_type, op_type_text, patron_type_text, preset_amount, save_time
         FROM patrons WHERE event_date = ? ORDER BY save_ts ASC, record_key ASC`
      )
      .all(day) as any[]) {
      dayPatrons.push(p)
      const uid = String(p.account3d_id || '').trim()
      if (!uid) continue
      const it = patrons.get(uid) || { type: '', openCount: 0, presetAmount: 0, usedAmount: 0, openNotClosed: 0, lastStatus: '', lastTime: '' }
      if (Number(p.op_type) === 1) {
        it.openCount++
        it.presetAmount += Number(p.preset_amount ?? 0)
        const u = used.get(String(p.record_key))
        if (u === undefined) it.openNotClosed++
        else it.usedAmount += u
        it.type = String(p.patron_type_text || it.type)
      }
      if (!it.type) it.type = String(p.patron_type_text || '')
      it.lastStatus = String(p.op_type_text || '')
      it.lastTime = String(p.save_time || '')
      patrons.set(uid, it)
    }

    // 先按会员 ID、再按账号对（106 的养客编号不再等于会员 ID）；记下每个会员对上的养客编号
    const match = this.buildPatronMatcher(dayPatrons, this.patronAccountMap())
    const a3Of = new Map<string, string>()
    const matched = users.filter((u) => {
      const p = match(u)
      if (p) a3Of.set(String(u.user_id || '').trim(), String(p.account3d_id || '').trim())
      return !!p
    })
    const ids = [...new Set(matched.map((u) => String(u.user_id)))]
    const recs = new Map<string, { money: number; time: string }[]>()
    const lastWd = new Map<string, string>()
    // 分批查，避免 SQL 参数太多
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500)
      const marks = part.map(() => '?').join(',')
      for (const r of this.db
        .prepare(
          `SELECT user_id, actual_money, complete_time, create_time FROM recharges
           WHERE is_success = 1 AND user_id IN (${marks}) ORDER BY event_ts ASC`
        )
        .all(...part) as any[]) {
        const uid = String(r.user_id)
        const arr = recs.get(uid) || []
        arr.push({ money: Number(r.actual_money ?? 0), time: String(r.complete_time || r.create_time || '') })
        recs.set(uid, arr)
      }
      for (const r of this.db
        .prepare(
          `SELECT user_id, MAX(event_ts) AS ts, complete_time, create_time FROM withdraws
           WHERE is_success = 1 AND user_id IN (${marks}) GROUP BY user_id`
        )
        .all(...part) as any[])
        lastWd.set(String(r.user_id), String(r.complete_time || r.create_time || ''))
    }

    return matched.map((u) => {
      const uid = String(u.user_id || '').trim()
      const p = patrons.get(a3Of.get(uid) || uid)!
      const list = recs.get(uid) || []
      return {
        userId: uid,
        account: String(u.account || ''),
        registerSource: String(u.channel_source || ''),
        registerChannel: String(u.register_channel || ''),
        registerTime: String(u.register_time || ''),
        firstRechargeTime: String(u.first_recharge_time || ''),
        firstRechargeAmount: Number(u.first_recharge_amount ?? 0),
        patronType: p.type,
        patronOpenCount: p.openCount,
        /** 当天开启的这几次养客关闭时的实际使用金额（还没关闭的不算） */
        patronOpenAmount: Number(p.usedAmount.toFixed(2)),
        patronPresetAmount: Number(p.presetAmount.toFixed(2)),
        patronNotClosedCount: p.openNotClosed,
        patronLastStatus: p.lastStatus,
        patronLastTime: p.lastTime,
        rechargeCount: Number(u.recharge_count ?? 0),
        withdrawCount: Number(u.withdraw_count ?? 0),
        totalRecharge: Number(u.total_recharge ?? 0),
        totalWithdraw: Number(u.total_withdraw ?? 0),
        netDiff: Number(u.net_diff ?? 0),
        balance: Number(u.balance ?? 0),
        secondRechargeTime: list[1]?.time ?? '',
        secondRechargeAmount: list[1]?.money ?? 0,
        thirdRechargeTime: list[2]?.time ?? '',
        thirdRechargeAmount: list[2]?.money ?? 0,
        lastRechargeTime: list[list.length - 1]?.time ?? '',
        lastWithdrawTime: lastWd.get(uid) ?? '',
        lastLoginTime: String(u.last_login_time || ''),
      }
    })
  }

  /**
   * 手动开启的实际使用金额：每个会员的第 n 次关闭（2 手动关闭 / 3 达成条件关闭 / 4 超时关闭）对应第 n 次手动开启，
   * 关闭记录的 gift_amount 就是这次养客实际用掉的金额（preset_amount 只是开启时的预设额度）。
   * 返回 开启记录 record_key → 实际使用金额；只含 fromDate 及以后开启、且已经关闭的（关闭可以在之后任何一天）
   */
  private getClosedAmountByOpen(fromDate: string) {
    const countsBefore = (types: string) =>
      new Map<string, number>(
        (
          this.db
            .prepare(
              `SELECT TRIM(account3d_id) AS uid, COUNT(*) AS n FROM patrons
               WHERE op_type IN (${types}) AND event_date < ? AND TRIM(COALESCE(account3d_id, '')) != ''
               GROUP BY TRIM(account3d_id)`
            )
            .all(fromDate) as any[]
        ).map((r) => [String(r.uid), Number(r.n) || 0])
      )
    const rowsFrom = (types: string) =>
      this.db
        .prepare(
          `SELECT record_key, TRIM(account3d_id) AS uid, gift_amount FROM patrons
           WHERE op_type IN (${types}) AND event_date >= ? AND TRIM(COALESCE(account3d_id, '')) != ''
           ORDER BY save_ts ASC, record_key ASC`
        )
        .all(fromDate) as any[]

    // 第 k 次开启的 record_key
    const openSeq = countsBefore('1')
    const openKey = new Map<string, string>()
    for (const r of rowsFrom('1')) {
      const k = (openSeq.get(r.uid) || 0) + 1
      openSeq.set(r.uid, k)
      openKey.set(`${r.uid}#${k}`, String(r.record_key))
    }
    const closeSeq = countsBefore('2,3,4')
    const out = new Map<string, number>()
    for (const r of rowsFrom('2,3,4')) {
      const k = (closeSeq.get(r.uid) || 0) + 1
      closeSeq.set(r.uid, k)
      const key = openKey.get(`${r.uid}#${k}`)
      if (key) out.set(key, Number(r.gift_amount ?? 0))
    }
    return out
  }

  /**
   * 养客实际使用金额按「关闭那天」汇总，再按配对的那次开启拆首存 / 二存 / 三存：
   * - 每个会员的第 n 次关闭（2 手动关闭 / 3 达成条件关闭 / 4 超时关闭）对应第 n 次手动开启，金额 = 关闭记录的 gift_amount
   * - 开启那天是该会员首充日、且是他第 1 次被开启 → 首存养客；第 3 次及以后 → 三存养客；其余 → 二存养客
   * 返回 关闭日期 → { first, second, third, users（这天关闭过养客的会员） }。昨天开、今天关的算今天；一直没关的不算。
   * 测试会员（users.is_test = 1，含手动标的）不算；第几次开启仍按全部记录排，排除只在最后一步
   * 注：养客记录从同步开始才有，更早被开启过的次数算不到
   */
  private getPatronUsedByCloseDate(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `WITH o AS (
           SELECT TRIM(account3d_id) AS uid, event_date AS d,
                  ROW_NUMBER() OVER (PARTITION BY TRIM(account3d_id) ORDER BY save_ts, record_key) AS k
           FROM patrons WHERE op_type = 1 AND TRIM(COALESCE(account3d_id, '')) != ''
         ), c AS (
           SELECT TRIM(account3d_id) AS uid, event_date AS d, gift_amount AS g,
                  ROW_NUMBER() OVER (PARTITION BY TRIM(account3d_id) ORDER BY save_ts, record_key) AS k,
                  (${PATRON_NOT_TEST_SQL}) AS notTest
           FROM patrons WHERE op_type IN (2, 3, 4) AND TRIM(COALESCE(account3d_id, '')) != ''
         )
         SELECT c.uid AS uid, c.d AS closeDate, c.g AS amount, o.k AS k, o.d AS openDate
         FROM c JOIN o ON o.uid = c.uid AND o.k = c.k
         WHERE c.d >= ? AND c.d <= ? AND c.notTest = 1`
      )
      .all(startDate, endDate)
    // 只有第 1 次开启要看开启那天是不是首充日；按主键分批查，避免逐行扫 users
    const fdDate = new Map<string, string>()
    const ids = [...new Set(rows.filter((r) => Number(r.k) === 1).map((r) => String(r.uid)))]
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500)
      for (const u of this.db
        .prepare(
          `SELECT user_id, substr(first_recharge_time, 1, 10) AS d FROM users
           WHERE is_test = 0 AND first_recharge_time != '' AND user_id IN (${part.map(() => '?').join(',')})`
        )
        .all(...part) as any[])
        fdDate.set(String(u.user_id).trim(), String(u.d))
    }
    // 按 ID 没找到的（106 从 12-10 起养客编号不再等于会员 ID），用养客记录里的会员账号再找
    const accOf = this.patronAccountMap()
    const byAcc = new Map<string, string[]>()
    for (const id of ids) {
      if (fdDate.has(id)) continue
      const acc = accOf.get(id)
      if (!acc) continue
      const arr = byAcc.get(acc) || []
      arr.push(id)
      byAcc.set(acc, arr)
    }
    const accs = [...byAcc.keys()]
    for (let i = 0; i < accs.length; i += 500) {
      const part = accs.slice(i, i + 500)
      for (const u of this.db
        .prepare(
          `SELECT account, substr(first_recharge_time, 1, 10) AS d FROM users
           WHERE account IN (${part.map(() => '?').join(',')}) AND is_test = 0 AND first_recharge_time != ''`
        )
        .all(...part) as any[])
        for (const id of byAcc.get(String(u.account)) || []) fdDate.set(id, String(u.d))
    }
    const out = new Map<string, { first: number; second: number; third: number; users: Set<string> }>()
    for (const r of rows) {
      const d = String(r.closeDate)
      const it = out.get(d) || { first: 0, second: 0, third: 0, users: new Set<string>() }
      it.users.add(String(r.uid))
      const amt = Number(r.amount ?? 0)
      const k = Number(r.k)
      if (k === 1 && fdDate.get(String(r.uid)) === String(r.openDate)) it.first += amt
      else if (k >= 3) it.third += amt
      else it.second += amt
      out.set(d, it)
    }
    return out
  }

  /** 区间内关闭的养客实际使用金额合计 / 会员数（优惠彩金类型拆解的养客领取用） */
  public getPatronClaimedTotal(startDate: string, endDate: string) {
    let amount = 0
    const users = new Set<string>()
    for (const v of this.getPatronUsedByCloseDate(startDate, endDate).values()) {
      amount += v.first + v.second + v.third
      for (const u of v.users) users.add(u)
    }
    return { amount: Number(amount.toFixed(2)), users: users.size }
  }

  /**
   * 为 [startDate, upToDate] 内还没有快照的日期生成首充养客统计快照，已有快照的日期不重算、不覆盖。
   * 各日期的指标互相独立，按区间一次计算后只取缺失日期写入。返回新写入的日期
   */
  public ensureFirstDepositPatronSnapshots(startDate: string, upToDate: string): string[] {
    if (startDate > upToDate) return []
    const existing = this.patronSnapshots.getDates(startDate, upToDate)
    const missing: string[] = []
    for (let d = startDate; d <= upToDate; d = nextDate(d)) {
      if (!existing.has(d)) missing.push(d)
    }
    if (missing.length === 0) return []
    const missingSet = new Set(missing)
    const items = this.getFirstDepositPatronAnalysis(missing[0], upToDate).filter((it) =>
      missingSet.has(it.targetDate)
    )
    this.patronSnapshots.insertMissing(items)
    return items.map((it) => it.targetDate)
  }

  /**
   * 纯本地 SQLite 计算「首充养客统计分析」（与 Tab3 FirstDepositPatronCard 同口径，毫秒级响应，无需远程拉取）：
   * - 首充人数/首充名单：users 表（first_recharge_time 当日，全渠道）
   * - 养客记录：patrons 表（UTC+7 event_date 当日，按 save_ts 排序）；进养客表的人数即养客人数。
   *   养客金额：当天关闭的养客实际使用金额，按配对的开启拆首存 / 二存 / 三存（见 getPatronUsedByCloseDate）
   * - 二存后首提明细：recharges + withdraws 本地成功流水直接比对时间
   * - 盈利表：充值来自 recharges、有效投注来自 daily_op_reports、活动彩金来自 rewards（已排除测试层级）
   */
  public getFirstDepositPatronAnalysis(startDate: string, endDate: string) {
    // 1. 拉取区间内每日首充会员
    const firstDepUsers: any[] = this.db
      .prepare(
        `SELECT user_id, account, channel_source, register_channel, register_source,
                register_time, first_recharge_time, first_recharge_amount,
                recharge_count, withdraw_count, total_recharge, total_withdraw,
                net_diff, balance, last_login_time,
                substr(first_recharge_time, 1, 10) AS fd_date
         FROM users
         WHERE is_test = 0 AND first_recharge_time != ''
           AND substr(first_recharge_time, 1, 10) >= ?
           AND substr(first_recharge_time, 1, 10) <= ?`
      )
      .all(startDate, endDate)

    // 2. 拉取区间内养客记录（按 save_ts 升序）
    const patronRows: any[] = this.db
      .prepare(
        `SELECT record_key, account3d_id, user_account, op_type, patron_type, patron_type_text,
                preset_amount, gift_amount, save_ts, event_date, save_time
         FROM patrons
         WHERE event_date >= ? AND event_date <= ?
         ORDER BY save_ts ASC, record_key ASC`
      )
      .all(startDate, endDate)

    // 3. 拉取区间内每日充值成功总额、活动彩金总额（已排除测试层级）、有效投注
    const depDayRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d,
                COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS totalDeposit
         FROM recharges
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    const rewardDayRows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, COALESCE(SUM(prize_amount), 0) AS totalPrize
         FROM rewards
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY event_date`
      )
      .all(startDate, endDate)

    const opDayRows = this.dailyOp.getRange(startDate, endDate)

    const depMap = new Map(depDayRows.map((r) => [String(r.d), Number(r.totalDeposit ?? 0)]))
    const rwMap = new Map(rewardDayRows.map((r) => [String(r.d), Number(r.totalPrize ?? 0)]))
    const opMap = new Map(opDayRows.map((r) => [r.reportDate, r]))

    const usersByDate = new Map<string, any[]>()
    for (const u of firstDepUsers) {
      const d = String(u.fd_date || '')
      if (!d) continue
      const arr = usersByDate.get(d) || []
      arr.push(u)
      usersByDate.set(d, arr)
    }

    const patronsByDate = new Map<string, any[]>()
    for (const p of patronRows) {
      const d = String(p.event_date || '')
      if (!d) continue
      const arr = patronsByDate.get(d) || []
      arr.push(p)
      patronsByDate.set(d, arr)
    }

    const dateSet = new Set<string>()
    for (const d of usersByDate.keys()) dateSet.add(d)
    for (const d of patronsByDate.keys()) dateSet.add(d)
    for (const d of depMap.keys()) dateSet.add(d)

    const recStmt = this.db.prepare(
      `SELECT actual_money, complete_time, create_time, event_ts
       FROM recharges
       WHERE is_success = 1 AND (user_account = ? OR (user_id != '' AND user_id = ?))
       ORDER BY event_ts ASC
       LIMIT 3`
    )
    const wdStmt = this.db.prepare(
      `SELECT actual_money, complete_time, create_time, event_ts
       FROM withdraws
       WHERE is_success = 1 AND (user_account = ? OR (user_id != '' AND user_id = ?))
       ORDER BY event_ts ASC
       LIMIT 1`
    )

    // 养客金额：按关闭那天汇总实际使用金额，按配对的开启拆首存 / 二存 / 三存
    const sortedDates = Array.from(dateSet).sort()
    const usedByCloseDate = this.getPatronUsedByCloseDate(startDate, endDate)

    const accOf = this.patronAccountMap()
    const results: any[] = []
    for (const targetDate of sortedDates.reverse()) {
      const dayUsers = usersByDate.get(targetDate) || []
      const dayPatrons = patronsByDate.get(targetDate) || []
      const firstDepositCount = dayUsers.length

      const firstDepositUserIds = new Set(dayUsers.map((u) => String(u.user_id || '').trim()))

      // 养客索引（account3d_id -> 优先 op_type=1）
      const patronUserMap = new Map<string, any>()
      for (const p of dayPatrons) {
        const uid = String(p.account3d_id || '').trim()
        if (!uid) continue
        const prev = patronUserMap.get(uid)
        if (!prev || (Number(prev.op_type) !== 1 && Number(p.op_type) === 1)) {
          patronUserMap.set(uid, p)
        }
      }

      const split = usedByCloseDate.get(targetDate) || { first: 0, second: 0, third: 0 }
      const presetGiftAmountTotal = Number(split.first.toFixed(2))
      const secondDepositPatronAmountTotal = Number(split.second.toFixed(2))
      const thirdDepositPatronAmountTotal = Number(split.third.toFixed(2))

      const matchedUsers: { user: any; patron: any }[] = []
      const unmatchedFirstDepositUsers: any[] = []
      // 先按会员 ID、再按账号对（106 从 12-10 起养客编号不再等于会员 ID）
      const matchPatron = this.buildPatronMatcher(dayPatrons, accOf)

      for (const u of dayUsers) {
        const uid = String(u.user_id || '').trim()
        const patron = matchPatron(u)
        if (patron) {
          matchedUsers.push({ user: u, patron })
        } else {
          unmatchedFirstDepositUsers.push({
            seq: unmatchedFirstDepositUsers.length + 1,
            userId: uid,
            account: String(u.account || '-'),
            registerSource: String(u.channel_source || u.register_source || '-'),
            registerChannelName: String(u.register_channel || u.channel_source || '-'),
            userTierName: '-',
            regTime: String(u.register_time || '-'),
            firstRechargeTime: String(u.first_recharge_time || '-'),
            firstRechargeMoney: Number(u.first_recharge_amount ?? 0).toFixed(2),
            rechargeTimes: Number(u.recharge_count ?? 0),
            withdrawTimes: Number(u.withdraw_count ?? 0),
            totalRecharge: Number(u.total_recharge ?? 0).toFixed(2),
            totalWithdraw: Number(u.total_withdraw ?? 0).toFixed(2),
            totalRechargeSubWithdraw: Number(u.net_diff ?? 0).toFixed(2),
            totalBet: '0.00',
            totalBalance: Number(u.balance ?? 0).toFixed(2),
            lastActiveTime: String(u.last_login_time || '-'),
          })
        }
      }

      const patronMatchedCount = matchedUsers.length
      let withdrawCount = 0
      let withdrawRedepositCount = 0
      let deposit2Count = 0
      let deposit3Count = 0
      let deposit4Count = 0
      const deposit2ThenWithdrawUsers: any[] = []

      for (const { user: u, patron } of matchedUsers) {
        const rc = Number(u.recharge_count ?? 0)
        const wc = Number(u.withdraw_count ?? 0)
        if (wc >= 1) withdrawCount++
        if (wc >= 1 && rc >= 2) withdrawRedepositCount++
        if (rc >= 2) deposit2Count++
        if (rc >= 3) deposit3Count++
        if (rc >= 4) deposit4Count++

        if (rc >= 2 && wc >= 1) {
          const acct = String(u.account || '')
          const uid = String(u.user_id || '')
          const recs: any[] = recStmt.all(acct, uid)
          const firstWd: any = wdStmt.get(acct, uid)
          if (recs.length >= 2 && firstWd) {
            const secondRec = recs[1]
            const secTs = Number(secondRec.event_ts ?? 0)
            const wdTs = Number(firstWd.event_ts ?? 0)
            if (secTs > 0 && wdTs >= secTs) {
              deposit2ThenWithdrawUsers.push({
                seq: deposit2ThenWithdrawUsers.length + 1,
                userId: uid,
                account: acct,
                channelSource: String(u.register_channel || u.channel_source || '-'),
                regTime: String(u.register_time || '-'),
                firstRechargeTime: String(u.first_recharge_time || '-'),
                firstRechargeMoney: Number(u.first_recharge_amount ?? 0).toFixed(2),
                secondRechargeTime: String(secondRec.complete_time || secondRec.create_time || '-'),
                secondRechargeMoney: Number(secondRec.actual_money ?? 0).toFixed(2),
                firstWithdrawTime: String(firstWd.complete_time || firstWd.create_time || '-'),
                firstWithdrawMoney: Number(firstWd.actual_money ?? 0).toFixed(2),
                rechargeTimes: rc,
                withdrawTimes: wc,
                totalRecharge: Number(u.total_recharge ?? 0).toFixed(2),
                totalWithdraw: Number(u.total_withdraw ?? 0).toFixed(2),
                patronSpeed: String(patron.patron_type_text || '-'),
              })
            }
          }
        }
      }

      const d2wCount = deposit2ThenWithdrawUsers.length
      const d2wRatio =
        firstDepositCount > 0 ? Number((d2wCount / firstDepositCount).toFixed(4)) : 0

      const metrics = {
        withdrawCount,
        withdrawRatio:
          patronMatchedCount > 0 ? Number((withdrawCount / patronMatchedCount).toFixed(4)) : 0,
        withdrawRedepositCount,
        withdrawRedepositRatio:
          withdrawCount > 0 ? Number((withdrawRedepositCount / withdrawCount).toFixed(4)) : 0,
        deposit2Count,
        deposit2Ratio:
          patronMatchedCount > 0 ? Number((deposit2Count / patronMatchedCount).toFixed(4)) : 0,
        deposit2ThenFirstWithdrawCount: d2wCount,
        deposit2ThenFirstWithdrawRatio: d2wRatio,
        deposit3Count,
        deposit3Ratio:
          patronMatchedCount > 0 ? Number((deposit3Count / patronMatchedCount).toFixed(4)) : 0,
        deposit4Count,
        deposit4Ratio:
          patronMatchedCount > 0 ? Number((deposit4Count / patronMatchedCount).toFixed(4)) : 0,
      }

      const totalDepositAmount = Number((depMap.get(targetDate) ?? 0).toFixed(2))
      const opRow = opMap.get(targetDate)
      const totalBetAmount = Number((opRow?.gameEffectiveBet ?? 0).toFixed(2))
      // 活动彩金优先使用「日运营报表 gift_total − 测试层级彩金 test_gift_total」，缺失日运营报表时回退本地 rewards
      const activityPrizeAmount = opRow
        ? Math.max(0, Number((opRow.giftTotal - Number(opRow.testGiftTotal ?? 0)).toFixed(2)))
        : Number((rwMap.get(targetDate) ?? 0).toFixed(2))
      const patronQuotaAmount = Number(
        (presetGiftAmountTotal + secondDepositPatronAmountTotal + thirdDepositPatronAmountTotal).toFixed(2)
      )
      const turnoverMultiple = totalDepositAmount > 0 ? totalBetAmount / totalDepositAmount : 0
      const gameProfitAmount = Number((totalBetAmount * 0.04).toFixed(2))
      const actualProfitAmount = Number(
        (gameProfitAmount - activityPrizeAmount - patronQuotaAmount).toFixed(2)
      )
      const profitRate = totalDepositAmount > 0 ? actualProfitAmount / totalDepositAmount : 0

      results.push({
        targetDate,
        firstDepositCount,
        registerTotalCount: firstDepositCount,
        patronManualOpenCount: patronMatchedCount,
        patronTotalCount: patronUserMap.size,
        presetGiftAmountTotal: Number(presetGiftAmountTotal.toFixed(2)),
        secondDepositPatronAmountTotal: Number(secondDepositPatronAmountTotal.toFixed(2)),
        thirdDepositPatronAmountTotal: Number(thirdDepositPatronAmountTotal.toFixed(2)),
        /** 养客金额口径：closeDay = 当天关闭的实际使用金额；旧快照没有这个字段 = 开启时的预设额度 */
        patronAmountBasis: 'closeDay',
        deposit2ThenFirstWithdrawCount: d2wCount,
        deposit2ThenFirstWithdrawRatio: d2wRatio,
        byRegisterOnly: metrics,
        profitSummary: {
          targetDate,
          totalDepositAmount,
          totalBetAmount,
          turnoverMultiple: Number(turnoverMultiple.toFixed(2)),
          activityPrizeAmount,
          patronQuotaAmount,
          secondPatronQuotaAmount: Number(secondDepositPatronAmountTotal.toFixed(2)),
          thirdPatronQuotaAmount: Number(thirdDepositPatronAmountTotal.toFixed(2)),
          gameProfitAmount,
          actualProfitAmount,
          profitRate,
        },
        deposit2ThenWithdrawUsers,
        unmatchedFirstDepositUsers,
      })
    }

    return results
  }
}

function nextDate(dateStr: string): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + 86400 * 1000).toISOString().slice(0, 10)
}
