import type {
  Tab3BackendDailyReportItem,
  Tab3DataCategoryRow,
  Tab3RechargeChannelDayRow,
} from '../../../types/browser'
import { REWARD_TASK_COLUMNS, type RewardTaskColumn, parseRawNum, parseKillRateDecimal } from './formatters'
import {
  type ExcelCellItem,
  getExcelColName,
  buildWorksheetXml,
  triggerMultiSheetXlsxDownload,
} from './excelExport'

export interface DailyOpComputedRow {
  raw: Tab3BackendDailyReportItem
  reportDate: string // A2 日期
  totalTrafficCost: number // B2 总流量费用 = C3 + D3
  adCost: number | null // C2 广告消耗 (人工填)
  otherTrafficCost: number | null // D2 自媒体费用 (人工填)
  registerCount: number // E2 注册
  firstDepositCount: number // F2 首充
  activeUsers: number // G2 日活跃人数 (登录)
  oldActiveUsers: number // H2 老用户日活跃人数 = 登录 - 注册
  effectiveBet: number // I2 有效投注
  depositUsers: number // J2 充值人数
  retentionDepositUsers: number // K2 留存充值人数 = 充值人数 - 留存报表:注册且首充
  retentionRate: number // L2 留存率 = K3 / SUM($F$3:F3) (小数，如 0.3512)
  withdrawUsers: number // M2 提现人数
  withdrawFee: number | null // N2 提现手续费 (人工填)
  bigPlayers: number // O2 大R玩家
  totalDeposit: number // P2 充值总额
  totalWithdraw: number // Q2 提现总额
  depositWithdrawDiff: number // R2 充提差
  surplusRate: number // S2 盈余率 = R3 / P3 (小数)
  betUsers: number // T2 投注人数
  gameProfitLoss: number // U2 平台游戏盈亏
  killRateDecimal: number // V2 杀率 (小数，如 0.0096 表示 0.96%)
  killRateDisplayNum: number // 0.96
  betToDepositRatio: number // W2 充投比 (如 11.28)
  rtpDecimal: number // X2 RTP = 1 - V2 (小数，如 0.9904 表示 99.04%)
}

export interface DailyOpSummaryRow {
  label: string // A1
  totalTrafficCost: number // B1 = SUBTOTAL(9,B3:B...)
  adCost: number // C1 = SUBTOTAL(9,C3:C...)
  otherTrafficCost: number // D1 = SUBTOTAL(9,D3:D...)
  registerCount: number // E1 = SUBTOTAL(9,E3:E...)
  firstDepositCount: number // F1 = SUBTOTAL(9,F3:F...)
  activeUsers: number // G1 = SUBTOTAL(9,G3:G...)
  oldActiveUsers: number // H1 = SUBTOTAL(9,H3:H...)
  effectiveBet: number // I1 = SUBTOTAL(9,I3:I...)
  depositUsers: number // J1 = SUBTOTAL(9,J3:J...)
  retentionDepositUsers: number // K1 = LOOKUP最新非0留存充值人数
  retentionRate: number // L1 = LOOKUP最新非0留存率
  withdrawUsers: number // M1 = SUBTOTAL(9,M3:M...)
  withdrawFee: number // N1 = SUBTOTAL(9,N3:N...)
  bigPlayers: number // O1 = SUBTOTAL(9,O3:O...)
  totalDeposit: number // P1 = SUBTOTAL(9,P3:P...)
  totalWithdraw: number // Q1 = SUBTOTAL(9,Q3:Q...)
  depositWithdrawDiff: number // R1 = SUBTOTAL(9,R3:R...)
  surplusRate: number // S1 = R1 / P1
  betUsers: number // T1 = SUBTOTAL(9,T3:T...)
  gameProfitLoss: number // U1 = SUBTOTAL(9,U3:U...)
  killRateDecimal: number // V1 = U1 / I1
  betToDepositRatio: number // W1 = I1 / P1
  rtpDecimal: number // X1 = 1 - V1
}

export interface BonusCategoryMetric {
  taskType: number
  label: string
  amount: number
  depositRatio: number // 占存款金额比例 = 分类奖金 / 存款金额
  totalBonusRatio: number // 占总奖金比例 = 分类奖金 / 奖金总计
}

export interface BonusTableComputedRow {
  reportDate: string // A 日期
  rtp: number // B RTP = D / C (游戏盈亏 / 游戏投注)
  gameBet: number // C 游戏投注 = 后台日运营报表!I{r}
  gameProfitLoss: number // D 游戏盈亏 = 后台日运营报表!U{r}
  bonusCompRate: number // E 彩金补偿率 = AX{r} / D{r}
  idealSurplusRate: number // F 理想盈余率 = (D{r} - AX{r}) / G{r}
  depositAmount: number // G 存款金额 = 后台日运营报表!P{r}
  withdrawAmount: number // H 提款金额 = 后台日运营报表!Q{r}
  depositWithdrawDiff: number // I 充提差 = G{r} - H{r}
  actualSurplusRate: number // J 实际盈余率 = I{r} / G{r}
  categories: BonusCategoryMetric[] // K ~ AW (13个分类 * 3列 = 39列)
  totalBonus: number // AX 奖金总计
  totalBonusDepositRatio: number // AY 比例 = AX{r} / G{r}
}

