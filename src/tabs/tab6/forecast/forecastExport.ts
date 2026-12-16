import { buildWorksheetXml, getExcelColName, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../../tab3/utils/excelExport'
import { ACTIVITY_DEFS, AGENT_GAMES, DAILY_TASK_IDS, REBATE_GAMES, SHARE_WHEEL_COND_LABELS, WEEKDAY_LABELS, newbieStageLabel, rechargeBonusAvgPct, rechargeBonusDaily, PATRON_TIER_LABELS, PERIOD_DAYS, activityDailyBudgetFor, dailyBonusBudget, salaryToNeedRatio, type ForecastConfig } from './forecastStore'

/**
 * 活动预测导出成一个 Excel：第一页「预测汇总」（总预算 + 各活动预算和测算），第二页「VIP」（升级 / 周俸禄 / 月俸禄按等级并排），
 * 再是签到、养客；测算都按固定周期（周俸禄上周、月俸禄上月、其他昨天，stdResult），每个等级 / 每天 / 每档的测算也一起导
 */

type Cell = string | number | null | ExcelCellItem
const H = (v: string): ExcelCellItem => ({ value: v, isHeader: true })
const P = (v: number | null): ExcelCellItem => ({ value: v === null || !Number.isFinite(v) ? null : v, isPercent: true })
const r2 = (v: number) => Number(v.toFixed(2))
const PERIOD_LABEL = { day: '天', week: '周', month: '月' } as const

/** excelExport 共用样式表里的表头样式：28 深蓝换行，8 深绿，29 橙，30 紫（分组表头用） */
const HEADER_WRAP_STYLE = 28
const GROUP_STYLE = { navy: 28, green: 8, orange: 29, purple: 30 } as const
/** 表头上面再加一行分组：span = 占几列；label 为空的列和下面的表头上下合并 */
interface HeadGroup {
  label: string
  span: number
  color?: keyof typeof GROUP_STYLE
}
/** 文字在 Excel 里大约占多宽（列宽单位：中文按 2、其他按 1） */
const textWidth = (s: string) => [...s].reduce((n, ch) => n + (/[\u2e80-\uffff]/.test(ch) ? 2 : 1), 0) * 1.05
/** 一段文字放进这么宽的格子要几行 */
const lineCount = (s: string, width: number) => String(s).split('\n').reduce((n, part) => n + Math.max(1, Math.ceil(textWidth(part) / Math.max(1, width - 1))), 0)

/**
 * 一页：标题行 + 规则参数 + 空行 + 表头 + 数据。
 * 规则参数一行一条：名称合并前几列（够放下最长的名称），说明合并剩下的列、自动换行、按字数加高行；表头太长也换行；
 * 传了 groups 时表头上面多一行分组（比如 升级 / 周俸禄 / 月俸禄），一眼看出哪几列是哪一块
 */
function sheet(title: string, params: [string, Cell][], head: string[], rows: Cell[][], widths: number[], groups?: HeadGroup[]) {
  const cols = Math.max(head.length, 2)
  const w = Array.from({ length: cols }, (_, i) => widths[i] ?? 12)
  const lastCol = getExcelColName(cols - 1)
  const merges = [`A1:${lastCol}1`]
  const heights: Record<number, number> = { 1: 26 }
  const all: Cell[][] = [[H(title)]]

  // 名称占前 nameCols 列：够放下最长的名称，至少给说明留一半宽度
  const totalW = w.reduce((a, b) => a + b, 0)
  const needName = Math.max(0, ...params.map(([k]) => textWidth(k))) + 2
  let nameCols = 1
  while (nameCols < cols - 1 && w.slice(0, nameCols).reduce((a, b) => a + b, 0) < needName && w.slice(0, nameCols + 1).reduce((a, b) => a + b, 0) <= totalW / 2) nameCols++
  const nameW = w.slice(0, nameCols).reduce((a, b) => a + b, 0)
  const valueW = totalW - nameW
  for (const [k, v] of params) {
    const r = all.length + 1
    const raw = v !== null && typeof v === 'object' ? v.value : v
    // 文字说明左对齐换行；数字 / 百分比保持原来的格式
    const value: Cell = typeof raw === 'string' ? { value: raw, wrapText: true } : v
    const row: Cell[] = [H(k), ...Array(nameCols - 1).fill(null), value, ...Array(cols - nameCols - 1).fill(null)]
    all.push(row)
    if (nameCols > 1) merges.push(`A${r}:${getExcelColName(nameCols - 1)}${r}`)
    merges.push(`${getExcelColName(nameCols)}${r}:${lastCol}${r}`)
    const lines = Math.max(lineCount(k, nameW), typeof raw === 'string' ? lineCount(raw, valueW) : 1)
    heights[r] = Math.max(22, lines * 16 + 8)
  }
  if (params.length) all.push([])

  const headCells: Cell[] = head.map((h) => ({ value: h, isHeader: true, headerStyleIdx: HEADER_WRAP_STYLE }))
  if (groups?.length) {
    const gr = all.length + 1
    const row: Cell[] = []
    let c = 0
    for (const g of groups) {
      const style = GROUP_STYLE[g.color ?? 'navy']
      if (!g.label && g.span === 1) {
        // 没分组的列（比如 VIP）：表头文字放上面，和下面一格合并
        row.push({ value: head[c] ?? '', isHeader: true, headerStyleIdx: HEADER_WRAP_STYLE })
        headCells[c] = { value: '', isHeader: true, headerStyleIdx: HEADER_WRAP_STYLE }
        merges.push(`${getExcelColName(c)}${gr}:${getExcelColName(c)}${gr + 1}`)
      } else {
        for (let k = 0; k < g.span; k++) row.push({ value: k === 0 ? g.label : '', isHeader: true, headerStyleIdx: style })
        if (g.span > 1) merges.push(`${getExcelColName(c)}${gr}:${getExcelColName(c + g.span - 1)}${gr}`)
      }
      c += g.span
    }
    all.push(row)
    heights[gr] = 26
  }
  const headRow = all.length + 1
  all.push(headCells)
  heights[headRow] = Math.max(30, Math.max(...head.map((h, i) => lineCount(h, w[i]))) * 16 + 10)
  all.push(...rows)
  return buildWorksheetXml(all, w, 1, merges, 22, 1, heights)
}

export function exportForecastExcel(cfg: ForecastConfig, siteId: string) {
  const sheets: { name: string; xml: string }[] = []
  const bonusDaily = dailyBonusBudget(cfg)
  const fmtTime = (ts: number) => new Date(ts).toLocaleString('zh-CN', { hour12: false })

  // ===== 预测汇总 =====
  let sumShare = 0
  let sumDaily = 0
  let sumResultDaily = 0
  const summaryRows: Cell[][] = ACTIVITY_DEFS.map((d) => {
    const a = cfg.activities[d.id]
    const share = Number(a.sharePct) || 0
    const res = a.stdResult
    // 周 / 月俸禄按上周 / 上月的平均日充值，其他按填的平均日总充值
    const daily = activityDailyBudgetFor(cfg, d.id, res)
    const resDaily = res && res.days > 0 ? res.payout / res.days : null
    sumShare += share
    sumDaily += daily
    sumResultDaily += resDaily ?? 0
    return [
      d.label,
      P(share / 100),
      r2(daily),
      r2(daily * PERIOD_DAYS[d.period]),
      PERIOD_LABEL[d.period],
      res ? (res.startDate === res.endDate ? res.startDate : `${res.startDate} ~ ${res.endDate}`) : '还没算出来',
      res ? r2(res.payout) : null,
      res ? res.users : null,
      resDaily === null ? null : r2(resDaily),
      P(resDaily !== null && daily > 0 ? resDaily / daily : null),
      P(res && res.recharge > 0 ? res.payout / res.recharge : null),
      res ? fmtTime(res.computedAt) : '',
    ]
  })
  // 笔笔充：按平均日总充值 × 平均赠送比例直接算
  {
    const rb = cfg.rechargeBonus
    const share = Number(rb.sharePct) || 0
    const daily = (bonusDaily * share) / 100
    const resDaily = rechargeBonusDaily(cfg)
    sumShare += share
    sumDaily += daily
    sumResultDaily += resDaily
    summaryRows.push([
      '笔笔充',
      P(share / 100),
      r2(daily),
      r2(daily),
      '天',
      `每笔 ${rb.pct}%，会员日${WEEKDAY_LABELS[rb.memberWeekday]} ${rb.memberDayPct}%（按平均日总充值算）`,
      r2(resDaily),
      null,
      r2(resDaily),
      P(daily > 0 ? resDaily / daily : null),
      P(rechargeBonusAvgPct(rb) / 100),
      '',
    ])
  }
  summaryRows.push([
    H('合计'),
    P(sumShare / 100),
    r2(sumDaily),
    null,
    null,
    null,
    null,
    null,
    r2(sumResultDaily),
    P(sumDaily > 0 ? sumResultDaily / sumDaily : null),
    P(cfg.avgDailyRecharge ? sumResultDaily / cfg.avgDailyRecharge : null),
    null,
  ])
  sheets.push({
    name: '预测汇总',
    xml: sheet(
      `活动预测汇总（${siteId}）　导出时间 ${fmtTime(Date.now())}`,
      [
        ['平均日总充值', cfg.avgDailyRecharge ?? 0],
        ['活动彩金占比', P(cfg.bonusPct / 100)],
        ['每天活动彩金', r2(bonusDaily)],
        ['每周活动彩金', r2(bonusDaily * 7)],
        ['每月活动彩金（30 天）', r2(bonusDaily * 30)],
        ['未分配给活动（每天）', r2(Math.max(0, bonusDaily - sumDaily))],
        ['预算依据', '周俸禄按上周、月俸禄按上月的平均日充值（日运营报表），其他按上面的平均日总充值'],
      ],
      ['活动', '占活动彩金', '每天预算', '每期预算', '周期', '测算周期', '测算派发', '人数', '折合每天', '占预算', '占同期充值', '测算时间'],
      summaryRows,
      [16, 12, 16, 16, 8, 26, 16, 10, 16, 10, 12, 20]
    ),
  })

  // ===== VIP：升级（昨天）/ 周俸禄（上周）/ 月俸禄（上月）按等级并排 =====
  const vu = cfg.activities.vipUpgrade
  const wk = cfg.activities.vipWeekly
  const mo = cfg.activities.vipMonthly
  const n = Math.max(vu.levels.length, wk.rules.length, mo.rules.length)
  const per = (r: typeof vu.stdResult) => (r ? (r.startDate === r.endDate ? r.startDate : `${r.startDate} ~ ${r.endDate}`) : '还没算出来')
  // 三项合计：都按各自测算周期的天数折合成每月 30 天再相加
  const pm = (r: typeof vu.stdResult, i: number) => (r && r.days > 0 ? ((r.breakdown?.[i]?.payout ?? 0) / r.days) * 30 : 0)
  const lvSum = Array.from({ length: n }, (_, i) => pm(vu.stdResult, i) + pm(wk.stdResult, i) + pm(mo.stdResult, i))
  const vipMonth = lvSum.reduce((s, x) => s + x, 0)
  const bonusMonth = bonusDaily * 30
  const vipRows: Cell[][] = []
  for (let i = 0; i < n; i++) {
    const l = vu.levels[i]
    const w = wk.rules[i]
    const m = mo.rules[i]
    const ub = vu.stdResult?.breakdown?.[i]
    vipRows.push([
      `VIP${i}`,
      l?.need ?? null,
      l?.recharge ?? null,
      l?.bonus ?? null,
      ub?.count ?? null,
      ub?.payout ?? null,
      w?.threshold ?? null,
      w?.recharge ?? null,
      w?.pct ?? null,
      w?.fixed ?? null,
      w?.cap ?? null,
      P(salaryToNeedRatio(vu, wk, w, i)),
      m?.threshold ?? null,
      m?.recharge ?? null,
      m?.pct ?? null,
      m?.fixed ?? null,
      m?.cap ?? null,
      P(salaryToNeedRatio(vu, mo, m, i)),
      r2(lvSum[i]),
      P(vipMonth > 0 ? lvSum[i] / vipMonth : null),
      P(bonusMonth > 0 ? lvSum[i] / bonusMonth : null),
    ])
  }
  vipRows.push([
    H('合计'),
    null,
    null,
    null,
    vu.stdResult?.breakdown?.reduce((s, x) => s + x.count, 0) ?? null,
    vu.stdResult ? r2(vu.stdResult.payout) : null,
    ...Array(12).fill(null),
    r2(vipMonth),
    P(vipMonth > 0 ? 1 : null),
    P(bonusMonth > 0 ? vipMonth / bonusMonth : null),
  ])
  sheets.push({
    name: 'VIP',
    xml: sheet(
      'VIP升级 / 周俸禄 / 月俸禄',
      [
        ['VIP升级', `占活动彩金 ${vu.sharePct}%，${vu.needMode === 'cumulative' ? '累计打码' : '每级再打码'}，打码口径 ${vu.betField === 'validBet' ? '有效投注' : 'bet'}，测算 ${per(vu.stdResult)}`],
        ['VIP周俸禄', `占活动彩金 ${wk.sharePct}%，${wk.payMode === 'fixed' ? '固定金额' : '打码 × 比例'}，打码口径 ${wk.betField === 'validBet' ? '有效投注' : 'bet'}`],
        ['VIP月俸禄', `占活动彩金 ${mo.sharePct}%，${mo.payMode === 'fixed' ? '固定金额' : '打码 × 比例'}，打码口径 ${mo.betField === 'validBet' ? '有效投注' : 'bet'}`],
        ['占晋级打码', '周 / 月俸禄的固定金额（比例模式用封顶）÷ VIP升级规则里同一等级的晋级打码' + (vu.needMode === 'cumulative' ? '（累计打码按本级减上一级）' : '')],
        ['三项合计', '按各自测算周期天数折合成每月 30 天再相加；占活动彩金 = ÷（平均日总充值 × 活动彩金% × 30）'],
      ],
      [
        'VIP',
        vu.needMode === 'cumulative' ? '需累计打码' : '需再打码',
        vu.needMode === 'cumulative' ? '需累计存款' : '需再存款',
        '晋级奖金',
        '升级人数（昨天）',
        '奖金（昨天）',
        ...[wk, mo].flatMap((a) => ['打码 ≥', '充值 ≥', '比例', '固定值', '封顶', a.payMode === 'fixed' ? '固定值占晋级打码' : '封顶占晋级打码']),
        '折合每月',
        '占VIP',
        '占活动彩金',
      ],
      vipRows,
      [8, 18, 14, 14, 12, 14, 14, 12, 8, 10, 12, 14, 14, 12, 8, 10, 12, 14, 16, 10, 12],
      [
        { label: '', span: 1 },
        { label: `⬆️ VIP升级（${vu.needMode === 'cumulative' ? '累计打码 / 存款' : '每级再打码 / 再存款'}）`, span: 5 },
        { label: '📅 周俸禄（每周一 ~ 周日）', span: 6, color: 'green' },
        { label: '🗓️ 月俸禄（每自然月）', span: 6, color: 'orange' },
        { label: '三项合计 · 折合每月（30 天）', span: 3, color: 'purple' },
      ]
    ),
  })

  // ===== 签到 =====
  const ck = cfg.activities.checkin
  const MODE = { streak: '连续签到（断了重来）', cumulative: '累计签到', weekday: '按星期几' } as const
  sheets.push({
    name: '签到',
    xml: sheet(
      '签到规则',
      [
        ['占活动彩金', P(ck.sharePct / 100)],
        ['打码口径', ck.betField === 'validBet' ? '有效投注' : '打码量 (bet)'],
        ['签到方式', MODE[ck.mode]],
        ['每周一从第 1 天重新开始', ck.mode === 'weekday' ? '-' : ck.weeklyReset ? '是' : '否'],
        ['测算', `${per(ck.stdResult)}，${ck.stdResult?.users ?? 0} 人签到`],
      ],
      ['天', '奖励类型', '奖励金额', '充值要求', '打码要求', '额外奖励', '签到次数（昨天）', '派发（昨天）'],
      [
        ...ck.days.map((d, i): Cell[] => [
          `第 ${i + 1} 天`,
          d.rewardType === 'percent' ? '当天充值 %' : '固定金额',
          d.amount,
          d.recharge,
          d.bet,
          d.extra,
          ck.stdResult?.breakdown?.[i]?.count ?? null,
          ck.stdResult?.breakdown?.[i]?.payout ?? null,
        ]),
        [H('合计'), null, null, null, null, null, ck.stdResult?.breakdown?.reduce((s, x) => s + x.count, 0) ?? null, ck.stdResult ? r2(ck.stdResult.payout) : null],
      ],
      [10, 14, 14, 14, 14, 12, 16, 16]
    ),
  })

  // ===== 养客 =====
  const pt = cfg.activities.patron
  sheets.push({
    name: '养客',
    xml: sheet(
      '养客规则',
      [
        ['占活动彩金', P(pt.sharePct / 100)],
        ['进养客的注册来源', pt.sources.join('、') || '（没选）'],
        ['二存 / 三存之前提现过的不进', pt.excludeWithdrawn ? '是' : '否'],
        ['进入率', P(pt.entryRate / 100)],
        ['测算', `${per(pt.stdResult)}（已按进入率折算）`],
      ],
      ['新人存款次数', '送', '赠送比例（存款的 %）', '最高赠送金额', '预计进养客笔数（昨天）', '预计赠送（昨天）'],
      [
        ...pt.tiers.map((t, i): Cell[] => [
          PATRON_TIER_LABELS[i],
          t.enabled ? '是' : '否',
          P((Number(t.pct) || 0) / 100),
          t.max,
          pt.stdResult?.breakdown?.[i]?.count ?? null,
          pt.stdResult?.breakdown?.[i]?.payout ?? null,
        ]),
        [H('合计'), null, null, null, pt.stdResult?.breakdown?.reduce((s, x) => s + x.count, 0) ?? null, pt.stdResult ? r2(pt.stdResult.payout) : null],
      ],
      [24, 8, 22, 18, 22, 18]
    ),
  })

  // ===== 每日累计投注 / 每周累计投注 / 每日累计亏损 / 每日累计充值 =====
  for (const id of DAILY_TASK_IDS) {
    const db = cfg.activities[id]
    const isLoss = id === 'dailyLoss'
    const isRecharge = id === 'dailyRecharge'
    const isWeekly = id === 'weeklyBet'
    const name = isLoss ? '每日累计亏损' : isRecharge ? '每日累计充值' : isWeekly ? '每周累计投注' : '每日累计投注'
    const m = isLoss ? '亏损' : isRecharge ? '充值' : '打码'
    sheets.push({
      name,
      xml: sheet(
        `${name}规则`,
        [
          ['占活动彩金', P(db.sharePct / 100)],
          isRecharge
            ? ['充值口径', '当天成功充值合计']
            : [isLoss ? '亏损口径' : '打码口径', isLoss ? '当天输赢取负（会员输的钱）' : db.betField === 'validBet' ? '有效投注' : '打码量 (bet)'],
          ['领取方式', isWeekly ? `当周（周一 ~ 周日）${m}加起来够哪一档发哪一档，只发最高一档，周结束后发` : `当天${m}够哪一档发哪一档，只发最高一档，第二天发`],
          ['彩金流水倍数', `${db.turnover} 倍`],
          ['测算', `${per(db.stdResult)}，${db.stdResult?.users ?? 0} 人领取`],
        ],
        ['档', `累计${m} ≥`, '奖励', '比例', isWeekly ? '领取次数（上周）' : '领取次数（昨天）', isWeekly ? '派发（上周）' : '派发（昨天）'],
        [
          ...db.tiers.map((t, i): Cell[] => [
            `第 ${i + 1} 档`,
            t.bet,
            t.reward,
            P(t.bet > 0 ? t.reward / t.bet : null),
            db.stdResult?.breakdown?.[i]?.count ?? null,
            db.stdResult?.breakdown?.[i]?.payout ?? null,
          ]),
          [H('合计'), null, null, null, db.stdResult?.breakdown?.reduce((s, x) => s + x.count, 0) ?? null, db.stdResult ? r2(db.stdResult.payout) : null],
        ],
        [10, 18, 14, 10, 18, 16]
      ),
    })
  }

  // ===== 分享转盘（配置照抄后台，测算按每天领取次数手填） =====
  const sw = cfg.activities.shareWheel
  sheets.push({
    name: '分享转盘',
    xml: sheet(
      '分享转盘规则',
      [
        ['占活动彩金', P(sw.sharePct / 100)],
        ['（活动期间）邀请人数', sw.inviteCount],
        ['被邀请人满足条件', sw.inviteConds.map((c) => `${SHARE_WHEEL_COND_LABELS[c.kind]} ${c.value}`).join('；') || '无'],
        ['邀请达标抽奖次数', sw.inviteSpins],
        ['设置领取金额', sw.claimAmount],
        ['达到领取金额的抽奖次数', sw.spinsToClaim],
        ['领取条件', sw.claimCond === '无' ? '无' : `${sw.claimCond} ${sw.claimCondValue}`],
        ['测算', `每天领取 ${sw.claimsPerDay} 次 × ${sw.claimAmount} = ${r2(sw.claimsPerDay * sw.claimAmount)} / 天（本地算不出谁能领，手填）`],
      ],
      ['获得抽奖次数的规则', '条件', '抽奖次数'],
      sw.rules.map((r): Cell[] => [r.label, r.value || '无需条件', r.spins]),
      [44, 14, 12]
    ),
  })

  // ===== 返水 =====
  const rb = cfg.activities.rebate
  sheets.push({
    name: '返水',
    xml: sheet(
      '返水规则（%）',
      [
        ['占活动彩金', P(rb.sharePct / 100)],
        ['测算用的类别', `${REBATE_GAMES.find((g) => g.key === rb.useGame)?.label ?? ''}（会员全部有效投注都按这一类算）`],
        ['测算', `${per(rb.stdResult)}，${rb.stdResult?.users ?? 0} 人次`],
      ],
      ['有效投注 ≥', ...REBATE_GAMES.map((g) => g.label), '人次（昨天）', '返水（昨天）'],
      rb.tiers.map((t, i): Cell[] => [
        t.bet,
        ...REBATE_GAMES.map((g) => t.rates[g.key]),
        rb.stdResult?.breakdown?.[i]?.count ?? null,
        rb.stdResult?.breakdown?.[i]?.payout ?? null,
      ]),
      [18, 8, 8, 8, 8, 8, 8, 8, 14, 16]
    ),
  })

  // ===== 全民代理 =====
  const ag = cfg.activities.agent
  sheets.push({
    name: '全民代理',
    xml: sheet(
      '全民代理规则',
      [
        ['占活动彩金', P(ag.sharePct / 100)],
        ['下级投注类别占比', AGENT_GAMES.map((g) => `${g.label} ${ag.mix[g.key]}%`).join('，')],
        ['只算代理自己当天有投注的', ag.requireSelfBet ? '是' : '否'],
        ['系数', ag.factor],
        ['流水要求', `${ag.turnover} 倍有效投注`],
        ['测算', `${per(ag.stdResult)}，${ag.stdResult?.users ?? 0} 个代理`],
      ],
      ['下级投注 ≥', ...AGENT_GAMES.map((g) => `${g.label}（%）`), '代理·天（昨天）', '佣金（昨天）'],
      ag.tiers.map((t, i): Cell[] => [
        t.bet,
        ...AGENT_GAMES.map((g) => t.rates[g.key]),
        ag.stdResult?.breakdown?.[i]?.count ?? null,
        ag.stdResult?.breakdown?.[i]?.payout ?? null,
      ]),
      [18, 12, 12, 12, 12, 16, 14]
    ),
  })

  // ===== 抢红包 =====
  const rp = cfg.activities.redPacket
  sheets.push({
    name: '抢红包',
    xml: sheet(
      '抢红包规则',
      [
        ['占活动彩金', P(rp.sharePct / 100)],
        ['时间段', `每天 ${rp.slots} 个时间段，每段红包总额 ${rp.slotAmount}、总个数 ${rp.slotCount}`],
        ['算法', '当天充值够档的会员 × 这一档人均抢到个数（不超过限抢）× 平均金额，每天不超过 时间段数 × 每段总额 / 总个数'],
        ['测算', `${per(rp.stdResult)}，约 ${rp.stdResult?.users ?? 0} 个`],
      ],
      ['当天充值 ≥', '随机最小', '随机最大', '当天限抢', '每段限抢', '人均抢到个数', '测算个数（昨天）', '派发（昨天）'],
      rp.tiers.map((t, i): Cell[] => [
        t.recharge,
        t.min,
        t.max,
        t.dayLimit,
        t.slotLimit,
        t.perUser,
        rp.stdResult?.breakdown?.[i]?.count ?? null,
        rp.stdResult?.breakdown?.[i]?.payout ?? null,
      ]),
      [14, 12, 12, 10, 10, 14, 18, 16]
    ),
  })

  // ===== 天降宝箱 =====
  const sb = cfg.activities.skyBox
  sheets.push({
    name: '天降宝箱',
    xml: sheet(
      '天降宝箱规则',
      [
        ['占活动彩金', P(sb.sharePct / 100)],
        ['中奖率', P(sb.hitRate / 100)],
        ['算法', '当天充值够档的会员 × 中奖率 × 这一档平均彩金（后台按 R 区间概率随机，本地还原不了，中奖率用同期实际校准）'],
        ['测算', `${per(sb.stdResult)}，约 ${sb.stdResult?.users ?? 0} 次`],
      ],
      ['档', '充值下限', '充值上限', '彩金下限', '彩金上限', '测算次数（昨天）', '派发（昨天）'],
      sb.tiers.map((t, i): Cell[] => [
        `第 ${i + 1} 档`,
        t.min,
        t.max > 0 ? t.max : '不限',
        t.bonusMin,
        t.bonusMax,
        sb.stdResult?.breakdown?.[i]?.count ?? null,
        sb.stdResult?.breakdown?.[i]?.payout ?? null,
      ]),
      [10, 14, 14, 12, 12, 18, 16]
    ),
  })

  // ===== 新人存款 =====
  const nb = cfg.activities.newbie
  const nbRows: Cell[][] = []
  nb.stages.forEach((st, si) => {
    st.forEach((t, ti) => {
      nbRows.push([
        ti === 0 ? newbieStageLabel(si) : '',
        t.deposit,
        t.reward,
        P(t.deposit > 0 ? t.reward / t.deposit : null),
        ti === 0 ? (nb.stdResult?.breakdown?.[si]?.count ?? null) : null,
        ti === 0 ? (nb.stdResult?.breakdown?.[si]?.payout ?? null) : null,
      ])
    })
  })
  nbRows.push([H('合计'), null, null, null, nb.stdResult?.breakdown?.reduce((s, x) => s + x.count, 0) ?? null, nb.stdResult ? r2(nb.stdResult.payout) : null])
  sheets.push({
    name: '新人存款',
    xml: sheet(
      '新人存款规则',
      [
        ['占活动彩金', P(nb.sharePct / 100)],
        ['领取方式', '会员第 1 ~ 5 笔充值，这一笔够哪一档发哪一档，只发最高一档，充值时发'],
        ['流水', `${nb.turnoverMode === 'bonusPrincipal' ? '彩金 + 本金' : '彩金'} ${nb.turnover} 倍`],
        ['领取率', P(nb.claimRate / 100)],
        ['测算', `${per(nb.stdResult)}，${nb.stdResult?.users ?? 0} 人（已乘领取率）`],
      ],
      ['第几笔', '充值 ≥', '奖励', '比例', '领取笔数（昨天）', '派发（昨天）'],
      nbRows,
      [10, 16, 14, 10, 18, 16]
    ),
  })

  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  triggerMultiSheetXlsxDownload(sheets, `活动预测_${siteId}_${stamp}.xlsx`)
}
