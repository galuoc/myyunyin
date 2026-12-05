import type { DatabaseSync } from 'node:sqlite'

/**
 * 运营数据分析 · 疑似刷子：日期范围内有成功提现的会员，逐个算累计充提、累计优惠（不含养客）、领优惠到提现的间隔、提现后是否回充、
 * 提现前打码（withdraw_flows）等指标。日期范围只用来挑会员和算这段时间的提现，充提、优惠看全部时间。这里只出指标，打分规则和阈值放在前端，方便调整不用更新数据端
 */

export interface AbuseCandidate {
  userId: string
  account: string
  vipLevel: number
  channel: string
  parentAccount: string
  agentAccount: string
  registerTime: string
  firstRechargeTime: string
  lastLoginTime: string
  /** 累计（全部时间） */
  rechargeSum: number
  rechargeCount: number
  withdrawSum: number
  withdrawCount: number
  /** 日期范围内的成功提现 */
  rangeWithdrawSum: number
  rangeWithdrawCount: number
  /** 累计已领取优惠 */
  rewardSum: number
  rewardCount: number
  rewardTypes: number
  /** 领取的新人首充送（任务中心-新人福利充值）次数和金额 */
  newbieClaimCount: number
  newbieClaimSum: number
  firstWithdrawTime: string
  lastWithdrawTime: string
  /** 范围内各笔提现「最近一次领优惠 → 提现」的最短间隔（分钟），没领过优惠为 null */
  minClaimToWithdrawMin: number | null
  /** 范围内各笔提现「之前最后一笔成功充值 → 提现」的最短间隔（分钟），之前没有充值为 null */
  minRechargeToWithdrawMin: number | null
  /** 全部时间：最后一笔成功充值（判断提现后有没有回充） */
  lastRechargeTime: string
  /** 提现前流水（withdraw_flows，新功能上线后的提现才有），全部时间 */
  flowCount: number
  flowValidBet: number
  flowRecharge: number
  /** 历史平均打码倍数 = 各笔提现前有效投注合计 ÷ 各笔上次充值合计 */
  avgBetMultiple: number | null
}

/** 后台时间文本（UTC+7）转毫秒 */
function textToMs(text: string): number {
  if (!text) return 0
  const ms = Date.parse(`${text.slice(0, 19).replace(' ', 'T')}+07:00`)
  return Number.isFinite(ms) ? ms : 0
}

export class AbuseAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  public getAbuseCandidates(startDate: string, endDate: string): { rows: AbuseCandidate[]; hasFlows: boolean } {
    const withdrawRows: any[] = this.db
      .prepare(
        `SELECT w.user_id, MAX(w.user_account) AS account, SUM(w.actual_money) AS wsum, COUNT(*) AS wcnt,
                MIN(w.create_time) AS first_w, MAX(w.create_time) AS last_w
         FROM withdraws w
         LEFT JOIN users u ON u.user_id = w.user_id
         WHERE w.is_success = 1 AND w.event_date >= ? AND w.event_date <= ? AND w.user_id <> ''
           AND COALESCE(u.is_test, 0) = 0
         GROUP BY w.user_id`
      )
      .all(startDate, endDate)
    if (withdrawRows.length === 0) return { rows: [], hasFlows: false }

    const map = new Map<string, AbuseCandidate>()
    const byAccount = new Map<string, AbuseCandidate>()
    for (const r of withdrawRows) {
      const c: AbuseCandidate = {
        userId: String(r.user_id),
        account: String(r.account ?? ''),
        vipLevel: 0,
        channel: '',
        parentAccount: '',
        agentAccount: '',
        registerTime: '',
        firstRechargeTime: '',
        lastLoginTime: '',
        rechargeSum: 0,
        rechargeCount: 0,
        withdrawSum: 0,
        withdrawCount: 0,
        rangeWithdrawSum: Number(r.wsum) || 0,
        rangeWithdrawCount: Number(r.wcnt) || 0,
        rewardSum: 0,
        rewardCount: 0,
        rewardTypes: 0,
        newbieClaimCount: 0,
        newbieClaimSum: 0,
        firstWithdrawTime: String(r.first_w ?? ''),
        lastWithdrawTime: String(r.last_w ?? ''),
        minClaimToWithdrawMin: null,
        minRechargeToWithdrawMin: null,
        lastRechargeTime: '',
        flowCount: 0,
        flowValidBet: 0,
        flowRecharge: 0,
        avgBetMultiple: null,
      }
      map.set(c.userId, c)
      if (c.account) byAccount.set(c.account, c)
    }

