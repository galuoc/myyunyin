import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

/**
 * 召回赠送配送记录 recall_distributions：Tab6「立即配送」每成功一批，按账号各记一行
 * - 写在 Tab6 的数据来源库（连远程就是对方电脑的库），几台电脑看到的是同一份
 * - record_uid 由配送时间 + 账号 + 金额 + 档次生成，重复写入会忽略（补传旧记录不会重复）
 * 用来在名单里标记送过的会员、按「时间范围 + 标识」限制重复配送，以及召回领取统计
 */

/** 配送来源：召回 / 按充值日期 / 导入表格 */
export type RecallDistributionSource = 'recall' | 'recharge' | 'import'
export const normalizeSource = (v: any): RecallDistributionSource => (v === 'recharge' || v === 'import' ? v : 'recall')

export interface RecallDistributionRecord {
  /** 旧记录没有，按 recall */
  source?: RecallDistributionSource
  tag: string
  account: string
  userId: string
  amount: number
  ruleId: string
  activityId: string
  distributeTime: string
  distributeTs: number
}

const recordUid = (r: { distributeTs: number; account: string; amount: number; ruleId: string }) =>
  `${Number(r.distributeTs)}_${r.account}_${Number(r.amount)}_${r.ruleId}`

export interface RecallDistributionStat {
  account: string
  count: number
  lastTime: string
  tags: string[]
}

export interface RecallClaimRow {
  id: number
  source: RecallDistributionSource
  tag: string
  account: string
  userId: string
  amount: number
  ruleId: string
  ruleName: string
  activityId: string
  distributeTime: string
  /** 配送的彩金：已领取 / 未领取 / 本机优惠明细里还没找到 */
  claimStatus: 'claimed' | 'unclaimed' | 'notFound'
  claimTime: string
  claimedAmount: number
  /** 配送后（到这个会员下一次配送前）的超级加倍奖励 */
  superDoubleCount: number
  superDoubleAmount: number
  /** 配送后（到下一次配送前）的成功充值 */
  rechargeCount: number
  rechargeAmount: number
  /** 效果分析：配送前 / 后 windowDays 天内的成功充值（不管中间有没有再配送） */
  preRechargeCount: number
  preRechargeAmount: number
  postRechargeCount: number
  postRechargeAmount: number
  /** 配送后第一笔成功充值离配送几小时；窗口内没充值 = null */
  firstRechargeHours: number | null
  /** 配送后 windowDays 天内的每笔成功充值 [时间戳, 金额]，报表按自然日 / 配送后第几天画趋势 */
  postRecharges: [number, number][]
  /** 配送后 windowDays 天内的成功提现 */
  postWithdrawCount: number
  postWithdrawAmount: number
  /** 归到这次配送的每笔超级加倍奖励 [时间戳, 金额] */
  superDoubleEvents: [number, number][]
}

/** 赠送领取列表分页的参数（筛选 / 排序和页面上原来的一样） */
export interface RecallClaimsPageInput {
  offset?: number
  /** 0 = 不分页，全部返回（导出用） */
  limit?: number
  source?: RecallDistributionSource | 'all'
  status?: '' | RecallClaimRow['claimStatus']
  superDouble?: '' | 'yes' | 'no'
  recharge?: '' | 'yes' | 'no'
  keyword?: string
  sortKey?: 'claimTime' | 'superDouble' | 'recharge' | null
  sortDesc?: boolean
  /** 不用缓存，重新算 */
  refresh?: boolean
}

export interface RecallClaimsSummary {
  count: number
  users: number
  amount: number
  claimed: number
  claimRate: number
  claimedAmount: number
  notFound: number
  unclaimed: number
  superDoubleUsers: number
  superDoubleAmount: number
  superDoubleCount: number
  rechargeCount: number
  rechargeUsers: number
  rechargeAmount: number
}

/**
 * 对整段领取结果做筛选、排序、汇总，只返回一页：列表不用报表才要的逐笔明细（postRecharges / superDoubleEvents），
 * 几万行时整段传过去要几十 MB
 */
