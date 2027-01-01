import type { RecallDistributionRecord } from '../../vite-env'

/**
 * 召回配送记录读写：都走 Tab6 的数据来源（连远程就是对方电脑的库，否则本机），几台电脑共用一份
 * - 写入失败的先存本机待补传队列，下次写入 / 打开页面时自动补
 * - 本机库里的旧记录（以前只记在本机）可补传到数据来源库，重复的会忽略
 */

const pendingKey = (siteId: string) => `tab6RecallPendingRecords_${siteId}`
const uploadedKey = (siteId: string) => `tab6RecallLocalUploadedMaxId_${siteId}`

function readPending(siteId: string): RecallDistributionRecord[] {
  try {
    const list = JSON.parse(localStorage.getItem(pendingKey(siteId)) || '[]')
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}
function writePending(siteId: string, list: RecallDistributionRecord[]) {
  try {
    localStorage.setItem(pendingKey(siteId), JSON.stringify(list))
  } catch {}
}

export function pendingRecordCount(siteId: string): number {
  return readPending(siteId).length
}

/**
 * 每次请求最多写这么多条：共享服务一次请求最多收 256KB，超了会直接断开连接（ECONNRESET），
 * 一条记录约 200 字节，300 条约 60KB，留足余量
 */
const INSERT_CHUNK = 300

async function insertRemote(records: RecallDistributionRecord[]): Promise<void> {
  for (let i = 0; i < records.length; i += INSERT_CHUNK) {
    const chunk = records.slice(i, i + INSERT_CHUNK)
    const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'recall', filters: { recallRecordsInsert: chunk } })
    if (!res?.ok || !res.data?.ok) {
      throw new Error(res?.error || (res?.data ? '写入失败' : '数据来源的程序版本较旧，不支持配送记录，请先更新'))
    }
  }
}

/** 写配送记录：连同之前没写成的一起写；失败的留在待补传队列。返回 null = 成功，否则是错误信息 */
export async function saveRecallRecords(siteId: string, records: RecallDistributionRecord[]): Promise<string | null> {
  const all = [...readPending(siteId), ...records]
  if (all.length === 0) return null
  try {
    await insertRemote(all)
    writePending(siteId, [])
    return null
  } catch (err: any) {
    writePending(siteId, all.slice(-20000))
    return err?.message || String(err)
  }
}

/** 补写之前没写成的记录 */
export async function flushPendingRecords(siteId: string): Promise<string | null> {
  return saveRecallRecords(siteId, [])
}

/** 本机库里还没补传的旧配送记录 */
export async function localRecordsToUpload(siteId: string) {
  const afterId = Number(localStorage.getItem(uploadedKey(siteId)) || 0)
  const res = await window.browserAPI.tab6.recallLocalRecords(afterId)
  return res?.ok ? { maxId: res.maxId, records: res.records } : { maxId: afterId, records: [] as RecallDistributionRecord[] }
}

/** 把本机库的旧配送记录补传到数据来源库（分批，重复的忽略） */
export async function uploadLocalRecords(siteId: string): Promise<{ uploaded: number }> {
  const { maxId, records } = await localRecordsToUpload(siteId)
  await insertRemote(records)
  try {
    localStorage.setItem(uploadedKey(siteId), String(maxId))
  } catch {}
  return { uploaded: records.length }
}

/** 统计：时间范围内每个账号送过几次（tag 为 null 不限标识） */
export async function fetchRecordStats(input: { startTs: number; endTs: number; tag: string | null }) {
  const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'recall', filters: { recallRecordsStats: input } })
  if (!res?.ok) throw new Error(res?.error || '读取配送记录失败')
  if (!res.data || !Array.isArray(res.data.stats)) throw new Error('数据来源的程序版本较旧，不支持配送记录，请先更新')
  return res.data as { stats: { account: string; count: number; lastTime: string; tags: string[] }[]; tags: string[] }
}

export type RecallSource = 'recall' | 'recharge' | 'import'
export const RECALL_SOURCE_LABELS: Record<RecallSource, string> = { recall: '召回', recharge: '按充值日期', import: '导入配送' }

export interface RecallClaimRow {
  id: number
  /** 旧版本数据端没有，按召回 */
  source?: RecallSource
  tag: string
  account: string
  userId: string
  amount: number
  ruleId: string
  ruleName: string
  activityId: string
  distributeTime: string
  claimStatus: 'claimed' | 'unclaimed' | 'notFound'
  claimTime: string
  claimedAmount: number
  superDoubleCount: number
  superDoubleAmount: number
  rechargeCount: number
  rechargeAmount: number
  /** 效果分析（旧版本数据端没有）：配送前 / 后 windowDays 天的充值，配送后第一笔充值用了几小时 */
  preRechargeCount?: number
  preRechargeAmount?: number
  postRechargeCount?: number
  postRechargeAmount?: number
  firstRechargeHours?: number | null
  /** 报表趋势用（旧版本数据端没有）：配送后每笔充值 / 超级加倍奖励 [时间戳, 金额]，配送后提现 */
  postRecharges?: [number, number][]
  superDoubleEvents?: [number, number][]
  postWithdrawCount?: number
  postWithdrawAmount?: number
}

/** 列表分页：筛选 / 排序在数据来源那边做，只传一页回来 */
export interface RecallClaimsPageParams {
  offset: number
  /** 0 = 全部（导出） */
  limit: number
  source: RecallSource | 'all'
  status: '' | RecallClaimRow['claimStatus']
  superDouble: '' | 'yes' | 'no'
  recharge: '' | 'yes' | 'no'
  keyword: string
  sortKey: 'claimTime' | 'superDouble' | 'recharge' | null
  sortDesc: boolean
  /** 不用对方的缓存，重新算 */
  refresh?: boolean
}

export interface RecallClaimsSummary {
  count: number
  users: number
  amount: number
  claimed: number
  claimRate: number
  claimedAmount: number
  notFound: number
  unclaimed: number
  superDoubleUsers: number
  superDoubleAmount: number
  superDoubleCount: number
  rechargeCount: number
  rechargeUsers: number
  rechargeAmount: number
}

/**
 * 召回领取：配送记录对上数据来源库的优惠明细 / 充值。
 * 带 page 时数据来源只返回一页 + 汇总（paged = true）；数据来源是旧版本时不认 page，照旧返回全部（没有 paged），页面自己筛
 */
export async function fetchClaims(input: { startTs: number; endTs: number; tag: string | null; windowDays?: number; page?: RecallClaimsPageParams }) {
  const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'recall', filters: { recallClaims: input } })
  if (!res?.ok) throw new Error(res?.error || '查询失败')
  if (!res.data || !Array.isArray(res.data.rows)) throw new Error(res.data?.error || '数据来源的程序版本较旧，不支持召回领取，请先更新')
  return res.data as {
    rows: RecallClaimRow[]
    rewardsLatest: string
    tags: string[]
    /** 库里全部配送记录的条数和时间范围（旧版本没有） */
    overview?: { total: number; first: string; last: string }
    /** 分页时才有 */
    paged?: true
    total?: number
    offset?: number
    summary?: RecallClaimsSummary
    sourceCounts?: Record<RecallSource | 'all', number>
  }
}
