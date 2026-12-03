import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

/**
 * 超级加倍档次 super_double_rules（后台「超级加倍」/superDoubleReward/list 的规则列表）
 * 召回赠送给会员选档次用；不随常规同步，Tab6 打开召回赠送时按需刷新，整表替换
 */

export interface SuperDoubleRuleTier {
  rechargeAmount: number
  bonusMultiple: number
  auditMultiple: number
}

export interface SuperDoubleRule {
  id: number
  name: string
  status: number
  statusName: string
  doubleModeName: string
  rewardRuleTypeName: string
  sendWayName: string
  validDays: number | null
  rechargeMethodNames: string
  tiers: SuperDoubleRuleTier[]
  updateTime: number
}

export class SuperDoubleRuleRepository {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS super_double_rules (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        status INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT NOT NULL DEFAULT '{}',
        synced_at INTEGER NOT NULL DEFAULT 0
      );
    `)
  }

  /** 用后台最新列表整表替换，返回条数 */
  public replaceAll(rows: any[]): number {
    const now = Date.now()
    withTransaction(this.db, () => {
      this.db.exec('DELETE FROM super_double_rules')
      const stmt = this.db.prepare(
        'INSERT OR REPLACE INTO super_double_rules (id, name, status, raw_json, synced_at) VALUES (?, ?, ?, ?, ?)'
      )
      for (const r of rows) {
        const id = Number(r?.id)
        if (!Number.isFinite(id)) continue
        stmt.run(id, String(r.name ?? ''), Number(r.status ?? 0), JSON.stringify(r), now)
      }
    })
    return rows.length
  }

  public list(): { rules: SuperDoubleRule[]; syncedAt: number } {
    const rows: any[] = this.db.prepare('SELECT raw_json, synced_at FROM super_double_rules ORDER BY id DESC').all()
    const rules = rows.map((row) => {
      const r = JSON.parse(String(row.raw_json || '{}'))
      return {
        id: Number(r.id),
        name: String(r.name ?? ''),
        status: Number(r.status ?? 0),
        statusName: String(r.statusName ?? ''),
        doubleModeName: String(r.doubleModeName ?? ''),
        rewardRuleTypeName: String(r.rewardRuleTypeName ?? ''),
        sendWayName: String(r.sendWayName ?? ''),
        validDays: r.validDays === null || r.validDays === undefined ? null : Number(r.validDays),
        rechargeMethodNames: String(r.rechargeMethodNames ?? ''),
        tiers: (Array.isArray(r.tiers) ? r.tiers : [])
          .slice()
          .sort((a: any, b: any) => Number(a.sortNo ?? 0) - Number(b.sortNo ?? 0))
          .map((t: any) => ({
            rechargeAmount: Number(t.rechargeAmount ?? 0),
            bonusMultiple: Number(t.bonusMultiple ?? 0),
            auditMultiple: Number(t.auditMultiple ?? 0),
          })),
        updateTime: Number(r.updateTime ?? 0),
      }
    })
    const syncedAt = rows.reduce((m, row) => Math.max(m, Number(row.synced_at ?? 0)), 0)
    return { rules, syncedAt }
  }
}
