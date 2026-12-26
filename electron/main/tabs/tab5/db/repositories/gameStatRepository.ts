import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

/**
 * 后台「游戏统计汇总」（/gameStat/listSummary?groupBy=game_id）按天落库：
 * - game_daily_stats：每个 统计日期 report_date + 游戏 game_id 一行（含厂商 platform_name、游戏类型 game_type_name、注单数、人数、投注、有效投注、派彩、平台输赢 bet_win、杀率）
 * - game_daily_stat_days：记录哪些日期已同步过及行数，供历史回溯跳过已拉日期
 *
 * 口径说明：bet_win = 平台游戏输赢（正数 = 平台赢 / 会员输，负数 = 平台亏 / 会员赢）。
 */

export function createGameStatTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS game_daily_stats (
      report_date TEXT NOT NULL,
      game_id INTEGER NOT NULL,
      game_name TEXT NOT NULL DEFAULT '',
      game_type INTEGER NOT NULL DEFAULT 0,
      game_type_name TEXT NOT NULL DEFAULT '',
      platform_id INTEGER NOT NULL DEFAULT 0,
      platform_name TEXT NOT NULL DEFAULT '',
      bet_count INTEGER NOT NULL DEFAULT 0,
      user_count INTEGER NOT NULL DEFAULT 0,
      bet REAL NOT NULL DEFAULT 0,
      valid_bet REAL NOT NULL DEFAULT 0,
      win REAL NOT NULL DEFAULT 0,
      bet_win REAL NOT NULL DEFAULT 0,
      kill_rate REAL NOT NULL DEFAULT 0,
      rtp REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (report_date, game_id)
    );
    CREATE INDEX IF NOT EXISTS idx_game_daily_stats_date_win ON game_daily_stats(report_date, bet_win);
    CREATE INDEX IF NOT EXISTS idx_game_daily_stats_platform ON game_daily_stats(platform_name, report_date);
    CREATE INDEX IF NOT EXISTS idx_game_daily_stats_type ON game_daily_stats(game_type_name, report_date);
    CREATE INDEX IF NOT EXISTS idx_game_daily_stats_name ON game_daily_stats(game_name, report_date);

    CREATE TABLE IF NOT EXISTS game_daily_stat_days (
      report_date TEXT PRIMARY KEY,
      rows INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      synced_at INTEGER NOT NULL DEFAULT 0
    );
  `)
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (v === null || v === undefined || v === '') return 0
  const n = Number(String(v).replace(/[,%\s]/g, ''))
  return Number.isFinite(n) ? n : 0
}

export class GameStatRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** 整天覆盖写入某一天各游戏的统计汇总 */
  public replaceDay(reportDate: string, rawRows: any[], total: number): number {
    const now = Date.now()
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO game_daily_stats (
        report_date, game_id, game_name, game_type, game_type_name,
        platform_id, platform_name, bet_count, user_count,
        bet, valid_bet, win, bet_win, kill_rate, rtp, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    let written = 0
    withTransaction(this.db, () => {
      this.db.prepare(`DELETE FROM game_daily_stats WHERE report_date = ?`).run(reportDate)
      for (const r of rawRows) {
        if (!r || typeof r !== 'object') continue
        const gameId = Math.round(toNum(r.gameId))
        if (!gameId) continue
        const bet = toNum(r.bet)
        const validBet = toNum(r.validBet)
        const win = toNum(r.win)
        const betWin = toNum(r.betWin)
        const rawKill = toNum(r.killRate)
        const killRate = rawKill !== 0 || bet === 0 ? rawKill : Number(((betWin / bet) * 100).toFixed(2))
        const rawRtp = toNum(r.rtp)
        const rtp = rawRtp !== 0 || bet === 0 ? rawRtp : Number(((win / bet) * 100).toFixed(2))
        insert.run(
          reportDate,
          gameId,
          String(r.gameName || '').trim(),
          Math.round(toNum(r.gameType)),
          String(r.gameTypeName || '').trim(),
          Math.round(toNum(r.platformId)),
          String(r.platformName || '').trim(),
          Math.round(toNum(r.betCount)),
          Math.round(toNum(r.userCount)),
          bet,
          validBet,
          win,
          betWin,
          killRate,
          rtp,
          now
        )
        written++
      }
      this.db
        .prepare(`INSERT OR REPLACE INTO game_daily_stat_days (report_date, rows, total, synced_at) VALUES (?, ?, ?, ?)`)
        .run(reportDate, written, Math.max(written, Math.round(toNum(total))), now)
    })
    return written
  }

  /** 查询区间内已经同步过的日期集合 */
  public getDates(startDate: string, endDate: string): Set<string> {
    const rows = this.db
      .prepare(`SELECT report_date FROM game_daily_stat_days WHERE report_date BETWEEN ? AND ?`)
      .all(startDate, endDate) as any[]
    return new Set(rows.map((r) => String(r.report_date)))
  }

  public summary(): { days: number; rows: number; minDate: string; maxDate: string; lastSyncedAt: number } {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS days, COALESCE(SUM(rows), 0) AS rows,
                COALESCE(MIN(report_date), '') AS min_date,
                COALESCE(MAX(report_date), '') AS max_date,
                COALESCE(MAX(synced_at), 0) AS last_synced_at
         FROM game_daily_stat_days`
      )
      .get() as any
    return {
      days: Number(r?.days || 0),
      rows: Number(r?.rows || 0),
      minDate: String(r?.min_date || ''),
      maxDate: String(r?.max_date || ''),
      lastSyncedAt: Number(r?.last_synced_at || 0),
    }
  }
}

