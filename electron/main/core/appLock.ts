import crypto from 'node:crypto'
import { app, webContents, type WebContents } from 'electron'
import { readConfig, writeConfig } from './configStore'

/**
 * 软件锁：设置密码后，超过设定时间没有操作软件就锁住，输入密码才能解锁。
 * - 默认不锁（未设密码或超时为 0 都不会自动锁）
 * - 活动检测：所有 WebContents（主界面 + 内嵌网页）的键盘 / 鼠标输入都算操作
 * - 锁住时内嵌网页全部隐藏，主界面显示锁屏层；后台任务（同步、机器人等）照常运行
 * - 锁着退出软件，下次启动仍是锁住状态
 * - 密码用 scrypt 加盐哈希保存，不存明文；连续输错 5 次需等待 30 秒
 */

export interface AppLockState {
  hasPassword: boolean
  /** 无操作多少分钟后锁定，0 = 不自动锁 */
  timeoutMinutes: number
  isLocked: boolean
  /** 输错太多次时，还需等待的毫秒数 */
  retryAfterMs: number
  /** 不在顶部显示的标签（tab id），改动需要密码 */
  hiddenTabs: string[]
}

const CHECK_INTERVAL_MS = 5_000
const MAX_FAILS = 5
const LOCKOUT_MS = 30_000
const MIN_PASSWORD_LENGTH = 4

