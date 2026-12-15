import { effectScope, ref, watch, type Ref } from 'vue'

/**
 * 活动预测的配置：平均日总充值、活动彩金占比、每个活动占活动彩金的比例和规则。
 * 每个人想法不同，只存在这台电脑（localStorage，按站点分开），改了自动保存
 */

/** VIP 俸禄一个等级的规则：打码达标（≥ 门槛）且充值达标（≥ 充值要求）后 俸禄 = 打码 × 比例 + 固定值，不超过封顶（封顶 0 = 不封顶） */
export interface VipRule {
  threshold: number
  /** 当周 / 当月充值要求（0 = 不要求） */
  recharge: number
  /** 比例（小数，0.002 = 0.2%） */
  pct: number
  fixed: number
  cap: number
}

export type BetField = 'bet' | 'validBet'

/** 一次测算的结果（预测统计用） */
export interface ForecastResult {
  startDate: string
  endDate: string
  days: number
  payout: number
  users: number
  /** 这段时间的总充值（日运营报表） */
  recharge: number
  /** recharge 是几天日运营报表加起来的（算平均日充值用） */
  rechargeDays?: number
  computedAt: number
  /** 明细：每个等级 / 每一天（签到第几天）/ 每一档（养客首存二存三存） */
  breakdown?: { label: string; count: number; payout: number }[]
}

export interface VipSalaryConfig {
  /** 占活动彩金的百分比 */
  sharePct: number
  betField: BetField
  /** fixed：固定金额（比例、封顶都是 0，达标就发固定值）；pct：打码 × 比例 + 固定值，有封顶 */
  payMode: 'fixed' | 'pct'
  /** 下标 = VIP 等级 */
  rules: VipRule[]
  lastResult: ForecastResult | null
  /** 固定周期的测算（导出 / 预测统计用：周俸禄上周、月俸禄上月、其他昨天） */
  stdResult: ForecastResult | null
}

/** 签到某一天的规则：当天充值 ≥ 充值要求且打码 ≥ 打码要求才能签，奖励 = 固定金额（或当天充值 × 百分比）+ 额外奖励 */
export interface CheckinDay {
  rewardType: 'fixed' | 'percent'
  /** 固定金额；百分比时是百分之几 */
  amount: number
  recharge: number
  bet: number
  extra: number
}

/**
 * 签到方式：streak 连续签到（断一天回到第 1 天）；cumulative 累计签到（不用连续，签一次往后一天）；
 * weekday 按星期（周一 = 第 1 天 … 周日 = 第 7 天）
 */
export type CheckinMode = 'streak' | 'cumulative' | 'weekday'

export interface CheckinConfig {
  sharePct: number
  betField: BetField
  mode: CheckinMode
  /** 每周一从第 1 天重新开始 */
  weeklyReset: boolean
  days: CheckinDay[]
  lastResult: ForecastResult | null
  /** 固定周期的测算（导出 / 预测统计用：周俸禄上周、月俸禄上月、其他昨天） */
  stdResult: ForecastResult | null
}

/** 养客某一笔存款（首存 / 二存 / 三存）的规则：赠送 = 存款 × 比例，不超过最高赠送 */
export interface PatronTier {
  enabled: boolean
  /** 存款金额的百分之几 */
  pct: number
  max: number
}

export interface PatronConfig {
  sharePct: number
  /** 哪些注册来源能进养客（users.channel_source） */
  sources: string[]
  /** 首存 / 二存 / 三存 */
  tiers: PatronTier[]
  /** 二存 / 三存之前提现过就不进 */
  excludeWithdrawn: boolean
  /** 进入率（%）：来源 ID 用过等本地查不到的条件，按这个比例折算 */
  entryRate: number
  lastResult: ForecastResult | null
  /** 固定周期的测算（导出 / 预测统计用：周俸禄上周、月俸禄上月、其他昨天） */
  stdResult: ForecastResult | null
}

