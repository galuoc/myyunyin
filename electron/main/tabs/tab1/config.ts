export type Tab1SiteId = '201' | '106'

export interface Tab1SiteProfile {
  id: Tab1SiteId
  label: string
  shortLabel: string
  url: string
  allowedOrigin: string
  /** 后台接口的地址前缀（接口路径如 /withdraw/list 拼在它后面）；新系统接口都在 /sys-admin/site 下 */
  apiBase: string
  /** 每个接口都要带的请求头（新系统要 x-site-id；201、106 同一个域名，只靠它区分站点） */
  apiHeaders: Record<string, string>
  /** 独立浏览器分区：201、106 同域名不同账号，各自隔离 Cookie / localStorage / 登录态 */
  partition: string
  agentId: number
  agentIdText: string
  dbFileName: string
}

export const TAB1_SITE_PROFILES: Record<Tab1SiteId, Tab1SiteProfile> = {
  '201': {
    id: '201',
    label: '201 站点 (商户 106001)',
    shortLabel: '201 · 106001',
    // 2026-12 也换到新系统：和 106 同一个域名、同样的接口前缀，靠请求头 x-site-id: 201 区分站点
    url: 'https://bswxqf6c.5apu2kwc.com/',
    allowedOrigin: 'https://bswxqf6c.5apu2kwc.com',
    apiBase: 'https://bswxqf6c.5apu2kwc.com/sys-admin/site',
    apiHeaders: { 'x-site-id': '201' },
    partition: 'persist:browser-site-201',
    agentId: 106001,
    agentIdText: '106001',
    dbFileName: 'tab5-analytics.db',
  },
  '106': {
    id: '106',
    label: '106 站点 (商户 106124)',
    shortLabel: '106 · 106124',
    // 2026-12 换了新系统：新域名，接口加前缀 /sys-admin/site，登录态是 Cookie IAM-ACCESS，请求头要带 x-site-id: 202
    url: 'https://bswxqf6c.5apu2kwc.com/',
    allowedOrigin: 'https://bswxqf6c.5apu2kwc.com',
    apiBase: 'https://bswxqf6c.5apu2kwc.com/sys-admin/site',
    apiHeaders: { 'x-site-id': '202' },
    partition: 'persist:browser-site-106',
    agentId: 106124,
    agentIdText: '106124',
    dbFileName: 'tab5-analytics-106.db',
  },
}

declare const __ALLOWED_SITES__: string[] | undefined
declare const __BUILD_VARIANT__: string | undefined

/** 打包类型（build-variants.json）：all / 201 / 106 */
export const BUILD_VARIANT: string = typeof __BUILD_VARIANT__ === 'string' ? __BUILD_VARIANT__ : 'all'

/** 这个包能看的站点（打包时写死，至少一个） */
export const ALLOWED_SITE_IDS: Tab1SiteId[] = (() => {
  const raw = typeof __ALLOWED_SITES__ !== 'undefined' && Array.isArray(__ALLOWED_SITES__) ? __ALLOWED_SITES__ : []
  const list = (['201', '106'] as Tab1SiteId[]).filter((id) => raw.includes(id))
  return list.length > 0 ? list : ['201', '106']
})()

export const isSiteAllowed = (id: any): id is Tab1SiteId => ALLOWED_SITE_IDS.includes(id)

/** 窗口 1 只允许打开这个包能看的站点后台（201、106 现在同一个域名，去重） */
export const TAB1_ALL_ALLOWED_ORIGINS = [...new Set(ALLOWED_SITE_IDS.map((id) => TAB1_SITE_PROFILES[id].allowedOrigin))]

/** 不认识或这个包不能看的站点，一律落到第一个能看的站点 */
export function normalizeTab1SiteId(raw: any): Tab1SiteId {
  return isSiteAllowed(raw) ? raw : ALLOWED_SITE_IDS[0]
}

export function getTab1SiteProfile(siteId?: Tab1SiteId | string): Tab1SiteProfile {
  return TAB1_SITE_PROFILES[normalizeTab1SiteId(siteId)]
}

export const TAB1_CONFIG = {
  id: 'tab1' as const,
  defaultTitle: '后台管理',
  url: TAB1_SITE_PROFILES[ALLOWED_SITE_IDS[0]].url,
  allowedOrigin: TAB1_SITE_PROFILES[ALLOWED_SITE_IDS[0]].allowedOrigin,
}


