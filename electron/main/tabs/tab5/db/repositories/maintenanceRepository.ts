import type { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import type { Tab5SyncSource } from '../../config'

/**
 * 跨表维护：各表条数、主键集合、过期清理、清空表、库文件大小
 */
export class MaintenanceRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly dbPath: string
  ) {}

  public getCounts(): Record<Tab5SyncSource, number> {
    const u: any = this.db.prepare(`SELECT COUNT(*) AS c FROM users`).get()
    const r: any = this.db.prepare(`SELECT COUNT(*) AS c FROM recharges`).get()
    const w: any = this.db.prepare(`SELECT COUNT(*) AS c FROM withdraws`).get()
    const rw: any = this.db.prepare(`SELECT COUNT(*) AS c FROM rewards`).get()
    const pt: any = this.db.prepare(`SELECT COUNT(*) AS c FROM patrons`).get()
    return {
      users: Number(u?.c ?? 0),
      recharges: Number(r?.c ?? 0),
      withdraws: Number(w?.c ?? 0),
      rewards: Number(rw?.c ?? 0),
      patrons: Number(pt?.c ?? 0),
    }
  }

  /**
   * 各表在同步窗口 [startDate, endDate] 内的本地条数，口径与远端接口的日期筛选一致：
   * 会员按注册日、优惠明细按领取时间（timeType=1）、充值/提现/养客按 event_date
   */
  public getWindowCounts(startDate: string, endDate: string): Record<Tab5SyncSource, number> {
    const count = (sql: string, ...args: string[]): number => {
      const row: any = this.db.prepare(sql).get(...args)
      return Number(row?.c ?? 0)
    }
    const byEventDate = (table: string) =>
      count(`SELECT COUNT(*) AS c FROM ${table} WHERE event_date >= ? AND event_date <= ?`, startDate, endDate)
    return {
      users: count(
        `SELECT COUNT(*) AS c FROM users WHERE register_date >= ? AND register_date <= ?`,
        startDate,
        endDate
      ),
      recharges: byEventDate('recharges'),
      withdraws: byEventDate('withdraws'),
      rewards: count(
        `SELECT COUNT(*) AS c FROM rewards WHERE get_time >= ? AND get_time <= ?`,
        `${startDate} 00:00:00`,
        `${endDate} 23:59:59`
      ),
      patrons: byEventDate('patrons'),
    }
  }

  /**
   * 返回 keys 中本地已存在的主键（增量同步判断一页尾部是否已全部入库）
   */
  public filterExistingKeys(source: Tab5SyncSource, keys: string[]): Set<string> {
    if (keys.length === 0) return new Set()
    const col = this.keyColumn(source)
    const rows: any[] = this.db
      .prepare(`SELECT ${col} AS k FROM ${source} WHERE ${col} IN (${keys.map(() => '?').join(',')})`)
      .all(...keys)
    return new Set(rows.map((r) => String(r.k)))
  }

  private keyColumn(source: Tab5SyncSource): string {
    return source === 'users'
      ? 'user_id'
      : source === 'rewards' || source === 'patrons'
        ? 'record_key'
        : 'order_key'
  }

  public getAllKeys(source: Tab5SyncSource): Set<string> {
    const col = this.keyColumn(source)
    const rows: any[] = this.db.prepare(`SELECT ${col} AS k FROM ${source}`).all()
    const set = new Set<string>()
    for (const r of rows) {
      if (r?.k !== undefined && r?.k !== null) set.add(String(r.k))
    }
    return set
  }

  public pruneOlderThan(cutoffDate: string): {
    recharges: number
    withdraws: number
    rewards: number
    patrons: number
  } {
    // 会员表 (users) 永久保存，仅清理超过保留天数的充值、提现、优惠明细、养客记录
    const r2 = this.db
      .prepare(`DELETE FROM recharges WHERE event_date != '' AND event_date < ?`)
      .run(cutoffDate)
    const r3 = this.db
      .prepare(`DELETE FROM withdraws WHERE event_date != '' AND event_date < ?`)
      .run(cutoffDate)
    const r4 = this.db
      .prepare(`DELETE FROM rewards WHERE event_date != '' AND event_date < ?`)
      .run(cutoffDate)
    const r5 = this.db
      .prepare(`DELETE FROM patrons WHERE event_date != '' AND event_date < ?`)
      .run(cutoffDate)
    const totalDeleted =
      Number(r2.changes) + Number(r3.changes) + Number(r4.changes) + Number(r5.changes)
    if (totalDeleted > 0) {
      try {
        this.db.exec('PRAGMA incremental_vacuum(200);')
      } catch { }
    }
    return {
      recharges: Number(r2.changes),
      withdraws: Number(r3.changes),
      rewards: Number(r4.changes),
      patrons: Number(r5.changes),
    }
  }

  public clear(source: Tab5SyncSource): number {
    const allowed: Tab5SyncSource[] = ['users', 'recharges', 'withdraws', 'rewards', 'patrons']
    if (!allowed.includes(source)) {
      throw new Error(`不支持清理的表: ${source}`)
    }
    const res = this.db.prepare(`DELETE FROM ${source}`).run()
    this.db
      .prepare(
        `UPDATE sync_state
         SET backfill_done = 0,
             next_page = 0,
             total_remote = 0,
             synced_rows = 0,
             last_error = '',
             window_start_date = ''
         WHERE source = ?`
      )
      .run(source)
    try {
      this.db.exec('PRAGMA incremental_vacuum(500);')
    } catch {}
    return Number(res.changes ?? 0)
  }

  public getDbSizeBytes(): number {
    try {
      let total = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0
      const walPath = `${this.dbPath}-wal`
      if (fs.existsSync(walPath)) total += fs.statSync(walPath).size
      return total
    } catch {
      return 0
    }
  }
}