export const PATRON_TIER_LABELS = ['首存', '二存', '三存']
export const defaultPatronTiers = (): PatronTier[] => PATRON_TIER_LABELS.map(() => ({ enabled: true, pct: 100, max: 25_000 }))

/** VIP 升级一级的规则：打码够了升到这一级，发晋级奖金 */
export interface VipUpgradeLevel {
  /** 晋级需（再）打码 */
  need: number
  bonus: number
}

export interface VipUpgradeConfig {
  sharePct: number
  betField: BetField
  /** incremental：每一级要从上一级起再打这么多码；cumulative：表里是累计打码 */
  needMode: 'incremental' | 'cumulative'
  /** 周期开始时离下一级已经打了百分之几（本地不知道，默认 0，可以按实际校准） */
  startProgress: number
  /** 下标 = VIP 等级 */
  levels: VipUpgradeLevel[]
  lastResult: ForecastResult | null
  /** 固定周期的测算（导出 / 预测统计用：周俸禄上周、月俸禄上月、其他昨天） */
  stdResult: ForecastResult | null
}

const UPGRADE_NEED = [
  0, 1e6, 3e6, 5e6, 8e6, 1e7, 3e7, 5e7, 8e7, 1e8, 3e8, 5e8, 8e8, 1e9, 3e9, 5e9, 8e9, 1e10, 3e10, 5e10, 8e10, 1e11, 2e11, 3e11, 4e11, 5e11,
  6e11, 7e11, 8e11, 9e11, 1e12,
]
const UPGRADE_BONUS = [
  0, 3_000, 8_000, 12_000, 18_000, 28_000, 38_000, 58_000, 78_000, 98_000, 128_000, 158_000, 188_000, 258_000, 388_000, 588_000, 888_000,
  1_288_000, 3_888_000, 6_888_000, 12_888_000, 25_888_000, 58_888_000, 128_888_000, 258_888_000, 588_888_000, 1_288_888_000,
  2_588_888_000, 5_888_888_000, 12_888_888_000, 25_888_888_000,
]
/** 后台当前的 VIP 晋级规则（VIP0 ~ VIP30） */
export const defaultUpgradeLevels = (): VipUpgradeLevel[] => UPGRADE_NEED.map((need, i) => ({ need, bonus: UPGRADE_BONUS[i] }))

/** 每日累计投注 / 亏损一档：当天打码（亏损）≥ 门槛 → 发这一档奖励（只发达到的最高一档，不叠加） */
export interface DailyBetTier {
  bet: number
  reward: number
}

export interface DailyBetConfig {
  sharePct: number
  betField: BetField
  tiers: DailyBetTier[]
  /** 彩金几倍流水（只记着，不影响派发） */
  turnover: number
  lastResult: ForecastResult | null
  /** 固定周期的测算（导出 / 预测统计用：周俸禄上周、月俸禄上月、其他昨天） */
  stdResult: ForecastResult | null
}

/** 后台当前的每日累计有效投注规则（任务中心-每日累计有效投注） */
export const defaultDailyBetTiers = (): DailyBetTier[] => [
  { bet: 100_000, reward: 80 },
  { bet: 1_000_000, reward: 1_800 },
  { bet: 10_000_000, reward: 28_800 },
  { bet: 100_000_000, reward: 388_000 },
]

/** 后台当前的每日累计亏损规则（任务中心-每日累计亏损；bet 这里是亏损门槛） */
export const defaultDailyLossTiers = (): DailyBetTier[] => [
  { bet: 10_000, reward: 300 },
  { bet: 100_000, reward: 1_800 },
  { bet: 500_000, reward: 18_000 },
  { bet: 1_000_000, reward: 36_000 },
  { bet: 5_000_000, reward: 180_000 },
  { bet: 10_000_000, reward: 388_000 },
  { bet: 100_000_000, reward: 4_888_000 },
]
/** 后台当前的每日累计充值规则（任务中心-每日累计充值 10-29，按优惠明细反推；bet 这里是充值门槛） */
export const defaultDailyRechargeTiers = (): DailyBetTier[] => [
  { bet: 30_000, reward: 200 },
  { bet: 50_000, reward: 400 },
  { bet: 100_000, reward: 800 },
  { bet: 1_000_000, reward: 18_000 },
  { bet: 10_000_000, reward: 288_000 },
]
export type DailyTaskId = 'dailyBet' | 'dailyLoss' | 'dailyRecharge'
export const defaultDailyTaskTiers = (id: DailyTaskId) =>
  id === 'dailyLoss' ? defaultDailyLossTiers() : id === 'dailyRecharge' ? defaultDailyRechargeTiers() : defaultDailyBetTiers()

