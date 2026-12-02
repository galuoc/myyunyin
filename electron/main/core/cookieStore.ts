import { app, session, type Cookie, type CookiesSetDetails, type Session } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

export const PARTITION_NAME = 'persist:browser'

let cookieSaveTimer: NodeJS.Timeout | null = null
let isRestoringCookies = false

function getCookiesCachePath(): string {
  return path.join(app.getPath('userData'), 'cookies-cache.json')
}

function getCookieUniqueKey(c: Partial<Cookie>): string {
  return `${c.domain || ''}|${c.hostOnly ? '1' : '0'}|${c.path || '/'}|${c.name || ''}`
}

function readCachedCookiesMap(): Map<string, Cookie> {
  const map = new Map<string, Cookie>()
  try {
    const filePath = getCookiesCachePath()
    if (fs.existsSync(filePath)) {
      const list = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.name && item.domain) {
            map.set(getCookieUniqueKey(item), item)
          }
        }
      }
    }
  } catch (err) {
    console.error('[CookieStore] Failed to read cookies cache:', err)
  }
  return map
}

function writeCachedCookiesMap(map: Map<string, Cookie>): void {
  try {
    const filePath = getCookiesCachePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(Array.from(map.values()), null, 2), 'utf-8')
  } catch (err) {
    console.error('[CookieStore] Failed to write cookies cache:', err)
  }
}

function buildCookieSetDetails(cookie: Cookie): CookiesSetDetails {
  const cleanDomain = (cookie.domain || '').replace(/^\./, '')
  const scheme = cookie.secure ? 'https://' : 'http://'
  const cookiePath = cookie.path || '/'
  const url = `${scheme}${cleanDomain}${cookiePath}`

  const nowSec = Math.floor(Date.now() / 1000)
  const thirtyDaysLater = nowSec + 30 * 24 * 3600
  const expirationDate =
    cookie.expirationDate && cookie.expirationDate > nowSec
      ? cookie.expirationDate
      : thirtyDaysLater

  const details: CookiesSetDetails = {
    url,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    expirationDate,
  }

  if (!cookie.hostOnly && cookie.domain) {
    details.domain = cookie.domain
  }

  if (
    cookie.sameSite &&
    ['unspecified', 'no_restriction', 'lax', 'strict'].includes(cookie.sameSite)
  ) {
    details.sameSite = cookie.sameSite
  }

  return details
}

export async function restoreCookiesToSession(ses: Session): Promise<void> {
  isRestoringCookies = true
  try {
    const cachedMap = readCachedCookiesMap()
    if (cachedMap.size === 0) return

    const nowSec = Math.floor(Date.now() / 1000)
    for (const cookie of cachedMap.values()) {
      if (!cookie.session && cookie.expirationDate && cookie.expirationDate <= nowSec) {
        continue
      }
      try {
        await ses.cookies.set(buildCookieSetDetails(cookie))
      } catch {
        // 个别特殊 Cookie 设置失败不阻塞整体恢复
      }
    }
    await ses.cookies.flushStore()
  } catch (err) {
    console.error('[CookieStore] Failed to restore cookies:', err)
  } finally {
    isRestoringCookies = false
  }
}

export async function snapshotSessionCookies(ses?: Session): Promise<void> {
  try {
    const targetSession = ses || session.fromPartition(PARTITION_NAME)
    const liveCookies = await targetSession.cookies.get({})
    const cachedMap = readCachedCookiesMap()
    const nowSec = Math.floor(Date.now() / 1000)
    const thirtyDaysLater = nowSec + 30 * 24 * 3600

    for (const c of liveCookies) {
      const savedItem: Cookie = {
        ...c,
        expirationDate:
          c.expirationDate && c.expirationDate > nowSec ? c.expirationDate : thirtyDaysLater,
        session: false,
      }
      cachedMap.set(getCookieUniqueKey(c), savedItem)
    }

    writeCachedCookiesMap(cachedMap)
    await targetSession.cookies.flushStore()
  } catch (err) {
    console.error('[CookieStore] Failed to snapshot cookies:', err)
  }
}

export function scheduleCookieSnapshot(ses?: Session): void {
  if (isRestoringCookies) return
  if (cookieSaveTimer) clearTimeout(cookieSaveTimer)
  cookieSaveTimer = setTimeout(() => {
    snapshotSessionCookies(ses)
  }, 300)
}

export async function setupPersistentAuthSession(): Promise<Session> {
  const ses = session.fromPartition(PARTITION_NAME)
  await restoreCookiesToSession(ses)

  ses.cookies.on('changed', (_, cookie, cause, removed) => {
    if (isRestoringCookies) return
    if (removed) {
      if (cause === 'explicit') {
        const cachedMap = readCachedCookiesMap()
        cachedMap.delete(getCookieUniqueKey(cookie))
        writeCachedCookiesMap(cachedMap)
      }
      return
    }
    scheduleCookieSnapshot(ses)
  })

  return ses
}

