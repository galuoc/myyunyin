import type { DatabaseSync } from 'node:sqlite'

/**
 * 运营数据分析 · 充值分层与留存
 * - 每日充值金额分层：每个会员当天成功充值合计落在哪一档，每档多少人；另出一份扣除当天首充会员的
 * - 留存：基准留存 / 新增ID留存 / 隔天流失回流 / 首充留存，D+1 ~ D+15 再充值人数
 * - 每日活跃会员数：有充值 / 有充值排除首充 / 有充值或提现或投注 / 同上排除首充，带 7 日均线。
 *   没有投注明细，「有投注」按当天有「打码返水」记录（task_type=8，跟着投注实时生成）算
 * 首充日期取会员列表的首充时间（users.first_recharge_time），测试号不算
 */

export interface RechargeTier {
  key: string
  label: string
  min: number
  /** 不含；最后一档为 null */
  max: number | null
}

export const RECHARGE_TIERS: RechargeTier[] = [
  { key: 'lt1w', label: '1万以下', min: 0, max: 1e4 },
  { key: '1w', label: '1万-3万', min: 1e4, max: 3e4 },
  { key: '3w', label: '3万-5万', min: 3e4, max: 5e4 },
  { key: '5w', label: '5万-10万', min: 5e4, max: 1e5 },
  { key: '10w', label: '10万-30万', min: 1e5, max: 3e5 },
  { key: '30w', label: '30万-50万', min: 3e5, max: 5e5 },
  { key: '50w', label: '50万-100万', min: 5e5, max: 1e6 },
  { key: '100w', label: '100万-300万', min: 1e6, max: 3e6 },
  { key: '300w', label: '300万-500万', min: 3e6, max: 5e6 },
  { key: '500w', label: '500万以上', min: 5e6, max: null },
]

export type RetentionKind = 'base' | 'newId' | 'lostBack' | 'firstDeposit'

export interface RetentionRow {
  date: string
  base: number
  /** D+1 ~ D+15 的人数；那天还没到为 null */
  days: (number | null)[]
}

const RETENTION_DAYS = 15
const MA_DAYS = 7

const ACTIVE_GROUPS = [
  { key: 'pay', label: '① 有充值的活跃会员数', desc: '当天有充值（充值金额 > 0）的所有会员' },
  { key: 'payExFirst', label: '② 有充值的活跃会员数（排除首充）', desc: '有充值，且不是当天首充的会员' },
  { key: 'any', label: '③ 充值 / 提现 / 投注 活跃会员数', desc: '当天有充值、或发起过提现、或有投注，三者任一即算活跃' },
  { key: 'anyExFirst', label: '④ 充值 / 提现 / 投注 活跃会员数（排除首充）', desc: '同 ③，排除当天首充的会员' },
]

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function utc7Today(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
}

function tierIndex(amount: number): number {
  for (let i = RECHARGE_TIERS.length - 1; i >= 0; i--) if (amount >= RECHARGE_TIERS[i].min) return i
  return 0
}

