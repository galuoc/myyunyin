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

export const TAB1_ALL_ALLOWED_ORIGINS = Object.values(TAB1_SITE_PROFILES).map((p) => p.allowedOrigin)

export function normalizeTab1SiteId(raw: any): Tab1SiteId {
  return raw === '106' ? '106' : '201'
}

export function getTab1SiteProfile(siteId?: Tab1SiteId | string): Tab1SiteProfile {
  return TAB1_SITE_PROFILES[normalizeTab1SiteId(siteId)]
}

export const TAB1_CONFIG = {
  id: 'tab1' as const,
  defaultTitle: '后台管理',
  url: TAB1_SITE_PROFILES['201'].url,
  allowedOrigin: TAB1_SITE_PROFILES['201'].allowedOrigin,
}


