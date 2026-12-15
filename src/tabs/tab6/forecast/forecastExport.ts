import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../../tab3/utils/excelExport'
import { ACTIVITY_DEFS, PATRON_TIER_LABELS, PERIOD_DAYS, activityDailyBudget, dailyBonusBudget, type ForecastConfig } from './forecastStore'

/**
 * 活动预测导出成一个 Excel：第一页「预测汇总」（总预算 + 各活动预算和最近一次测算），
 * 后面每个活动一页它的配置（规则表和参数）
 */

type Cell = string | number | null | ExcelCellItem
const H = (v: string): ExcelCellItem => ({ value: v, isHeader: true })
const P = (v: number | null): ExcelCellItem => ({ value: v === null || !Number.isFinite(v) ? null : v, isPercent: true })
const r2 = (v: number) => Number(v.toFixed(2))
const PERIOD_LABEL = { day: '天', week: '周', month: '月' } as const

/** 一页：标题行 + 若干参数行 + 空行 + 表头 + 数据 */
function sheet(title: string, params: [string, Cell][], head: string[], rows: Cell[][], widths: number[]) {
  const all: Cell[][] = [[H(title)]]
  for (const [k, v] of params) all.push([k, v])
  if (params.length) all.push([])
  all.push(head.map(H))
  all.push(...rows)
  const last = String.fromCharCode(64 + Math.min(26, widths.length))
  return buildWorksheetXml(all, widths, 1, [`A1:${last}1`], 22, 1)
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
    const daily = activityDailyBudget(cfg, d.id)
    const res = a.lastResult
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
      res ? `${res.startDate} ~ ${res.endDate}` : '还没测算',
      res ? r2(res.payout) : null,
      res ? res.users : null,
      resDaily === null ? null : r2(resDaily),
      P(resDaily !== null && daily > 0 ? resDaily / daily : null),
      P(res && res.recharge > 0 ? res.payout / res.recharge : null),
      res ? fmtTime(res.computedAt) : '',
    ]
  })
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
      ],
      ['活动', '占活动彩金', '每天预算', '每期预算', '周期', '最近测算周期', '测算派发', '人数', '折合每天', '占预算', '占同期充值', '测算时间'],
      summaryRows,
      [16, 12, 16, 16, 8, 26, 16, 10, 16, 10, 12, 20]
    ),
  })

  // ===== VIP升级 =====
  const vu = cfg.activities.vipUpgrade
  sheets.push({
    name: 'VIP升级',
    xml: sheet(
      'VIP升级规则',
      [
        ['占活动彩金', P(vu.sharePct / 100)],
        ['打码口径', vu.betField === 'validBet' ? '有效投注' : '打码量 (bet)'],
        ['晋级打码', vu.needMode === 'cumulative' ? '累计打码' : '每级再打码'],
        ['起始进度（没有历史总打码时用）', P(vu.startProgress / 100)],
      ],
      ['VIP', vu.needMode === 'cumulative' ? '晋级需累计打码' : '晋级需再打码', '晋级奖金', '奖金 / 打码'],
      vu.levels.map((l, i) => [`VIP${i}`, l.need, l.bonus, P(l.need > 0 && l.bonus > 0 ? l.bonus / l.need : null)]),
      [10, 22, 18, 12]
    ),
  })

  // ===== VIP周 / 月俸禄 =====
  for (const id of ['vipWeekly', 'vipMonthly'] as const) {
    const a = cfg.activities[id]
    const label = id === 'vipWeekly' ? 'VIP周俸禄' : 'VIP月俸禄'
    sheets.push({
      name: label,
      xml: sheet(
        `${label}规则`,
        [
          ['占活动彩金', P(a.sharePct / 100)],
          ['打码口径', a.betField === 'validBet' ? '有效投注' : '打码量 (bet)'],
        ],
        ['VIP', `当${id === 'vipWeekly' ? '周' : '月'}打码 ≥`, '比例', '固定值', '封顶（0 = 不封顶）', '封顶 / 打码'],
        a.rules.map((r, i) => [`VIP${i}`, r.threshold, r.pct, r.fixed, r.cap, P(r.threshold > 0 && r.cap > 0 ? r.cap / r.threshold : null)]),
        [10, 20, 12, 12, 20, 12]
      ),
    })
  }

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
      ],
      ['天', '奖励类型', '奖励金额', '充值要求', '打码要求', '额外奖励'],
      ck.days.map((d, i) => [`第 ${i + 1} 天`, d.rewardType === 'percent' ? '当天充值 %' : '固定金额', d.amount, d.recharge, d.bet, d.extra]),
      [10, 14, 14, 14, 14, 12]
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
      ],
      ['新人存款次数', '送', '赠送比例（存款的 %）', '最高赠送金额'],
      pt.tiers.map((t, i) => [PATRON_TIER_LABELS[i], t.enabled ? '是' : '否', P((Number(t.pct) || 0) / 100), t.max]),
      [24, 8, 22, 18]
    ),
  })

  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  triggerMultiSheetXlsxDownload(sheets, `活动预测_${siteId}_${stamp}.xlsx`)
}
