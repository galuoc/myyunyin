import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

/**
 * 渠道统计 channel_stats（后台「注册渠道统计」/register/channel/static/list，按 统计日期 + 渠道 一行）：
 * 一行同时包含后台导出的两张报表的列
 * - 渠道留存统计：新增、首充 / 二充 / 三充、充提、投注、会员输赢
 * - 渠道转化统计：PC / H5 / PWA / App / OP 落地页的访问、新增、下载安装点击
 * 列定义同时用于建表和写入，主键 (report_date, channel_id, currency)
 */

type ColKind = 'int' | 'money' | 'pct'

// [列名, 接口字段, 类型, 中文含义]
type ColSpec = readonly [string, string, ColKind, string]

const COMMON_COLS = `
  report_date TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT '',
  currency_desc TEXT NOT NULL DEFAULT '',
  channel_name TEXT NOT NULL DEFAULT '',
  channel_type_desc TEXT NOT NULL DEFAULT '',
  agent_account TEXT NOT NULL DEFAULT '',`

const RETENTION_COLS: readonly ColSpec[] = [
  ['new_user_count', 'newUserCount', 'int', '新增会员'],
  ['new_agent_count', 'newAgentCount', 'int', '新增代理'],
  ['recharge_conversion_rate', 'rechargeConversionRate', 'pct', '充值转换率（%，如 27.13）'],
  ['first_pay_user_count', 'firstPayUserCount', 'int', '首充人数'],
  ['first_pay_amount', 'firstPayAmount', 'money', '首充金额'],
  ['reg_and_pay_user_count', 'regAndPayUserCount', 'int', '新增且首充人数'],
  ['reg_and_pay_amount', 'regAndPayAmount', 'money', '当天注册且首充金额'],
  ['second_pay_user_count', 'secondPayUserCount', 'int', '二充人数'],
  ['second_pay_amount', 'secondPayAmount', 'money', '二充金额'],
  ['third_pay_user_count', 'thirdPayUserCount', 'int', '三充人数'],
  ['third_pay_amount', 'thirdPayAmount', 'money', '三充金额'],
  ['first_day_second_pay_user_count', 'firstDaySecondPayUserCount', 'int', '当日首充且二充人数'],
  ['first_day_second_pay_amount', 'firstDaySecondPayAmount', 'money', '当日首充且二充金额'],
  ['first_day_third_pay_user_count', 'firstDayThirdPayUserCount', 'int', '当日首充且三充人数'],
  ['first_day_third_pay_amount', 'firstDayThirdPayAmount', 'money', '当日首充且三充金额'],
  ['total_pay_user_count', 'totalPayUserCount', 'int', '充值人数'],
  ['total_pay_amount', 'totalPayAmount', 'money', '充值金额'],
  ['withdraw_user_count', 'withdrawUserCount', 'int', '提现人数'],
  ['withdraw_amount', 'withdrawAmount', 'money', '提现金额'],
  ['bet_user_count', 'betUserCount', 'int', '投注人数'],
  ['bet_amount', 'betAmount', 'money', '投注金额'],
  ['user_net_win_loss', 'userNetWinLoss', 'money', '会员输赢（负数为会员输、平台赢）'],
]

const CONVERSION_COLS: readonly ColSpec[] = [
  ['visit_pc', 'visitPc', 'int', 'PC访问'],
  ['visit_pc_new', 'visitPcNew', 'int', 'PC新增访问'],
  ['visit_h5', 'visitH5', 'int', 'H5访问'],
  ['visit_h5_new', 'visitH5New', 'int', 'H5新增访问'],
  ['pwa_launch', 'pwaLaunch', 'int', 'PWA启动'],
  ['pwa_launch_new', 'pwaLaunchNew', 'int', 'PWA新增启动'],
  ['pwa_visit_android', 'pwaVisitAndroid', 'int', 'PWA访问(安卓)'],
  ['pwa_visit_ios', 'pwaVisitIos', 'int', 'PWA访问(iOS)'],
  ['pwa_new_android', 'pwaNewAndroid', 'int', 'PWA新增(安卓)'],
  ['pwa_new_ios', 'pwaNewIos', 'int', 'PWA新增(iOS)'],
  ['fast_app_launch', 'fastAppLaunch', 'int', '极速App访问'],
  ['fast_app_launch_new', 'fastAppLaunchNew', 'int', '极速App新增'],
  ['native_app_launch', 'nativeAppLaunch', 'int', '原生App访问'],
  ['native_app_launch_new', 'nativeAppLaunchNew', 'int', '原生App新增'],
  ['visit_total', 'visitTotal', 'int', '访问合计'],
  ['visit_total_new', 'visitTotalNew', 'int', '新增合计'],
  ['install_app', 'installApp', 'int', '原生App下载点击'],
  ['install_pwa', 'installPwa', 'int', 'PWA安装点击'],
  ['install_app_fast', 'installAppFast', 'int', '极速App下载点击'],
  ['op_visit_android', 'opVisitAndroid', 'int', 'OP落地页访问(安卓)'],
  ['op_visit_ios', 'opVisitIos', 'int', 'OP落地页访问(iOS)'],
  ['op_click_android', 'opClickAndroid', 'int', 'OP下载点击(安卓)'],
  ['op_click_ios', 'opClickIos', 'int', 'OP下载点击(iOS)'],
  ['op_install_android', 'appLaunchAndroid', 'int', 'OP安装量(安卓)'],
  ['op_install_ios', 'appLaunchIos', 'int', 'OP安装量(iOS)'],
  ['op_register_android', 'appRegisterAndroid', 'int', 'OP注册量(安卓)'],
  ['op_register_ios', 'appRegisterIos', 'int', 'OP注册量(iOS)'],
  ['app_visit_android', 'appVisitAndroid', 'int', 'App访问(安卓)'],
  ['app_visit_new_android', 'appVisitNewAndroid', 'int', 'App新增(安卓)'],
  ['app_visit_ios', 'appVisitIos', 'int', 'App访问(iOS)'],
  ['app_visit_new_ios', 'appVisitNewIos', 'int', 'App新增(iOS)'],
  // 新增会员、新增且首充人数两张报表都有，已在留存列中
  ['new_user_bet_count', 'newUserBetCount', 'int', '新增且投注人数'],
]

