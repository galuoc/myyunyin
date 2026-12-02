import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

/**
 * 首充养客统计每日快照（first_deposit_patron_snapshots 表）：
 * 每个日期只写一次，之后二存/三存等随时间变化的指标不再更新
 */
export class FirstDepositPatronSnapshotRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** 区间内已生成快照的日期 */
  public getDates(startDate: string, endDate: string): Set<string> {
    const rows: any[] = this.db
      .prepare(
        `SELECT target_date AS d FROM first_deposit_patron_snapshots
         WHERE target_date >= ? AND target_date <= ?`
      )
      .all(startDate, endDate)
    return new Set(rows.map((r) => String(r.d)))
  }

  /** 区间内的快照，日期倒序；每条附带 snapshotAt（生成时间戳） */
  public getRange(startDate: string, endDate: string): any[] {
    const rows: any[] = this.db
      .prepare(
        `SELECT payload, generated_at FROM first_deposit_patron_snapshots
         WHERE target_date >= ? AND target_date <= ?
         ORDER BY target_date DESC`
      )
      .all(startDate, endDate)
    return rows.map((r) => ({ ...JSON.parse(String(r.payload)), snapshotAt: Number(r.generated_at ?? 0) }))
  }

  /** 只插入尚无快照的日期，已存在的保持不变；返回新写入条数 */
  public insertMissing(items: { targetDate: string }[]): number {
    if (items.length === 0) return 0
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO first_deposit_patron_snapshots (target_date, payload, generated_at)
       VALUES (?, ?, ?)`
    )
    const now = Date.now()
    let inserted = 0
    withTransaction(this.db, () => {
      for (const it of items) {
        inserted += Number(stmt.run(it.targetDate, JSON.stringify(it), now).changes ?? 0)
      }
    })
    return inserted
  }
}