export function computeDailyOpRows(history: Tab3BackendDailyReportItem[]): DailyOpComputedRow[] {
  if (!history || history.length === 0) return []

  const chronological = [...history].sort((a, b) => a.reportDate.localeCompare(b.reportDate))
  let cumulativeFirstDeposit = 0
  const computedByDate = new Map<string, DailyOpComputedRow>()

  for (const item of chronological) {
    const adCost = item.adCost !== null && item.adCost !== undefined ? Number(item.adCost) : null
    const otherTrafficCost =
      item.otherTrafficCost !== null && item.otherTrafficCost !== undefined
        ? Number(item.otherTrafficCost)
        : null
    const withdrawFee =
      item.withdrawFee !== null && item.withdrawFee !== undefined ? Number(item.withdrawFee) : null

    const totalTrafficCost = (adCost || 0) + (otherTrafficCost || 0)
    const registerCount = parseRawNum(item.newMembersRegistered)
    const firstDepositCount = parseRawNum(item.firstDepositMembers)
    const activeUsers = parseRawNum(item.loginMembers)
    const oldActiveUsers = activeUsers - registerCount
    const effectiveBet = parseRawNum(item.gameEffectiveBet)
    const depositUsers = parseRawNum(item.depositMembers)
    const retentionDepositUsers =
      depositUsers - (Number(item.firstRechargeAndRegisterUserCount) || 0)

    cumulativeFirstDeposit += firstDepositCount
    const retentionRate =
      cumulativeFirstDeposit > 0
        ? Number((retentionDepositUsers / cumulativeFirstDeposit).toFixed(6))
        : 0

    const withdrawUsers = parseRawNum(item.withdrawMembers)
    const bigPlayers = parseRawNum(item.bigPlayers)
    const totalDeposit = parseRawNum(item.totalDeposit)
    const totalWithdraw = parseRawNum(item.totalWithdraw)
    const depositWithdrawDiff = parseRawNum(item.depositWithdrawDiff)
    const surplusRate =
      totalDeposit > 0 ? Number((depositWithdrawDiff / totalDeposit).toFixed(6)) : 0
    const betUsers = parseRawNum(item.gameBetMembers)
    const gameProfitLoss = parseRawNum(item.gameProfitLoss)
    const killRateDisplayNum = parseRawNum(item.gameKillRate)
    const killRateDecimal = parseKillRateDecimal(item.gameKillRate)
    const betToDepositRatio = parseRawNum(item.betToDepositRatio)
    const rtpDecimal = Number((1 - killRateDecimal).toFixed(6))

    computedByDate.set(item.reportDate, {
      raw: item,
      reportDate: item.reportDate,
      totalTrafficCost,
      adCost,
      otherTrafficCost,
      registerCount,
      firstDepositCount,
      activeUsers,
      oldActiveUsers,
      effectiveBet,
      depositUsers,
      retentionDepositUsers,
      retentionRate,
      withdrawUsers,
      withdrawFee,
      bigPlayers,
      totalDeposit,
      totalWithdraw,
      depositWithdrawDiff,
      surplusRate,
      betUsers,
      gameProfitLoss,
      killRateDecimal,
      killRateDisplayNum,
      betToDepositRatio,
      rtpDecimal,
    })
  }

  return history.map((item) => computedByDate.get(item.reportDate)!).filter(Boolean)
}

export function computeDailyOpSummary(rows: DailyOpComputedRow[]): DailyOpSummaryRow | null {
  if (!rows || rows.length === 0) return null

  const asc = [...rows].sort((a, b) => a.reportDate.localeCompare(b.reportDate))

  const adCost = Number(asc.reduce((s, r) => s + (r.adCost || 0), 0).toFixed(2))
  const otherTrafficCost = Number(asc.reduce((s, r) => s + (r.otherTrafficCost || 0), 0).toFixed(2))
  const totalTrafficCost = Number((adCost + otherTrafficCost).toFixed(2))
  const registerCount = asc.reduce((s, r) => s + r.registerCount, 0)
  const firstDepositCount = asc.reduce((s, r) => s + r.firstDepositCount, 0)
  const activeUsers = asc.reduce((s, r) => s + r.activeUsers, 0)
  const oldActiveUsers = asc.reduce((s, r) => s + r.oldActiveUsers, 0)
  const effectiveBet = Number(asc.reduce((s, r) => s + r.effectiveBet, 0).toFixed(2))
  const depositUsers = asc.reduce((s, r) => s + r.depositUsers, 0)

  // 对标 L1综合表 Row 1：留存充值人数与留存率取按日期升序最新一条非 0 值 (LOOKUP(2,1/(...),...))
  let latestRetentionUsers = 0
  let latestRetentionRate = 0
  for (const r of asc) {
    if (r.retentionDepositUsers !== 0) {
      latestRetentionUsers = r.retentionDepositUsers
    }
    if (r.retentionRate !== 0) {
      latestRetentionRate = r.retentionRate
    }
  }

  const withdrawUsers = asc.reduce((s, r) => s + r.withdrawUsers, 0)
  const withdrawFee = Number(asc.reduce((s, r) => s + (r.withdrawFee || 0), 0).toFixed(2))
  const bigPlayers = asc.reduce((s, r) => s + r.bigPlayers, 0)
  const totalDeposit = Number(asc.reduce((s, r) => s + r.totalDeposit, 0).toFixed(2))
  const totalWithdraw = Number(asc.reduce((s, r) => s + r.totalWithdraw, 0).toFixed(2))
  const depositWithdrawDiff = Number(asc.reduce((s, r) => s + r.depositWithdrawDiff, 0).toFixed(2))
  const surplusRate =
    totalDeposit !== 0 ? Number((depositWithdrawDiff / totalDeposit).toFixed(6)) : 0
  const betUsers = asc.reduce((s, r) => s + r.betUsers, 0)
  const gameProfitLoss = Number(asc.reduce((s, r) => s + r.gameProfitLoss, 0).toFixed(2))
  const killRateDecimal =
    effectiveBet !== 0 ? Number((gameProfitLoss / effectiveBet).toFixed(6)) : 0
  const betToDepositRatio =
    totalDeposit !== 0 ? Number((effectiveBet / totalDeposit).toFixed(2)) : 0
  const rtpDecimal = Number((1 - killRateDecimal).toFixed(6))

  return {
    label: '汇总',
    totalTrafficCost,
    adCost,
    otherTrafficCost,
    registerCount,
    firstDepositCount,
    activeUsers,
    oldActiveUsers,
    effectiveBet,
    depositUsers,
    retentionDepositUsers: latestRetentionUsers,
    retentionRate: latestRetentionRate,
    withdrawUsers,
    withdrawFee,
    bigPlayers,
    totalDeposit,
    totalWithdraw,
    depositWithdrawDiff,
    surplusRate,
    betUsers,
    gameProfitLoss,
    killRateDecimal,
    betToDepositRatio,
    rtpDecimal,
  }
}

