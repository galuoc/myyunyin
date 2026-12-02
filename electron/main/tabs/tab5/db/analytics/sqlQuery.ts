import type { DatabaseSync } from 'node:sqlite'
import type { Tab5SyncSource } from '../../config'

/**
 * 原始记录查询、表结构与只读 SQL 控制台
 */
export class SqlQuery {
  constructor(private readonly db: DatabaseSync) {}

  public queryRawRecords(input: {
    source: Tab5SyncSource
    startDate: string
    endDate: string
    keyword?: string
    page?: number
    pageSize?: number
    filters?: {
      status?: string
      channel?: string
      registerChannel?: string
      firstDeposit?: string
      userTimeMode?: 'register' | 'firstRecharge' | 'all'
      userSort?: 'register' | 'firstRecharge' | 'totalRecharge' | 'totalWithdraw' | 'netDiff'
      taskType?: string
      claimed?: string
      includeTest?: boolean
      /** 会员：normal 只看正常会员（默认），onlyTest 只看测试层级会员 */
      testMode?: 'normal' | 'onlyTest'
      opType?: string
      patronType?: string
      minAmount?: string | number
      maxAmount?: string | number
    }
  }) {
    const { source, startDate, endDate, keyword = '' } = input
    const f = input.filters || {}
    const page = Math.max(1, Number(input.page) || 1)
    const pageSize = Math.min(200, Math.max(10, Number(input.pageSize) || 50))
    const offset = (page - 1) * pageSize
    const kw = keyword.trim()
    const kwLike = `%${kw}%`
    const minAmt =
      f.minAmount !== undefined && f.minAmount !== '' && Number.isFinite(Number(f.minAmount))
        ? Number(f.minAmount)
        : null
    const maxAmt =
      f.maxAmount !== undefined && f.maxAmount !== '' && Number.isFinite(Number(f.maxAmount))
        ? Number(f.maxAmount)
        : null

    if (source === 'users') {
      const conds: string[] = [f.testMode === 'onlyTest' ? `is_test = 1` : `is_test = 0`]
      const params: any[] = []
      if (f.userTimeMode === 'firstRecharge') {
        conds.push(`first_recharge_time != '' AND substr(first_recharge_time, 1, 10) >= ? AND substr(first_recharge_time, 1, 10) <= ?`)
        params.push(startDate, endDate)
      } else if (f.userTimeMode !== 'all') {
        conds.push(`register_date >= ? AND register_date <= ?`)
        params.push(startDate, endDate)
      }
      if (kw) {
        conds.push(`(account LIKE ? OR user_id LIKE ? OR channel_source LIKE ? OR register_channel LIKE ?)`)
        params.push(kwLike, kwLike, kwLike, kwLike)
      }
      if (f.channel && f.channel.trim()) {
        conds.push(`channel_source LIKE ?`)
        params.push(`%${f.channel.trim()}%`)
      }
      if (f.registerChannel && f.registerChannel.trim()) {
        conds.push(`register_channel LIKE ?`)
        params.push(`%${f.registerChannel.trim()}%`)
      }
      if (f.firstDeposit === 'yes') {
        conds.push(`(first_recharge_amount > 0 OR first_recharge_ts > 0)`)
      } else if (f.firstDeposit === 'no') {
        conds.push(`first_recharge_amount <= 0 AND first_recharge_ts = 0`)
      }
      if (minAmt !== null) {
        conds.push(`total_recharge >= ?`)
        params.push(minAmt)
      }
      if (maxAmt !== null) {
        conds.push(`total_recharge <= ?`)
        params.push(maxAmt)
      }
      const where = conds.length > 0 ? conds.join(' AND ') : '1=1'
      const orderBy =
        f.userSort === 'firstRecharge'
          ? 'first_recharge_ts DESC'
          : f.userSort === 'totalRecharge'
            ? 'total_recharge DESC'
            : f.userSort === 'totalWithdraw'
              ? 'total_withdraw DESC'
              : f.userSort === 'netDiff'
                ? 'net_diff DESC'
                : 'register_ts DESC'

      const sumRow: any = this.db
        .prepare(
          `SELECT COUNT(*) AS c,
                  COALESCE(SUM(total_recharge), 0) AS sumA,
                  COALESCE(SUM(total_withdraw), 0) AS sumB
           FROM users WHERE ${where}`
        )
        .get(...params)
      const rows = this.db
        .prepare(
          `SELECT user_id, account, channel_source, register_channel, vip_level, balance,
                  total_recharge, total_withdraw, net_diff, recharge_count, withdraw_count,
                  first_recharge_amount, first_recharge_time, last_login_time, register_time
           FROM users WHERE ${where}
           ORDER BY ${orderBy} LIMIT ? OFFSET ?`
        )
        .all(...params, pageSize, offset)
      return {
        total: Number(sumRow?.c ?? 0),
        summary: {
          labelA: '合计总充值',
          valA: Number(Number(sumRow?.sumA ?? 0).toFixed(2)),
          labelB: '合计总提现',
          valB: Number(Number(sumRow?.sumB ?? 0).toFixed(2)),
        },
        page,
        pageSize,
        rows,
      }
    }

    if (source === 'recharges') {
      const conds: string[] = [`event_date >= ?`, `event_date <= ?`]
      const params: any[] = [startDate, endDate]
      if (kw) {
        conds.push(`(user_account LIKE ? OR user_id LIKE ? OR order_key LIKE ? OR order_no LIKE ? OR channel_name LIKE ?)`)
        params.push(kwLike, kwLike, kwLike, kwLike, kwLike)
      }
      if (f.status === 'success') {
        conds.push(`is_success = 1`)
      } else if (f.status === 'fail') {
        conds.push(`is_success = 0 AND order_status_text NOT LIKE '%支付中%' AND order_status_text NOT LIKE '%补单%'`)
      } else if (f.status === 'pending') {
        conds.push(`is_success = 0 AND (order_status_text LIKE '%支付中%' OR order_status_text LIKE '%补单%' OR order_status_text LIKE '%审核%')`)
      }
      if (f.channel && f.channel.trim()) {
        conds.push(`channel_name LIKE ?`)
        params.push(`%${f.channel.trim()}%`)
      }
      if (minAmt !== null) {
        conds.push(`actual_money >= ?`)
        params.push(minAmt)
      }
      if (maxAmt !== null) {
        conds.push(`actual_money <= ?`)
        params.push(maxAmt)
      }
      const where = conds.join(' AND ')
      const sumRow: any = this.db
        .prepare(
          `SELECT COUNT(*) AS c,
                  COALESCE(SUM(actual_money), 0) AS sumA,
                  COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS sumB
           FROM recharges WHERE ${where}`
        )
        .get(...params)
      const rows = this.db
        .prepare(
          `SELECT order_key, order_no, user_account, order_status_text, is_success, channel_name,
                  order_money, actual_money, create_time, complete_time
           FROM recharges WHERE ${where}
           ORDER BY event_ts DESC LIMIT ? OFFSET ?`
        )
        .all(...params, pageSize, offset)
      return {
        total: Number(sumRow?.c ?? 0),
        summary: {
          labelA: '筛选总额',
          valA: Number(Number(sumRow?.sumA ?? 0).toFixed(2)),
          labelB: '其中成功总额',
          valB: Number(Number(sumRow?.sumB ?? 0).toFixed(2)),
        },
        page,
        pageSize,
        rows,
      }
    }

    if (source === 'withdraws') {
      const conds: string[] = [`event_date >= ?`, `event_date <= ?`]
      const params: any[] = [startDate, endDate]
      if (kw) {
        conds.push(`(user_account LIKE ? OR user_id LIKE ? OR order_key LIKE ? OR order_no LIKE ? OR channel_name LIKE ?)`)
        params.push(kwLike, kwLike, kwLike, kwLike, kwLike)
      }
      if (f.status === 'success') {
        conds.push(`is_success = 1`)
      } else if (f.status === 'fail') {
        conds.push(`is_success = 0 AND order_status_text NOT LIKE '%支付中%' AND order_status_text NOT LIKE '%审核中%'`)
      } else if (f.status === 'pending') {
        conds.push(`is_success = 0 AND (order_status_text LIKE '%支付中%' OR order_status_text LIKE '%审核%')`)
      }
      if (f.channel && f.channel.trim()) {
        conds.push(`channel_name LIKE ?`)
        params.push(`%${f.channel.trim()}%`)
      }
      if (minAmt !== null) {
        conds.push(`actual_money >= ?`)
        params.push(minAmt)
      }
      if (maxAmt !== null) {
        conds.push(`actual_money <= ?`)
        params.push(maxAmt)
      }
      const where = conds.join(' AND ')
      const sumRow: any = this.db
        .prepare(
          `SELECT COUNT(*) AS c,
                  COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS sumA,
                  COALESCE(SUM(fee), 0) AS sumB
           FROM withdraws WHERE ${where}`
        )
        .get(...params)
      const rows = this.db
        .prepare(
          `SELECT order_key, order_no, user_account, order_status_text, is_success, channel_name,
                  order_money, actual_money, fee, create_time, complete_time
           FROM withdraws WHERE ${where}
           ORDER BY event_ts DESC LIMIT ? OFFSET ?`
        )
        .all(...params, pageSize, offset)
      return {
        total: Number(sumRow?.c ?? 0),
        summary: {
          labelA: '成功出款总额',
          valA: Number(Number(sumRow?.sumA ?? 0).toFixed(2)),
          labelB: '合计手续费',
          valB: Number(Number(sumRow?.sumB ?? 0).toFixed(2)),
        },
        page,
        pageSize,
        rows,
      }
    }

    if (source === 'patrons') {
      const conds: string[] = [`event_date >= ?`, `event_date <= ?`]
      const params: any[] = [startDate, endDate]
      if (kw) {
        conds.push(`(user_account LIKE ? OR account3d_id LIKE ? OR op_type_text LIKE ?)`)
        params.push(kwLike, kwLike, kwLike)
      }
      if (f.opType !== undefined && f.opType !== '') {
        conds.push(`op_type = ?`)
        params.push(Number(f.opType))
      }
      if (f.patronType !== undefined && f.patronType !== '') {
        conds.push(`patron_type = ?`)
        params.push(Number(f.patronType))
      }
      if (minAmt !== null) {
        conds.push(`preset_amount >= ?`)
        params.push(minAmt)
      }
      if (maxAmt !== null) {
        conds.push(`preset_amount <= ?`)
        params.push(maxAmt)
      }
      const where = conds.join(' AND ')
      const sumRow: any = this.db
        .prepare(
          `SELECT COUNT(*) AS c,
                  COALESCE(SUM(preset_amount), 0) AS sumA,
                  COALESCE(SUM(gift_amount), 0) AS sumB
           FROM patrons WHERE ${where}`
        )
        .get(...params)
      const rows = this.db
        .prepare(
          `SELECT record_key, account3d_id, user_account, op_type, op_type_text,
                  patron_type_text, preset_amount, gift_amount, bet_count, save_time
           FROM patrons WHERE ${where}
           ORDER BY save_ts DESC LIMIT ? OFFSET ?`
        )
        .all(...params, pageSize, offset)
      return {
        total: Number(sumRow?.c ?? 0),
        summary: {
          labelA: '合计预设额度',
          valA: Number(Number(sumRow?.sumA ?? 0).toFixed(2)),
          labelB: '合计实际赠送',
          valB: Number(Number(sumRow?.sumB ?? 0).toFixed(2)),
        },
        page,
        pageSize,
        rows,
      }
    }

    // rewards
    const conds: string[] = [`event_date >= ?`, `event_date <= ?`]
    const params: any[] = [startDate, endDate]
    if (!f.includeTest) {
      conds.push(`is_test = 0`)
    }
    if (kw) {
      conds.push(`(user_account LIKE ? OR user_id LIKE ? OR task_name LIKE ?)`)
      params.push(kwLike, kwLike, kwLike)
    }
    if (f.taskType && f.taskType !== '') {
      if (f.taskType === '6-53') {
        conds.push(`task_type = 6 AND task_son_type = 53`)
      } else if (f.taskType === '6-52') {
        conds.push(`task_type = 6 AND task_son_type = 52`)
      } else if (f.taskType === '6') {
        conds.push(`task_type = 6 AND task_son_type NOT IN (52, 53)`)
      } else {
        conds.push(`task_type = ?`)
        params.push(Number(f.taskType))
      }
    }
    if (f.claimed === '1') {
      conds.push(`is_claimed = 1`)
    } else if (f.claimed === '0') {
      conds.push(`is_claimed = 0`)
    }
    if (minAmt !== null) {
      conds.push(`prize_amount >= ?`)
      params.push(minAmt)
    }
    if (maxAmt !== null) {
      conds.push(`prize_amount <= ?`)
      params.push(maxAmt)
    }
    const where = conds.join(' AND ')
    const sumRow: any = this.db
      .prepare(
        `SELECT COUNT(*) AS c,
                COALESCE(SUM(prize_amount), 0) AS sumA,
                COALESCE(SUM(CASE WHEN is_claimed = 1 THEN prize_amount ELSE 0 END), 0) AS sumB
         FROM rewards WHERE ${where}`
      )
      .get(...params)
    const rows = this.db
      .prepare(
        `SELECT record_key, user_account, task_type, task_son_type, task_name,
                prize_amount, is_claimed, is_test, get_time, create_time
         FROM rewards WHERE ${where}
         ORDER BY event_ts DESC LIMIT ? OFFSET ?`
      )
      .all(...params, pageSize, offset)
    return {
      total: Number(sumRow?.c ?? 0),
      summary: {
        labelA: '合计赠送金额',
        valA: Number(Number(sumRow?.sumA ?? 0).toFixed(2)),
        labelB: '其中已领取',
        valB: Number(Number(sumRow?.sumB ?? 0).toFixed(2)),
      },
      page,
      pageSize,
      rows,
    }
  }