const TABLE = 'channel_stats'
const COLS: readonly ColSpec[] = [...RETENTION_COLS, ...CONVERSION_COLS]

export function createChannelStatsTables(db: DatabaseSync): void {
  // 早期版本拆成了两张表，数据可以从接口重新拉取，直接删掉
  db.exec(`DROP TABLE IF EXISTS channel_retention_stats; DROP TABLE IF EXISTS channel_conversion_stats;`)
  const cols = COLS.map(([col, , kind]) => `  ${col} ${kind === 'int' ? 'INTEGER' : 'REAL'} NOT NULL DEFAULT 0,`).join('\n')
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (${COMMON_COLS}
${cols}
      raw_update_time TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (report_date, channel_id, currency)
    );
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_channel ON ${TABLE}(channel_id, report_date);
  `)
}

/** "2,731,964.00" / "27.13%" / null → 数字 */
function toNumber(raw: any, kind: ColKind): number {
  const n = Number(String(raw ?? '').replace(/[,%\s]/g, ''))
  if (!Number.isFinite(n)) return 0
  return kind === 'int' ? Math.round(n) : n
}

export class ChannelStatsRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** 写入接口原始行，返回写入行数 */
  public upsertRaw(rows: any[]): number {
    const valid = rows.filter((r) => r?.reportDate && r?.channelId !== undefined && r?.channelId !== null)
    if (valid.length === 0) return 0
    const now = Date.now()
    const cols = [
      'report_date',
      'channel_id',
      'currency',
      'currency_desc',
      'channel_name',
      'channel_type_desc',
      'agent_account',
      ...COLS.map(([col]) => col),
      'raw_update_time',
      'updated_at',
    ]
    const updates = cols.slice(3).map((c) => `${c} = excluded.${c}`).join(', ')
    const stmt = this.db.prepare(
      `INSERT INTO ${TABLE} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
       ON CONFLICT(report_date, channel_id, currency) DO UPDATE SET ${updates}`
    )
    withTransaction(this.db, () => {
      for (const r of valid) {
        stmt.run(
          String(r.reportDate).slice(0, 10),
          String(r.channelId),
          String(r.currency ?? ''),
          String(r.currencyDesc ?? ''),
          String(r.channelName ?? ''),
          String(r.channelTypeDesc ?? ''),
          String(r.agentAccount ?? ''),
          ...COLS.map(([, field, kind]) => toNumber(r[field], kind)),
          String(r.updateTime ?? ''),
          now
        )
      }
    })
    return valid.length
  }

  public count(): number {
    const r: any = this.db.prepare(`SELECT COUNT(*) AS c FROM ${TABLE}`).get()
    return Number(r?.c ?? 0)
  }

  /** 本地行数、天数与日期范围 */
  public summary(): { count: number; dayCount: number; minDate: string; maxDate: string } {
    const r: any = this.db
      .prepare(
        `SELECT COUNT(*) AS c, COUNT(DISTINCT report_date) AS d, MIN(report_date) AS mn, MAX(report_date) AS mx FROM ${TABLE}`
      )
      .get()
    return {
      count: Number(r?.c ?? 0),
      dayCount: Number(r?.d ?? 0),
      minDate: String(r?.mn ?? ''),
      maxDate: String(r?.mx ?? ''),
    }
  }

  public clear(): void {
    this.db.exec(`DELETE FROM ${TABLE}`)
  }

  /** 区间内已有数据的日期 */
  public getDates(startDate: string, endDate: string): Set<string> {
    const rows: any[] = this.db
      .prepare(
        `SELECT DISTINCT report_date AS d FROM ${TABLE} WHERE report_date >= ? AND report_date <= ?`
      )
      .all(startDate, endDate)
    return new Set(rows.map((r) => String(r.d)))
  }
}