export class RechargeTierAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  /** opts.retentionOnly：只要留存（群机器人用），跳过每日活跃会员（要扫彩金表，201 要 2 秒） */
  public getRechargeTierReport(startDate: string, endDate: string, opts: { retentionOnly?: boolean } = {}) {
    const today = utc7Today()
    // 新增ID 要看前一天、活跃 7 日均线要看前 6 天，留存要看后 15 天
    const activeStart = addDays(startDate, -(MA_DAYS - 1))
    const loadStart = activeStart
    const loadEnd = addDays(endDate, RETENTION_DAYS) < today ? addDays(endDate, RETENTION_DAYS) : today

    const rows: any[] = this.db
      .prepare(
        `SELECT r.event_date AS d, r.user_id AS uid, SUM(r.actual_money) AS amt
         FROM recharges r LEFT JOIN users u ON u.user_id = r.user_id
         WHERE r.is_success = 1 AND r.event_date >= ? AND r.event_date <= ? AND r.user_id <> ''
           AND COALESCE(u.is_test, 0) = 0
         GROUP BY r.event_date, r.user_id`
      )
      .all(loadStart, loadEnd)

    // 每天充值的会员：会员 → 当天充值合计
    const byDay = new Map<string, Map<string, number>>()
    for (const r of rows) {
      const d = String(r.d)
      let m = byDay.get(d)
      if (!m) byDay.set(d, (m = new Map()))
      m.set(String(r.uid), Number(r.amt) || 0)
    }

    // 首充日期在范围内的会员（首充留存的基准、分层扣除首充）。
    // 按 first_recharge_ts 区间走 idx_users_first_ts（substr(first_recharge_time) 用不了索引，201 要扫 30 多万会员 1 秒多），
    // +is_test 防止 SQLite 改用 is_test 索引；结果和按 first_recharge_time 的日期取完全一样（2026-12 核对过）
    const firstRows: any[] = this.db
      .prepare(
        `SELECT user_id, substr(first_recharge_time, 1, 10) AS d FROM users
         WHERE first_recharge_ts >= ? AND first_recharge_ts < ? AND +is_test = 0 AND first_recharge_time <> ''`
      )
      .all(Date.parse(`${activeStart}T00:00:00+07:00`), Date.parse(`${addDays(endDate, 1)}T00:00:00+07:00`))
    const firstByDay = new Map<string, Set<string>>()
    for (const f of firstRows) {
      const d = String(f.d)
      let set = firstByDay.get(d)
      if (!set) firstByDay.set(d, (set = new Set()))
      set.add(String(f.user_id))
    }

    const days: string[] = []
    for (let d = startDate; d <= endDate; d = addDays(d, 1)) days.push(d)

    const tierCounts = days.map(() => new Array(RECHARGE_TIERS.length).fill(0) as number[])
    const tierCountsExFirst = days.map(() => new Array(RECHARGE_TIERS.length).fill(0) as number[])
    const dayTotals = days.map(() => ({ users: 0, amount: 0, firstUsers: 0 }))
    days.forEach((d, i) => {
      const m = byDay.get(d)
      const first = firstByDay.get(d)
      dayTotals[i].firstUsers = first?.size ?? 0
      if (!m) return
      for (const [uid, amt] of m) {
        const t = tierIndex(amt)
        tierCounts[i][t]++
        if (!first?.has(uid)) tierCountsExFirst[i][t]++
        dayTotals[i].users++
        dayTotals[i].amount += amt
      }
    })

    const has = (d: string, uid: string) => byDay.get(d)?.has(uid) ?? false
    const follow = (date: string, base: Iterable<string>, skipD1 = false): (number | null)[] => {
      const list = [...base]
      const out: (number | null)[] = []
      for (let k = 1; k <= RETENTION_DAYS; k++) {
        const target = addDays(date, k)
        if (target > today) out.push(null)
        else if (skipD1 && k === 1) out.push(0)
        else out.push(list.filter((uid) => has(target, uid)).length)
      }
      return out
    }

    const retention: Record<RetentionKind, RetentionRow[]> = { base: [], newId: [], lostBack: [], firstDeposit: [] }
    for (const d of days) {
      const payers = [...(byDay.get(d)?.keys() ?? [])]
      retention.base.push({ date: d, base: payers.length, days: follow(d, payers) })

      const prev = byDay.get(addDays(d, -1))
      const fresh = payers.filter((uid) => !prev?.has(uid))
      retention.newId.push({ date: d, base: fresh.length, days: follow(d, fresh) })

      // 次日没充值 = 隔天流失；次日还没到就没有流失可言
      const next = addDays(d, 1)
      const lost = next > today ? [] : payers.filter((uid) => !has(next, uid))
      retention.lostBack.push({ date: d, base: lost.length, days: follow(d, lost, true) })

      const first = [...(firstByDay.get(d) ?? [])]
      retention.firstDeposit.push({ date: d, base: first.length, days: follow(d, first) })
    }

    if (opts.retentionOnly) {
      return { activeGroups: [], tiers: RECHARGE_TIERS.map(({ key, label }) => ({ key, label })), days, tierCounts, tierCountsExFirst, dayTotals, retention, today }
    }

    // ===== 每日活跃会员数 =====
    const otherActive = new Map<string, Set<string>>()
    const addActive = (d: string, uid: string) => {
      let set = otherActive.get(d)
      if (!set) otherActive.set(d, (set = new Set()))
      set.add(uid)
    }
    // 提现：当天发起过提现（不管最后成没成功）
    const startTs = Date.parse(`${activeStart}T00:00:00+07:00`)
    const endTs = Date.parse(`${addDays(endDate, 1)}T00:00:00+07:00`)
    const withdrawRows: any[] = this.db
      .prepare(
        `SELECT DISTINCT substr(w.create_time, 1, 10) AS d, w.user_id AS uid
         FROM withdraws w LEFT JOIN users u ON u.user_id = w.user_id
         WHERE w.create_ts >= ? AND w.create_ts < ? AND w.user_id <> '' AND COALESCE(u.is_test, 0) = 0`
      )
      .all(startTs, endTs)
    for (const r of withdrawRows) addActive(String(r.d), String(r.uid))
    const betRows: any[] = this.db
      .prepare(
        `SELECT DISTINCT r.event_date AS d, r.user_id AS uid
         FROM rewards r LEFT JOIN users u ON u.user_id = r.user_id
         WHERE r.task_type = 8 AND r.event_date >= ? AND r.event_date <= ? AND r.user_id <> ''
           AND COALESCE(u.is_test, 0) = 0`
      )
      .all(activeStart, endDate)
    for (const r of betRows) addActive(String(r.d), String(r.uid))

    const activeDays: string[] = []
    for (let d = activeStart; d <= endDate; d = addDays(d, 1)) activeDays.push(d)
    const groupValues: number[][] = [[], [], [], []]
    for (const d of activeDays) {
      const payers = byDay.get(d)
      const first = firstByDay.get(d)
      const all = new Set<string>([...(payers?.keys() ?? []), ...(otherActive.get(d) ?? [])])
      let payersEx = 0
      for (const uid of payers?.keys() ?? []) if (!first?.has(uid)) payersEx++
      let allEx = 0
      for (const uid of all) if (!first?.has(uid)) allEx++
      groupValues[0].push(payers?.size ?? 0)
      groupValues[1].push(payersEx)
      groupValues[2].push(all.size)
      groupValues[3].push(allEx)
    }
    const offset = MA_DAYS - 1
    const activeGroups = ACTIVE_GROUPS.map((g, gi) => {
      const all = groupValues[gi]
      return {
        ...g,
        values: all.slice(offset),
        ma7: all.slice(offset).map((_, i) => {
          const win = all.slice(i, i + MA_DAYS)
          return Math.round((win.reduce((a, b) => a + b, 0) / win.length) * 10) / 10
        }),
      }
    })

    return {
      activeGroups,
      tiers: RECHARGE_TIERS.map(({ key, label }) => ({ key, label })),
      days,
      tierCounts,
      tierCountsExFirst,
      dayTotals,
      retention,
      today,
    }
  }
  /**
   * 留存表点格子看会员：某天（date）某种基准的会员，D+k 那天有没有再充值，以及各自的充值情况
   * 基准口径和 getRechargeTierReport 一致；k = 0 只看基准（点的是基准人数）
   */
  public getRetentionUsers(kind: RetentionKind, date: string, k: number) {
    const today = utc7Today()
    const dayK = Math.max(0, Math.min(RETENTION_DAYS, Math.floor(k) || 0))
    // 会员 → 某天的成功充值（金额、笔数），口径同报表：测试号不算、没有会员 ID 的不算
    const dayStmt = this.db.prepare(
      `SELECT r.user_id AS uid, SUM(r.actual_money) AS amt, COUNT(*) AS cnt
       FROM recharges r LEFT JOIN users u ON u.user_id = r.user_id
       WHERE r.is_success = 1 AND r.event_date = ? AND r.user_id <> '' AND COALESCE(u.is_test, 0) = 0
       GROUP BY r.user_id`
    )
    const payOn = (d: string) =>
      new Map<string, { amt: number; cnt: number }>(
        (dayStmt.all(d) as any[]).map((r) => [String(r.uid), { amt: Number(r.amt) || 0, cnt: Number(r.cnt) || 0 }])
      )

    const onDay = payOn(date)
    let base: string[]
    if (kind === 'firstDeposit') {
      base = (
        this.db
          .prepare(
            `SELECT user_id FROM users WHERE is_test = 0 AND first_recharge_time <> '' AND substr(first_recharge_time, 1, 10) = ?`
          )
          .all(date) as any[]
      ).map((r) => String(r.user_id))
    } else if (kind === 'newId') {
      const prev = payOn(addDays(date, -1))
      base = [...onDay.keys()].filter((uid) => !prev.has(uid))
    } else if (kind === 'lostBack') {
      const next = addDays(date, 1)
      const nextPay = next > today ? null : payOn(next)
      base = nextPay ? [...onDay.keys()].filter((uid) => !nextPay.has(uid)) : []
    } else {
      base = [...onDay.keys()]
    }

    const target = dayK > 0 ? addDays(date, dayK) : ''
    const targetArrived = !!target && target <= today
    const onTarget = targetArrived ? payOn(target) : new Map<string, { amt: number; cnt: number }>()

    // D+1 ~ D+15（到今天为止）里有几天再充值、合计多少
    const followEnd = addDays(date, RETENTION_DAYS)
    const lastDay = followEnd < today ? followEnd : today
    const followByUser = new Map<string, { days: number; amt: number }>()
    if (lastDay > date) {
      for (const r of this.db
        .prepare(
          `SELECT user_id AS uid, COUNT(DISTINCT event_date) AS days, SUM(actual_money) AS amt FROM recharges
           WHERE is_success = 1 AND event_date > ? AND event_date <= ? AND user_id <> ''
           GROUP BY user_id`
        )
        .all(date, lastDay) as any[]) {
        followByUser.set(String(r.uid), { days: Number(r.days) || 0, amt: Number(r.amt) || 0 })
      }
    }

    const infoStmt = this.db.prepare(
      `SELECT user_id, account, register_source, register_channel, register_time, first_recharge_time, first_recharge_amount,
              vip_level, total_recharge, total_withdraw, recharge_count, withdraw_count, balance, last_login_time
       FROM users WHERE user_id = ?`
    )
    const users = base.map((uid) => {
      const u: any = infoStmt.get(uid) ?? {}
      const d0 = onDay.get(uid)
      const dk = onTarget.get(uid)
      const f = followByUser.get(uid)
      return {
        userId: uid,
        account: String(u.account ?? ''),
        registerSource: String(u.register_source ?? ''),
        registerChannel: String(u.register_channel ?? ''),
        registerTime: String(u.register_time ?? ''),
        firstRechargeTime: String(u.first_recharge_time ?? ''),
        firstRechargeAmount: Number(u.first_recharge_amount) || 0,
        vipLevel: String(u.vip_level ?? ''),
        baseAmount: d0?.amt ?? 0,
        baseCount: d0?.cnt ?? 0,
        retained: !!dk,
        targetAmount: dk?.amt ?? 0,
        targetCount: dk?.cnt ?? 0,
        followDays: f?.days ?? 0,
        followAmount: f?.amt ?? 0,
        totalRecharge: Number(u.total_recharge) || 0,
        totalWithdraw: Number(u.total_withdraw) || 0,
        rechargeCount: Number(u.recharge_count) || 0,
        withdrawCount: Number(u.withdraw_count) || 0,
        balance: Number(u.balance) || 0,
        lastLoginTime: String(u.last_login_time ?? ''),
      }
    })
    users.sort((a, b) => Number(b.retained) - Number(a.retained) || b.targetAmount - a.targetAmount || b.baseAmount - a.baseAmount)
    return { kind, date, k: dayK, target, targetArrived, followLastDay: lastDay > date ? lastDay : '', users }
  }
}