  public getSchemaInfo(): { table: string; columns: { name: string; type: string }[] }[] {
    const tables: any[] = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
      )
      .all()
    return tables.map((t) => {
      const name = String(t.name)
      const cols: any[] = this.db.prepare(`PRAGMA table_info("${name.replace(/"/g, '')}")`).all()
      return {
        table: name,
        columns: cols.map((c) => ({
          name: String(c.name),
          type: String(c.type || ''),
        })),
      }
    })
  }

  public executeReadOnlySql(
    rawSql: string,
    maxRows = 1000
  ): {
    ok: boolean
    columns: string[]
    rows: Record<string, any>[]
    rowCount: number
    truncated: boolean
    elapsedMs: number
    error?: string
  } {
    const t0 = Date.now()
    const sql = String(rawSql || '').trim()
    if (!sql) {
      return {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
        error: '请输入 SQL 查询语句',
      }
    }

    // 去除开头注释和末尾分号，严格限制为只读查询（防止误删/误改本地库）
    const cleaned = sql
      .replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
      .replace(/;+\s*$/g, '')
      .trim()

    if (!/^(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(cleaned)) {
      return {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        elapsedMs: Date.now() - t0,
        error: '为保护本地数据库安全，仅允许执行只读查询（SELECT / WITH / PRAGMA / EXPLAIN）',
      }
    }

    if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM)\b/i.test(cleaned)) {
      return {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        elapsedMs: Date.now() - t0,
        error: '检测到写操作关键字，已拦截（仅允许只读查询）',
      }
    }

    try {
      const stmt = this.db.prepare(cleaned)
      const allRows: any[] = stmt.all()
      const safeCap = Math.min(5000, Math.max(50, Number(maxRows) || 1000))
      const truncated = allRows.length > safeCap
      const sliced = truncated ? allRows.slice(0, safeCap) : allRows
      const columns = sliced.length > 0 ? Object.keys(sliced[0]) : []
      return {
        ok: true,
        columns,
        rows: sliced,
        rowCount: allRows.length,
        truncated,
        elapsedMs: Date.now() - t0,
      }
    } catch (err: any) {
      return {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        elapsedMs: Date.now() - t0,
        error: err?.message || 'SQL 执行失败',
      }
    }
  }
}
