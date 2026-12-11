export interface RewardTaskColumn {
  taskType: number
  label: string
  headerTag?: string
}

export const REWARD_TASK_COLUMNS: RewardTaskColumn[] = [
  { taskType: 2, label: 'VIP领取', headerTag: '2' },
  { taskType: 6, label: '活动领取', headerTag: '6' },
  { taskType: 653, label: '天降宝箱', headerTag: '6-53' },
  { taskType: 652, label: '超级加倍', headerTag: '6-52' },
  { taskType: 7, label: '代理佣金', headerTag: '7' },
  { taskType: 8, label: '返水领取', headerTag: '8' },
  { taskType: 9, label: '任务中心-新人', headerTag: '9' },
  { taskType: 10, label: '任务中心-每日', headerTag: '10' },
  { taskType: 11, label: '任务中心-每周', headerTag: '11' },
  { taskType: 12, label: '利息宝', headerTag: '12' },
  { taskType: 13, label: '公告', headerTag: '13' },
  { taskType: 14, label: 'APP下载奖励', headerTag: '14' },
  { taskType: 15, label: '养客' },
]

/** 活动领取（taskType=6）里单独拆出来的子类型 taskSonType；列的键 = 600 + taskSonType（和 652 / 653 同规则） */
export const TAB5_ACTIVITY_SON_TYPES: { sonType: number; label: string }[] = [
  { sonType: 8, label: '打码' },
  { sonType: 11, label: '自定义活动' },
  { sonType: 12, label: '抢红包活动' },
  { sonType: 13, label: '签到活动' },
  { sonType: 15, label: '救援金活动' },
  { sonType: 16, label: '幸运注单活动' },
  { sonType: 17, label: '分享转盘活动' },
  { sonType: 55, label: '回归彩金' },
]
/** 任务中心-每日（taskType=10）里单独拆出来的子类型；列的键 = 1000 + taskSonType，列名用库里实际的任务名 */
export const TAB5_DAILY_TASK_SON_TYPES = [29, 31, 36]

/**
 * Tab5 本地报表的列：活动领取、任务中心-每日再按 taskSonType 拆开，剩下没拆的（如幸运转盘、首存）留在原来那列；
 * 养客前面多一列「笔笔充值笔笔送」（键 900，日运营报表的充值优惠 rechargeGift）
 * @param otherNames 「活动领取」列里实际有的活动名，列名显示成「活动领取（幸运转盘、首存）」
 * @param splitColNames 每日任务拆出来的列（键 1029 等）实际的任务名，如「每日累计充值」；没有就显示「每日任务」
 */
export function buildTab5RewardTaskColumns(
  otherNames: string[] = [],
  splitColNames: Record<number, string[]> = {}
): RewardTaskColumn[] {
  const out: RewardTaskColumn[] = []
  for (const col of REWARD_TASK_COLUMNS) {
    if (col.taskType === 6) {
      out.push({ ...col, label: otherNames.length ? `活动领取（${otherNames.join('、')}）` : '活动领取（其他）' })
      for (const t of TAB5_ACTIVITY_SON_TYPES) out.push({ taskType: 600 + t.sonType, label: t.label, headerTag: `6-${t.sonType}` })
    } else if (col.taskType === 10) {
      out.push({ ...col, label: `${col.label}（其他）` })
      for (const son of TAB5_DAILY_TASK_SON_TYPES) {
        const names = splitColNames[1000 + son] || []
        out.push({ taskType: 1000 + son, label: names.length ? names.join('、') : '每日任务', headerTag: `10-${son}` })
      }
    } else {
      // 笔笔充值笔笔送（日运营报表的充值优惠）放在养客前面
      if (col.taskType === 15) out.push({ taskType: 900, label: '笔笔充值笔笔送', headerTag: '充值优惠' })
      out.push(col)
    }
  }
  return out
}

export function getUtc7DateByOffset(offsetDays: number): string {
  const utc7Ms = Date.now() + 7 * 3600 * 1000 + offsetDays * 86400 * 1000
  const d = new Date(utc7Ms)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

export function formatRatioValue(ratio: number): string {
  if (!Number.isFinite(ratio)) return '0.00%'
  return `${(ratio * 100).toFixed(2)}%`
}

export function formatNumberWithCommas(val: number): string {
  if (!Number.isFinite(val)) return '0'
  return val.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(val) ? 0 : 2,
    maximumFractionDigits: 2,
  })
}

export function parseRawNum(val: string | number | null | undefined): number {
  if (val === null || val === undefined || val === '') return 0
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0
  const cleaned = String(val).replace(/[,%\s]/g, '')
  const num = Number(cleaned)
  return Number.isFinite(num) ? num : 0
}

export function parseKillRateDecimal(val: string | number | null | undefined): number {
  const pct = parseRawNum(val)
  return Number((pct / 100).toFixed(6))
}

