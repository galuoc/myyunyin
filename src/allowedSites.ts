/**
 * 这个包能看的站点（打包时由 build-variants.json 写死，见 vite.config.ts）
 * 只能看一个站点的包：站点切换按钮都不显示
 */
export type SiteId = '201' | '106'

export const BUILD_VARIANT: string = typeof __BUILD_VARIANT__ === 'string' ? __BUILD_VARIANT__ : 'all'

export const ALLOWED_SITES: SiteId[] = (() => {
  const raw = typeof __ALLOWED_SITES__ !== 'undefined' && Array.isArray(__ALLOWED_SITES__) ? __ALLOWED_SITES__ : []
  const list = (['201', '106'] as SiteId[]).filter((id) => raw.includes(id))
  return list.length > 0 ? list : ['201', '106']
})()

export const MULTI_SITE = ALLOWED_SITES.length > 1

export const isSiteAllowed = (id: any): id is SiteId => ALLOWED_SITES.includes(id)
