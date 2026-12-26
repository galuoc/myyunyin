import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { initTab5Schema } from './db/schema'
import { SyncStateRepository } from './db/repositories/syncStateRepository'
import { ResyncTaskRepository } from './db/repositories/resyncTaskRepository'
import { UserRepository } from './db/repositories/userRepository'
import { OrderRepository } from './db/repositories/orderRepository'
import { RewardRepository } from './db/repositories/rewardRepository'
import { PatronRepository } from './db/repositories/patronRepository'
import { DailyOpReportRepository } from './db/repositories/dailyOpReportRepository'
import { UserDailyBetRepository } from './db/repositories/userDailyBetRepository'
import { MaintenanceRepository } from './db/repositories/maintenanceRepository'
import { FirstDepositPatronSnapshotRepository } from './db/repositories/firstDepositPatronSnapshotRepository'
import { ChannelStatsRepository } from './db/repositories/channelStatsRepository'
import { GameStatRepository } from './db/repositories/gameStatRepository'
import { SuperDoubleRuleRepository } from './db/repositories/superDoubleRuleRepository'
import { RecallDistributionRepository } from './db/repositories/recallDistributionRepository'
import { WithdrawFlowRepository } from './db/repositories/withdrawFlowRepository'
import { OverviewAnalytics } from './db/analytics/overviewAnalytics'
import { ChannelAnalytics } from './db/analytics/channelAnalytics'
import { RecallAnalytics } from './db/analytics/recallAnalytics'
import { PatronForecastAnalytics } from './db/analytics/patronForecastAnalytics'
import { RankingAnalytics } from './db/analytics/rankingAnalytics'
import { ReportAnalytics } from './db/analytics/reportAnalytics'
import { AbuseAnalytics } from './db/analytics/abuseAnalytics'
import { RechargeTierAnalytics } from './db/analytics/rechargeTierAnalytics'
import { BetRatioAnalytics } from './db/analytics/betRatioAnalytics'
import { SqlQuery } from './db/analytics/sqlQuery'

export * from './db/types'

/**
 * Tab5 本地数据仓库（SQLite）入口：打开数据库、初始化表结构，并按领域组织各仓库。
 *
 * 写入/同步：syncState · resyncTasks · users · orders · rewards · patrons · dailyOp · maintenance · patronSnapshots · channelStats
 * 统计查询：overview · channels · ranking · report · sql
 */
export class Tab5Database {
  public readonly dbPath: string
  private readonly db: DatabaseSync

  /** 各数据源同步进度 */
  public readonly syncState: SyncStateRepository
  /** 按日期段手动重同步的未完成进度 */
  public readonly resyncTasks: ResyncTaskRepository
  /** 会员表 */
  public readonly users: UserRepository
  /** 充值 / 提现订单 */
  public readonly orders: OrderRepository
  /** 优惠明细 */
  public readonly rewards: RewardRepository
  /** 养客记录 */
  public readonly patrons: PatronRepository
  /** 日运营报表 */
  public readonly dailyOp: DailyOpReportRepository
  /** 会员每日投注（活动预测用） */
  public readonly userDailyBets: UserDailyBetRepository
  /** 跨表维护：条数、主键、清理 */
  public readonly maintenance: MaintenanceRepository
  /** 首充养客统计每日快照 */
  public readonly patronSnapshots: FirstDepositPatronSnapshotRepository
  /** 渠道留存 / 转化统计（后台注册渠道统计） */
  public readonly channelStats: ChannelStatsRepository
  /** 游戏每日输赢统计（后台 /gameStat/listSummary 按天按游戏汇总） */
  public readonly gameStats: GameStatRepository
  /** 超级加倍档次（召回赠送选档次用，按需同步） */
  public readonly superDoubleRules: SuperDoubleRuleRepository
  public readonly recallDistributions: RecallDistributionRepository
  /** 提现前流水：上次充值到本次提现之间的有效投注、各游戏平台投注 */
  public readonly withdrawFlows: WithdrawFlowRepository

  /** 概览与每日趋势 */
  public readonly overview: OverviewAnalytics
  /** 渠道分析与留存 */
  public readonly channels: ChannelAnalytics
  /** 召回赠送：长期未充值 / 未登录的首充会员 */
  public readonly recall: RecallAnalytics
  /** 活动预测 · 养客 */
  public readonly patronForecast: PatronForecastAnalytics
  /** 优惠分布与会员排行 */
  public readonly ranking: RankingAnalytics
  /** 四表汇总报表 */
  public readonly report: ReportAnalytics
  /** 运营数据分析：疑似刷子 */
  public readonly abuse: AbuseAnalytics
  /** 运营数据分析：充值分层与留存 */
  public readonly rechargeTier: RechargeTierAnalytics
  /** 运营数据分析：投注充值比（报表由 controller 从后台拉） */
  public readonly betRatio: BetRatioAnalytics
  /** 原始记录查询与只读 SQL */
  public readonly sql: SqlQuery

  constructor(customPath?: string) {
    this.dbPath = customPath || path.join(app.getPath('userData'), 'tab5-analytics.db')
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    initTab5Schema(this.db)

    this.syncState = new SyncStateRepository(this.db)
    this.resyncTasks = new ResyncTaskRepository(this.db)
    this.users = new UserRepository(this.db)
    this.orders = new OrderRepository(this.db)
    this.rewards = new RewardRepository(this.db)
    this.patrons = new PatronRepository(this.db)
    this.dailyOp = new DailyOpReportRepository(this.db)
    this.userDailyBets = new UserDailyBetRepository(this.db)
    this.maintenance = new MaintenanceRepository(this.db, this.dbPath)
    this.patronSnapshots = new FirstDepositPatronSnapshotRepository(this.db)
    this.channelStats = new ChannelStatsRepository(this.db)
    this.gameStats = new GameStatRepository(this.db)
    this.superDoubleRules = new SuperDoubleRuleRepository(this.db)
    this.recallDistributions = new RecallDistributionRepository(this.db)
    this.withdrawFlows = new WithdrawFlowRepository(this.db)

    this.overview = new OverviewAnalytics(this.db)
    this.abuse = new AbuseAnalytics(this.db)
    this.rechargeTier = new RechargeTierAnalytics(this.db)
    this.betRatio = new BetRatioAnalytics(this.db)
    this.channels = new ChannelAnalytics(this.db)
    this.recall = new RecallAnalytics(this.db)
    this.patronForecast = new PatronForecastAnalytics(this.db)
    this.ranking = new RankingAnalytics(this.db)
    this.report = new ReportAnalytics(this.db, this.dailyOp, this.patronSnapshots)
    this.sql = new SqlQuery(this.db)
    // 旧版按升级金额排等级多补了一级的，先改回来（只跑一次）
    try {
      this.rewards.repairVipLevelsFromAmountLadderOnce()
    } catch {}
    // 以前拉的 VIP 升级奖励还没补到会员等级上：启动时整体补一次（只往上调）
    try {
      this.rewards.raiseVipLevelsFromUpgrades()
    } catch {}
  }

  public close(): void {
    try {
      this.db.close()
    } catch { }
  }
}
