export type Tab1SiteId = '201' | '106'

export interface Tab1SiteProfile {
  id: Tab1SiteId
  label: string
  shortLabel: string
  url: string
  allowedOrigin: string
  agentId: number
  agentIdText: string
  dbFileName: string
}

export const TAB1_SITE_PROFILES: Record<Tab1SiteId, Tab1SiteProfile> = {
  '201': {
    id: '201',
    label: '201 站点 (商户 106001)',
    shortLabel: '201 · 106001',
    url: 'https://201-prod-sys-5ffg2bphnb3i0wm8.xm7hejrqef.com/sys/toIndex#',
    allowedOrigin: 'https://201-prod-sys-5ffg2bphnb3i0wm8.xm7hejrqef.com',
    agentId: 106001,
    agentIdText: '106001',
    dbFileName: 'tab5-analytics.db',
  },
  '106': {
    id: '106',
    label: '106 站点 (商户 106124)',
    shortLabel: '106 · 106124',
    url: 'https://106-prod-sys-7ucxxndd6ccc4ngw.fcqzkut4gu.com/sys/toIndex#',
    allowedOrigin: 'https://106-prod-sys-7ucxxndd6ccc4ngw.fcqzkut4gu.com',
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

/** 窗口 1 只允许打开这个包能看的站点后台 */
export const TAB1_ALL_ALLOWED_ORIGINS = ALLOWED_SITE_IDS.map((id) => TAB1_SITE_PROFILES[id].allowedOrigin)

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