/** 天降宝箱一档：当天充值在 [min, max)（max 0 = 不限）→ 中了发 bonusMin ~ bonusMax 之间（按平均算） */
export interface SkyBoxTier {
  min: number
  max: number
  bonusMin: number
  bonusMax: number
}
/**
 * 天降宝箱：后台按「本轮 R% =（本轮下注 − 本轮派彩）÷ 本轮充值」和新 / 老用户的概率随机掉，本地只有每天的汇总，
 * 一轮里的过程还原不了，所以按「充值够档的会员每天中的比例」（中奖率，用同期实际校准）算
 */
export interface SkyBoxConfig {
  sharePct: number
  tiers: SkyBoxTier[]
  /** 中奖率（%）：当天充值够档的会员里有多少能拿到（每人每天最多 1 次） */
  hitRate: number
  lastResult: ForecastResult | null
  /** 固定周期的测算（导出 / 预测统计用：周俸禄上周、月俸禄上月、其他昨天） */
  stdResult: ForecastResult | null
}
/** 后台当前的天降宝箱充值档位 */
export const defaultSkyBoxTiers = (): SkyBoxTier[] => [{ min: 10_000, max: 0, bonusMin: 2_000, bonusMax: 2_000 }]

/** 新人存款一档：这一笔充值 ≥ 门槛 → 发这一档奖励（只发达到的最高一档） */
export interface NewbieTier {
  deposit: number
  reward: number
}
export interface NewbieConfig {
  sharePct: number
  /** 第 1 ~ 5 笔充值各自的档位 */
  stages: NewbieTier[][]
  /** 流水：彩金 N 倍 / （彩金 + 本金）N 倍（只记着，不影响派发） */
  turnoverMode: 'bonus' | 'bonusPrincipal'
  turnover: number
  /** 领取率（%）：充了但没领的（比如没参加、连充）本地判断不了，按这个比例折算 */
  claimRate: number
  lastResult: ForecastResult | null
  /** 固定周期的测算（导出 / 预测统计用：周俸禄上周、月俸禄上月、其他昨天） */
  stdResult: ForecastResult | null
}
/** 最多设几存 */
export const NEWBIE_MAX_STAGES = 10
/** 第 i 笔（从 0 开始）的叫法：首存、二存 … 十存 */
export const newbieStageLabel = (i: number) => (i === 0 ? '首存' : i < 10 ? `${'二三四五六七八九十'[i - 1]}存` : `第 ${i + 1} 存`)
const NEWBIE_ALL: [number, number][] = [
  [10_000, 300], [30_000, 1_000], [50_000, 4_000], [100_000, 10_000], [500_000, 60_000], [1_000_000, 150_000], [5_000_000, 1_000_000], [10_000_000, 2_500_000],
]
/** 后台当前的新人存款规则（首存 ~ 五存） */
export const defaultNewbieStages = (): NewbieTier[][] =>
  [NEWBIE_ALL, NEWBIE_ALL.slice(0, 7), NEWBIE_ALL, NEWBIE_ALL.slice(1), NEWBIE_ALL.slice(1)].map((list) => list.map(([deposit, reward]) => ({ deposit, reward })))

export type VipActivityId = 'vipWeekly' | 'vipMonthly'
export type ActivityId = VipActivityId | 'checkin' | 'patron' | 'vipUpgrade' | 'dailyBet' | 'dailyLoss' | 'dailyRecharge' | 'newbie' | 'skyBox'

