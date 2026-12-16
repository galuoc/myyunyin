import type { DatabaseSync } from 'node:sqlite'
import type { Tab5RewardRecord } from '../types'
import { withTransaction } from '../transaction'

/**
 * 优惠明细 rewards：写入、按领取日计数（对账用）
 */
export class RewardRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * 写入并返回统计：inserted 本地原来没有的新记录；changed 已存在但领取状态/领取时间/金额发生变化的记录；
   * changedKeys 为这两类记录的主键。
   * keepClaimed：本地已领取、新数据却是未领取的记录整条跳过（导入的表格是导出那一刻的旧状态，不能把后来的领取改回去），
   * 跳过的条数放在 keptClaimed
   */
  public upsert(
    records: Tab5RewardRecord[],
    opts: { keepClaimed?: boolean } = {}
  ): {
    insertedOrUpdated: number
    inserted: number
    changed: number
    changedKeys: Set<string>
    keptClaimed: number
  } {
    const changedKeys = new Set<string>()
    let keptClaimed = 0
    if (records.length === 0) return { insertedOrUpdated: 0, inserted: 0, changed: 0, changedKeys, keptClaimed }
    const now = Date.now()
    const findExisting = this.db.prepare(
      `SELECT is_claimed, get_time, prize_amount FROM rewards WHERE record_key = ?`
    )
    let inserted = 0
    let changed = 0
    const stmt = this.db.prepare(`
      INSERT INTO rewards (
        record_key, user_id, user_account, task_type, task_son_type, task_name,
        prize_amount, is_claimed, get_time, create_time, event_ts, event_date, currency, activity_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(record_key) DO UPDATE SET
        user_id = excluded.user_id,
        user_account = excluded.user_account,
        task_type = excluded.task_type,
        -- 常规同步认不出小类时是 0，不覆盖「小类同步」写上的小类
        task_son_type = CASE WHEN excluded.task_son_type = 0 THEN rewards.task_son_type ELSE excluded.task_son_type END,
        task_name = excluded.task_name,
        prize_amount = excluded.prize_amount,
        is_claimed = excluded.is_claimed,
        get_time = excluded.get_time,
        create_time = excluded.create_time,
        event_ts = excluded.event_ts,
        event_date = excluded.event_date,
        currency = excluded.currency,
        activity_id = CASE WHEN excluded.activity_id <> '' THEN excluded.activity_id ELSE rewards.activity_id END,
        updated_at = excluded.updated_at
    `)
    withTransaction(this.db, () => {
      for (const r of records) {
        const old: any = findExisting.get(r.recordKey)
        if (opts.keepClaimed && old && Number(old.is_claimed) === 1 && r.isClaimed === 0) {
          keptClaimed++
          continue
        }
        if (!old) {
          inserted++
          changedKeys.add(r.recordKey)
        } else if (
          Number(old.is_claimed) !== r.isClaimed ||
          String(old.get_time) !== r.getTime ||
          Number(old.prize_amount) !== r.prizeAmount
        ) {
          changed++
          changedKeys.add(r.recordKey)
        }
        stmt.run(
          r.recordKey,
          r.userId,
          r.userAccount,
          r.taskType,
          r.taskSonType,
          r.taskName,
          r.prizeAmount,
          r.isClaimed,
          r.getTime,
          r.createTime,
          r.eventTs,
          r.eventDate,
          r.currency,
          r.activityId || '',
          now
        )
      }
    })
    // 有 VIP 升级奖励：会员表的等级可能还是旧的，按升级奖励补上
    const upgradedUsers = records.filter((r) => r.taskType === 2 && r.userId && r.taskName.includes('VIP升级')).map((r) => r.userId)
    if (upgradedUsers.length > 0) this.raiseVipLevelsFromUpgrades(upgradedUsers)
    return { insertedOrUpdated: records.length - keptClaimed, inserted, changed, changedKeys, keptClaimed }
  }

  /**
   * 按 VIP 升级奖励补会员表的 VIP 等级（只往上调，不往下改；会员同步拿到后台的等级时照常覆盖）：
   * 每升一级发一条「VIP领取 / VIP升级」，会员领过几条就至少到过几级。
   * 以前按「库里出现过的升级金额从小到大排成 VIP1、VIP2…」推，后台改过奖金（106 有一条旧的 3000）就整体错一级，不再按金额推。
   * userIds 不传 = 全部会员
   */
  public raiseVipLevelsFromUpgrades(userIds?: string[]): number {
    const ids = userIds ? [...new Set(userIds)] : null
    if (ids && ids.length === 0) return 0
    let changed = 0
    const run = (part: string[] | null) => {
      const userFilter = part ? `AND user_id IN (${part.map(() => '?').join(',')})` : `AND user_id <> ''`
      const res = this.db
        .prepare(
          `WITH up AS (
             SELECT user_id, COUNT(*) AS lv FROM rewards
             WHERE task_type = 2 AND task_name LIKE '%VIP升级%' AND prize_amount > 0 ${userFilter}
             GROUP BY user_id
           )
           UPDATE users SET vip_level = (SELECT lv FROM up WHERE up.user_id = users.user_id)
           WHERE user_id IN (SELECT user_id FROM up)
             AND vip_level < (SELECT lv FROM up WHERE up.user_id = users.user_id)`
        )
        .run(...(part ?? []))
      changed += Number(res.changes || 0)
    }
    if (!ids) run(null)
    // SQLite 参数个数有上限，分批
    else for (let i = 0; i < ids.length; i += 500) run(ids.slice(i, i + 500))
    return changed
  }

  /**
   * 一次性修复旧版按金额排等级多补的 VIP 等级：会员表的等级正好等于旧算法推出来的、又比「升级奖励条数」和
   * 「后台每日报表里最近一次记的等级」都高的，改回这两个里大的。只跑一次（sync_state 里记一行），以后会员同步拿到的真实等级不动
   */
  public repairVipLevelsFromAmountLadderOnce(): number {
    const MARK = 'fix-vip-level-ladder'
    const done: any = this.db.prepare(`SELECT 1 AS ok FROM sync_state WHERE source = ?`).get(MARK)
    if (done) return 0
    const UPGRADE = `task_type = 2 AND task_name LIKE '%VIP升级%' AND prize_amount > 0`
    const res = this.db
      .prepare(
        `WITH ladder AS (
           SELECT amt, ROW_NUMBER() OVER (ORDER BY amt) AS lv
           FROM (SELECT DISTINCT prize_amount AS amt FROM rewards WHERE ${UPGRADE})
         ),
         old AS (
           SELECT r.user_id, MAX(MAX(l.lv), COUNT(*)) AS lv, COUNT(*) AS n
           FROM rewards r JOIN ladder l ON l.amt = r.prize_amount
           WHERE r.task_type = 2 AND r.task_name LIKE '%VIP升级%' AND r.prize_amount > 0 AND r.user_id <> ''
           GROUP BY r.user_id
         ),
         fix AS (
           SELECT o.user_id, o.lv AS old_lv,
                  MAX(o.n, COALESCE((SELECT d.vip_level FROM user_daily_bets d WHERE d.user_id = o.user_id ORDER BY d.date DESC LIMIT 1), 0)) AS lv
           FROM old o
         )
         UPDATE users SET vip_level = (SELECT lv FROM fix WHERE fix.user_id = users.user_id)
         WHERE user_id IN (SELECT user_id FROM fix WHERE old_lv > lv)
           AND vip_level = (SELECT old_lv FROM fix WHERE fix.user_id = users.user_id)`
      )
      .run()
    this.db.prepare(`INSERT OR IGNORE INTO sync_state (source, last_sync_at) VALUES (?, ?)`).run(MARK, Date.now())
    return Number(res.changes || 0)
  }

  /**
   * rewards 按创建日期(event_date)统计本地条数（含未领取），与远端 timeType=2（按创建时间筛选）口径一致
   */
  public countByCreateDay(startDate: string, endDate: string): number {
    const row: any = this.db
      .prepare(`SELECT COUNT(*) AS c FROM rewards WHERE event_date >= ? AND event_date <= ?`)
      .get(startDate, endDate)
    return Number(row?.c ?? 0)
  }

  /**
   * rewards 某个创建日期按大类 task_type 统计本地条数
   */
  public countByCreateDayTaskType(day: string): Map<number, number> {
    const rows: any[] = this.db
      .prepare(`SELECT task_type AS t, COUNT(*) AS c FROM rewards WHERE event_date = ? GROUP BY task_type`)
      .all(day)
    return new Map(rows.map((r) => [Number(r.t), Number(r.c ?? 0)]))
  }

  /**
   * rewards 某个创建日期、某个大类按已领取 / 未领取统计本地条数（单桶超过接口 offset 上限时再按领取状态拆分用）
   */
  public countByCreateDayTaskTypeClaimed(day: string, taskType: number, isClaimed: 0 | 1): number {
    const row: any = this.db
      .prepare(`SELECT COUNT(*) AS c FROM rewards WHERE event_date = ? AND task_type = ? AND is_claimed = ?`)
      .get(day, taskType, isClaimed)
    return Number(row?.c ?? 0)
  }

  /**
   * rewards 某个领取日期（含跨天领取）按大类统计本地已领取条数与金额，用于和远端 timeType=1 的条数 / 金额合计对账
   */
  public sumByGetDayTaskType(day: string): Map<number, { count: number; amount: number }> {
    const rows: any[] = this.db
      .prepare(
        `SELECT task_type AS t, COUNT(*) AS c, COALESCE(SUM(prize_amount), 0) AS a FROM rewards
         WHERE is_claimed = 1 AND get_time >= ? AND get_time <= ? GROUP BY task_type`
      )
      .all(`${day} 00:00:00`, `${day} 23:59:59`)
    return new Map(rows.map((r) => [Number(r.t), { count: Number(r.c ?? 0), amount: Number(r.a ?? 0) }]))
  }

  /**
   * 还有小类没写上（task_son_type = 0）的记录（「补缺小类」用），按任务名认出应是哪个小类，
   * 再按「创建日期 + 会员 ID + 大类 + 小类」分组，每组查一次：
   * - 活动领取 6：打码 8 / 自定义 11 / 抢红包 12 / 签到 13 / 救援金 15 / 幸运注单 16 / 分享转盘 17 / 回归彩金 55
   * - 任务中心-每日 10：每日累计充值 29 / 有效投注 31 / 亏损 36
   * task_name 形如「活动领取 / 抢红包活动 / 红包雨」；没有会员 ID 的记录查不了，计入 noUserRows
   */
  public sonTypeMissingByUser(groups?: ('activity' | 'daily')[]): {
    items: { day: string; userId: string; taskType: number; son: number; n: number }[]
    rows: number
    noUserRows: number
  } {
    // groups：只找这几组小类（不传 = 全部）
    const useActivity = !groups || groups.includes('activity')
    const useDaily = !groups || groups.includes('daily')
    const sonCase = `CASE
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 打码 /%' THEN 8
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 自定义活动%' THEN 11
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 抢红包活动%' THEN 12
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 签到活动%' THEN 13
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 救援金活动%' THEN 15
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 幸运注单活动%' THEN 16
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 分享转盘活动%' THEN 17
      WHEN task_type = 6 AND task_name LIKE '活动领取 / 回归彩金%' THEN 55
      WHEN task_type = 10 AND task_name LIKE '任务中心-每日 / 任务中心-每日累计充值%' THEN 29
      WHEN task_type = 10 AND task_name LIKE '任务中心-每日 / 任务中心-每日累计有效投注%' THEN 31
      WHEN task_type = 10 AND task_name LIKE '任务中心-每日 / 任务中心-每日累计亏损%' THEN 36
      ELSE 0 END`
    const types = [...(useActivity ? [6] : []), ...(useDaily ? [10] : [])]
    if (types.length === 0) return { items: [], rows: 0, noUserRows: 0 }
    const rows: any[] = this.db
      .prepare(
        `SELECT * FROM (
           SELECT event_date AS d, user_id AS u, task_type AS t, ${sonCase} AS s, COUNT(*) AS n FROM rewards
           WHERE task_type IN (${types.join(',')}) AND task_son_type = 0 AND event_date != ''
           GROUP BY 1, 2, 3, 4
         ) WHERE s > 0 ORDER BY d, u`
      )
      .all()
    const items: { day: string; userId: string; taskType: number; son: number; n: number }[] = []
    let total = 0
    let noUserRows = 0
    for (const r of rows) {
      const n = Number(r.n || 0)
      total += n
      const userId = String(r.u ?? '').trim()
      if (!userId) {
        noUserRows += n
        continue
      }
      items.push({ day: String(r.d), userId, taskType: Number(r.t), son: Number(r.s), n })
    }
    return { items, rows: total, noUserRows }
  }

  /** 创建日期段内（所有大类）本地仍是未领取的记录条数，及其会员 ID（去重，按条数从多到少） */
  public unclaimedUserIdsByCreateRange(startDate: string, endDate: string): { userIds: string[]; rows: number } {
    const rows: any[] = this.db
      .prepare(
        `SELECT user_id AS u, COUNT(*) AS c FROM rewards
         WHERE event_date >= ? AND event_date <= ? AND is_claimed = 0 AND user_id <> ''
         GROUP BY user_id ORDER BY c DESC`
      )
      .all(startDate, endDate)
    return {
      userIds: rows.map((r) => String(r.u)),
      rows: rows.reduce((s, r) => s + Number(r.c ?? 0), 0),
    }
  }

  /**
   * VIP 升级奖励（活动预测 · VIP升级用）：start 之后（含）每个会员领到几条升级奖励（推算这段时间开始时的等级），
   * 以及 start ~ end 实际发的升级奖励（排除测试会员）
   */
  public vipUpgradeStats(startDate: string, endDate: string) {
    const UPGRADE = `task_type = 2 AND task_name LIKE '%VIP升级%' AND prize_amount > 0`
    const since: any[] = this.db
      .prepare(`SELECT user_id AS u, COUNT(*) AS n FROM rewards WHERE ${UPGRADE} AND event_date >= ? AND user_id <> '' GROUP BY user_id`)
      .all(startDate)
    const actual: any = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS u, COALESCE(SUM(prize_amount), 0) AS amt FROM rewards
         WHERE ${UPGRADE} AND event_date >= ? AND event_date <= ?
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)`
      )
      .get(startDate, endDate)
    return {
      upgradesSince: Object.fromEntries(since.map((r) => [String(r.u), Number(r.n)])) as Record<string, number>,
      actual: { records: Number(actual?.n ?? 0), users: Number(actual?.u ?? 0), amount: Number(Number(actual?.amt ?? 0).toFixed(2)) },
    }
  }

  /**
   * 任务中心每日任务（10-31 每日累计有效投注 / 10-36 每日累计亏损）实际发放：第二天 00:15 左右发前一天的，
   * 所以按「发放日期 − 1 天」= 投注日期算；投注日期 startDate ~ endDate，按投注日期 + 金额分组（排除测试会员）
   */
  public dailyTaskActual(taskSonType: number, startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT date(event_date, '-1 day') AS d, prize_amount AS amt, COUNT(*) AS n, COUNT(DISTINCT user_id) AS u FROM rewards
         WHERE task_type = 10 AND task_son_type = ? AND prize_amount > 0
           AND event_date >= date(?, '+1 day') AND event_date <= date(?, '+1 day')
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1, 2`
      )
      .all(taskSonType, startDate, endDate)
    return rows.map((r) => ({ date: String(r.d), amount: Number(r.amt), count: Number(r.n), users: Number(r.u) }))
  }

  /** 天降宝箱（活动领取-神秘彩金宝箱 6-53）每天实际发放：次数、人数、金额（排除测试会员） */
  public skyBoxActual(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, COUNT(*) AS n, COUNT(DISTINCT user_id) AS u, COALESCE(SUM(prize_amount), 0) AS amt FROM rewards
         WHERE task_type = 6 AND task_son_type = 53 AND prize_amount > 0 AND event_date >= ? AND event_date <= ?
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1`
      )
      .all(startDate, endDate)
    return rows.map((r) => ({ date: String(r.d), count: Number(r.n), users: Number(r.u), amount: Number(Number(r.amt).toFixed(2)) }))
  }

  /** 签到（活动领取-签到 6-13）每天每个金额实际发了几次（排除测试会员），前端按金额对回签到第几天 */
  public checkinActual(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, prize_amount AS amt, COUNT(*) AS n FROM rewards
         WHERE task_type = 6 AND task_son_type = 13 AND prize_amount > 0 AND event_date >= ? AND event_date <= ?
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1, 2`
      )
      .all(startDate, endDate)
    return rows.map((r) => ({ date: String(r.d), amount: Number(r.amt), count: Number(r.n) }))
  }

  /** 某个大类 / 小类每天实际发放：条数、人数、金额（按发放日期，排除测试会员）；返水 8-*、分享转盘 6-17 用 */
  public activityDaily(taskType: number, taskSonType: number | null, startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, COUNT(*) AS n, COUNT(DISTINCT user_id) AS u, COALESCE(SUM(prize_amount), 0) AS amt FROM rewards
         WHERE task_type = ? AND (? IS NULL OR task_son_type = ?) AND prize_amount > 0 AND event_date >= ? AND event_date <= ?
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1`
      )
      .all(taskType, taskSonType, taskSonType, startDate, endDate)
    return rows.map((r) => ({ date: String(r.d), count: Number(r.n), users: Number(r.u), amount: Number(Number(r.amt).toFixed(2)) }))
  }

  /** 全民代理（代理佣金 task_type 7，第二天 00:05 左右发）每个代理每天实际领到的，日期对回下级投注日期（发放日期 − 1 天） */
  public agentCommissionActual(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT date(event_date, '-1 day') AS d, user_id AS u, COALESCE(SUM(prize_amount), 0) AS amt FROM rewards
         WHERE task_type = 7 AND prize_amount > 0 AND event_date >= date(?, '+1 day') AND event_date <= date(?, '+1 day') AND user_id <> ''
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1, 2`
      )
      .all(startDate, endDate)
    return rows.map((r) => ({ date: String(r.d), agentId: String(r.u), amount: Number(Number(r.amt).toFixed(4)) }))
  }

  /** 抢红包（活动领取-抢红包活动 6-12）每个会员每天抢到几个、多少钱（排除测试会员） */
  public redPacketActual(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT event_date AS d, user_id AS u, COUNT(*) AS n, COALESCE(SUM(prize_amount), 0) AS amt FROM rewards
         WHERE task_type = 6 AND task_son_type = 12 AND prize_amount > 0 AND event_date >= ? AND event_date <= ? AND user_id <> ''
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)
         GROUP BY 1, 2`
      )
      .all(startDate, endDate)
    return rows.map((r) => ({ date: String(r.d), userId: String(r.u), count: Number(r.n), amount: Number(Number(r.amt).toFixed(2)) }))
  }

  /** 某个大类 / 小类在创建日期段内的条数、会员数、金额（排除测试会员） */
  public sumByTypeAndDate(taskType: number, taskSonType: number, startDate: string, endDate: string) {
    const row: any = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS u, COALESCE(SUM(prize_amount), 0) AS amt FROM rewards
         WHERE task_type = ? AND task_son_type = ? AND event_date >= ? AND event_date <= ?
           AND user_id NOT IN (SELECT user_id FROM users WHERE is_test = 1)`
      )
      .get(taskType, taskSonType, startDate, endDate)
    return { records: Number(row?.n ?? 0), users: Number(row?.u ?? 0), amount: Number(Number(row?.amt ?? 0).toFixed(2)) }
  }

  /** 本地最新的领取时间（'YYYY-MM-DD HH:mm:ss'），没有返回 '' */
  public maxGetTime(): string {
    const row: any = this.db
      .prepare(`SELECT MAX(get_time) AS g FROM rewards WHERE is_claimed = 1 AND get_time <> ''`)
      .get()
    return String(row?.g ?? '')
  }

  /**
   * rewards 按领取日期(get_time)统计本地条数，与远端 timeType=1（按领取时间筛选）口径一致
   */
  public countByGetDay(startDate: string, endDate: string): number {
    const row: any = this.db
      .prepare(`SELECT COUNT(*) AS c FROM rewards WHERE get_time >= ? AND get_time <= ?`)
      .get(`${startDate} 00:00:00`, `${endDate} 23:59:59`)
    return Number(row?.c ?? 0)
  }

  /**
   * rewards 某个领取日期按大类 task_type 统计本地条数
   */
  public countByGetDayTaskType(day: string): Map<number, number> {
    const rows: any[] = this.db
      .prepare(
        `SELECT task_type AS t, COUNT(*) AS c FROM rewards
         WHERE get_time >= ? AND get_time <= ? GROUP BY task_type`
      )
      .all(`${day} 00:00:00`, `${day} 23:59:59`)
    return new Map(rows.map((r) => [Number(r.t), Number(r.c ?? 0)]))
  }
}
