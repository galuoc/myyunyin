export const TAB5_CONFIG = {
  id: 'tab5' as const,
  defaultTitle: '数据仓库',
  url: 'local://data-warehouse',
}

export type Tab5SyncSource = 'users' | 'recharges' | 'withdraws' | 'rewards' | 'patrons'

export const TAB5_SYNC_SOURCES: {
  source: Tab5SyncSource
  label: string
  endpoint: string
  pageSize: number
}[] = [
    { source: 'users', label: '会员列表', endpoint: '/user/list', pageSize: 100 },
    { source: 'recharges', label: '充值列表', endpoint: '/transferMoney/list', pageSize: 100 },
    { source: 'withdraws', label: '提现列表', endpoint: '/withdraw/list', pageSize: 100 },
    // 注意：/rewardRecord/list 后端单页最多只返回 100 条（即使传 limit=500 仍只返回 100 条），必须按 100 步进算 offset 否则会跳漏
    { source: 'rewards', label: '优惠明细', endpoint: '/rewardRecord/list', pageSize: 100 },
    {
      source: 'patrons',
      label: '养客记录',
      endpoint: '/v2/user/getUserPatronControlLogList',
      // 后端每行都要现算养客统计，单页 50/100 条经常超过 Cloudflare 60 秒网关超时 (504)，20 条基本 1~10 秒
      pageSize: 20,
    },
  ]

export const TAB5_PATRON_DEFAULT_AGENT_ID = 106001
/** 养客接口实际请求每页最多 20 行（后端每行现算统计，大页容易超过 60 秒网关超时 504） */
export const TAB5_PATRON_SERVER_PAGE_SIZE = 20

export const TAB5_RETENTION_DAYS = 0
export const TAB5_DEFAULT_SYNC_WINDOW_DAYS = 90
export const TAB5_SYNC_INTERVAL_MS = 3 * 60 * 1000
export const TAB5_BACKFILL_PAGES_PER_TICK = 20
export const TAB5_PAGE_DELAY_MS = 100
export const TAB5_SOURCE_CONCURRENCY = 2