/**
 * 笔笔充：每笔充值送充值金额的 pct%，会员日（每周星期几）送 memberDayPct%；
 * 后台日运营报表的「充值赠送」就是它。没有单独的工具页，只在预测统计里按平均日总充值算
 */
export interface RechargeBonusConfig {
  sharePct: number
  pct: number
  memberDayPct: number
  /** 会员日是星期几（0 = 周日，4 = 周四） */
  memberWeekday: number
}
export const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
/** 笔笔充平均每天：平均日总充值 × （6 天 × 平时% + 1 天 × 会员日%）÷ 7 */
export const rechargeBonusAvgPct = (b: RechargeBonusConfig) => (6 * (Number(b.pct) || 0) + (Number(b.memberDayPct) || 0)) / 7
export const rechargeBonusDaily = (c: ForecastConfig) => ((c.avgDailyRecharge ?? 0) * rechargeBonusAvgPct(c.rechargeBonus)) / 100

export interface ForecastConfig {
  avgDailyRecharge: number | null
  rechargeBonus: RechargeBonusConfig
  /** 总充值的百分之多少做活动彩金 */
  bonusPct: number
  activities: { vipWeekly: VipSalaryConfig; vipMonthly: VipSalaryConfig; checkin: CheckinConfig; patron: PatronConfig; vipUpgrade: VipUpgradeConfig; dailyBet: DailyBetConfig; dailyLoss: DailyBetConfig; dailyRecharge: DailyBetConfig; newbie: NewbieConfig; skyBox: SkyBoxConfig }
}

/** 已做的活动工具；后面加养客等往这里加 */
export const ACTIVITY_DEFS: { id: ActivityId; label: string; icon: string; period: 'day' | 'week' | 'month'; kind: 'vip' | 'checkin' | 'patron' | 'vipUpgrade' | 'dailyBet' | 'dailyLoss' | 'dailyRecharge' | 'newbie' | 'skyBox' }[] = [
  { id: 'vipUpgrade', label: 'VIP升级', icon: '⬆️', period: 'day', kind: 'vipUpgrade' },
  { id: 'vipWeekly', label: 'VIP周俸禄', icon: '📅', period: 'week', kind: 'vip' },
  { id: 'vipMonthly', label: 'VIP月俸禄', icon: '🗓️', period: 'month', kind: 'vip' },
  { id: 'checkin', label: '签到', icon: '✅', period: 'day', kind: 'checkin' },
  { id: 'patron', label: '养客', icon: '🌱', period: 'day', kind: 'patron' },
  { id: 'newbie', label: '新人存款', icon: '💰', period: 'day', kind: 'newbie' },
  { id: 'dailyBet', label: '每日累计投注', icon: '🎯', period: 'day', kind: 'dailyBet' },
  { id: 'dailyLoss', label: '每日累计亏损', icon: '🛟', period: 'day', kind: 'dailyLoss' },
  { id: 'dailyRecharge', label: '每日累计充值', icon: '💳', period: 'day', kind: 'dailyRecharge' },
  { id: 'skyBox', label: '天降宝箱', icon: '🎁', period: 'day', kind: 'skyBox' },
]

/** 预算按多少天算一个周期 */
export const PERIOD_DAYS = { day: 1, week: 7, month: 30 } as const

const r = (threshold: number, pct: number, cap: number): VipRule => ({ threshold, recharge: 0, pct, fixed: 0, cap })