export function computeBonusTableRows(
  opRows: DailyOpComputedRow[],
  dataCategoryHistory: Tab3DataCategoryRow[],
  /** useClaimed：各类奖金用领取金额（Tab5，按领取时间算），没有领取金额的回退赠送金额；columns：报表列（默认 Tab3 的列） */
  opts: { useClaimed?: boolean; columns?: RewardTaskColumn[] } = {}
): BonusTableComputedRow[] {
  const COLS = opts.columns ?? REWARD_TASK_COLUMNS
  if (!opRows || opRows.length === 0) return []

  const catMap = new Map<string, Tab3DataCategoryRow>()
  for (const c of dataCategoryHistory || []) {
    catMap.set(c.reportDate, c)
  }

  return opRows.map((op) => {
    const catRow = catMap.get(op.reportDate)
    const rawAmounts = COLS.map((col) => {
      const cell = catRow?.tasks?.[col.taskType]
      const val = (opts.useClaimed ? cell?.claimedAmount : undefined) ?? cell?.prizeAmount ?? 0
      return Number.isFinite(val) ? val : 0
    })
    const totalBonus = Number(rawAmounts.reduce((acc, v) => acc + v, 0).toFixed(4))
    const gameBet = op.effectiveBet
    const gameProfitLoss = op.gameProfitLoss
    const depositAmount = op.totalDeposit
    const withdrawAmount = op.totalWithdraw
    const depositWithdrawDiff = Number((depositAmount - withdrawAmount).toFixed(2))

    const rtp = gameBet !== 0 ? Number((gameProfitLoss / gameBet).toFixed(6)) : 0
    const bonusCompRate =
      gameProfitLoss !== 0 ? Number((totalBonus / gameProfitLoss).toFixed(6)) : 0
    const idealSurplusRate =
      depositAmount !== 0 ? Number(((gameProfitLoss - totalBonus) / depositAmount).toFixed(6)) : 0
    const actualSurplusRate =
      depositAmount !== 0 ? Number((depositWithdrawDiff / depositAmount).toFixed(6)) : 0
    const totalBonusDepositRatio =
      depositAmount !== 0 ? Number((totalBonus / depositAmount).toFixed(6)) : 0

    const categories: BonusCategoryMetric[] = COLS.map((col, idx) => {
      const amount = rawAmounts[idx]
      return {
        taskType: col.taskType,
        label: col.label,
        amount,
        depositRatio: depositAmount !== 0 ? Number((amount / depositAmount).toFixed(6)) : 0,
        totalBonusRatio: totalBonus !== 0 ? Number((amount / totalBonus).toFixed(6)) : 0,
      }
    })

    return {
      reportDate: op.reportDate,
      rtp,
      gameBet,
      gameProfitLoss,
      bonusCompRate,
      idealSurplusRate,
      depositAmount,
      withdrawAmount,
      depositWithdrawDiff,
      actualSurplusRate,
      categories,
      totalBonus,
      totalBonusDepositRatio,
    }
  })
}

export function computeBonusTableSummary(
  rows: BonusTableComputedRow[],
  columns: RewardTaskColumn[] = REWARD_TASK_COLUMNS
): BonusTableComputedRow | null {
  const COLS = columns
  if (!rows || rows.length === 0) return null

  const gameBet = Number(rows.reduce((s, r) => s + r.gameBet, 0).toFixed(2))
  const gameProfitLoss = Number(rows.reduce((s, r) => s + r.gameProfitLoss, 0).toFixed(2))
  const depositAmount = Number(rows.reduce((s, r) => s + r.depositAmount, 0).toFixed(2))
  const withdrawAmount = Number(rows.reduce((s, r) => s + r.withdrawAmount, 0).toFixed(2))
  const depositWithdrawDiff = Number((depositAmount - withdrawAmount).toFixed(2))
  const totalBonus = Number(rows.reduce((s, r) => s + r.totalBonus, 0).toFixed(4))

  const rtp = gameBet !== 0 ? Number((gameProfitLoss / gameBet).toFixed(6)) : 0
  const bonusCompRate =
    gameProfitLoss !== 0 ? Number((totalBonus / gameProfitLoss).toFixed(6)) : 0
  const idealSurplusRate =
    depositAmount !== 0 ? Number(((gameProfitLoss - totalBonus) / depositAmount).toFixed(6)) : 0
  const actualSurplusRate =
    depositAmount !== 0 ? Number((depositWithdrawDiff / depositAmount).toFixed(6)) : 0
  const totalBonusDepositRatio =
    depositAmount !== 0 ? Number((totalBonus / depositAmount).toFixed(6)) : 0

  const categories: BonusCategoryMetric[] = COLS.map((col, idx) => {
    const amount = Number(rows.reduce((s, r) => s + (r.categories[idx]?.amount ?? 0), 0).toFixed(4))
    return {
      taskType: col.taskType,
      label: col.label,
      amount,
      depositRatio: depositAmount !== 0 ? Number((amount / depositAmount).toFixed(6)) : 0,
      totalBonusRatio: totalBonus !== 0 ? Number((amount / totalBonus).toFixed(6)) : 0,
    }
  })

  return {
    reportDate: '汇总',
    rtp,
    gameBet,
    gameProfitLoss,
    bonusCompRate,
    idealSurplusRate,
    depositAmount,
    withdrawAmount,
    depositWithdrawDiff,
    actualSurplusRate,
    categories,
    totalBonus,
    totalBonusDepositRatio,
  }
}

export interface RechargeChannelDef {
  tripartiteId: string
  channelName: string
}

function rechargeChannelKey(c: { tripartiteId?: string; channelName?: string }): string {
  return String(c.channelName || c.tripartiteId || '').trim().toUpperCase()
}

/** 在某天的渠道明细里找到对应渠道（渠道名优先，名称为空时用 tripartiteId） */
export function findRechargeChannel<T extends { tripartiteId?: string; channelName?: string }>(
  channels: T[] | undefined,
  def: RechargeChannelDef
): T | undefined {
  const key = rechargeChannelKey(def)
  return (channels || []).find((c) => rechargeChannelKey(c) === key)
}

/**
 * 报表四要展示的渠道：取这批日期里实际有拉单的渠道（并集），按总拉单数从多到少排。
 * 所有日期共用同一份渠道列表，左侧明细、右侧汇总和 Excel SUMIF 才能一一对应
 */
