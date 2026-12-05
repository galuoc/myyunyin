import type { DatabaseSync } from 'node:sqlite'

/**
 * 运营数据分析 · 充值分层与留存
 * - 每日充值金额分层：每个会员当天成功充值合计落在哪一档，每档多少人；另出一份扣除当天首充会员的
 * - 留存：基准留存 / 新增ID留存 / 隔天流失回流 / 首充留存，D+1 ~ D+7 再充值人数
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
  { key: '30w', label: '30万-100万', min: 3e5, max: 1e6 },
  { key: '100w', label: '100万以上', min: 1e6, max: null },
]

export type RetentionKind = 'base' | 'newId' | 'lostBack' | 'firstDeposit'

export interface RetentionRow {
  date: string
  base: number
  /** D+1 ~ D+7 的人数；那天还没到为 null */
  days: (number | null)[]
}

const RETENTION_DAYS = 7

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

  public getRechargeTierReport(startDate: string, endDate: string) {
    const today = utc7Today()
    // 新增ID 要看前一天，留存要看后 7 天
    const loadStart = addDays(startDate, -1)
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

    // 首充日期在范围内的会员（首充留存的基准、分层扣除首充）
    const firstRows: any[] = this.db
      .prepare(
        `SELECT user_id, substr(first_recharge_time, 1, 10) AS d FROM users
         WHERE is_test = 0 AND first_recharge_time <> ''
           AND substr(first_recharge_time, 1, 10) >= ? AND substr(first_recharge_time, 1, 10) <= ?`
      )
      .all(startDate, endDate)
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

    return {
      tiers: RECHARGE_TIERS.map(({ key, label }) => ({ key, label })),
      days,
      tierCounts,
      tierCountsExFirst,
      dayTotals,
      retention,
      today,
    }
  }
}