/** 后台当前的月俸禄规则（VIP0 ~ VIP24） */
export const DEFAULT_MONTHLY_RULES: VipRule[] = [
  r(0, 0, 0), r(100_000, 0.002, 6_000), r(300_000, 0.002, 10_000), r(500_000, 0.002, 16_000), r(800_000, 0.002, 20_000),
  r(1e6, 0.002, 60_000), r(3e6, 0.002, 100_000), r(5e6, 0.002, 160_000), r(8e6, 0.002, 200_000), r(1e7, 0.002, 600_000),
  r(3e7, 0.002, 1e6), r(5e7, 0.003, 2.4e6), r(8e7, 0.003, 3e6), r(1e8, 0.003, 9e6), r(3e8, 0.003, 1.5e7),
  r(5e8, 0.003, 2.4e7), r(8e8, 0.003, 3e7), r(1e9, 0.003, 9e7), r(3e9, 0.003, 1.5e8), r(5e9, 0.003, 2.4e8),
  r(8e9, 0.003, 3e8), r(1e10, 0.004, 8e8), r(2e10, 0.004, 1.2e9), r(3e10, 0.004, 1.6e9), r(4e10, 0.004, 2e9),
]

/** 后台当前的周俸禄规则（VIP0 ~ VIP24） */
export const DEFAULT_WEEKLY_RULES: VipRule[] = [
  r(0, 0, 0), r(0, 0, 0), r(30_000, 0.001, 5_000), r(50_000, 0.001, 8_000), r(80_000, 0.001, 10_000),
  r(100_000, 0.001, 30_000), r(300_000, 0.001, 50_000), r(500_000, 0.001, 80_000), r(800_000, 0.001, 100_000), r(1e6, 0.001, 300_000),
  r(3e6, 0.001, 500_000), r(5e6, 0.001, 800_000), r(8e6, 0.001, 1e6), r(1e7, 0.001, 3e6), r(3e7, 0.001, 5e6),
  r(5e7, 0.001, 8e6), r(8e7, 0.0015, 1.5e7), r(1e8, 0.0015, 4.5e7), r(3e8, 0.0015, 7.5e7), r(5e8, 0.0015, 1.2e8),
  r(8e8, 0.0015, 1.5e8), r(1e9, 0.0015, 3e8), r(2e9, 0.0015, 4.5e8), r(3e9, 0.0015, 6e8), r(4e9, 0.0015, 7.5e8),
]

/** 后台当前的签到规则（7 天） */
export const DEFAULT_CHECKIN_DAYS: CheckinDay[] = [
  [288, 10_000, 30_000],
  [388, 10_000, 30_000],
  [588, 30_000, 90_000],
  [688, 30_000, 90_000],
  [988, 50_000, 150_000],
  [1188, 50_000, 150_000],
  [2888, 100_000, 300_000],
].map(([amount, recharge, bet]) => ({ rewardType: 'fixed', amount, recharge, bet, extra: 0 }))
export const defaultCheckinDays = () => DEFAULT_CHECKIN_DAYS.map((d) => ({ ...d }))

export const defaultRules = (id: VipActivityId) => (id === 'vipWeekly' ? DEFAULT_WEEKLY_RULES : DEFAULT_MONTHLY_RULES).map((x) => ({ ...x }))

const defaultActivity = (id: VipActivityId, sharePct: number): VipSalaryConfig => ({
  sharePct,
  betField: 'bet',
  payMode: 'pct',
  rules: defaultRules(id),
  lastResult: null,
  stdResult: null,
})

