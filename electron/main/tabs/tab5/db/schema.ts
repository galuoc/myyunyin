import type { DatabaseSync } from 'node:sqlite'
import type { Tab5SyncSource } from '../config'
import { createChannelStatsTables } from './repositories/channelStatsRepository'
import { createGameStatTables } from './repositories/gameStatRepository'

function applyPragmas(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -64000;
    PRAGMA temp_store = MEMORY;
    PRAGMA mmap_size = 268435456;
    PRAGMA auto_vacuum = INCREMENTAL;
  `)
}

function createTablesAndMigrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      account TEXT NOT NULL DEFAULT '',
      channel_source TEXT NOT NULL DEFAULT '',
      register_channel TEXT NOT NULL DEFAULT '',
      register_source TEXT NOT NULL DEFAULT '',
      vip_level INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      balance REAL NOT NULL DEFAULT 0,
      total_recharge REAL NOT NULL DEFAULT 0,
      total_withdraw REAL NOT NULL DEFAULT 0,
      recharge_count INTEGER NOT NULL DEFAULT 0,
      withdraw_count INTEGER NOT NULL DEFAULT 0,
      first_recharge_amount REAL NOT NULL DEFAULT 0,
      first_recharge_time TEXT NOT NULL DEFAULT '',
      first_recharge_ts INTEGER NOT NULL DEFAULT 0,
      register_time TEXT NOT NULL DEFAULT '',
      register_ts INTEGER NOT NULL DEFAULT 0,
      register_date TEXT NOT NULL DEFAULT '',
      last_login_time TEXT NOT NULL DEFAULT '',
      parent_account TEXT NOT NULL DEFAULT '',
      agent_account TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_users_reg_ts ON users(register_ts);
    CREATE INDEX IF NOT EXISTS idx_users_reg_date ON users(register_date);
    CREATE INDEX IF NOT EXISTS idx_users_first_ts ON users(first_recharge_ts);
    CREATE INDEX IF NOT EXISTS idx_users_account ON users(account);
    CREATE INDEX IF NOT EXISTS idx_users_channel ON users(channel_source, register_date);
    CREATE INDEX IF NOT EXISTS idx_users_reg_channel ON users(register_channel, register_date);

    CREATE TABLE IF NOT EXISTS recharges (
      order_key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT '',
      user_account TEXT NOT NULL DEFAULT '',
      order_status INTEGER NOT NULL DEFAULT 0,
      order_status_text TEXT NOT NULL DEFAULT '',
      is_success INTEGER NOT NULL DEFAULT 0,
      tripartite_id TEXT NOT NULL DEFAULT '',
      channel_name TEXT NOT NULL DEFAULT '',
      order_money REAL NOT NULL DEFAULT 0,
      actual_money REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      create_time TEXT NOT NULL DEFAULT '',
      create_ts INTEGER NOT NULL DEFAULT 0,
      complete_time TEXT NOT NULL DEFAULT '',
      complete_ts INTEGER NOT NULL DEFAULT 0,
      event_ts INTEGER NOT NULL DEFAULT 0,
      event_date TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_recharges_event_date ON recharges(event_date, is_success);
    CREATE INDEX IF NOT EXISTS idx_recharges_event_ts ON recharges(event_ts);
    CREATE INDEX IF NOT EXISTS idx_recharges_create_ts ON recharges(create_ts);
    CREATE INDEX IF NOT EXISTS idx_recharges_user ON recharges(user_account, event_date);
    CREATE INDEX IF NOT EXISTS idx_recharges_user_ts ON recharges(user_account, is_success, event_ts);
    CREATE INDEX IF NOT EXISTS idx_recharges_uid_ts ON recharges(user_id, is_success, event_ts);
    CREATE INDEX IF NOT EXISTS idx_recharges_channel ON recharges(channel_name, event_date, is_success);

    CREATE TABLE IF NOT EXISTS withdraws (
      order_key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT '',
      user_account TEXT NOT NULL DEFAULT '',
      order_status INTEGER NOT NULL DEFAULT 0,
      order_status_text TEXT NOT NULL DEFAULT '',
      is_success INTEGER NOT NULL DEFAULT 0,
      tripartite_id TEXT NOT NULL DEFAULT '',
      channel_name TEXT NOT NULL DEFAULT '',
      withdraw_type TEXT NOT NULL DEFAULT '',
      order_money REAL NOT NULL DEFAULT 0,
      actual_money REAL NOT NULL DEFAULT 0,
      fee REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      create_time TEXT NOT NULL DEFAULT '',
      create_ts INTEGER NOT NULL DEFAULT 0,
      complete_time TEXT NOT NULL DEFAULT '',
      complete_ts INTEGER NOT NULL DEFAULT 0,
      event_ts INTEGER NOT NULL DEFAULT 0,
      event_date TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_withdraws_event_date ON withdraws(event_date, is_success);
    CREATE INDEX IF NOT EXISTS idx_withdraws_event_ts ON withdraws(event_ts);
    CREATE INDEX IF NOT EXISTS idx_withdraws_create_ts ON withdraws(create_ts);
    CREATE INDEX IF NOT EXISTS idx_withdraws_user ON withdraws(user_account, event_date);
    CREATE INDEX IF NOT EXISTS idx_withdraws_user_ts ON withdraws(user_account, is_success, event_ts);
    CREATE INDEX IF NOT EXISTS idx_withdraws_uid_ts ON withdraws(user_id, is_success, event_ts);

    CREATE TABLE IF NOT EXISTS rewards (
      record_key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT '',
      user_account TEXT NOT NULL DEFAULT '',
      task_type INTEGER NOT NULL DEFAULT 0,
      task_son_type INTEGER NOT NULL DEFAULT 0,
      task_name TEXT NOT NULL DEFAULT '',
      prize_amount REAL NOT NULL DEFAULT 0,
      is_claimed INTEGER NOT NULL DEFAULT 0,
      get_time TEXT NOT NULL DEFAULT '',
      create_time TEXT NOT NULL DEFAULT '',
      event_ts INTEGER NOT NULL DEFAULT 0,
      event_date TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    -- 优惠彩金结构按发放日 / 领取时间分组汇总：两个覆盖索引，查询不用回表（索引前缀和原 idx_rewards_event_date 一样，旧索引在迁移里删掉）
    CREATE INDEX IF NOT EXISTS idx_rewards_cov_date ON rewards(event_date, task_type, task_son_type, is_claimed, prize_amount, user_id, user_account, task_name);
    CREATE INDEX IF NOT EXISTS idx_rewards_cov_get ON rewards(is_claimed, get_time, task_type, task_son_type, prize_amount, user_id, user_account, task_name);
    CREATE INDEX IF NOT EXISTS idx_rewards_event_ts ON rewards(event_ts);
    CREATE INDEX IF NOT EXISTS idx_rewards_user ON rewards(user_account, event_date);
    CREATE INDEX IF NOT EXISTS idx_rewards_get_time ON rewards(get_time);

    CREATE TABLE IF NOT EXISTS patrons (
      record_key TEXT PRIMARY KEY,
      agent_id INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL DEFAULT '',
      account3d_id TEXT NOT NULL DEFAULT '',
      user_account TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      op_type INTEGER NOT NULL DEFAULT 0,
      op_type_text TEXT NOT NULL DEFAULT '',
      patron_type INTEGER NOT NULL DEFAULT 0,
      patron_type_text TEXT NOT NULL DEFAULT '',
      preset_amount REAL NOT NULL DEFAULT 0,
      gift_amount REAL NOT NULL DEFAULT 0,
      bet_count INTEGER NOT NULL DEFAULT 0,
      success_bet_count INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      save_ts INTEGER NOT NULL DEFAULT 0,
      event_date TEXT NOT NULL DEFAULT '',
      save_time TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_patrons_event_date ON patrons(event_date, op_type);
    CREATE INDEX IF NOT EXISTS idx_patrons_save_ts ON patrons(save_ts);
    CREATE INDEX IF NOT EXISTS idx_patrons_user ON patrons(user_account, event_date);
    CREATE INDEX IF NOT EXISTS idx_patrons_uid ON patrons(account3d_id, event_date);

    CREATE TABLE IF NOT EXISTS sync_state (
      source TEXT PRIMARY KEY,
      backfill_done INTEGER NOT NULL DEFAULT 0,
      next_page INTEGER NOT NULL DEFAULT 0,
      total_remote INTEGER NOT NULL DEFAULT 0,
      synced_rows INTEGER NOT NULL DEFAULT 0,
      last_sync_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      window_start_date TEXT NOT NULL DEFAULT ''
    );

    -- 按日期段手动重同步的进度：未完成（手动停止/报错/关闭应用）时保留，下次可从 resume_date 继续
    CREATE TABLE IF NOT EXISTS resync_tasks (
      source TEXT PRIMARY KEY,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      resume_date TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    -- 首充养客统计每日快照：每天 12:00 (UTC+7) 后生成截至昨天的数据，写入后不再变动
    CREATE TABLE IF NOT EXISTS first_deposit_patron_snapshots (
      target_date TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      generated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS daily_op_reports (
      report_date TEXT PRIMARY KEY,
      currency_desc TEXT NOT NULL DEFAULT '印尼盾',
      account_balance REAL NOT NULL DEFAULT 0,
      balance_change REAL NOT NULL DEFAULT 0,
      channel_unique_ip INTEGER NOT NULL DEFAULT 0,
      new_agents INTEGER NOT NULL DEFAULT 0,
      big_players INTEGER NOT NULL DEFAULT 0,
      new_members_registered INTEGER NOT NULL DEFAULT 0,
      first_deposit_members INTEGER NOT NULL DEFAULT 0,
      login_members INTEGER NOT NULL DEFAULT 0,
      deposit_members INTEGER NOT NULL DEFAULT 0,
      deposit_times INTEGER NOT NULL DEFAULT 0,
      withdraw_members INTEGER NOT NULL DEFAULT 0,
      withdraw_times INTEGER NOT NULL DEFAULT 0,
      first_deposit_amount REAL NOT NULL DEFAULT 0,
      total_deposit REAL NOT NULL DEFAULT 0,
      transfer_deposit REAL NOT NULL DEFAULT 0,
      third_party_deposit REAL NOT NULL DEFAULT 0,
      total_withdraw REAL NOT NULL DEFAULT 0,
      transfer_withdraw REAL NOT NULL DEFAULT 0,
      deposit_withdraw_diff REAL NOT NULL DEFAULT 0,
      manual_add REAL NOT NULL DEFAULT 0,
      manual_sub REAL NOT NULL DEFAULT 0,
      game_bet_members INTEGER NOT NULL DEFAULT 0,
      game_effective_bet REAL NOT NULL DEFAULT 0,
      game_kill_rate TEXT NOT NULL DEFAULT '0.00%',
      game_profit_loss REAL NOT NULL DEFAULT 0,
      game_bet_settlement_no REAL NOT NULL DEFAULT 0,
      game_capital REAL NOT NULL DEFAULT 0,
      bet_to_deposit_ratio REAL NOT NULL DEFAULT 0,
      commission REAL NOT NULL DEFAULT 0,
      gift_total REAL NOT NULL DEFAULT 0,
      test_gift_total REAL NOT NULL DEFAULT 0,
      activity_rewards REAL NOT NULL DEFAULT 0,
      vip_backwater REAL NOT NULL DEFAULT 0,
      vip_rewards REAL NOT NULL DEFAULT 0,
      recharge_gift REAL NOT NULL DEFAULT 0,
      first_recharge_and_register_count INTEGER NOT NULL DEFAULT 0,
      raw_update_time TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    -- 日运营报表人工调整（剔除异常会员输赢等）：单独存，同步 daily_op_reports 不会覆盖，读的时候套上
    CREATE TABLE IF NOT EXISTS daily_op_adjustments (
      report_date TEXT PRIMARY KEY,
      member_win REAL NOT NULL DEFAULT 0,
      effective_bet REAL NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `)

  const insertInit = db.prepare(
    `INSERT OR IGNORE INTO sync_state (source, backfill_done, next_page, total_remote, synced_rows, last_sync_at, last_error, window_start_date)
     VALUES (?, 0, 0, 0, 0, 0, '', '')`
  )
  for (const src of ['users', 'recharges', 'withdraws', 'rewards', 'patrons'] as Tab5SyncSource[]) {
    insertInit.run(src)
  }

  // 自动迁移 users 表的快照基准列（用于后续充提流水增量累加且绝不重复计算）
  const existingCols = new Set(
    (db.prepare(`PRAGMA table_info(users)`).all() as any[]).map((c) => String(c.name))
  )
  const addCols: [string, string][] = [
    ['net_diff', 'REAL NOT NULL DEFAULT 0'],
    ['last_active_ts', 'INTEGER NOT NULL DEFAULT 0'],
    ['snapshot_ts', 'INTEGER NOT NULL DEFAULT 0'],
    ['base_total_recharge', 'REAL NOT NULL DEFAULT 0'],
    ['base_total_withdraw', 'REAL NOT NULL DEFAULT 0'],
    ['base_recharge_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['base_withdraw_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['base_first_recharge_amount', 'REAL NOT NULL DEFAULT 0'],
    ['base_first_recharge_time', "TEXT NOT NULL DEFAULT ''"],
    ['base_first_recharge_ts', 'INTEGER NOT NULL DEFAULT 0'],
  ]
  let addedAnyCol = false
  for (const [col, def] of addCols) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def};`)
      addedAnyCol = true
    }
  }
  if (addedAnyCol) {
    db.exec(`
      UPDATE users SET
        net_diff = ROUND(total_recharge - total_withdraw, 2),
        snapshot_ts = CASE WHEN snapshot_ts > 0 THEN snapshot_ts ELSE updated_at END,
        base_total_recharge = total_recharge,
        base_total_withdraw = total_withdraw,
        base_recharge_count = recharge_count,
        base_withdraw_count = withdraw_count,
        base_first_recharge_amount = first_recharge_amount,
        base_first_recharge_time = first_recharge_time,
        base_first_recharge_ts = first_recharge_ts
      WHERE snapshot_ts = 0;
    `)
  }

  // 自动迁移 recharges / withdraws 表的 order_no (平台订单号 R.../W...) 列，并修正 withdraws 中 order_status=2 (风控审核拒绝) 被误判为成功的历史数据
  for (const tbl of ['recharges', 'withdraws'] as const) {
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(${tbl})`).all() as any[]).map((c) => String(c.name))
    )
    if (!cols.has('order_no')) {
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN order_no TEXT NOT NULL DEFAULT '';`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${tbl}_order_no ON ${tbl}(order_no);`)
    }
  }
  // 提现的转账方式（后台 financeAuditWithdrawType：1 自动转账、2 手动），0 = 没记到（加这列之前同步的单）
  {
    const cols = new Set((db.prepare(`PRAGMA table_info(withdraws)`).all() as any[]).map((c) => String(c.name)))
    if (!cols.has('finance_withdraw_type')) {
      db.exec(`ALTER TABLE withdraws ADD COLUMN finance_withdraw_type INTEGER NOT NULL DEFAULT 0;`)
    }
  }
  try {
    db.exec(`
      UPDATE withdraws
      SET is_success = 0
      WHERE is_success = 1
        AND (order_status_text LIKE '%拒绝%' OR order_status_text LIKE '%取消%' OR order_status_text LIKE '%失败%' OR order_status_text LIKE '%超时%');
    `)
  } catch { }

  // 一次性修复旧版因使用 orderIndex 作主键导致的充值表覆盖污染，自动清空并重新回溯
  try {
    const badRow: any = db
      .prepare(`SELECT COUNT(*) AS c FROM recharges WHERE order_key IN ('-1', '1', '2', '3', '4')`)
      .get()
    if (Number(badRow?.c ?? 0) >= 3) {
      db.exec(`DELETE FROM recharges;`)
      db
        .prepare(
          `UPDATE sync_state SET backfill_done = 0, next_page = 0, synced_rows = 0, last_error = '', window_start_date = '' WHERE source = 'recharges'`
        )
        .run()
    }
  } catch { }
  // 兼容旧库：自动补齐 daily_op_reports.test_gift_total 与 rewards.is_test 字段
  try {
    db.exec(`ALTER TABLE daily_op_reports ADD COLUMN test_gift_total REAL NOT NULL DEFAULT 0;`)
  } catch {}
  try {
    db.exec(`ALTER TABLE rewards ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;`)
  } catch {}
  // 优惠明细的活动 ID（自定义活动配送对领取用）；旧库补字段
  try {
    db.exec(`ALTER TABLE rewards ADD COLUMN activity_id TEXT NOT NULL DEFAULT '';`)
  } catch {}
  // 自定义活动以前没认出子类型、存成了 6-0，改成和后台一致的 6-11
  try {
    db.exec(
      `UPDATE rewards SET task_son_type = 11 WHERE task_type = 6 AND task_son_type = 0 AND task_name LIKE '%自定义活动%';`
    )
  } catch {}
  // 打码 / 抢红包 / 签到 / 救援金 / 幸运注单 / 分享转盘 / 回归彩金、每日累计充值 / 有效投注 / 亏损：后台只给中文小类名，以前没认出、存成了 x-0，按名字补上小类
  try {
    const fixes: [number, string, number][] = [
      [6, '活动领取 / 打码 /%', 8],
      [6, '活动领取 / 抢红包活动%', 12],
      [6, '活动领取 / 签到活动%', 13],
      [6, '活动领取 / 救援金活动%', 15],
      [6, '活动领取 / 幸运注单活动%', 16],
      [6, '活动领取 / 分享转盘活动%', 17],
      [6, '活动领取 / 回归彩金%', 55],
      [10, '任务中心-每日 / 任务中心-每日累计充值%', 29],
      [10, '任务中心-每日 / 任务中心-每日累计有效投注%', 31],
      [10, '任务中心-每日 / 任务中心-每日累计亏损%', 36],
    ]
    const stmt = db.prepare(
      `UPDATE rewards SET task_son_type = ? WHERE task_type = ? AND task_son_type = 0 AND task_name LIKE ?`
    )
    for (const [t, like, son] of fixes) stmt.run(son, t, like)
  } catch {}
  // 手动标成测试的会员（Tab6「标为测试」）：同步会员时也保持 is_test = 1，不被后台层级冲掉
  db.exec(`
    CREATE TABLE IF NOT EXISTS manual_test_users (
      user_id TEXT PRIMARY KEY,
      account TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0
    );
  `)
  // 会员每日投注（后台会员综合报表按天拉）：活动预测的 VIP 周 / 月俸禄按打码量算
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_daily_bets (
      date TEXT NOT NULL,
      user_id TEXT NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      vip_level INTEGER NOT NULL DEFAULT 0,
      bet REAL NOT NULL DEFAULT 0,
      valid_bet REAL NOT NULL DEFAULT 0,
      win_lose REAL NOT NULL DEFAULT 0,
      recharge REAL NOT NULL DEFAULT 0,
      withdraw REAL NOT NULL DEFAULT 0,
      reward REAL NOT NULL DEFAULT 0,
      vip_reward REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (date, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_daily_bets_user ON user_daily_bets(user_id, date);
    -- 会员历史总打码底数：开站 ~ as_of 的累计（VIP 升级按历史总打码算；as_of 之后的加每日投注）
    CREATE TABLE IF NOT EXISTS user_bet_baseline (
      user_id TEXT PRIMARY KEY,
      bet REAL NOT NULL DEFAULT 0,
      valid_bet REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_bet_baseline_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      start_date TEXT NOT NULL DEFAULT '',
      as_of TEXT NOT NULL DEFAULT '',
      rows INTEGER NOT NULL DEFAULT 0,
      fetched_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_daily_bet_days (
      date TEXT PRIMARY KEY,
      rows INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      synced_at INTEGER NOT NULL DEFAULT 0
    );
  `)
  // 会员也存测试层级（is_test = 1），统计时排除；旧库补字段
  try {
    db.exec(`ALTER TABLE users ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;`)
  } catch {}
  // 排除测试会员的子查询（user_id / account NOT IN (... WHERE is_test = 1)）走这个索引，不再每次扫整张会员表
  db.exec(`CREATE INDEX IF NOT EXISTS idx_users_test ON users(is_test, user_id, account);`)
  // idx_rewards_cov_date 已覆盖原来的 (event_date, task_type, task_son_type)
  db.exec(`DROP INDEX IF EXISTS idx_rewards_event_date;`)
  // 以前导入会员报表时，Excel 数字单元格里的会员 ID 存成了 6.2106378E7 这种写法，和同步来的 62106378 成了两个会员：
  // 已有正常 ID 的，把测试层级标记和空着的渠道补过去，再删掉这一行；没有的，把 ID 改回整数
  try {
    const bad = `user_id GLOB '[0-9]*' AND user_id NOT GLOB '*[^0-9.Ee+]*' AND user_id GLOB '*[.Ee]*'
      AND CAST(user_id AS REAL) = CAST(CAST(user_id AS REAL) AS INTEGER)`
    const fixedId = `CAST(CAST(user_id AS REAL) AS INTEGER)`
    const hasBad = db.prepare(`SELECT 1 FROM users WHERE ${bad} LIMIT 1`).get()
    if (hasBad) {
      db.exec('BEGIN')
      try {
        db.exec(`
          UPDATE users AS g SET
            is_test = MAX(g.is_test, b.is_test),
            channel_source = CASE WHEN g.channel_source = '' THEN b.channel_source ELSE g.channel_source END,
            register_channel = CASE WHEN g.register_channel = '' THEN b.register_channel ELSE g.register_channel END
          FROM (SELECT ${fixedId} AS gid, is_test, channel_source, register_channel FROM users WHERE ${bad}) AS b
          WHERE g.user_id = CAST(b.gid AS TEXT);
          DELETE FROM users WHERE ${bad}
            AND EXISTS (SELECT 1 FROM users g WHERE g.user_id = CAST(${fixedId.replace(/user_id/g, 'users.user_id')} AS TEXT));
          UPDATE users SET user_id = CAST(${fixedId} AS TEXT) WHERE ${bad};
        `)
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    }
  } catch {}
}

/**
 * 打开数据库后调用：设置 PRAGMA、建表/建索引并执行旧库兼容迁移（全部幂等，每次启动都会执行）
 */
export function initTab5Schema(db: DatabaseSync): void {
  applyPragmas(db)
  createTablesAndMigrate(db)
  createChannelStatsTables(db)
  createGameStatTables(db)
}
