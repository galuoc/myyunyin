import type { DatabaseSync } from 'node:sqlite'
import type { Tab5PatronRecord } from '../types'
import { withTransaction } from '../transaction'

/**
 * 养客记录 patrons：写入
 */
export class PatronRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsert(records: Tab5PatronRecord[]): { insertedOrUpdated: number } {
    if (records.length === 0) return { insertedOrUpdated: 0 }
    const now = Date.now()
    const stmt = this.db.prepare(`
      INSERT INTO patrons (
        record_key, agent_id, agent_name, account3d_id, user_account, user_id,
        op_type, op_type_text, patron_type, patron_type_text,
        preset_amount, gift_amount, bet_count, success_bet_count,
        currency, save_ts, event_date, save_time, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(record_key) DO UPDATE SET
        agent_id = excluded.agent_id,
        agent_name = excluded.agent_name,
        account3d_id = excluded.account3d_id,
        user_account = excluded.user_account,
        user_id = excluded.user_id,
        op_type = excluded.op_type,
        op_type_text = excluded.op_type_text,
        patron_type = excluded.patron_type,
        patron_type_text = excluded.patron_type_text,
        preset_amount = excluded.preset_amount,
        gift_amount = excluded.gift_amount,
        bet_count = excluded.bet_count,
        success_bet_count = excluded.success_bet_count,
        currency = excluded.currency,
        save_ts = excluded.save_ts,
        event_date = excluded.event_date,
        save_time = excluded.save_time,
        updated_at = excluded.updated_at
    `)
    withTransaction(this.db, () => {
      for (const r of records) {
        stmt.run(
          r.recordKey,
          r.agentId,
          r.agentName,
          r.account3dId,
          r.userAccount,
          r.userId,
          r.opType,
          r.opTypeText,
          r.patronType,
          r.patronTypeText,
          r.presetAmount,
          r.giftAmount,
          r.betCount,
          r.successBetCount,
          r.currency,
          r.saveTs,
          r.eventDate,
          r.saveTime,
          now
        )
      }
    })
    return { insertedOrUpdated: records.length }
  }
}