    // 候选会员放临时表，后面各表按它关联
    this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS abuse_cand (user_id TEXT PRIMARY KEY, account TEXT)`)
    this.db.exec(`DELETE FROM abuse_cand`)
    const ins = this.db.prepare(`INSERT OR IGNORE INTO abuse_cand (user_id, account) VALUES (?, ?)`)
    for (const c of map.values()) ins.run(c.userId, c.account)

    const users: any[] = this.db
      .prepare(
        `SELECT u.user_id, u.account, u.vip_level, u.register_channel, u.channel_source, u.parent_account, u.agent_account,
                u.register_time, u.first_recharge_time, u.last_login_time
         FROM users u JOIN abuse_cand c ON c.user_id = u.user_id`
      )
      .all()
    for (const u of users) {
      const c = map.get(String(u.user_id))
      if (!c) continue
      if (!c.account && u.account) {
        c.account = String(u.account)
        byAccount.set(c.account, c)
      }
      c.vipLevel = Number(u.vip_level) || 0
      c.channel = String(u.register_channel || u.channel_source || '')
      c.parentAccount = String(u.parent_account ?? '')
      c.agentAccount = String(u.agent_account ?? '')
      c.registerTime = String(u.register_time ?? '')
      c.firstRechargeTime = String(u.first_recharge_time ?? '')
      c.lastLoginTime = String(u.last_login_time ?? '')
    }

    // 累计充提按本机订单算（全部时间的成功单）
    const recharges: any[] = this.db
      .prepare(
        `SELECT r.user_id, SUM(r.actual_money) AS rsum, COUNT(*) AS rcnt,
                MAX(COALESCE(NULLIF(r.complete_time, ''), r.create_time)) AS last_r
         FROM recharges r JOIN abuse_cand c ON c.user_id = r.user_id
         WHERE r.is_success = 1
         GROUP BY r.user_id`
      )
      .all()
    for (const r of recharges) {
      const c = map.get(String(r.user_id))
      if (!c) continue
      c.rechargeSum = Number(r.rsum) || 0
      c.rechargeCount = Number(r.rcnt) || 0
      c.lastRechargeTime = String(r.last_r ?? '')
    }
    const withdraws: any[] = this.db
      .prepare(
        `SELECT w.user_id, SUM(w.actual_money) AS wsum, COUNT(*) AS wcnt
         FROM withdraws w JOIN abuse_cand c ON c.user_id = w.user_id
         WHERE w.is_success = 1
         GROUP BY w.user_id`
      )
      .all()
    for (const w of withdraws) {
      const c = map.get(String(w.user_id))
      if (!c) continue
      c.withdrawSum = Number(w.wsum) || 0
      c.withdrawCount = Number(w.wcnt) || 0
    }

    const rewards: any[] = this.db
      .prepare(
        `SELECT r.user_account, SUM(r.prize_amount) AS amt, COUNT(*) AS cnt, COUNT(DISTINCT r.task_type) AS types,
                SUM(CASE WHEN r.task_type = 9 AND r.task_name LIKE '%新人福利充值%' THEN 1 ELSE 0 END) AS newbie_cnt,
                SUM(CASE WHEN r.task_type = 9 AND r.task_name LIKE '%新人福利充值%' THEN r.prize_amount ELSE 0 END) AS newbie_amt
         FROM rewards r JOIN abuse_cand c ON c.account = r.user_account
         WHERE r.is_claimed = 1
         GROUP BY r.user_account`
      )
      .all()
    for (const r of rewards) {
      const c = byAccount.get(String(r.user_account))
      if (!c) continue
      c.rewardSum = Number(r.amt) || 0
      c.rewardCount = Number(r.cnt) || 0
      c.rewardTypes = Number(r.types) || 0
      c.newbieClaimCount = Number(r.newbie_cnt) || 0
      c.newbieClaimSum = Number(r.newbie_amt) || 0
    }

    // 每笔提现之前 7 天内最近一次领优惠的时间（同为 UTC+7 文本，可直接比较）
    const gaps: any[] = this.db
      .prepare(
        `SELECT w.user_id, w.create_time,
                (SELECT MAX(r.get_time) FROM rewards r
                 WHERE r.user_account = w.user_account AND r.is_claimed = 1 AND r.get_time <> ''
                   AND r.get_time <= w.create_time AND r.event_date >= date(w.event_date, '-7 day')) AS last_claim
         FROM withdraws w JOIN abuse_cand c ON c.user_id = w.user_id
         WHERE w.is_success = 1 AND w.event_date >= ? AND w.event_date <= ?`
      )
      .all(startDate, endDate)
    for (const g of gaps) {
      const c = map.get(String(g.user_id))
      if (!c || !g.last_claim) continue
      const mins = (textToMs(String(g.create_time)) - textToMs(String(g.last_claim))) / 60000
      if (mins < 0) continue
      if (c.minClaimToWithdrawMin === null || mins < c.minClaimToWithdrawMin) c.minClaimToWithdrawMin = Math.round(mins)
    }

    // 每笔提现之前最后一笔成功充值（event_ts = 到账时间，没有就是下单时间）
    const rechargeGaps: any[] = this.db
      .prepare(
        `SELECT w.user_id, w.create_ts,
                (SELECT MAX(r.event_ts) FROM recharges r
                 WHERE r.user_id = w.user_id AND r.is_success = 1 AND r.event_ts > 0 AND r.event_ts <= w.create_ts) AS last_r
         FROM withdraws w JOIN abuse_cand c ON c.user_id = w.user_id
         WHERE w.is_success = 1 AND w.event_date >= ? AND w.event_date <= ? AND w.create_ts > 0`
      )
      .all(startDate, endDate)
    for (const g of rechargeGaps) {
      const c = map.get(String(g.user_id))
      if (!c || !g.last_r) continue
      const mins = Math.round((Number(g.create_ts) - Number(g.last_r)) / 60000)
      if (c.minRechargeToWithdrawMin === null || mins < c.minRechargeToWithdrawMin) c.minRechargeToWithdrawMin = mins
    }

    let hasFlows = false
    try {
      const flows: any[] = this.db
        .prepare(
          `SELECT f.user_id, COUNT(*) AS cnt, SUM(COALESCE(f.valid_bet, 0)) AS vb, SUM(f.last_recharge_amount) AS rc,
                  SUM(CASE WHEN f.last_recharge_amount > 0 AND f.valid_bet IS NOT NULL THEN f.valid_bet END) AS mul_bet,
                  SUM(CASE WHEN f.last_recharge_amount > 0 AND f.valid_bet IS NOT NULL THEN f.last_recharge_amount END) AS mul_rc
           FROM withdraw_flows f JOIN abuse_cand c ON c.user_id = f.user_id
           WHERE f.status = 'done'
           GROUP BY f.user_id`
        )
        .all()
      for (const f of flows) {
        const c = map.get(String(f.user_id))
        if (!c) continue
        hasFlows = true
        c.flowCount = Number(f.cnt) || 0
        c.flowValidBet = Number(f.vb) || 0
        c.flowRecharge = Number(f.rc) || 0
        const mulRc = Number(f.mul_rc) || 0
        c.avgBetMultiple = mulRc > 0 ? Number(((Number(f.mul_bet) || 0) / mulRc).toFixed(2)) : null
      }
    } catch {
      // 数据端还没有 withdraw_flows 表（旧版本）
    }

    this.db.exec(`DELETE FROM abuse_cand`)
    return { rows: [...map.values()], hasFlows }
  }
}
