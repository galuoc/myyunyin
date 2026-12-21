import { app, session, type Cookie, type CookiesSetDetails, type Session } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

export const PARTITION_NAME = 'persist:browser'

const cookieSaveTimers = new Map<string, NodeJS.Timeout>()
const restoringPartitions = new Set<string>()
const initializedPartitions = new Set<string>()
const sessionToPartition = new WeakMap<Session, string>()

function getCookiesCachePath(partition: string = PARTITION_NAME): string {
  if (!partition || partition === PARTITION_NAME) {
    return path.join(app.getPath('userData'), 'cookies-cache.json')
  }
  const suffix = partition
    .replace(/^persist:browser-?/, '')
    .replace(/^persist:/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(app.getPath('userData'), `cookies-cache-${suffix}.json`)
}

function resolvePartitionAndSession(sesOrPartition?: Session | string): {
  partition: string
  ses: Session
} {
  if (typeof sesOrPartition === 'string' && sesOrPartition) {
    const ses = session.fromPartition(sesOrPartition)
    sessionToPartition.set(ses, sesOrPartition)
    return { partition: sesOrPartition, ses }
  }
  if (sesOrPartition && typeof sesOrPartition === 'object') {
    const partition = sessionToPartition.get(sesOrPartition) || PARTITION_NAME
    return { partition, ses: sesOrPartition }
  }
  const ses = session.fromPartition(PARTITION_NAME)
  sessionToPartition.set(ses, PARTITION_NAME)
  return { partition: PARTITION_NAME, ses }
}

function getCookieUniqueKey(c: Partial<Cookie>): string {
  return `${c.domain || ''}|${c.hostOnly ? '1' : '0'}|${c.path || '/'}|${c.name || ''}`
}

function readCachedCookiesMap(partition: string = PARTITION_NAME): Map<string, Cookie> {
  const map = new Map<string, Cookie>()
  try {
    const filePath = getCookiesCachePath(partition)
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
    console.error(`[CookieStore:${partition}] Failed to read cookies cache:`, err)
  }
  return map
}

function writeCachedCookiesMap(map: Map<string, Cookie>, partition: string = PARTITION_NAME): void {
  try {
    const filePath = getCookiesCachePath(partition)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(Array.from(map.values()), null, 2), 'utf-8')
  } catch (err) {
    console.error(`[CookieStore:${partition}] Failed to write cookies cache:`, err)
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

export async function restoreCookiesToSession(
  ses: Session,
  partition: string = PARTITION_NAME
): Promise<void> {
  sessionToPartition.set(ses, partition)
  restoringPartitions.add(partition)
  try {
    const cachedMap = readCachedCookiesMap(partition)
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
    console.error(`[CookieStore:${partition}] Failed to restore cookies:`, err)
  } finally {
    restoringPartitions.delete(partition)
  }
}

export async function snapshotSessionCookies(sesOrPartition?: Session | string): Promise<void> {
  const { partition, ses } = resolvePartitionAndSession(sesOrPartition)
  try {
    const liveCookies = await ses.cookies.get({})
    const cachedMap = readCachedCookiesMap(partition)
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

    writeCachedCookiesMap(cachedMap, partition)
    await ses.cookies.flushStore()
  } catch (err) {
    console.error(`[CookieStore:${partition}] Failed to snapshot cookies:`, err)
  }
}

export function scheduleCookieSnapshot(sesOrPartition?: Session | string): void {
  const { partition, ses } = resolvePartitionAndSession(sesOrPartition)
  if (restoringPartitions.has(partition)) return
  const prevTimer = cookieSaveTimers.get(partition)
  if (prevTimer) clearTimeout(prevTimer)
  cookieSaveTimers.set(
    partition,
    setTimeout(() => {
      cookieSaveTimers.delete(partition)
      void snapshotSessionCookies(ses)
    }, 300)
  )
}

export async function setupPersistentAuthSession(
  partition: string = PARTITION_NAME
): Promise<Session> {
  const ses = session.fromPartition(partition)
  sessionToPartition.set(ses, partition)
  if (initializedPartitions.has(partition)) {
    return ses
  }
  initializedPartitions.add(partition)

  await restoreCookiesToSession(ses, partition)

  ses.cookies.on('changed', (_, cookie, cause, removed) => {
    if (restoringPartitions.has(partition)) return
    if (removed) {
      if (cause === 'explicit') {
        const cachedMap = readCachedCookiesMap(partition)
        cachedMap.delete(getCookieUniqueKey(cookie))
        writeCachedCookiesMap(cachedMap, partition)
      }
      return
    }
    scheduleCookieSnapshot(ses)
  })

  return ses
}

export async function setupAllPersistentAuthSessions(partitions: string[]): Promise<void> {
  const unique = [...new Set([PARTITION_NAME, ...partitions.filter(Boolean)])]
  for (const p of unique) {
    await setupPersistentAuthSession(p)
  }
}

export async function snapshotAllPersistentSessions(): Promise<void> {
  const partitions =
    initializedPartitions.size > 0 ? Array.from(initializedPartitions) : [PARTITION_NAME]
  for (const p of partitions) {
    try {
      const ses = session.fromPartition(p)
      sessionToPartition.set(ses, p)
      await snapshotSessionCookies(ses)
      ses.flushStorageData()
    } catch {}
  }
}