export function pageRecallClaims(all: RecallClaimRow[], p: RecallClaimsPageInput) {
  const sourceCounts = { recall: 0, recharge: 0, import: 0, all: all.length }
  for (const r of all) sourceCounts[r.source || 'recall']++

  const k = String(p.keyword || '').trim().toLowerCase()
  const src = p.source || 'all'
  const filtered = all.filter(
    (r) =>
      (src === 'all' || (r.source || 'recall') === src) &&
      (!p.status || r.claimStatus === p.status) &&
      (!p.superDouble || r.superDoubleCount > 0 === (p.superDouble === 'yes')) &&
      (!p.recharge || r.rechargeCount > 0 === (p.recharge === 'yes')) &&
      (!k || r.account.toLowerCase().includes(k) || r.userId.includes(k))
  )

  // 点表头排序；没领取 / 没有的始终排最后；不排序时保持配送时间从新到旧
  const key = p.sortKey || null
  let sorted = filtered
  if (key) {
    const dir = p.sortDesc === false ? 1 : -1
    const has = (r: RecallClaimRow) => (key === 'claimTime' ? !!r.claimTime : key === 'superDouble' ? r.superDoubleCount > 0 : r.rechargeCount > 0)
    sorted = [...filtered].sort((a, b) => {
      const ha = has(a)
      const hb = has(b)
      if (ha !== hb) return ha ? -1 : 1
      if (!ha) return 0
      if (key === 'claimTime') return a.claimTime < b.claimTime ? -dir : a.claimTime > b.claimTime ? dir : 0
      if (key === 'recharge') return (a.rechargeAmount - b.rechargeAmount || a.rechargeCount - b.rechargeCount) * dir
      return (a.superDoubleAmount - b.superDoubleAmount || a.superDoubleCount - b.superDoubleCount) * dir
    })
  }

  const sum = (f: (r: RecallClaimRow) => number) => filtered.reduce((s, r) => s + f(r), 0)
  const claimed = filtered.filter((r) => r.claimStatus === 'claimed').length
  const summary: RecallClaimsSummary = {
    count: filtered.length,
    users: new Set(filtered.map((r) => r.account)).size,
    amount: sum((r) => r.amount),
    claimed,
    claimRate: filtered.length ? claimed / filtered.length : 0,
    claimedAmount: sum((r) => r.claimedAmount),
    notFound: filtered.filter((r) => r.claimStatus === 'notFound').length,
    unclaimed: filtered.filter((r) => r.claimStatus === 'unclaimed').length,
    superDoubleUsers: new Set(filtered.filter((r) => r.superDoubleCount > 0).map((r) => r.account)).size,
    superDoubleAmount: sum((r) => r.superDoubleAmount),
    superDoubleCount: sum((r) => r.superDoubleCount),
    rechargeCount: sum((r) => r.rechargeCount),
    rechargeUsers: new Set(filtered.filter((r) => r.rechargeCount > 0).map((r) => r.account)).size,
    rechargeAmount: sum((r) => r.rechargeAmount),
  }

  const offset = Math.max(0, Math.floor(Number(p.offset) || 0))
  const limit = Math.max(0, Math.floor(Number(p.limit) || 0))
  const slice = limit > 0 ? sorted.slice(offset, offset + limit) : sorted.slice(offset)
  const rows = slice.map(({ postRecharges: _p, superDoubleEvents: _s, ...rest }) => rest)
  return { rows, total: filtered.length, offset, summary, sourceCounts, paged: true as const }
}

/** 后台时间是 UTC+7 */
const parseBackendTime = (t: string): number => {
  const ms = Date.parse(`${String(t).trim().replace(' ', 'T')}+07:00`)
  return Number.isFinite(ms) ? ms : 0
}
/** 配送和优惠记录的时间允许有几分钟误差 */
const MATCH_TOLERANCE_MS = 5 * 60_000