const defaultConfig = (): ForecastConfig => ({
  avgDailyRecharge: null,
  bonusPct: 25,
  rechargeBonus: { sharePct: 10, pct: 2, memberDayPct: 4, memberWeekday: 4 },
  activities: {
    vipWeekly: defaultActivity('vipWeekly', 10),
    vipMonthly: defaultActivity('vipMonthly', 10),
    checkin: { sharePct: 10, betField: 'bet', mode: 'streak', weeklyReset: true, days: defaultCheckinDays(), lastResult: null, stdResult: null },
    patron: {
      sharePct: 10,
      sources: ['Facebook', 'Instagram'],
      tiers: defaultPatronTiers(),
      excludeWithdrawn: true,
      entryRate: 100,
      lastResult: null,
      stdResult: null,
    },
    vipUpgrade: { sharePct: 10, betField: 'bet', needMode: 'incremental', startProgress: 0, levels: defaultUpgradeLevels(), lastResult: null, stdResult: null },
    dailyBet: { sharePct: 10, betField: 'validBet', tiers: defaultDailyBetTiers(), turnover: 3, lastResult: null, stdResult: null },
    dailyLoss: { sharePct: 10, betField: 'validBet', tiers: defaultDailyLossTiers(), turnover: 3, lastResult: null, stdResult: null },
    dailyRecharge: { sharePct: 10, betField: 'validBet', tiers: defaultDailyRechargeTiers(), turnover: 3, lastResult: null, stdResult: null },
    skyBox: { sharePct: 10, tiers: defaultSkyBoxTiers(), hitRate: 23, lastResult: null, stdResult: null },
    newbie: { sharePct: 10, stages: defaultNewbieStages(), turnoverMode: 'bonus', turnover: 3, claimRate: 100, lastResult: null, stdResult: null },
  },
})

const num = (v: any, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)

