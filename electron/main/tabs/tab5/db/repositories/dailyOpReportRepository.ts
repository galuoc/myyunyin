import type { DatabaseSync } from 'node:sqlite'
import type { Tab5DailyOpAdjustment, Tab5DailyOpReportRecord } from '../types'
import { withTransaction } from '../transaction'

/**
 * 日运营报表 daily_op_reports：写入与按日期读取
 */
export class DailyOpReportRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsert(records: Tab5DailyOpReportRecord[]): number {
    if (records.length === 0) return 0
    const now = Date.now()
    const stmt = this.db.prepare(`
      INSERT INTO daily_op_reports (
        report_date, currency_desc, account_balance, balance_change,
        channel_unique_ip, new_agents, big_players,
        new_members_registered, first_deposit_members, login_members,
        deposit_members, deposit_times, withdraw_members, withdraw_times,
        first_deposit_amount, total_deposit, transfer_deposit, third_party_deposit,
        total_withdraw, transfer_withdraw, deposit_withdraw_diff,
        manual_add, manual_sub,
        game_bet_members, game_effective_bet, game_kill_rate, game_profit_loss,
        game_bet_settlement_no, game_capital, bet_to_deposit_ratio,
        commission, gift_total, test_gift_total, activity_rewards, vip_backwater, vip_rewards, recharge_gift,
        first_recharge_and_register_count, raw_update_time, updated_at
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?
      )
      ON CONFLICT(report_date) DO UPDATE SET
        currency_desc = excluded.currency_desc,
        account_balance = excluded.account_balance,
        balance_change = excluded.balance_change,
        channel_unique_ip = excluded.channel_unique_ip,
        new_agents = excluded.new_agents,
        big_players = excluded.big_players,
        new_members_registered = excluded.new_members_registered,
        first_deposit_members = excluded.first_deposit_members,
        login_members = excluded.login_members,
        deposit_members = excluded.deposit_members,
        deposit_times = excluded.deposit_times,
        withdraw_members = excluded.withdraw_members,
        withdraw_times = excluded.withdraw_times,
        first_deposit_amount = excluded.first_deposit_amount,
        total_deposit = excluded.total_deposit,
        transfer_deposit = excluded.transfer_deposit,
        third_party_deposit = excluded.third_party_deposit,
        total_withdraw = excluded.total_withdraw,
        transfer_withdraw = excluded.transfer_withdraw,
        deposit_withdraw_diff = excluded.deposit_withdraw_diff,
        manual_add = excluded.manual_add,
        manual_sub = excluded.manual_sub,
        game_bet_members = excluded.game_bet_members,
        game_effective_bet = excluded.game_effective_bet,
        game_kill_rate = excluded.game_kill_rate,
        game_profit_loss = excluded.game_profit_loss,
        game_bet_settlement_no = excluded.game_bet_settlement_no,
        game_capital = excluded.game_capital,
        bet_to_deposit_ratio = excluded.bet_to_deposit_ratio,
        commission = excluded.commission,
        gift_total = excluded.gift_total,
        test_gift_total = CASE
          WHEN excluded.test_gift_total > 0 THEN excluded.test_gift_total
          ELSE daily_op_reports.test_gift_total
        END,
        activity_rewards = excluded.activity_rewards,
        vip_backwater = excluded.vip_backwater,
        vip_rewards = excluded.vip_rewards,
        recharge_gift = excluded.recharge_gift,
        first_recharge_and_register_count = CASE
          WHEN excluded.first_recharge_and_register_count > 0 THEN excluded.first_recharge_and_register_count
          ELSE daily_op_reports.first_recharge_and_register_count
        END,
        raw_update_time = excluded.raw_update_time,
        updated_at = excluded.updated_at
    `)
    withTransaction(this.db, () => {
      for (const r of records) {
        stmt.run(
          r.reportDate,
          r.currencyDesc,
          r.accountBalance,
          r.balanceChange,
          r.channelUniqueIp,
          r.newAgents,
          r.bigPlayers,
          r.newMembersRegistered,
          r.firstDepositMembers,
          r.loginMembers,
          r.depositMembers,
          r.depositTimes,
          r.withdrawMembers,
          r.withdrawTimes,
          r.firstDepositAmount,
          r.totalDeposit,
          r.transferDeposit,
          r.thirdPartyDeposit,
          r.totalWithdraw,
          r.transferWithdraw,
          r.depositWithdrawDiff,
          r.manualAdd,
          r.manualSub,
          r.gameBetMembers,
          r.gameEffectiveBet,
          r.gameKillRate,
          r.gameProfitLoss,
          r.gameBetSettlementNo,
          r.gameCapital,
          r.betToDepositRatio,
          r.commission,
          r.giftTotal,
          Number(r.testGiftTotal ?? 0),
          r.activityRewards,
          r.vipBackwater,
          r.vipRewards,
          r.rechargeGift,
          r.firstRechargeAndRegisterCount,
          r.rawUpdateTime,
          now
        )
      }
    })
    return records.length
  }

  public count(): number {
    const r: any = this.db.prepare(`SELECT COUNT(*) AS c FROM daily_op_reports`).get()
    return Number(r?.c ?? 0)
  }

  public getRange(startDate: string, endDate: string): Tab5DailyOpReportRecord[] {
    const rows: any[] = this.db
      .prepare(
        `SELECT * FROM daily_op_reports
         WHERE report_date >= ? AND report_date <= ?
         ORDER BY report_date DESC`
      )
      .all(startDate, endDate)
    const adjustments = new Map(this.listAdjustments(startDate, endDate).map((a) => [a.reportDate, a]))
    return rows.map((r) => this.applyAdjustment(this.toRecord(r), adjustments.get(String(r.report_date))))
  }

  // ===== 人工调整（daily_op_adjustments）：同步只写 daily_op_reports，调整单独存，读的时候再套上 =====

  public listAdjustments(startDate = '', endDate = '9999-12-31'): Tab5DailyOpAdjustment[] {
    const rows: any[] = this.db
      .prepare(
        `SELECT * FROM daily_op_adjustments WHERE report_date >= ? AND report_date <= ? ORDER BY report_date DESC`
      )
      .all(startDate, endDate)
    return rows.map((r) => ({
      reportDate: String(r.report_date),
      memberWin: Number(r.member_win ?? 0),
      effectiveBet: Number(r.effective_bet ?? 0),
      note: String(r.note || ''),
      updatedAt: Number(r.updated_at ?? 0),
    }))
  }

  /** 金额都是 0 就等于删掉 */
  public setAdjustment(input: { reportDate: string; memberWin: number; effectiveBet: number; note?: string }): void {
    const date = String(input.reportDate || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`日期格式不对：${date}`)
    const memberWin = Number(input.memberWin) || 0
    const effectiveBet = Number(input.effectiveBet) || 0
    if (memberWin === 0 && effectiveBet === 0) {
      this.deleteAdjustment(date)
      return
    }
    this.db
      .prepare(
        `INSERT INTO daily_op_adjustments (report_date, member_win, effective_bet, note, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(report_date) DO UPDATE SET member_win = excluded.member_win, effective_bet = excluded.effective_bet,
           note = excluded.note, updated_at = excluded.updated_at`
      )
      .run(date, memberWin, effectiveBet, String(input.note ?? '').trim(), Date.now())
  }

  public deleteAdjustment(reportDate: string): void {
    this.db.prepare(`DELETE FROM daily_op_adjustments WHERE report_date = ?`).run(reportDate)
  }

  /**
   * 套用调整：游戏输赢 = 后台值 + 剔除的会员输赢（会员赢 4 亿 → 平台输赢 +4 亿）；游戏资金跟着反向改；
   * 有效投注减掉剔除的投注；杀率 = 输赢 / 有效投注 重算；投注充值比按投注同比例缩
   */
  private applyAdjustment(rec: Tab5DailyOpReportRecord, adj?: Tab5DailyOpAdjustment): Tab5DailyOpReportRecord {
    if (!adj) return rec
    const profit = Number((rec.gameProfitLoss + adj.memberWin).toFixed(2))
    const bet = Number((rec.gameEffectiveBet - adj.effectiveBet).toFixed(2))
    return {
      ...rec,
      gameProfitLoss: profit,
      gameCapital: Number((rec.gameCapital - adj.memberWin).toFixed(2)),
      gameEffectiveBet: bet,
      gameKillRate: bet > 0 ? `${((profit / bet) * 100).toFixed(2)}%` : rec.gameKillRate,
      betToDepositRatio:
        adj.effectiveBet && rec.gameEffectiveBet > 0
          ? Number(((rec.betToDepositRatio * bet) / rec.gameEffectiveBet).toFixed(2))
          : rec.betToDepositRatio,
      adjustment: {
        ...adj,
        rawGameProfitLoss: rec.gameProfitLoss,
        rawGameEffectiveBet: rec.gameEffectiveBet,
        rawGameKillRate: rec.gameKillRate,
        rawGameCapital: rec.gameCapital,
      },
    }
  }

  private toRecord(r: any): Tab5DailyOpReportRecord {
    return {
      reportDate: String(r.report_date),
      currencyDesc: String(r.currency_desc || '印尼盾'),
      accountBalance: Number(r.account_balance ?? 0),
      balanceChange: Number(r.balance_change ?? 0),
      channelUniqueIp: Number(r.channel_unique_ip ?? 0),
      newAgents: Number(r.new_agents ?? 0),
      bigPlayers: Number(r.big_players ?? 0),
      newMembersRegistered: Number(r.new_members_registered ?? 0),
      firstDepositMembers: Number(r.first_deposit_members ?? 0),
      loginMembers: Number(r.login_members ?? 0),
      depositMembers: Number(r.deposit_members ?? 0),
      depositTimes: Number(r.deposit_times ?? 0),
      withdrawMembers: Number(r.withdraw_members ?? 0),
      withdrawTimes: Number(r.withdraw_times ?? 0),
      firstDepositAmount: Number(r.first_deposit_amount ?? 0),
      totalDeposit: Number(r.total_deposit ?? 0),
      transferDeposit: Number(r.transfer_deposit ?? 0),
      thirdPartyDeposit: Number(r.third_party_deposit ?? 0),
      totalWithdraw: Number(r.total_withdraw ?? 0),
      transferWithdraw: Number(r.transfer_withdraw ?? 0),
      depositWithdrawDiff: Number(r.deposit_withdraw_diff ?? 0),
      manualAdd: Number(r.manual_add ?? 0),
      manualSub: Number(r.manual_sub ?? 0),
      gameBetMembers: Number(r.game_bet_members ?? 0),
      gameEffectiveBet: Number(r.game_effective_bet ?? 0),
      gameKillRate: String(r.game_kill_rate || '0.00%'),
      gameProfitLoss: Number(r.game_profit_loss ?? 0),
      gameBetSettlementNo: Number(r.game_bet_settlement_no ?? 0),
      gameCapital: Number(r.game_capital ?? 0),
      betToDepositRatio: Number(r.bet_to_deposit_ratio ?? 0),
      commission: Number(r.commission ?? 0),
      giftTotal: Number(r.gift_total ?? 0),
      testGiftTotal: Number(r.test_gift_total ?? 0),
      activityRewards: Number(r.activity_rewards ?? 0),
      vipBackwater: Number(r.vip_backwater ?? 0),
      vipRewards: Number(r.vip_rewards ?? 0),
      rechargeGift: Number(r.recharge_gift ?? 0),
      firstRechargeAndRegisterCount: Number(r.first_recharge_and_register_count ?? 0),
      rawUpdateTime: String(r.raw_update_time || ''),
    }
  }
}
