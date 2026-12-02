import type { DatabaseSync } from 'node:sqlite'
import type { Tab5SyncSource } from '../../config'
import type { Tab5ResyncTask } from '../types'

/**
 * 按日期段手动重同步的进度（resync_tasks 表），每个数据源最多一条
 */
export class ResyncTaskRepository {
  constructor(private readonly db: DatabaseSync) {}

  public get(source: Tab5SyncSource): Tab5ResyncTask | null {
    const row: any = this.db.prepare(`SELECT * FROM resync_tasks WHERE source = ?`).get(source)
    return row ? this.toTask(row) : null
  }

  public getAll(): Partial<Record<Tab5SyncSource, Tab5ResyncTask>> {
    const rows: any[] = this.db.prepare(`SELECT * FROM resync_tasks`).all()
    const out: Partial<Record<Tab5SyncSource, Tab5ResyncTask>> = {}
    for (const r of rows) out[r.source as Tab5SyncSource] = this.toTask(r)
    return out
  }

  public save(task: Omit<Tab5ResyncTask, 'updatedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO resync_tasks (source, start_date, end_date, resume_date, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET
           start_date = excluded.start_date,
           end_date = excluded.end_date,
           resume_date = excluded.resume_date,
           updated_at = excluded.updated_at`
      )
      .run(task.source, task.startDate, task.endDate, task.resumeDate, Date.now())
  }

  public updateResumeDate(source: Tab5SyncSource, resumeDate: string): void {
    this.db
      .prepare(`UPDATE resync_tasks SET resume_date = ?, updated_at = ? WHERE source = ?`)
      .run(resumeDate, Date.now(), source)
  }

  public clear(source: Tab5SyncSource): void {
    this.db.prepare(`DELETE FROM resync_tasks WHERE source = ?`).run(source)
  }

  private toTask(r: any): Tab5ResyncTask {
    return {
      source: r.source,
      startDate: String(r.start_date),
      endDate: String(r.end_date),
      resumeDate: String(r.resume_date),
      updatedAt: Number(r.updated_at ?? 0),
    }
  }
}
