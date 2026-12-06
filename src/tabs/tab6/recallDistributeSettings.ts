import { ref, watch, type Ref } from 'vue'

/**
 * 召回赠送「立即配送」的参数（按站点存在本机 localStorage）；名单的「已送」标记和配送弹窗共用同一份
 */
export interface RecallDistributeSettings {
  activityId: string
  playCodeMul: string
  playCodeLimit: string
  frontRemark: string
  backendRemark: string
  includeNoRule: boolean
  /** 配送标识：记进配送记录，可按标识限制重复配送 */
  tag: string
  /** 判断「送过」的时间范围（YYYY-MM-DD，含首尾） */
  rangeStart: string
  rangeEnd: string
  /** 只算这个标识的配送记录 */
  onlyThisTag: boolean
  /** 送过的怎么处理：照送 / 送过就不送 / 送满 N 次不再送 */
  repeatMode: 'send' | 'skipSent' | 'maxTimes'
  maxTimes: string
  /** 按充值日期菜单手动填的活动 ID：填了就用它配送，并且不开超级加倍（空 = 用上面的活动 ID） */
  rechargeActivityId: string
}

const pad = (n: number) => String(n).padStart(2, '0')
export const dateText = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** 判断「送过」的默认时间范围：近 7 日（含今天） */
export function last7DaysRange(): { rangeStart: string; rangeEnd: string } {
  const today = new Date()
  return { rangeStart: dateText(new Date(today.getTime() - 6 * 86_400_000)), rangeEnd: dateText(today) }
}

function defaults(): RecallDistributeSettings {
  return {
    activityId: '246',
    playCodeMul: '3',
    playCodeLimit: '0',
    frontRemark: '',
    backendRemark: '',
    includeNoRule: false,
    tag: '',
    ...last7DaysRange(),
    onlyThisTag: true,
    repeatMode: 'skipSent',
    maxTimes: '1',
    rechargeActivityId: '',
  }
}

const cache = new Map<string, Ref<RecallDistributeSettings>>()

export function useRecallDistributeSettings(siteId: string): Ref<RecallDistributeSettings> {
  const hit = cache.get(siteId)
  if (hit) return hit
  const key = `tab6RecallDistributeSettings_${siteId}`
  let saved: any = {}
  try {
    saved = JSON.parse(localStorage.getItem(key) || '{}') || {}
  } catch {}
  const s = ref<RecallDistributeSettings>({ ...defaults(), ...saved })
  watch(
    s,
    (v) => {
      try {
        localStorage.setItem(key, JSON.stringify(v))
      } catch {}
    },
    { deep: true }
  )
  cache.set(siteId, s)
  return s
}

/** 时间范围转成毫秒（本机时区，结束日含当天） */
export function rangeToTs(s: RecallDistributeSettings): { startTs: number; endTs: number } {
  const start = new Date(`${s.rangeStart || '1970-01-01'}T00:00:00`).getTime()
  const end = new Date(`${s.rangeEnd || '2999-12-31'}T23:59:59.999`).getTime()
  return { startTs: Number.isFinite(start) ? start : 0, endTs: Number.isFinite(end) ? end : Date.now() }
}