export class RecallDistributionRepository {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS recall_distributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tag TEXT NOT NULL DEFAULT '',
        user_account TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL DEFAULT 0,
        rule_id TEXT NOT NULL DEFAULT '',
        activity_id TEXT NOT NULL DEFAULT '',
        distribute_time TEXT NOT NULL DEFAULT '',
        distribute_ts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_recall_dist_account_ts ON recall_distributions(user_account, distribute_ts);
      CREATE INDEX IF NOT EXISTS idx_recall_dist_ts ON recall_distributions(distribute_ts);
    `)
    // 旧表补 record_uid 列（去重用）、source 列（配送来源）
    const cols: any[] = this.db.prepare('PRAGMA table_info(recall_distributions)').all()
    if (!cols.some((c) => c.name === 'record_uid')) {
      this.db.exec(`ALTER TABLE recall_distributions ADD COLUMN record_uid TEXT NOT NULL DEFAULT ''`)
    }
    if (!cols.some((c) => c.name === 'source')) {
      this.db.exec(`ALTER TABLE recall_distributions ADD COLUMN source TEXT NOT NULL DEFAULT 'recall'`)
    }
    // 每次启动都按统一格式重算一遍 record_uid（和 recordUid() 一致，金额整数不带 .0），再去重建唯一索引
    this.db.exec(`
      DROP INDEX IF EXISTS idx_recall_dist_uid;
      UPDATE recall_distributions
         SET record_uid = distribute_ts || '_' || user_account || '_' ||
             (CASE WHEN amount = CAST(amount AS INTEGER) THEN CAST(CAST(amount AS INTEGER) AS TEXT) ELSE CAST(amount AS TEXT) END) ||
             '_' || rule_id;
      DELETE FROM recall_distributions
       WHERE id NOT IN (SELECT MIN(id) FROM recall_distributions GROUP BY record_uid);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_recall_dist_uid ON recall_distributions(record_uid);
    `)
  }

  /** 写入配送记录，重复的（同 record_uid）忽略；返回新写入条数 */
  public insertRecords(records: RecallDistributionRecord[]): number {
    const now = Date.now()
    let added = 0
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO recall_distributions
           (record_uid, source, tag, user_account, user_id, amount, rule_id, activity_id, distribute_time, distribute_ts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      for (const r of records) {
        const res = stmt.run(recordUid(r), normalizeSource(r.source), r.tag, r.account, r.userId, r.amount, r.ruleId, r.activityId, r.distributeTime, r.distributeTs, now)
        added += Number(res.changes ?? 0)
      }
    })
    return added
  }

  /** 本表全部记录（id > afterId），补传到数据来源库用 */
  public listRecords(afterId = 0): { maxId: number; records: RecallDistributionRecord[] } {
    const rows: any[] = this.db
      .prepare(
        `SELECT id, source, tag, user_account, user_id, amount, rule_id, activity_id, distribute_time, distribute_ts
         FROM recall_distributions WHERE id > ? ORDER BY id`
      )
      .all(afterId)
    return {
      maxId: rows.reduce((m, r) => Math.max(m, Number(r.id)), afterId),
      records: rows.map((r) => ({
        source: normalizeSource(r.source),
        tag: String(r.tag),
        account: String(r.user_account),
        userId: String(r.user_id),
        amount: Number(r.amount),
        ruleId: String(r.rule_id),
        activityId: String(r.activity_id),
        distributeTime: String(r.distribute_time),
        distributeTs: Number(r.distribute_ts),
      })),
    }
  }

  /**
   * 按会员 ID 配送时本地库还查不到账号的记录，账号记成「ID:xxx」；
   * 会员同步进来后用 user_id 到会员表找回真实账号改回去，这样已送统计 / 领取记录都能按账号对上。返回改了几条
   */
  public fillAccountsFromUsers(): number {
    try {
      const res = this.db
        .prepare(
          `UPDATE recall_distributions
           SET user_account = (SELECT u.account FROM users u WHERE u.user_id = recall_distributions.user_id AND u.account <> '' LIMIT 1)
           WHERE user_account LIKE 'ID:%' AND user_id <> ''
             AND EXISTS (SELECT 1 FROM users u WHERE u.user_id = recall_distributions.user_id AND u.account <> '')`
        )
        .run()
      return Number(res.changes ?? 0)
    } catch {
      // 会员表还没建（新库）：先不补
      return 0
    }
  }

  /** 时间范围内每个账号的配送次数（tag 不为 null 时只算这个标识） */
  public stats(startTs: number, endTs: number, tag: string | null): RecallDistributionStat[] {
    this.fillAccountsFromUsers()
    const params: any[] = [startTs, endTs]
    let tagSql = ''
    if (tag !== null) {
      tagSql = 'AND tag = ?'
      params.push(tag)
    }
    const rows: any[] = this.db
      .prepare(
        `SELECT user_account AS account, COUNT(*) AS cnt, MAX(distribute_time) AS lastTime, GROUP_CONCAT(DISTINCT tag) AS tags
         FROM recall_distributions
         WHERE distribute_ts >= ? AND distribute_ts <= ? ${tagSql}
         GROUP BY user_account`
      )
      .all(...params)
    return rows.map((r) => ({
      account: String(r.account),
      count: Number(r.cnt ?? 0),
      lastTime: String(r.lastTime ?? ''),
      tags: String(r.tags ?? '')
        .split(',')
        .filter((t) => t !== ''),
    }))
  }

  /** 整张表的条数和时间范围（排查「看不到记录」用） */
  public overview(): { total: number; first: string; last: string } {
    const r: any = this.db
      .prepare('SELECT COUNT(*) AS c, MIN(distribute_time) AS f, MAX(distribute_time) AS l FROM recall_distributions')
      .get()
    return { total: Number(r?.c ?? 0), first: String(r?.f ?? ''), last: String(r?.l ?? '') }
  }

  /** 用过的标识（最近的在前），给输入框做候选 */
  public tags(limit = 30): string[] {
    const rows: any[] = this.db
      .prepare(
        `SELECT tag, MAX(distribute_ts) AS ts FROM recall_distributions WHERE tag <> '' GROUP BY tag ORDER BY ts DESC LIMIT ?`
      )
      .all(limit)
    return rows.map((r) => String(r.tag))
  }

  /**
   * 配送后的领取情况：时间范围内的配送记录（tag 为 null 不限标识），逐条对上本机同步的优惠明细和充值
   * - 配送的彩金：同账号、自定义活动 (6-11)、活动 ID 相同（后台没返回活动 ID 的不比）、金额相同、配送后创建的第一条优惠记录
   * - 超级加倍奖励 (6-52)、成功充值：归到这个会员在它之前最近的一次配送
   */
  /** 每个超级加倍档次各阶的奖励倍数（从同步下来的档次 raw_json 里读） */
  private ruleMultiples(): Map<string, number[]> {
    const out = new Map<string, number[]>()
    const rows: any[] = this.db.prepare('SELECT id, raw_json FROM super_double_rules').all()
    for (const r of rows) {
      try {
        const tiers = JSON.parse(String(r.raw_json || '{}'))?.tiers
        const mults = (Array.isArray(tiers) ? tiers : []).map((t: any) => Number(t?.bonusMultiple)).filter((m: number) => m > 0)
        if (mults.length) out.set(String(r.id), [...new Set<number>(mults)])
      } catch {}
    }
    return out
  }

  /**
   * 批量查会员表：by = 'account' 时返回 账号 → 会员 ID（同账号多条取索引里第一条，和逐条 LIMIT 1 一致）；
   * by = 'user_id' 时返回 会员 ID → 账号（只要账号不为空的）。查不到的不在结果里
   */
  private lookupUsers(keys: string[], by: 'account' | 'user_id'): Map<string, string> {
    const out = new Map<string, string>()
    const uniq = [...new Set(keys.filter((k) => k !== ''))]
    const CHUNK = 500
    for (let i = 0; i < uniq.length; i += CHUNK) {
      const part = uniq.slice(i, i + CHUNK)
      const marks = part.map(() => '?').join(',')
      const rows: any[] =
        by === 'account'
          ? this.db.prepare(`SELECT account AS k, user_id AS v FROM users WHERE account IN (${marks}) ORDER BY account, rowid`).all(...part)
          : this.db.prepare(`SELECT user_id AS k, account AS v FROM users WHERE user_id IN (${marks}) AND account <> ''`).all(...part)
      for (const r of rows) {
        const k = String(r.k)
        if (!out.has(k)) out.set(k, String(r.v ?? ''))
      }
    }
    return out
  }

  /** 优惠明细最新的创建时间：create_time 没有索引，先用 event_ts 索引只看最近 7 天，查不到再全表 */
  private rewardsLatest(): string {
    const recent: any = this.db
      .prepare('SELECT MAX(create_time) AS t FROM rewards WHERE event_ts >= (SELECT MAX(event_ts) FROM rewards) - 7 * 86400000')
      .get()
    if (recent?.t) return String(recent.t)
    return String((this.db.prepare('SELECT MAX(create_time) AS t FROM rewards').get() as any)?.t ?? '')
  }

  public claims(startTs: number, endTs: number, tag: string | null, windowDays = 7) {
    this.fillAccountsFromUsers()
    const windowMs = Math.min(30, Math.max(1, Math.floor(windowDays) || 7)) * 86_400_000
    const params: any[] = [startTs, endTs]
    let tagSql = ''
    if (tag !== null) {
      tagSql = 'AND d.tag = ?'
      params.push(tag)
    }
    // 档次名单独读成 Map：JOIN ON CAST(r.id AS TEXT) 用不上索引，几万条配送时每行都要扫一遍档次表
    const ruleNames = new Map<string, string>()
    for (const r of this.db.prepare('SELECT id, name FROM super_double_rules').all() as any[]) ruleNames.set(String(r.id), String(r.name ?? ''))
    const dists: any[] = this.db
      .prepare(
        `SELECT d.id, d.source, d.tag, d.user_account, d.user_id, d.amount, d.rule_id, d.activity_id, d.distribute_time, d.distribute_ts
         FROM recall_distributions d
         WHERE d.distribute_ts >= ? AND d.distribute_ts <= ? ${tagSql}
         ORDER BY d.distribute_ts DESC, d.id DESC`
      )
      .all(...params)
    for (const d of dists) d.rule_name = ruleNames.get(String(d.rule_id)) ?? ''
    const rewardsLatest = this.rewardsLatest()
    if (dists.length === 0) return { rows: [] as RecallClaimRow[], rewardsLatest }

    const minTs = Math.min(...dists.map((d) => Number(d.distribute_ts))) - MATCH_TOLERANCE_MS

    // 认人以会员 ID 优先：配送记录有 ID 用 ID（账号用会员表按 ID 查到的为准，「ID:xxx」也能还原），
    // 没 ID 的老记录用账号到会员表补 ID；都查不到才按账号
    // 几万条配送基本是几万个不同会员：按批（IN）一次查 500 个，不逐条查会员表
    const idCache = this.lookupUsers(
      dists
        .filter((d) => !String(d.user_id || '').trim() && d.user_account && !String(d.user_account).startsWith('ID:'))
        .map((d) => String(d.user_account)),
      'account'
    )
    const idByAccount = (acc: string) => idCache.get(acc) ?? ''
    const accountCache = this.lookupUsers(
      dists.map((d) => {
        const acc = String(d.user_account)
        return String(d.user_id || '').trim() || idCache.get(acc) || (acc.startsWith('ID:') ? acc.slice(3) : '')
      }),
      'user_id'
    )
    const accountById = (uid: string) => accountCache.get(uid) ?? ''
    for (const d of dists) {
      let uid = String(d.user_id || '').trim()
      if (!uid && d.user_account && !String(d.user_account).startsWith('ID:')) {
        uid = idByAccount(String(d.user_account))
      }
      if (!uid && String(d.user_account).startsWith('ID:')) uid = String(d.user_account).slice(3)
      d.user_id = uid
      if (uid) {
        const acc = accountById(uid)
        if (acc) d.user_account = acc
      }
      d.member_key = uid ? `u:${uid}` : `a:${d.user_account}`
    }

    // 每个会员的配送按时间排好，找「某时刻之前最近的一次配送」
    const byAccount = new Map<string, any[]>()
    /** 只有账号的明细行（没 user_id）也能找到按 ID 认的会员 */
    const keyByAccount = new Map<string, string>()
    for (const d of dists) {
      const key = String(d.member_key)
      if (!byAccount.has(key)) byAccount.set(key, [])
      byAccount.get(key)!.push(d)
      const acc = String(d.user_account)
      if (acc && !acc.startsWith('ID:') && !keyByAccount.has(acc)) keyByAccount.set(acc, key)
    }
    for (const list of byAccount.values()) list.sort((a, b) => Number(a.distribute_ts) - Number(b.distribute_ts))
    /** 优惠 / 充值 / 提现明细行属于哪个会员：先按 user_id，再按账号 */
    const keyOf = (x: any): string | null => {
      const uid = String(x.user_id || '').trim()
      if (uid && byAccount.has(`u:${uid}`)) return `u:${uid}`
      return keyByAccount.get(String(x.user_account || '')) ?? null
    }
    const ownerOf = (acc: string, ts: number) => {
      const list = byAccount.get(acc)
      if (!list) return null
      let hit: any = null
      for (const d of list) {
        if (Number(d.distribute_ts) - MATCH_TOLERANCE_MS <= ts) hit = d
        else break
      }
      return hit
    }

    const result = new Map<number, RecallClaimRow>()
    for (const d of dists) {
      result.set(Number(d.id), {
        id: Number(d.id),
        source: normalizeSource(d.source),
        tag: String(d.tag),
        account: String(d.user_account),
        userId: String(d.user_id),
        amount: Number(d.amount),
        ruleId: String(d.rule_id),
        ruleName: String(d.rule_name),
        activityId: String(d.activity_id),
        distributeTime: String(d.distribute_time),
        claimStatus: 'notFound',
        claimTime: '',
        claimedAmount: 0,
        superDoubleCount: 0,
        superDoubleAmount: 0,
        rechargeCount: 0,
        rechargeAmount: 0,
        preRechargeCount: 0,
        preRechargeAmount: 0,
        postRechargeCount: 0,
        postRechargeAmount: 0,
        firstRechargeHours: null,
        postRecharges: [],
        postWithdrawCount: 0,
        postWithdrawAmount: 0,
        superDoubleEvents: [],
      })
    }

    // 优惠明细：自定义活动 6-11（配送的彩金）和超级加倍 6-52
    const minTime = new Date(minTs + 7 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
    const rewards: any[] = this.db
      .prepare(
        `SELECT user_id, user_account, task_son_type, prize_amount, is_claimed, get_time, create_time, event_ts, activity_id
         FROM rewards
         WHERE event_ts >= ? AND task_type = 6 AND task_son_type IN (11, 52) AND create_time >= ?
         ORDER BY create_time ASC`
      )
      // create_time 没有索引（100 多万行要全扫）：先用 event_ts 索引圈个范围（往前多放 1 天，不会漏），条件还是以 create_time 为准
      .all(minTs - 86_400_000, minTime)
    const usedDist = new Set<number>()
    // 先对上配送的彩金（领取状态 / 领取金额），超级加倍要靠领取金额来认
    for (const rw of rewards) {
      if (Number(rw.task_son_type) === 52) continue
      const acc = keyOf(rw)
      if (!acc) continue
      const ts = Number(rw.event_ts) || parseBackendTime(rw.create_time)
      // 配送的彩金：同一个活动、金额相同、还没对上的最早一次配送
      const amount = Number(rw.prize_amount) || 0
      const rwActivity = String(rw.activity_id || '')
      const cand = (byAccount.get(acc) || []).find(
        (d) =>
          !usedDist.has(Number(d.id)) &&
          (!rwActivity || rwActivity === String(d.activity_id)) &&
          Math.abs(Number(d.amount) - amount) < 0.01 &&
          Number(d.distribute_ts) - MATCH_TOLERANCE_MS <= ts
      )
      if (!cand) continue
      usedDist.add(Number(cand.id))
      const row = result.get(Number(cand.id))!
      const claimed = Number(rw.is_claimed) === 1
      row.claimStatus = claimed ? 'claimed' : 'unclaimed'
      row.claimTime = claimed ? String(rw.get_time || '') : ''
      row.claimedAmount = claimed ? amount : 0
    }

    // 超级加倍奖励 = 领取的彩金 × 档次某一阶的倍数（bonusMultiple）；倍数对不上的是会员参加的别的超级加倍活动，不算
    const multiplesByRule = this.ruleMultiples()
    const allMultiples = [...new Set([...multiplesByRule.values()].flat())]
    for (const rw of rewards) {
      if (Number(rw.task_son_type) !== 52) continue
      const acc = keyOf(rw)
      if (!acc) continue
      const prize = Number(rw.prize_amount) || 0
      if (prize <= 0) continue
      const rwTime = String(rw.create_time || '')
      // 这个会员已领取、开了超级加倍、领取在奖励之前的配送里，倍数对得上的最近一次
      const list = (byAccount.get(acc) || [])
        .map((d) => ({ d, row: result.get(Number(d.id))! }))
        .filter(({ d, row }) => row.claimStatus === 'claimed' && row.claimedAmount > 0 && String(d.rule_id) && row.claimTime && row.claimTime <= rwTime)
        .sort((a, b) => (a.row.claimTime < b.row.claimTime ? 1 : -1))
      const hit = list.find(({ d, row }) => {
        const mults = multiplesByRule.get(String(d.rule_id)) ?? allMultiples
        return mults.some((m) => Math.abs(row.claimedAmount * m - prize) < 1)
      })
      if (!hit) continue
      hit.row.superDoubleCount++
      hit.row.superDoubleAmount += prize
      hit.row.superDoubleEvents.push([Number(rw.event_ts) || parseBackendTime(rwTime), prize])
    }

    // 配送后的成功充值
    const recharges: any[] = this.db
      .prepare(
        `SELECT user_id, user_account, actual_money, COALESCE(NULLIF(complete_ts, 0), create_ts) AS ts
         FROM recharges
         WHERE is_success = 1 AND COALESCE(NULLIF(complete_ts, 0), create_ts) >= ?`
      )
      .all(minTs - windowMs)
    for (const rc of recharges) {
      const acc = keyOf(rc)
      if (!acc) continue
      const ts = Number(rc.ts)
      const money = Number(rc.actual_money) || 0
      // 效果分析：这个会员的每次配送，前后各 windowDays 天
      for (const d of byAccount.get(acc) || []) {
        const dts = Number(d.distribute_ts)
        const row = result.get(Number(d.id))!
        if (ts >= dts - windowMs && ts < dts) {
          row.preRechargeCount++
          row.preRechargeAmount += money
        } else if (ts >= dts && ts <= dts + windowMs) {
          row.postRechargeCount++
          row.postRechargeAmount += money
          row.postRecharges.push([ts, money])
          const h = (ts - dts) / 3_600_000
          if (row.firstRechargeHours === null || h < row.firstRechargeHours) row.firstRechargeHours = Number(h.toFixed(2))
        }
      }
      if (ts < minTs) continue
      const owner = ownerOf(acc, Number(rc.ts) + MATCH_TOLERANCE_MS)
      if (!owner || Number(rc.ts) < Number(owner.distribute_ts)) continue
      const row = result.get(Number(owner.id))!
      row.rechargeCount++
      row.rechargeAmount += Number(rc.actual_money) || 0
    }

    // 配送后 windowDays 天内的成功提现（看送了之后是不是充一点就提走）
    const withdraws: any[] = this.db
      .prepare(
        `SELECT user_id, user_account, actual_money, order_money, COALESCE(NULLIF(complete_ts, 0), create_ts) AS ts
         FROM withdraws
         WHERE is_success = 1 AND COALESCE(NULLIF(complete_ts, 0), create_ts) >= ?`
      )
      .all(minTs)
    for (const w of withdraws) {
      const acc = keyOf(w)
      if (!acc) continue
      const ts = Number(w.ts)
      const money = Number(w.order_money) || Number(w.actual_money) || 0
      for (const d of byAccount.get(acc) || []) {
        const dts = Number(d.distribute_ts)
        if (ts < dts || ts > dts + windowMs) continue
        const row = result.get(Number(d.id))!
        row.postWithdrawCount++
        row.postWithdrawAmount += money
      }
    }

    const rows = dists.map((d) => {
      const r = result.get(Number(d.id))!
      r.superDoubleAmount = Number(r.superDoubleAmount.toFixed(2))
      r.rechargeAmount = Number(r.rechargeAmount.toFixed(2))
      r.preRechargeAmount = Number(r.preRechargeAmount.toFixed(2))
      r.postRechargeAmount = Number(r.postRechargeAmount.toFixed(2))
      r.postWithdrawAmount = Number(r.postWithdrawAmount.toFixed(2))
      return r
    })
    return { rows, rewardsLatest }
  }
}