export function collectRechargeChannels(rows: Tab3RechargeChannelDayRow[]): RechargeChannelDef[] {
  const agg = new Map<string, RechargeChannelDef & { orderCount: number }>()
  for (const dayRow of rows || []) {
    for (const c of dayRow.channels || []) {
      const key = rechargeChannelKey(c)
      if (!key) continue
      const prev = agg.get(key)
      if (prev) {
        prev.orderCount += Number(c.orderCount ?? 0)
      } else {
        agg.set(key, {
          tripartiteId: String(c.tripartiteId ?? ''),
          channelName: String(c.channelName || c.tripartiteId),
          orderCount: Number(c.orderCount ?? 0),
        })
      }
    }
  }
  return Array.from(agg.values())
    .filter((c) => c.orderCount > 0)
    .sort((a, b) => b.orderCount - a.orderCount || a.channelName.localeCompare(b.channelName))
    .map(({ tripartiteId, channelName }) => ({ tripartiteId, channelName }))
}

/** 换算 USD 导出时附带的「币种说明」表 */
export function buildUsdNoteSheet(usdNote: string, extraLines: string[] = []): string {
  const rows: (string | ExcelCellItem)[][] = [
    [{ value: '币种说明', isHeader: true }],
    ['本文件金额单位：USD（美元）'],
    [`汇率：${usdNote}`],
    ['换算方式：本币金额 ÷ 汇率，保留两位小数；人数、笔数、比例不换算'],
    ...extraLines.map((l) => [l]),
  ]
  return buildWorksheetXml(rows, [90], 1)
}