function hashPassword(password: string, salt = crypto.randomBytes(16).toString('hex')): string {
  const hash = crypto.scryptSync(password, salt, 32).toString('hex')
  return `${salt}:${hash}`
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = String(stored || '').split(':')
  if (!salt || !hash) return false
  const expected = Buffer.from(hash, 'hex')
  const actual = crypto.scryptSync(password, salt, 32)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

export class AppLock {
  private locked = false
  private lastActivityAt = Date.now()
  private failCount = 0
  private lockoutUntil = 0
  private timer: NodeJS.Timeout | null = null
  private tracked = new WeakSet<WebContents>()
  private listeners = new Set<(state: AppLockState) => void>()
  private readonly onWebContentsCreated = (_: unknown, wc: WebContents) => this.track(wc)

  constructor() {
    const cfg = readConfig()
    // 锁着退出的，下次启动仍然锁住
    this.locked = !!cfg.appLockLocked && !!cfg.appLockPasswordHash
    for (const wc of webContents.getAllWebContents()) this.track(wc)
    app.on('web-contents-created', this.onWebContentsCreated)
    this.timer = setInterval(() => this.checkIdle(), CHECK_INTERVAL_MS)
  }

  public onChange(fn: (state: AppLockState) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit() {
    const s = this.getState()
    for (const fn of this.listeners) {
      try {
        fn(s)
      } catch {
        // 单个监听出错不影响其他
      }
    }
  }

  /** 监听键盘 / 鼠标输入，记为一次操作 */
  private track(wc: WebContents) {
    if (this.tracked.has(wc)) return
    this.tracked.add(wc)
    wc.on('input-event', () => {
      if (!this.locked) this.lastActivityAt = Date.now()
    })
  }

  private getHash(): string {
    return readConfig().appLockPasswordHash || ''
  }

  private getTimeoutMinutes(): number {
    const n = Math.floor(Number(readConfig().appLockTimeoutMinutes) || 0)
    return Math.max(0, Math.min(24 * 60, n))
  }

  public getState(): AppLockState {
    return {
      hasPassword: !!this.getHash(),
      timeoutMinutes: this.getTimeoutMinutes(),
      isLocked: this.locked,
      retryAfterMs: Math.max(0, this.lockoutUntil - Date.now()),
      hiddenTabs: this.getHiddenTabs(),
    }
  }

  private getHiddenTabs(): string[] {
    const raw = readConfig().appLockHiddenTabs
    return Array.isArray(raw) ? Array.from(new Set(raw.map(String))) : []
  }

  public isLocked(): boolean {
    return this.locked
  }

  private checkIdle() {
    if (this.locked) return
    const minutes = this.getTimeoutMinutes()
    if (!minutes || !this.getHash()) return
    if (Date.now() - this.lastActivityAt >= minutes * 60_000) this.lock()
  }

  /** 立即锁定（没设密码时不锁） */
  public lock(): AppLockState {
    if (!this.getHash() || this.locked) return this.getState()
    this.locked = true
    writeConfig({ appLockLocked: true })
    this.emit()
    return this.getState()
  }

  public unlock(password: string): { ok: boolean; error?: string; state: AppLockState } {
    const now = Date.now()
    if (now < this.lockoutUntil) {
      return { ok: false, error: `输错次数过多，请 ${Math.ceil((this.lockoutUntil - now) / 1000)} 秒后再试`, state: this.getState() }
    }
    const hash = this.getHash()
    if (!hash || verifyPassword(String(password || ''), hash)) {
      this.locked = false
      this.failCount = 0
      this.lastActivityAt = Date.now()
      writeConfig({ appLockLocked: false })
      this.emit()
      return { ok: true, state: this.getState() }
    }
    this.failCount++
    if (this.failCount >= MAX_FAILS) {
      this.failCount = 0
      this.lockoutUntil = now + LOCKOUT_MS
      return { ok: false, error: `密码错误次数过多，请 ${LOCKOUT_MS / 1000} 秒后再试`, state: this.getState() }
    }
    return { ok: false, error: `密码错误（还可再试 ${MAX_FAILS - this.failCount} 次）`, state: this.getState() }
  }

  /**
   * 修改设置。已设密码时必须提供正确的 currentPassword。
   * newPassword：非空则设为新密码；clearPassword：清除密码（同时关闭自动锁、恢复显示所有标签）
   * hiddenTabs：不在顶部显示的标签，必须有密码才能隐藏
   */
  public saveSettings(input: {
    currentPassword?: string
    newPassword?: string
    clearPassword?: boolean
    timeoutMinutes?: number
    hiddenTabs?: string[]
  }): { ok: boolean; error?: string; state: AppLockState } {
    if (this.locked) return { ok: false, error: '请先解锁', state: this.getState() }
    const hash = this.getHash()
    if (hash) {
      const now = Date.now()
      if (now < this.lockoutUntil) {
        return { ok: false, error: `输错次数过多，请 ${Math.ceil((this.lockoutUntil - now) / 1000)} 秒后再试`, state: this.getState() }
      }
      if (!verifyPassword(String(input.currentPassword || ''), hash)) {
        this.failCount++
        if (this.failCount >= MAX_FAILS) {
          this.failCount = 0
          this.lockoutUntil = now + LOCKOUT_MS
        }
        return { ok: false, error: '当前密码不正确', state: this.getState() }
      }
      this.failCount = 0
    }

    const patch: Record<string, any> = {}
    const newPassword = String(input.newPassword || '')
    if (input.clearPassword) {
      patch.appLockPasswordHash = undefined
      patch.appLockTimeoutMinutes = 0
      patch.appLockLocked = false
      patch.appLockHiddenTabs = []
    } else if (newPassword) {
      if (newPassword.length < MIN_PASSWORD_LENGTH) {
        return { ok: false, error: `新密码至少 ${MIN_PASSWORD_LENGTH} 位`, state: this.getState() }
      }
      patch.appLockPasswordHash = hashPassword(newPassword)
    }
    if (!input.clearPassword && input.timeoutMinutes !== undefined) {
      const minutes = Math.max(0, Math.min(24 * 60, Math.floor(Number(input.timeoutMinutes) || 0)))
      if (minutes > 0 && !hash && !newPassword) {
        return { ok: false, error: '开启自动锁屏前请先设置密码', state: this.getState() }
      }
      patch.appLockTimeoutMinutes = minutes
    }
    if (!input.clearPassword && Array.isArray(input.hiddenTabs)) {
      const hiddenTabs = Array.from(new Set(input.hiddenTabs.map(String)))
      if (hiddenTabs.length > 0 && !hash && !newPassword) {
        return { ok: false, error: '隐藏标签前请先设置密码', state: this.getState() }
      }
      patch.appLockHiddenTabs = hiddenTabs
    }
    writeConfig(patch)
    this.lastActivityAt = Date.now()
    this.emit()
    return { ok: true, state: this.getState() }
  }

  public destroy() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    app.off('web-contents-created', this.onWebContentsCreated)
    this.listeners.clear()
  }
}
