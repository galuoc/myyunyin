import type { DatabaseSync } from 'node:sqlite'
import type { Tab5SyncSource } from '../../config'
import type { Tab5SyncStateRow } from '../types'

/**
 * 各数据源同步进度（sync_state 表）
 */
export class SyncStateRepository {
  constructor(private readonly db: DatabaseSync) {}

  public get(source: Tab5SyncSource): Tab5SyncStateRow {
    const row: any = this.db
      .prepare(`SELECT * FROM sync_state WHERE source = ?`)
      .get(source)
    return {
      source,
      backfillDone: Boolean(row?.backfill_done),
      nextPage: Number(row?.next_page ?? 0),
      totalRemote: Number(row?.total_remote ?? 0),
      syncedRows: Number(row?.synced_rows ?? 0),
      lastSyncAt: Number(row?.last_sync_at ?? 0),
      lastError: String(row?.last_error ?? ''),
      windowStartDate: String(row?.window_start_date ?? ''),
    }
  }

  public getAll(): Record<Tab5SyncSource, Tab5SyncStateRow> {
    return {
      users: this.get('users'),
      recharges: this.get('recharges'),
      withdraws: this.get('withdraws'),
      rewards: this.get('rewards'),
      patrons: this.get('patrons'),
    }
  }

  public update(
    source: Tab5SyncSource,
    patch: Partial<{
      backfillDone: boolean
      nextPage: number
      totalRemote: number
      syncedRows: number
      lastSyncAt: number
      lastError: string
      windowStartDate: string
    }>
  ): void {
    const cur = this.get(source)
    this.db
      .prepare(
        `UPDATE sync_state
         SET backfill_done = ?, next_page = ?, total_remote = ?, synced_rows = ?, last_sync_at = ?, last_error = ?, window_start_date = ?
         WHERE source = ?`
      )
      .run(
        patch.backfillDone !== undefined ? (patch.backfillDone ? 1 : 0) : cur.backfillDone ? 1 : 0,
        patch.nextPage !== undefined ? patch.nextPage : cur.nextPage,
        patch.totalRemote !== undefined ? patch.totalRemote : cur.totalRemote,
        patch.syncedRows !== undefined ? patch.syncedRows : cur.syncedRows,
        patch.lastSyncAt !== undefined ? patch.lastSyncAt : cur.lastSyncAt,
        patch.lastError !== undefined ? patch.lastError : cur.lastError,
        patch.windowStartDate !== undefined ? patch.windowStartDate : cur.windowStartDate,
        source
      )
  }

  public resetBackfill(source?: Tab5SyncSource): void {
    if (source) {
      this.db
        .prepare(`UPDATE sync_state SET backfill_done = 0, next_page = 0, last_error = '' WHERE source = ?`)
        .run(source)
    } else {
      this.db.exec(`UPDATE sync_state SET backfill_done = 0, next_page = 0, last_error = ''`)
    }
  }
}