export function exportFourTabExcel(params: {
  dailyOpRows: DailyOpComputedRow[]
  dailyOpSummary: DailyOpSummaryRow | null
  dataCategoryHistory: Tab3DataCategoryRow[]
  bonusRows: BonusTableComputedRow[]
  bonusSummary: BonusTableComputedRow | null
  rechargeChannelHistory: Tab3RechargeChannelDayRow[]
  startDate: string
  endDate: string
  /** 金额已换算成 USD 时的说明（如「1 USD = 18,416.95 印尼盾」）：表名、文件名加 USD，并多一张说明表 */
  usdNote?: string
  /** 数据分类 / 奖金表的列（默认 Tab3 的列） */
  columns?: RewardTaskColumn[]
  /** 每天的充值人数：传了数据分类就多一列「充值人数」，每格多两行「参与/充值」「领取/充值」（和页面上一样） */
  depositMembers?: Record<string, number>
}) {
  const {
    dailyOpRows,
    dailyOpSummary,
    dataCategoryHistory,
    bonusRows,
    bonusSummary,
    rechargeChannelHistory,
    startDate,
    endDate,
  } = params
  if (!dailyOpRows || dailyOpRows.length === 0) return
  const COLS = params.columns ?? REWARD_TASK_COLUMNS

  // 表名：换算 USD 时加「(USD)」；奖金表的公式按表名引用另外两张表，名字带括号要加单引号
  const usd = params.usdNote ? '(USD)' : ''
  const SHEET_DAILY = `后台日运营报表${usd}`
  const SHEET_CATEGORY = `数据分类${usd}`
  const refDaily = usd ? `'${SHEET_DAILY}'` : SHEET_DAILY
  const refCategory = usd ? `'${SHEET_CATEGORY}'` : SHEET_CATEGORY

  const rowsAsc = [...dailyOpRows].sort((a, b) => a.reportDate.localeCompare(b.reportDate))
  const lastOpRowNum = Math.max(3, rowsAsc.length + 2)

  // ==================== Tab 1: 后台日运营报表 (Row 1 汇总统计行, Row 2 表头行, Row 3+ 数据行) ====================
  const tab1SummaryRow: (string | number | null | ExcelCellItem)[] = [
    { value: null }, // A1 留空（去掉黑色表头，与 L1 综合表一致）
    {
      value: dailyOpSummary?.totalTrafficCost ?? 0,
      formula: `SUBTOTAL(9,B3:B${lastOpRowNum})`,
    }, // B1 总流量费用汇总
    {
      value: dailyOpSummary?.adCost ?? 0,
      formula: `SUBTOTAL(9,C3:C${lastOpRowNum})`,
    }, // C1 广告消耗汇总
    {
      value: dailyOpSummary?.otherTrafficCost ?? 0,
      formula: `SUBTOTAL(9,D3:D${lastOpRowNum})`,
    }, // D1 自媒体费用汇总
    {
      value: dailyOpSummary?.registerCount ?? 0,
      formula: `SUBTOTAL(9,E3:E${lastOpRowNum})`,
    }, // E1 注册汇总
    {
      value: dailyOpSummary?.firstDepositCount ?? 0,
      formula: `SUBTOTAL(9,F3:F${lastOpRowNum})`,
    }, // F1 首充汇总
    {
      value: dailyOpSummary?.activeUsers ?? 0,
      formula: `SUBTOTAL(9,G3:G${lastOpRowNum})`,
    }, // G1 日活跃人数汇总
    {
      value: dailyOpSummary?.oldActiveUsers ?? 0,
      formula: `SUBTOTAL(9,H3:H${lastOpRowNum})`,
    }, // H1 老用户日活跃人数汇总
    {
      value: dailyOpSummary?.effectiveBet ?? 0,
      formula: `SUBTOTAL(9,I3:I${lastOpRowNum})`,
    }, // I1 有效投注汇总
    {
      value: dailyOpSummary?.depositUsers ?? 0,
      formula: `SUBTOTAL(9,J3:J${lastOpRowNum})`,
    }, // J1 充值人数汇总
    {
      value: dailyOpSummary?.withdrawUsers ?? 0,
      formula: `SUBTOTAL(9,K3:K${lastOpRowNum})`,
    }, // K1 提现人数汇总
    {
      value: dailyOpSummary?.withdrawFee ?? 0,
      formula: `SUBTOTAL(9,L3:L${lastOpRowNum})`,
    }, // L1 提现手续费汇总
    {
      value: dailyOpSummary?.bigPlayers ?? 0,
      formula: `SUBTOTAL(9,M3:M${lastOpRowNum})`,
    }, // M1 大R玩家汇总
    {
      value: dailyOpSummary?.totalDeposit ?? 0,
      formula: `SUBTOTAL(9,N3:N${lastOpRowNum})`,
    }, // N1 充值总额汇总
    {
      value: dailyOpSummary?.totalWithdraw ?? 0,
      formula: `SUBTOTAL(9,O3:O${lastOpRowNum})`,
    }, // O1 提现总额汇总
    {
      value: dailyOpSummary?.depositWithdrawDiff ?? 0,
      formula: `SUBTOTAL(9,P3:P${lastOpRowNum})`,
      signed: true,
    }, // P1 充提差汇总
    {
      value: dailyOpSummary?.surplusRate ?? 0,
      formula: 'IFERROR(P1/N1,0)',
      isPercent: true,
      signed: true,
    }, // Q1 盈余率 = P1/N1
    {
      value: dailyOpSummary?.betUsers ?? 0,
      formula: `SUBTOTAL(9,R3:R${lastOpRowNum})`,
    }, // R1 投注人数汇总
    {
      value: dailyOpSummary?.gameProfitLoss ?? 0,
      formula: `SUBTOTAL(9,S3:S${lastOpRowNum})`,
      signed: true,
    }, // S1 平台游戏盈亏汇总
    {
      value: dailyOpSummary?.killRateDecimal ?? 0,
      formula: 'IFERROR(S1/I1,0)',
      isPercent: true,
    }, // T1 汇总杀率 = S1/I1
    {
      value: dailyOpSummary?.betToDepositRatio ?? 0,
      formula: 'IFERROR(I1/N1,0)',
    }, // U1 汇总充投比 = I1/N1
    {
      value: dailyOpSummary?.rtpDecimal ?? 0,
      formula: '1-T1',
      isPercent: true,
    }, // V1 汇总 RTP = 1-T1
  ]

  const tab1HeaderTitles = [
    '日期',
    '总流量费用',
    '广告消耗',
    '自媒体费用',
    '注册',
    '首充',
    '日活跃人数',
    '老用户日活跃人数',
    '有效投注',
    '充值人数',
    '提现人数',
    '提现手续费',
    '大R玩家',
    '充值总额',
    '提现总额',
    '充提差',
    '盈余率',
    '投注人数',
    '平台游戏盈亏',
    '杀率',
    '充投比',
    'RTP',
  ]

  const headerRow: ExcelCellItem[] = tab1HeaderTitles.map((title) => ({
    value: title,
    isHeader: true,
    headerStyleIdx: 1,
  }))

  const sheet1Rows: (string | number | null | ExcelCellItem)[][] = [tab1SummaryRow, headerRow]

  rowsAsc.forEach((r, idx) => {
    const excelRowNum = idx + 3

    sheet1Rows.push([
      r.reportDate,
      { value: r.totalTrafficCost, formula: `C${excelRowNum}+D${excelRowNum}` },
      r.adCost,
      r.otherTrafficCost,
      r.registerCount,
      r.firstDepositCount,
      r.activeUsers,
      { value: r.oldActiveUsers, formula: `G${excelRowNum}-E${excelRowNum}` },
      r.effectiveBet,
      r.depositUsers,
      r.withdrawUsers,
      r.withdrawFee,
      r.bigPlayers,
      r.totalDeposit,
      r.totalWithdraw,
      { value: r.depositWithdrawDiff, signed: true },
      {
        value: r.surplusRate,
        formula: `P${excelRowNum}/N${excelRowNum}`,
        isPercent: true,
        signed: true,
      },
      r.betUsers,
      { value: r.gameProfitLoss, signed: true },
      { value: r.killRateDecimal, isPercent: true },
      r.betToDepositRatio,
      {
        value: r.rtpDecimal,
        formula: `1-T${excelRowNum}`,
        isPercent: true,
      },
    ])
  })

  const sheet1ColWidths = [
    15, 16, 15, 16, 12, 12, 14, 18, 20, 14, 14, 15, 12, 20, 20, 20, 14, 14, 18, 12, 12, 12,
  ]
  const sheet1Xml = buildWorksheetXml(sheet1Rows, sheet1ColWidths, 1)

  // ==================== Tab 2: 数据分类 (去掉黑色标题行，Row 1 直接为表头，Row 2+ 为数据) ====================
  // 有领取金额（Tab5）：总金额后多一列「总领取金额」，每格多一行「领取金额」，奖金表改取领取金额
  const claimed = (dataCategoryHistory || []).some((r) => r.totalClaimedAmount !== undefined)
  const depMembers = params.depositMembers
  const ratioOn = !!depMembers
  const catStartCol = (claimed ? 3 : 2) + (ratioOn ? 1 : 0)
  /** 从数据分类格子的多行文字里取「label：数字」那一行 */
  const extractLine = (ref: string, label: string) =>
    `IFERROR(VALUE(SUBSTITUTE(MID(${ref},FIND("${label}",${ref})+${label.length},FIND(CHAR(10),${ref}&CHAR(10),FIND("${label}",${ref}))-FIND("${label}",${ref})-${label.length}),",","")),0)`
  const pctText = (n: number | undefined, dep: number) =>
    dep > 0 ? `${((Number(n ?? 0) / dep) * 100).toFixed(2)}%` : '-'
  const tab2Headers = [
    '日期',
    '总金额',
    ...(claimed ? ['总领取金额'] : []),
    ...(ratioOn ? ['充值人数'] : []),
    ...COLS.map((c) => c.label),
  ]
  const tab2HeaderRow: ExcelCellItem[] = tab2Headers.map((title) => ({
    value: title,
    isHeader: true,
    headerStyleIdx: 8,
  }))

  const sheet2Rows: (string | number | null | ExcelCellItem)[][] = [tab2HeaderRow]
  const catAsc = [...(dataCategoryHistory || [])].sort((a, b) =>
    a.reportDate.localeCompare(b.reportDate)
  )

  catAsc.forEach((catRow, idx) => {
    const excelRowNum = idx + 2
    const sumFormulaTerms = COLS.map((_, colIdx) => {
      const colName = getExcelColName(catStartCol + colIdx)
      const ref = `${colName}${excelRowNum}`
      return `IF(ISNUMBER(${ref}),${ref},IFERROR(VALUE(SUBSTITUTE(MID(${ref},FIND("赠送金额：",${ref})+5,FIND(CHAR(10),${ref}&CHAR(10))-FIND("赠送金额：",${ref})-5),",","")),0))`
    })
    const totalAmountFormula = sumFormulaTerms.join('+')

    const rowCells: (string | number | ExcelCellItem)[] = [
      catRow.reportDate,
      { value: catRow.totalAmount, formula: totalAmountFormula },
    ]
    if (claimed) {
      const claimedFormula = COLS.map((_, colIdx) =>
        extractLine(`${getExcelColName(catStartCol + colIdx)}${excelRowNum}`, '领取金额：')
      ).join('+')
      rowCells.push({ value: catRow.totalClaimedAmount ?? 0, formula: claimedFormula })
    }
    const dep = Number(depMembers?.[catRow.reportDate] ?? 0)
    if (ratioOn) rowCells.push(dep)
    for (const col of COLS) {
      const cell = catRow.tasks?.[col.taskType]
      const prizeVal = cell ? cell.prizeAmount : 0
      const claimedVal = cell ? cell.claimedCount : 0
      const partVal = cell ? cell.participantCount : 0
      const base = claimed
        ? `赠送金额：${prizeVal}\n领取金额：${cell?.claimedAmount ?? 0}\n领取人数：${claimedVal}\n参与人数：${partVal}`
        : `赠送金额：${prizeVal}\n领取人数：${claimedVal}\n参与人数：${partVal}`
      rowCells.push({
        value: ratioOn
          ? `${base}\n参与/充值：${pctText(partVal, dep)}\n领取/充值：${pctText(claimedVal, dep)}`
          : base,
        wrapText: true,
      })
    }
    sheet2Rows.push(rowCells)
  })

  const sheet2ColWidths = [15, 20, ...(claimed ? [20] : []), ...(ratioOn ? [12] : []), ...COLS.map(() => 24)]
  const sheet2Xml = buildWorksheetXml(
    sheet2Rows,
    sheet2ColWidths,
    8,
    [],
    (claimed ? 80 : 64) + (ratioOn ? 32 : 0)
  )

  // ==================== Tab 3: 奖金表 (Row 1 SUBTOTAL汇总, Row 2 表头, Row 3+ 数据) ====================
  const bonusAsc = [...bonusRows].sort((a, b) => a.reportDate.localeCompare(b.reportDate))
  const lastBonusRowNum = Math.max(3, bonusAsc.length + 2)
  const categoryAmtColNames = COLS.map((_, idx) => getExcelColName(10 + idx * 3))
  const totalBonusColName = getExcelColName(10 + COLS.length * 3) // AX

  const tab3SummaryRow: (string | number | null | ExcelCellItem)[] = [
    { value: null }, // A1 留空，去掉黑色背景
    { value: bonusSummary?.rtp ?? 0, formula: 'IFERROR(D1/C1,0)', isPercent: true },
    { value: bonusSummary?.gameBet ?? 0, formula: `SUBTOTAL(9,C3:C${lastBonusRowNum})` },
    {
      value: bonusSummary?.gameProfitLoss ?? 0,
      formula: `SUBTOTAL(9,D3:D${lastBonusRowNum})`,
      signed: true,
    },
    {
      value: bonusSummary?.bonusCompRate ?? 0,
      formula: `IFERROR(${totalBonusColName}1/D1,0)`,
      isPercent: true,
    },
    {
      value: bonusSummary?.idealSurplusRate ?? 0,
      formula: `IFERROR((D1-${totalBonusColName}1)/G1,0)`,
      isPercent: true,
      signed: true,
    },
    { value: bonusSummary?.depositAmount ?? 0, formula: `SUBTOTAL(9,G3:G${lastBonusRowNum})` },
    { value: bonusSummary?.withdrawAmount ?? 0, formula: `SUBTOTAL(9,H3:H${lastBonusRowNum})` },
    {
      value: bonusSummary?.depositWithdrawDiff ?? 0,
      formula: `SUBTOTAL(9,I3:I${lastBonusRowNum})`,
      signed: true,
    },
    {
      value: bonusSummary?.actualSurplusRate ?? 0,
      formula: 'IFERROR(I1/G1,0)',
      isPercent: true,
      signed: true,
    },
  ]

  COLS.forEach((_, idx) => {
    const amtCol = categoryAmtColNames[idx]
    const catSum = bonusSummary?.categories[idx]
    tab3SummaryRow.push(
      {
        value: catSum?.amount ?? 0,
        formula: `SUBTOTAL(9,${amtCol}3:${amtCol}${lastBonusRowNum})`,
      },
      {
        value: catSum?.depositRatio ?? 0,
        formula: `IFERROR(${amtCol}1/$G$1,0)`,
        isPercent: true,
      },
      {
        value: catSum?.totalBonusRatio ?? 0,
        formula: `IFERROR(${amtCol}1/$${totalBonusColName}$1,0)`,
        isPercent: true,
      }
    )
  })

  tab3SummaryRow.push(
    {
      value: bonusSummary?.totalBonus ?? 0,
      formula: `SUBTOTAL(9,${totalBonusColName}3:${totalBonusColName}${lastBonusRowNum})`,
    },
    {
      value: bonusSummary?.totalBonusDepositRatio ?? 0,
      formula: `IFERROR(${totalBonusColName}1/G1,0)`,
      isPercent: true,
    }
  )

  const tab3HeaderTitles: string[] = [
    '日期',
    'RTP',
    '游戏投注',
    '游戏盈亏',
    '彩金补偿率',
    '理想盈余率',
    '存款金额',
    '提款金额',
    '充提差',
    '实际盈余率',
  ]
  for (const col of COLS) {
    tab3HeaderTitles.push(col.label, '比例', '总奖金比例')
  }
  tab3HeaderTitles.push('奖金总计', '比例')

  const tab3HeaderRow: ExcelCellItem[] = tab3HeaderTitles.map((title) => ({
    value: title,
    isHeader: true,
    headerStyleIdx: 1,
  }))

  const sheet3Rows: (string | number | null | ExcelCellItem)[][] = [tab3SummaryRow, tab3HeaderRow]

  bonusAsc.forEach((r, idx) => {
    const excelRowNum = idx + 3
    const rowCells: (string | number | null | ExcelCellItem)[] = [
      r.reportDate,
      { value: r.rtp, formula: `IFERROR(D${excelRowNum}/C${excelRowNum},0)`, isPercent: true },
      { value: r.gameBet, formula: `${refDaily}!I${excelRowNum}` },
      { value: r.gameProfitLoss, formula: `${refDaily}!S${excelRowNum}`, signed: true },
      {
        value: r.bonusCompRate,
        formula: `IFERROR(${totalBonusColName}${excelRowNum}/D${excelRowNum},0)`,
        isPercent: true,
      },
      {
        value: r.idealSurplusRate,
        formula: `IFERROR((D${excelRowNum}-${totalBonusColName}${excelRowNum})/G${excelRowNum},0)`,
        isPercent: true,
        signed: true,
      },
      { value: r.depositAmount, formula: `${refDaily}!N${excelRowNum}` },
      { value: r.withdrawAmount, formula: `${refDaily}!O${excelRowNum}` },
      { value: r.depositWithdrawDiff, formula: `G${excelRowNum}-H${excelRowNum}`, signed: true },
      {
        value: r.actualSurplusRate,
        formula: `IFERROR(I${excelRowNum}/G${excelRowNum},0)`,
        isPercent: true,
        signed: true,
      },
    ]

    COLS.forEach((_, catIdx) => {
      const dataCatColName = getExcelColName(catStartCol + catIdx)
      const amtColName = categoryAmtColNames[catIdx]
      const catMetric = r.categories[catIdx]
      const indexExpr = `INDEX(${refCategory}!$${dataCatColName}:$${dataCatColName},MATCH($A${excelRowNum},${refCategory}!$A:$A,0))`
      const extractFormula = extractLine(indexExpr, claimed ? '领取金额：' : '赠送金额：')

      rowCells.push(
        { value: catMetric?.amount ?? 0, formula: extractFormula },
        {
          value: catMetric?.depositRatio ?? 0,
          formula: `IFERROR(${amtColName}${excelRowNum}/G${excelRowNum},0)`,
          isPercent: true,
        },
        {
          value: catMetric?.totalBonusRatio ?? 0,
          formula: `IFERROR(${amtColName}${excelRowNum}/$${totalBonusColName}${excelRowNum},0)`,
          isPercent: true,
        }
      )
    })

    const sumAllCategoriesFormula = categoryAmtColNames
      .map((col) => `${col}${excelRowNum}`)
      .join('+')

    rowCells.push(
      { value: r.totalBonus, formula: sumAllCategoriesFormula },
      {
        value: r.totalBonusDepositRatio,
        formula: `IFERROR(${totalBonusColName}${excelRowNum}/G${excelRowNum},0)`,
        isPercent: true,
      }
    )

    sheet3Rows.push(rowCells)
  })

  const sheet3ColWidths: number[] = [
    15,
    12,
    20,
    18,
    14,
    14,
    20,
    20,
    20,
    14,
    ...COLS.flatMap(() => [18, 12, 14]),
    20,
    12,
  ]
  const sheet3Xml = buildWorksheetXml(sheet3Rows, sheet3ColWidths, 1)

  // ==================== Tab 4: 充值渠道数据 (左表 A~I: 每日渠道明细 | J列空白间隔 | 右表 K~S: 渠道汇总表) ====================
  const tab4LeftHeaders = [
    '日期',
    '渠道名称',
    '拉单数',
    '拉单金额',
    '单数比例',
    '成功单数',
    '成功金额',
    '成功率',
    '金额占比',
  ]
  const tab4RightHeaders = [
    '汇总范围',
    '渠道名称',
    '拉单数汇总',
    '拉单金额汇总',
    '单数比例',
    '成功单数汇总',
    '成功金额汇总',
    '成功率',
    '金额占比',
  ]
  const tab4HeaderRow: ExcelCellItem[] = [
    ...tab4LeftHeaders.map((title) => ({
      value: title,
      isHeader: true,
      headerStyleIdx: 1,
    })),
    { value: null, isBlankSpacer: true }, // J1 空白间隔列
    ...tab4RightHeaders.map((title) => ({
      value: title,
      isHeader: true,
      headerStyleIdx: 8, // 汇总表表头深青绿区分
    })),
  ]

  const sheet4Rows: (string | number | null | ExcelCellItem)[][] = [tab4HeaderRow]
  const sheet4MergeRanges: string[] = []

  const chAsc = [...(rechargeChannelHistory || [])].sort((a, b) =>
    a.reportDate.localeCompare(b.reportDate)
  )
  // 渠道按这批日期里实际有拉单的渠道动态生成
  const defaultChannels = collectRechargeChannels(chAsc)
  const channelCount = defaultChannels.length
  const summaryLastRow = 1 + channelCount

  // 计算右侧渠道汇总数据 (对应当前导出的 chAsc 日期范围)
  const summaryAgg = defaultChannels.map((def) => ({
    channelName: def.channelName,
    orderCount: 0,
    orderAmount: 0,
    successCount: 0,
    successAmount: 0,
  }))

  for (const dayRow of chAsc) {
    defaultChannels.forEach((def, idx) => {
      const found = findRechargeChannel(dayRow.channels, def)
      if (found) {
        summaryAgg[idx].orderCount += Number(found.orderCount ?? 0)
        summaryAgg[idx].orderAmount = Number(
          (summaryAgg[idx].orderAmount + Number(found.orderAmount ?? 0)).toFixed(2)
        )
        summaryAgg[idx].successCount += Number(found.successCount ?? 0)
        summaryAgg[idx].successAmount = Number(
          (summaryAgg[idx].successAmount + Number(found.successAmount ?? 0)).toFixed(2)
        )
      }
    })
  }

  const grandTotalOrderCount = summaryAgg.reduce((sum, c) => sum + c.orderCount, 0)
  const grandTotalSuccessAmount = summaryAgg.reduce((sum, c) => sum + c.successAmount, 0)
  const lastChDataRow = Math.max(summaryLastRow, 1 + chAsc.length * channelCount)
  const summaryDateRangeText =
    chAsc.length > 0
      ? chAsc[0].reportDate === chAsc[chAsc.length - 1].reportDate
        ? `${chAsc[0].reportDate} 汇总`
        : `${chAsc[0].reportDate} ~ ${chAsc[chAsc.length - 1].reportDate}`
      : '汇总'

  if (chAsc.length > 0 && channelCount > 1) {
    sheet4MergeRanges.push(`K2:K${summaryLastRow}`)
  }

  chAsc.forEach((dayRow, dayIdx) => {
    const dayStartRow = 2 + dayIdx * defaultChannels.length
    const dayEndRow = dayStartRow + channelCount - 1
    if (channelCount > 1) sheet4MergeRanges.push(`A${dayStartRow}:A${dayEndRow}`)

    const rawChannels = defaultChannels.map((def) => {
      const found = findRechargeChannel(dayRow.channels, def)
      return {
        channelName: def.channelName,
        orderCount: Number(found?.orderCount ?? 0),
        orderAmount: Number(found?.orderAmount ?? 0),
        successCount: Number(found?.successCount ?? 0),
        successAmount: Number(found?.successAmount ?? 0),
      }
    })

    const totalOrderCount = rawChannels.reduce((sum, c) => sum + c.orderCount, 0)
    const totalSuccessAmount = rawChannels.reduce((sum, c) => sum + c.successAmount, 0)

    rawChannels.forEach((ch, chIdx) => {
      const excelRowNum = dayStartRow + chIdx
      const orderRatio = totalOrderCount > 0 ? ch.orderCount / totalOrderCount : 0
      const successRate = ch.orderCount > 0 ? ch.successCount / ch.orderCount : 0
      const amountRatio = totalSuccessAmount > 0 ? ch.successAmount / totalSuccessAmount : 0

      // 渠道浅色背景样式索引：前面的行轮流用 浅蓝(15..17)/浅紫(18..20)/浅琥珀(21..23)，
      // 每天最后一个渠道固定用 浅青绿+下粗边框(24..26) 作为日期分隔
      const isLastRowOfDay = chIdx === rawChannels.length - 1
      const dateCellStyle = isLastRowOfDay ? 27 : 14
      const colorIdx = isLastRowOfDay ? 3 : chIdx % 3
      const textStyle = 15 + colorIdx * 3
      const numStyle = 16 + colorIdx * 3
      const pctStyle = 17 + colorIdx * 3

      const rowCells: (string | number | null | ExcelCellItem)[] = [
        {
          value: chIdx === 0 ? dayRow.reportDate : null,
          customStyleIdx: dateCellStyle, // 合并日期格浅蓝灰底 + 深蓝加粗字 (每日最后一行带下粗边框)
        },
        { value: ch.channelName, customStyleIdx: textStyle },
        { value: ch.orderCount, customStyleIdx: numStyle },
        { value: ch.orderAmount, customStyleIdx: numStyle },
        {
          value: orderRatio,
          formula: `IFERROR(C${excelRowNum}/SUM($C$${dayStartRow}:$C$${dayEndRow}),0)`,
          isPercent: true,
          customStyleIdx: pctStyle,
        },
        { value: ch.successCount, customStyleIdx: numStyle },
        { value: ch.successAmount, customStyleIdx: numStyle },
        {
          value: successRate,
          formula: `IFERROR(F${excelRowNum}/C${excelRowNum},0)`,
          isPercent: true,
          customStyleIdx: pctStyle,
        },
        {
          value: amountRatio,
          formula: `IFERROR(G${excelRowNum}/SUM($G$${dayStartRow}:$G$${dayEndRow}),0)`,
          isPercent: true,
          customStyleIdx: pctStyle,
        },
      ]

      // 第 1 天的各渠道行 (excelRowNum = 2..summaryLastRow) 同时在右侧 K~S 列输出渠道汇总表
      if (dayIdx === 0) {
        const sumCh = summaryAgg[chIdx]
        const sumOrderRatio = grandTotalOrderCount > 0 ? sumCh.orderCount / grandTotalOrderCount : 0
        const sumSuccessRate = sumCh.orderCount > 0 ? sumCh.successCount / sumCh.orderCount : 0
        const sumAmountRatio =
          grandTotalSuccessAmount > 0 ? sumCh.successAmount / grandTotalSuccessAmount : 0

        rowCells.push(
          { value: null, isBlankSpacer: true }, // J 列空白间隔
          {
            value: chIdx === 0 ? summaryDateRangeText : null,
            customStyleIdx: dateCellStyle, // K 列合并汇总范围 (底部带下粗边框)
          },
          { value: sumCh.channelName, customStyleIdx: textStyle }, // L 列渠道名称
          {
            value: sumCh.orderCount,
            formula: `SUMIF($B$2:$B$${lastChDataRow},L${excelRowNum},$C$2:$C$${lastChDataRow})`,
            customStyleIdx: numStyle,
          }, // M 列拉单数汇总
          {
            value: sumCh.orderAmount,
            formula: `SUMIF($B$2:$B$${lastChDataRow},L${excelRowNum},$D$2:$D$${lastChDataRow})`,
            customStyleIdx: numStyle,
          }, // N 列拉单金额汇总
          {
            value: sumOrderRatio,
            formula: `IFERROR(M${excelRowNum}/SUM($M$2:$M$${summaryLastRow}),0)`,
            isPercent: true,
            customStyleIdx: pctStyle,
          }, // O 列单数比例
          {
            value: sumCh.successCount,
            formula: `SUMIF($B$2:$B$${lastChDataRow},L${excelRowNum},$F$2:$F$${lastChDataRow})`,
            customStyleIdx: numStyle,
          }, // P 列成功单数汇总
          {
            value: sumCh.successAmount,
            formula: `SUMIF($B$2:$B$${lastChDataRow},L${excelRowNum},$G$2:$G$${lastChDataRow})`,
            customStyleIdx: numStyle,
          }, // Q 列成功金额汇总
          {
            value: sumSuccessRate,
            formula: `IFERROR(P${excelRowNum}/M${excelRowNum},0)`,
            isPercent: true,
            customStyleIdx: pctStyle,
          }, // R 列成功率
          {
            value: sumAmountRatio,
            formula: `IFERROR(Q${excelRowNum}/SUM($Q$2:$Q$${summaryLastRow}),0)`,
            isPercent: true,
            customStyleIdx: pctStyle,
          } // S 列金额占比
        )
      }

      sheet4Rows.push(rowCells)
    })
  })

  const sheet4ColWidths = [
    15, 16, 14, 20, 14, 14, 20, 14, 14, 5, 22, 16, 16, 20, 14, 16, 20, 14, 14,
  ]
  const sheet4Xml = buildWorksheetXml(sheet4Rows, sheet4ColWidths, 1, sheet4MergeRanges)

  const sheets = [
    { name: SHEET_DAILY, xml: sheet1Xml },
    { name: SHEET_CATEGORY, xml: sheet2Xml },
    { name: `奖金表${usd}`, xml: sheet3Xml },
    { name: `充值渠道数据${usd}`, xml: sheet4Xml },
  ]
  if (params.usdNote) sheets.push({ name: '币种说明', xml: buildUsdNoteSheet(params.usdNote) })
  triggerMultiSheetXlsxDownload(sheets, `后台日运营综合报表${params.usdNote ? '_USD' : ''}_${startDate}_${endDate}.xlsx`)
}
