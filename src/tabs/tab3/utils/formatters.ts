export const REWARD_TASK_COLUMNS: { taskType: number; label: string; headerTag?: string }[] = [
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