function loadConfig(siteId: string): ForecastConfig {
  const cfg = defaultConfig()
  try {
    const saved = JSON.parse(localStorage.getItem(`tab6Forecast_${siteId}`) || 'null')
    if (!saved || typeof saved !== 'object') return cfg
    cfg.avgDailyRecharge = typeof saved.avgDailyRecharge === 'number' ? saved.avgDailyRecharge : null
    cfg.bonusPct = num(saved.bonusPct, 25)
    const rb = saved.rechargeBonus
    if (rb && typeof rb === 'object') {
      const c = cfg.rechargeBonus
      c.sharePct = num(rb.sharePct, c.sharePct)
      c.pct = num(rb.pct, c.pct)
      c.memberDayPct = num(rb.memberDayPct, c.memberDayPct)
      c.memberWeekday = Math.min(6, Math.max(0, Math.floor(num(rb.memberWeekday, c.memberWeekday))))
    }
    for (const id of ['vipWeekly', 'vipMonthly'] as const) {
      const a = saved.activities?.[id]
      if (!a) continue
      const c = cfg.activities[id]
      c.sharePct = num(a.sharePct, c.sharePct)
      c.betField = a.betField === 'validBet' ? 'validBet' : 'bet'
      c.payMode = a.payMode === 'fixed' ? 'fixed' : 'pct'
      if (Array.isArray(a.rules) && a.rules.length > 0) {
        c.rules = a.rules.map((x: any) => ({
          threshold: num(x?.threshold, 0),
          recharge: num(x?.recharge, 0),
          pct: num(x?.pct, 0),
          fixed: num(x?.fixed, 0),
          cap: num(x?.cap, 0),
        }))
      }
      c.lastResult = a.lastResult && typeof a.lastResult === 'object' ? a.lastResult : null
      c.stdResult = a.stdResult && typeof a.stdResult === 'object' ? a.stdResult : null
    }
    const ck = saved.activities?.checkin
    if (ck) {
      const c = cfg.activities.checkin
      c.sharePct = num(ck.sharePct, c.sharePct)
      c.betField = ck.betField === 'validBet' ? 'validBet' : 'bet'
      c.mode = ck.mode === 'cumulative' || ck.mode === 'weekday' ? ck.mode : 'streak'
      c.weeklyReset = ck.weeklyReset !== false
      if (Array.isArray(ck.days) && ck.days.length > 0) {
        c.days = ck.days.map((x: any) => ({
          rewardType: x?.rewardType === 'percent' ? 'percent' : 'fixed',
          amount: num(x?.amount, 0),
          recharge: num(x?.recharge, 0),
          bet: num(x?.bet, 0),
          extra: num(x?.extra, 0),
        }))
      }
      c.lastResult = ck.lastResult && typeof ck.lastResult === 'object' ? ck.lastResult : null
      c.stdResult = ck.stdResult && typeof ck.stdResult === 'object' ? ck.stdResult : null
    }
    const pt = saved.activities?.patron
    if (pt) {
      const c = cfg.activities.patron
      c.sharePct = num(pt.sharePct, c.sharePct)
      if (Array.isArray(pt.sources)) c.sources = pt.sources.filter((x: any) => typeof x === 'string')
      if (Array.isArray(pt.tiers) && pt.tiers.length > 0) {
        c.tiers = defaultPatronTiers().map((d, i) => ({
          enabled: pt.tiers[i]?.enabled !== false,
          pct: num(pt.tiers[i]?.pct, d.pct),
          max: num(pt.tiers[i]?.max, d.max),
        }))
      }
      c.excludeWithdrawn = pt.excludeWithdrawn !== false
      c.entryRate = num(pt.entryRate, 100)
      c.lastResult = pt.lastResult && typeof pt.lastResult === 'object' ? pt.lastResult : null
      c.stdResult = pt.stdResult && typeof pt.stdResult === 'object' ? pt.stdResult : null
    }
    const vu = saved.activities?.vipUpgrade
    if (vu) {
      const c = cfg.activities.vipUpgrade
      c.sharePct = num(vu.sharePct, c.sharePct)
      c.betField = vu.betField === 'validBet' ? 'validBet' : 'bet'
      c.needMode = vu.needMode === 'cumulative' ? 'cumulative' : 'incremental'
      c.startProgress = num(vu.startProgress, 0)
      if (Array.isArray(vu.levels) && vu.levels.length > 0) c.levels = vu.levels.map((x: any) => ({ need: num(x?.need, 0), bonus: num(x?.bonus, 0) }))
      c.lastResult = vu.lastResult && typeof vu.lastResult === 'object' ? vu.lastResult : null
      c.stdResult = vu.stdResult && typeof vu.stdResult === 'object' ? vu.stdResult : null
    }
    for (const id of ['dailyBet', 'dailyLoss', 'dailyRecharge'] as const) {
      const db = saved.activities?.[id]
      if (!db) continue
      const c = cfg.activities[id]
      c.sharePct = num(db.sharePct, c.sharePct)
      c.betField = db.betField === 'bet' ? 'bet' : 'validBet'
      c.turnover = num(db.turnover, c.turnover)
      if (Array.isArray(db.tiers) && db.tiers.length > 0) c.tiers = db.tiers.map((x: any) => ({ bet: num(x?.bet, 0), reward: num(x?.reward, 0) }))
      c.lastResult = db.lastResult && typeof db.lastResult === 'object' ? db.lastResult : null
      c.stdResult = db.stdResult && typeof db.stdResult === 'object' ? db.stdResult : null
    }
    const sb = saved.activities?.skyBox
    if (sb) {
      const c = cfg.activities.skyBox
      c.sharePct = num(sb.sharePct, c.sharePct)
      c.hitRate = num(sb.hitRate, c.hitRate)
      if (Array.isArray(sb.tiers) && sb.tiers.length > 0) {
        c.tiers = sb.tiers.map((x: any) => ({ min: num(x?.min, 0), max: num(x?.max, 0), bonusMin: num(x?.bonusMin, 0), bonusMax: num(x?.bonusMax, 0) }))
      }
      c.lastResult = sb.lastResult && typeof sb.lastResult === 'object' ? sb.lastResult : null
      c.stdResult = sb.stdResult && typeof sb.stdResult === 'object' ? sb.stdResult : null
    }
    const nb = saved.activities?.newbie
    if (nb) {
      const c = cfg.activities.newbie
      c.sharePct = num(nb.sharePct, c.sharePct)
      if (Array.isArray(nb.stages) && nb.stages.length > 0) {
        c.stages = nb.stages.slice(0, NEWBIE_MAX_STAGES).map((list: any) => (Array.isArray(list) ? list.map((x: any) => ({ deposit: num(x?.deposit, 0), reward: num(x?.reward, 0) })) : []))
      }
      c.turnoverMode = nb.turnoverMode === 'bonusPrincipal' ? 'bonusPrincipal' : 'bonus'
      c.turnover = num(nb.turnover, c.turnover)
      c.claimRate = num(nb.claimRate, 100)
      c.lastResult = nb.lastResult && typeof nb.lastResult === 'object' ? nb.lastResult : null
      c.stdResult = nb.stdResult && typeof nb.stdResult === 'object' ? nb.stdResult : null
    }
  } catch {}
  return cfg
}

