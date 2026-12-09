import type { DatabaseSync } from 'node:sqlite'

/**
 * 运营数据分析 · 投注充值比：日期范围内有充值的会员，有效投注占充值的比例。
 * 充值、有效投注都取后台会员综合报表（/report/userAllList，同一时间范围，口径一致），由 controller 拉好传进来；
 * 这里排除测试会员，并补上本机会员表里的渠道、注册 / 首充时间
 */

/** 后台会员综合报表里用到的字段（已转成数字） */
export interface BetRatioSourceRow {
  userId: string
  account: string
  vipLevel: string
  tiers: string
  channelName: string
  recharge: number
  rechargeTimes: number
  withdraw: number
  validBet: number
  bet: number
  winLose: number
  reward: number
}

export interface BetRatioMember extends BetRatioSourceRow {
  registerChannel: string
  registerTime: string
  firstRechargeTime: string
}

export class BetRatioAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  public buildReport(source: BetRatioSourceRow[]): { members: BetRatioMember[]; testExcluded: number } {
    if (source.length === 0) return { members: [], testExcluded: 0 }

    this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS bet_ratio_ids (user_id TEXT PRIMARY KEY)`)
    this.db.exec(`DELETE FROM bet_ratio_ids`)
    const ins = this.db.prepare(`INSERT OR IGNORE INTO bet_ratio_ids (user_id) VALUES (?)`)
    for (const r of source) ins.run(r.userId)
    const users: any[] = this.db
      .prepare(
        `SELECT u.user_id, u.register_channel, u.channel_source, u.register_time, u.first_recharge_time, COALESCE(u.is_test, 0) AS is_test
         FROM users u JOIN bet_ratio_ids i ON i.user_id = u.user_id`
      )
      .all()
    this.db.exec(`DELETE FROM bet_ratio_ids`)

    const byId = new Map(users.map((u) => [String(u.user_id), u]))
    const members: BetRatioMember[] = []
    let testExcluded = 0
    for (const r of source) {
      const u = byId.get(r.userId)
      if (u && Number(u.is_test) === 1) {
        testExcluded++
        continue
      }
      members.push({
        ...r,
        registerChannel: String(u?.register_channel || u?.channel_source || r.channelName || ''),
        registerTime: String(u?.register_time ?? ''),
        firstRechargeTime: String(u?.first_recharge_time ?? ''),
      })
    }
    return { members, testExcluded }
  }
}