const configs = new Map<string, Ref<ForecastConfig>>()

/**
 * 同一个站点的几个页面共用一份配置，改了自动存。
 * 自动保存的 watch 放在独立的 effectScope 里：不能挂在第一个调用它的组件上，
 * 否则那个组件卸载（切远程 / 本机、重新连接）后 watch 就停了，之后的修改都存不进去
 */
export function useForecastConfig(siteId: string): Ref<ForecastConfig> {
  let cfg = configs.get(siteId)
  if (!cfg) {
    const created = ref(loadConfig(siteId)) as Ref<ForecastConfig>
    effectScope(true).run(() => {
      watch(
        created,
        (v) => {
          try {
            localStorage.setItem(`tab6Forecast_${siteId}`, JSON.stringify(v))
          } catch {}
        },
        { deep: true }
      )
    })
    configs.set(siteId, created)
    cfg = created
  }
  return cfg
}

/** 每天的活动彩金预算 = 平均日总充值 × 活动彩金占比 */
export const dailyBonusBudget = (c: ForecastConfig) => ((c.avgDailyRecharge ?? 0) * c.bonusPct) / 100
/** 某个活动每天的预算 */
export const activityDailyBudget = (c: ForecastConfig, id: ActivityId) => (dailyBonusBudget(c) * c.activities[id].sharePct) / 100

/** 平均日充值 → 这个活动每天的预算 */
export const budgetFromAvg = (c: ForecastConfig, id: ActivityId, avgDailyRecharge: number) =>
  (((avgDailyRecharge * c.bonusPct) / 100) * c.activities[id].sharePct) / 100

/**
 * 某次测算对应的每天预算：周俸禄 / 月俸禄按测算那段时间（上周 / 上月）的平均日充值（日运营报表），
 * 其他（按天的）按上面填的平均日总充值
 */
export function activityDailyBudgetFor(c: ForecastConfig, id: ActivityId, res: ForecastResult | null): number {
  const def = ACTIVITY_DEFS.find((d) => d.id === id)
  if (def && def.period !== 'day' && res && res.recharge > 0 && (res.rechargeDays ?? 0) > 0) {
    return budgetFromAvg(c, id, res.recharge / res.rechargeDays!)
  }
  return activityDailyBudget(c, id)
}

/** 一个会员按规则算的俸禄：VIP 等级没有规则 / 打码不够 / 充值不够 → 0 */
export function salaryOf(rule: VipRule | undefined, bet: number, recharge: number): { amount: number; capped: boolean } {
  if (!rule || bet <= 0 || bet < rule.threshold || (rule.pct <= 0 && rule.fixed <= 0)) return { amount: 0, capped: false }
  if (rule.recharge > 0 && recharge < rule.recharge) return { amount: 0, capped: false }
  const raw = bet * rule.pct + rule.fixed
  if (rule.cap > 0 && raw >= rule.cap) return { amount: rule.cap, capped: true }
  return { amount: raw, capped: false }
}

/** UTC+7 今天 */
export function todayUtc7(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)
}
export function addDays(d: string, n: number): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
}
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1
}
/** 含这天的那一周（周一 ~ 周日） */
export function weekOf(d: string): [string, string] {
  const wd = new Date(`${d}T00:00:00Z`).getUTCDay() // 0 = 周日
  const start = addDays(d, -((wd + 6) % 7))
  return [start, addDays(start, 6)]
}
/** 含这天的那个月 */
export function monthOf(d: string): [string, string] {
  const start = `${d.slice(0, 7)}-01`
  const next = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 1)).toISOString().slice(0, 10)
  return [start, addDays(next, -1)]
}
