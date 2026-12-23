import crypto from 'node:crypto'
import { safeStorage, session, type WebContents, type WebContentsView } from 'electron'
import {
  formatNowTimeText,
  readConfig,
  writeConfig,
  type Tab1StoredAutoLoginConfig,
} from '../../core/configStore'
import { snapshotSessionCookies } from '../../core/cookieStore'
import { ALLOWED_SITE_IDS, getTab1SiteProfile, type Tab1SiteId } from './config'

export interface Tab1AutoLoginSitePublicState {
  siteId: Tab1SiteId
  label: string
  enabled: boolean
  username: string
  hasPassword: boolean
  hasTotpSecret: boolean
  isLoggingIn: boolean
  lastLoginText: string
  lastError: string
}

export interface Tab1AutoLoginSaveInput {
  siteId: Tab1SiteId
  enabled?: boolean
  username?: string
  /** 留空字符串/undefined 且未设 clearPassword 时保留已保存密码 */
  password?: string
  clearPassword?: boolean
  /** 留空字符串/undefined 且未设 clearTotpSecret 时保留已保存密钥 */
  totpSecret?: string
  clearTotpSecret?: boolean
  clearAll?: boolean
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/**
 * 归一化用户输入的谷歌验证码密钥：支持纯 Base32（可含空格/横杠/小写）或完整 otpauth:// URI
 */
export function normalizeTotpSecret(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  if (/^otpauth:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      const sec = u.searchParams.get('secret') || ''
      return sec.replace(/[\s\-=]+/g, '').toUpperCase()
    } catch {
      const m = /[?&]secret=([^&]+)/i.exec(trimmed)
      if (m) return decodeURIComponent(m[1]).replace(/[\s\-=]+/g, '').toUpperCase()
    }
  }
  return trimmed.replace(/[\s\-=]+/g, '').toUpperCase()
}

/**
 * Base32 解码（RFC 4648）
 */
export function decodeBase32(secret: string): Buffer {
  const clean = normalizeTotpSecret(secret)
  if (!clean) throw new Error('谷歌验证码密钥为空')

  let bits = 0
  let value = 0
  const bytes: number[] = []

  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i])
    if (idx === -1) {
      throw new Error(`谷歌验证码密钥包含无效 Base32 字符: "${clean[i]}"`)
    }
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((value >>> bits) & 0xff)
    }
  }

  if (bytes.length === 0) {
    throw new Error('谷歌验证码密钥格式无效')
  }
  return Buffer.from(bytes)
}

/**
 * 生成标准 6 位谷歌验证码（RFC 6238 TOTP，HMAC-SHA1，30 秒步长）
 */
export function generateTotpCode(
  secret: string,
  nowMs: number = Date.now(),
  periodSec = 30,
  digits = 6
): { code: string; remainingSec: number } {
  const key = decodeBase32(secret)
  const epochSec = Math.floor(nowMs / 1000)
  const counter = Math.floor(epochSec / periodSec)
  const remainingSec = periodSec - (epochSec % periodSec)

  const counterBuf = Buffer.alloc(8)
  const hi = Math.floor(counter / 0x100000000)
  const lo = counter >>> 0
  counterBuf.writeUInt32BE(hi, 0)
  counterBuf.writeUInt32BE(lo, 4)

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff)
  const mod = 10 ** digits
  const code = String(binCode % mod).padStart(digits, '0')
  return { code, remainingSec }
}

function encryptSecret(plain: string): { enc?: string; plain?: string } {
  if (!plain) return {}
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { enc: safeStorage.encryptString(plain).toString('base64') }
    }
  } catch {}
  return { plain }
}

function decryptSecret(enc?: string, plain?: string): string {
  if (enc) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(enc, 'base64'))
      }
    } catch {}
  }
  return typeof plain === 'string' ? plain : ''
}

interface SiteRuntimeStatus {
  isLoggingIn: boolean
  lastLoginText: string
  lastError: string
  lastAttemptAt: number
  consecutiveFailures: number
  backoffUntil: number
  inFlight: Promise<{ ok: boolean; message: string }> | null
}

function createEmptyRuntime(): SiteRuntimeStatus {
  return {
    isLoggingIn: false,
    lastLoginText: '',
    lastError: '',
    lastAttemptAt: 0,
    consecutiveFailures: 0,
    backoffUntil: 0,
    inFlight: null,
  }
}

const SLEEP = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 在页面中检测当前是否处于「管理控制台」登录界面
 * 注意：后台隐藏的 WebContentsView 尺寸可能为 0x0（例如当前停留在 Tab5、另一个站点、或弹窗打开时），
 * 因此当视口为 0x0 时不能用 getBoundingClientRect() > 0 判可见，改为检查祖先链 CSS display/visibility/opacity。
 */
const DETECT_LOGIN_PAGE_SCRIPT = `(function() {
  try {
    const hasViewport = window.innerWidth >= 100 && window.innerHeight >= 100;
    const isVisible = (el) => {
      if (!el) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.hidden) return false;
        const style = window.getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        cur = cur.parentElement;
      }
      if (hasViewport) {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      return true;
    };

    const inputs = Array.from(document.querySelectorAll('input')).filter(isVisible);
    const pwdInput = inputs.find((el) => (el.type || '').toLowerCase() === 'password');
    if (!pwdInput) return { isLoginPage: false, reason: 'no_pwd_input', totalInputs: document.querySelectorAll('input').length };

    const buttons = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]')).filter(isVisible);
    const loginBtn = buttons.find((el) => {
      const text = (el.innerText || el.textContent || el.value || '').replace(/\\s+/g, '');
      return text === '登录' || text === '登入' || text === 'Login' || text === 'SignIn' || /登录$/.test(text);
    });
    if (!loginBtn) return { isLoginPage: false, reason: 'no_login_btn' };

    const bodyText = (document.body?.textContent || document.body?.innerText || '').slice(0, 3000);
    const urlPath = (location.pathname + location.hash).toLowerCase();
    const looksLikeLogin =
      urlPath.includes('login') ||
      bodyText.includes('管理控制台') ||
      bodyText.includes('管理员账号') ||
      (bodyText.includes('用户名') && bodyText.includes('密码') && !bodyText.includes('旧密码') && !bodyText.includes('新密码'));

    if (!looksLikeLogin) return { isLoginPage: false, reason: 'not_login_text' };

    const nonPwdInputs = inputs.filter((el) => el !== pwdInput && !['hidden', 'checkbox', 'radio', 'submit', 'button'].includes((el.type || '').toLowerCase()));
    if (nonPwdInputs.length === 0) return { isLoginPage: false, reason: 'no_user_input' };

    return {
      isLoginPage: true,
      inputCount: inputs.length,
      url: location.href,
    };
  } catch (e) {
    return { isLoginPage: false, error: String(e && e.message ? e.message : e) };
  }
})()`

/**
 * 填充登录表单并点击登录按钮（支持后台隐藏的 0x0 视图静默执行，不抢占焦点）
 */
function buildFillAndSubmitScript(username: string, password: string, totpCode: string): string {
  return `(function(username, password, totpCode) {
    try {
      const hasViewport = window.innerWidth >= 100 && window.innerHeight >= 100;
      const isVisible = (el) => {
        if (!el) return false;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          if (cur.hidden) return false;
          const style = window.getComputedStyle(cur);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
          cur = cur.parentElement;
        }
        if (hasViewport) {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        return true;
      };

      const setNativeValue = (el, val) => {
        if (!el) return;
        if (document.hasFocus()) {
          try { el.focus(); } catch {}
        }
        const proto = Object.getPrototypeOf(el);
        const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        if (desc && desc.set) {
          desc.set.call(el, val);
        } else {
          el.value = val;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      };

      const getLabelHint = (el) => {
        const parts = [
          el.placeholder || '',
          el.name || '',
          el.id || '',
          el.getAttribute('aria-label') || '',
        ];
        let cur = el.parentElement;
        for (let i = 0; i < 4 && cur; i++) {
          const t = (cur.textContent || cur.innerText || '').trim();
          if (t && t.length <= 80) parts.push(t);
          cur = cur.parentElement;
        }
        return parts.join(' ').toLowerCase();
      };

      const inputs = Array.from(document.querySelectorAll('input')).filter((el) => {
        const t = (el.type || '').toLowerCase();
        return isVisible(el) && !['hidden', 'checkbox', 'radio', 'submit', 'button'].includes(t);
      });

      const pwdIdx = inputs.findIndex((el) => (el.type || '').toLowerCase() === 'password');
      if (pwdIdx === -1) return { ok: false, error: '未找到密码输入框' };
      const pwdInput = inputs[pwdIdx];

      const otherInputs = inputs.filter((el) => el !== pwdInput);
      // 用户名输入框：优先匹配含“用户名/账号/user”或排在密码框前面的输入框
      let userInput = otherInputs.find((el) => /用户名|账号|账户|user|account/i.test(getLabelHint(el)));
      if (!userInput && pwdIdx > 0) userInput = inputs[pwdIdx - 1];
      if (!userInput) userInput = otherInputs[0];

      // 验证码输入框：优先匹配含“验证码/验证器/totp/otp/code”或排在密码框后面的输入框
      let codeInput = otherInputs.find(
        (el) => el !== userInput && /验证码|验证器|首次绑定|google|totp|otp|code/i.test(getLabelHint(el))
      );
      if (!codeInput && pwdIdx + 1 < inputs.length && inputs[pwdIdx + 1] !== userInput) {
        codeInput = inputs[pwdIdx + 1];
      }
      if (!codeInput) {
        codeInput = otherInputs.find((el) => el !== userInput) || null;
      }

      if (!userInput) return { ok: false, error: '未找到用户名输入框' };

      const buttons = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]')).filter(isVisible);
      const loginBtn = buttons.find((el) => {
        const text = (el.innerText || el.textContent || el.value || '').replace(/\\s+/g, '');
        return text === '登录' || text === '登入' || text === 'Login' || text === 'SignIn' || /登录$/.test(text);
      });
      if (!loginBtn) return { ok: false, error: '未找到登录按钮' };

      setNativeValue(userInput, username);
      setNativeValue(pwdInput, password);
      if (codeInput) {
        setNativeValue(codeInput, totpCode || '');
      }

      setTimeout(() => {
        loginBtn.click();
      }, 120);

      return {
        ok: true,
        filledCode: Boolean(codeInput && totpCode),
      };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  })(${JSON.stringify(username)}, ${JSON.stringify(password)}, ${JSON.stringify(totpCode)})`
}

/**
 * 提取登录页上的错误提示（如密码错误/验证码错误）
 */
const READ_LOGIN_ERROR_SCRIPT = `(function() {
  try {
    const selectors = [
      '.el-message--error',
      '.ant-message-error',
      '.n-message--error-type',
      '[role="alert"]',
      '.error',
      '.err-msg',
      '.text-red-500',
      '.text-rose-500',
    ];
    for (const sel of selectors) {
      const nodes = Array.from(document.querySelectorAll(sel));
      for (const n of nodes) {
        const t = (n.innerText || n.textContent || '').trim();
        if (t && t.length <= 120) return t;
      }
    }
    return '';
  } catch {
    return '';
  }
})()`

export class Tab1AutoLoginManager {
  private ensureSiteView: (siteId: Tab1SiteId) => WebContentsView | null
  private getSiteView: (siteId: Tab1SiteId) => WebContentsView | null
  private onStateChanged?: () => void
  private onLoginSuccess?: (siteId: Tab1SiteId) => void

  private runtimes: Record<Tab1SiteId, SiteRuntimeStatus> = {
    '201': createEmptyRuntime(),
    '106': createEmptyRuntime(),
  }

  constructor(options: {
    ensureSiteView: (siteId: Tab1SiteId) => WebContentsView | null
    getSiteView: (siteId: Tab1SiteId) => WebContentsView | null
    onStateChanged?: () => void
    onLoginSuccess?: (siteId: Tab1SiteId) => void
  }) {
    this.ensureSiteView = options.ensureSiteView
    this.getSiteView = options.getSiteView
    this.onStateChanged = options.onStateChanged
    this.onLoginSuccess = options.onLoginSuccess
  }

  private getStoredSite(siteId: Tab1SiteId): Tab1StoredAutoLoginConfig {
    return readConfig().tab1AutoLoginBySite?.[siteId] || {}
  }

  private getDecryptedCredentials(siteId: Tab1SiteId): {
    enabled: boolean
    username: string
    password: string
    totpSecret: string
  } {
    const stored = this.getStoredSite(siteId)
    return {
      enabled: Boolean(stored.enabled),
      username: typeof stored.username === 'string' ? stored.username.trim() : '',
      password: decryptSecret(stored.passwordEnc, stored.passwordPlain),
      totpSecret: normalizeTotpSecret(decryptSecret(stored.totpSecretEnc, stored.totpSecretPlain)),
    }
  }

  public isSiteReady(siteId: Tab1SiteId): boolean {
    const cred = this.getDecryptedCredentials(siteId)
    return Boolean(cred.enabled && cred.username && cred.password)
  }

  public getPublicState(): Record<Tab1SiteId, Tab1AutoLoginSitePublicState> {
    const build = (siteId: Tab1SiteId): Tab1AutoLoginSitePublicState => {
      const stored = this.getStoredSite(siteId)
      const rt = this.runtimes[siteId]
      const profile = getTab1SiteProfile(siteId)
      return {
        siteId,
        label: profile.label,
        enabled: Boolean(stored.enabled),
        username: typeof stored.username === 'string' ? stored.username : '',
        hasPassword: Boolean(stored.passwordEnc || stored.passwordPlain),
        hasTotpSecret: Boolean(stored.totpSecretEnc || stored.totpSecretPlain),
        isLoggingIn: rt.isLoggingIn,
        lastLoginText: rt.lastLoginText,
        lastError: rt.lastError,
      }
    }
    return {
      '201': build('201'),
      '106': build('106'),
    }
  }

  public saveSiteConfig(input: Tab1AutoLoginSaveInput): {
    ok: boolean
    error?: string
    state: Record<Tab1SiteId, Tab1AutoLoginSitePublicState>
  } {
    const siteId: Tab1SiteId = input?.siteId === '106' ? '106' : '201'
    const persisted = readConfig()
    const map: Record<string, Tab1StoredAutoLoginConfig> = {
      ...(persisted.tab1AutoLoginBySite || {}),
    }

    if (input.clearAll) {
      delete map[siteId]
      writeConfig({ tab1AutoLoginBySite: map })
      this.runtimes[siteId].consecutiveFailures = 0
      this.runtimes[siteId].backoffUntil = 0
      this.runtimes[siteId].lastError = ''
      this.onStateChanged?.()
      return { ok: true, state: this.getPublicState() }
    }

    const prev = map[siteId] || {}
    const next: Tab1StoredAutoLoginConfig = { ...prev }

    if (typeof input.enabled === 'boolean') {
      next.enabled = input.enabled
    }
    if (typeof input.username === 'string') {
      next.username = input.username.trim()
    }
    if (input.clearPassword) {
      delete next.passwordEnc
      delete next.passwordPlain
    } else if (typeof input.password === 'string' && input.password.length > 0) {
      const encrypted = encryptSecret(input.password)
      delete next.passwordEnc
      delete next.passwordPlain
      if (encrypted.enc) next.passwordEnc = encrypted.enc
      if (encrypted.plain) next.passwordPlain = encrypted.plain
    }

    if (input.clearTotpSecret) {
      delete next.totpSecretEnc
      delete next.totpSecretPlain
    } else if (typeof input.totpSecret === 'string' && input.totpSecret.trim().length > 0) {
      const normalized = normalizeTotpSecret(input.totpSecret)
      try {
        // 校验 Base32 合法性
        generateTotpCode(normalized)
      } catch (err: any) {
        return {
          ok: false,
          error: err?.message || '谷歌验证码密钥格式错误',
          state: this.getPublicState(),
        }
      }
      const encrypted = encryptSecret(normalized)
      delete next.totpSecretEnc
      delete next.totpSecretPlain
      if (encrypted.enc) next.totpSecretEnc = encrypted.enc
      if (encrypted.plain) next.totpSecretPlain = encrypted.plain
    }

    map[siteId] = next
    writeConfig({ tab1AutoLoginBySite: map })

    // 修改配置后重置失败退避，允许立即生效
    const rt = this.runtimes[siteId]
    rt.consecutiveFailures = 0
    rt.backoffUntil = 0
    rt.lastError = ''
    this.onStateChanged?.()
    return { ok: true, state: this.getPublicState() }
  }

  public previewTotp(input: {
    siteId?: Tab1SiteId
    rawSecret?: string
  }): { ok: boolean; code?: string; remainingSec?: number; error?: string } {
    try {
      const raw = String(input?.rawSecret || '').trim()
      const secret = raw
        ? normalizeTotpSecret(raw)
        : this.getDecryptedCredentials(input?.siteId === '106' ? '106' : '201').totpSecret
      if (!secret) {
        return { ok: false, error: '尚未填写谷歌验证码密钥' }
      }
      const { code, remainingSec } = generateTotpCode(secret)
      return { ok: true, code, remainingSec }
    } catch (err: any) {
      return { ok: false, error: err?.message || '密钥格式无效' }
    }
  }

  private async isWebContentsOnLoginPage(wc: WebContents): Promise<boolean> {
    if (wc.isDestroyed()) return false
    const url = wc.getURL() || ''
    if (!url || !/^https?:\/\//i.test(url)) return false
    try {
      const res = await wc.executeJavaScript(DETECT_LOGIN_PAGE_SCRIPT, true)
      return Boolean(res?.isLoginPage)
    } catch {
      return false
    }
  }

  private async hasAuthCookie(siteId: Tab1SiteId): Promise<boolean> {
    const profile = getTab1SiteProfile(siteId)
    try {
      const ses = session.fromPartition(profile.partition)
      // 注意：新系统 IAM-ACCESS 的 Cookie path 是 /sys-admin，必须用 apiBase 查询（用 allowedOrigin 根路径会漏掉它！）
      const cookies = await ses.cookies.get({ url: profile.apiBase })
      return cookies.some(
        (c) =>
          (c.name === 'IAM-ACCESS' || c.name === 'JSESSIONID' || c.name === 'CF_Authorization') &&
          Boolean(c.value)
      )
    } catch {
      return false
    }
  }

  private async waitForFinishLoad(wc: WebContents, timeoutMs = 15000): Promise<void> {
    if (wc.isDestroyed()) return
    if (!wc.isLoading()) return
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        wc.removeListener('did-finish-load', finish)
        wc.removeListener('did-fail-load', finish)
        wc.removeListener('destroyed', finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      wc.once('did-finish-load', finish)
      wc.once('did-fail-load', finish)
      wc.once('destroyed', finish)
    })
  }

  /**
   * 仅当页面已经停留在登录页时尝试自动登录（用于 Tab1 页面加载/定时检测）
   */
  public async checkPageAndAutoLogin(siteId: Tab1SiteId, reason = '检测到登录页面'): Promise<void> {
    if (!ALLOWED_SITE_IDS.includes(siteId)) return
    if (!this.isSiteReady(siteId)) return
    const rt = this.runtimes[siteId]
    const now = Date.now()
    if (rt.inFlight || now < rt.backoffUntil || now - rt.lastAttemptAt < 20_000) return

    const view = this.getSiteView(siteId)
    if (!view || view.webContents.isDestroyed() || view.webContents.isLoading()) return
    const profile = getTab1SiteProfile(siteId)
    if (!view.webContents.getURL().startsWith(profile.allowedOrigin)) return

    const onLogin = await this.isWebContentsOnLoginPage(view.webContents)
    if (!onLogin) return

    await this.triggerAutoLogin(siteId, { reason, forceReload: false, ignoreBackoff: false })
  }

  /**
   * 触发指定站点的自动登录（供 Tab5 401 恢复、Tab1 登录页检测、手动测试共用；同站点并发自动去重）
   */
  public async triggerAutoLogin(
    siteId: Tab1SiteId,
    options: {
      reason?: string
      /** 收到 401 时强制刷新/重新加载页面以唤出登录界面 */
      forceReload?: boolean
      /** 手动测试时忽略冷却和退避 */
      ignoreBackoff?: boolean
    } = {}
  ): Promise<{ ok: boolean; message: string }> {
    const rt = this.runtimes[siteId]
    if (rt.inFlight) {
      return rt.inFlight
    }

    const cred = this.getDecryptedCredentials(siteId)
    if (!cred.enabled && !options.ignoreBackoff) {
      return { ok: false, message: `站点 ${siteId} 未开启自动登录` }
    }
    if (!cred.username || !cred.password) {
      return { ok: false, message: `站点 ${siteId} 尚未配置账号或密码` }
    }

    const now = Date.now()
    if (!options.ignoreBackoff) {
      if (now < rt.backoffUntil) {
        const waitSec = Math.ceil((rt.backoffUntil - now) / 1000)
        return { ok: false, message: `站点 ${siteId} 自动登录冷却中（${waitSec}s 后重试）` }
      }
      if (now - rt.lastAttemptAt < 15_000) {
        return { ok: false, message: `站点 ${siteId} 刚刚尝试过自动登录，稍后再试` }
      }
    }

    const runPromise = this.performAutoLogin(siteId, cred, options)
    rt.inFlight = runPromise
    try {
      return await runPromise
    } finally {
      rt.inFlight = null
    }
  }

  private async performAutoLogin(
    siteId: Tab1SiteId,
    cred: { username: string; password: string; totpSecret: string },
    options: { reason?: string; forceReload?: boolean; ignoreBackoff?: boolean }
  ): Promise<{ ok: boolean; message: string }> {
    const rt = this.runtimes[siteId]
    const profile = getTab1SiteProfile(siteId)
    const reason = options.reason || '自动登录'

    rt.isLoggingIn = true
    rt.lastAttemptAt = Date.now()
    rt.lastError = ''
    this.onStateChanged?.()

    const fail = (msg: string) => {
      rt.consecutiveFailures += 1
      rt.lastError = `${formatNowTimeText()} ${msg}`
      // 连续失败退避：第 1 次 30s，第 2 次 90s，3 次及以上 5 分钟，防止锁号
      const delayMs =
        rt.consecutiveFailures >= 3
          ? 5 * 60 * 1000
          : rt.consecutiveFailures === 2
            ? 90 * 1000
            : 30 * 1000
      rt.backoffUntil = Date.now() + delayMs
      rt.isLoggingIn = false
      this.onStateChanged?.()
      return { ok: false, message: msg }
    }

    try {
      const view = this.ensureSiteView(siteId)
      if (!view || view.webContents.isDestroyed()) {
        return fail(`无法获取站点 ${siteId} 的浏览器视图`)
      }
      const wc = view.webContents

      if (options.forceReload) {
        // 遇到 401/403 时先清除已失效的认证 Cookie，再加载首页确保 SPA 跳转到登录页
        // 注意：IAM-ACCESS 的 path 是 /sys-admin，必须用 profile.apiBase 才能查到并清除！
        try {
          const ses = session.fromPartition(profile.partition)
          const oldCookies = await ses.cookies.get({ url: profile.apiBase })
          const fallbackHost = new URL(profile.allowedOrigin).host
          for (const c of oldCookies) {
            if (c.name === 'IAM-ACCESS' || c.name === 'JSESSIONID') {
              const scheme = c.secure ? 'https://' : 'http://'
              const host = (c.domain || '').replace(/^\./, '') || fallbackHost
              const removeUrl = `${scheme}${host}${c.path || '/'}`
              await ses.cookies.remove(removeUrl, c.name).catch(() => {})
            }
          }
        } catch {}
        try {
          await wc.loadURL(profile.url)
        } catch (err: any) {
          if (err && err.errno !== -3 && err.code !== 'ERR_ABORTED') {
            return fail(`重新加载登录页失败: ${err.message || err}`)
          }
        }
      } else if (!wc.getURL().startsWith(profile.allowedOrigin)) {
        try {
          await wc.loadURL(profile.url)
        } catch (err: any) {
          if (err && err.errno !== -3 && err.code !== 'ERR_ABORTED') {
            return fail(`打开站点页面失败: ${err.message || err}`)
          }
        }
      }

      await this.waitForFinishLoad(wc, 15000)

      // 等待 SPA 挂载登录表单（最多等 8 秒）
      let onLoginPage = false
      for (let i = 0; i < 16; i++) {
        if (wc.isDestroyed()) return fail('页面已关闭')
        onLoginPage = await this.isWebContentsOnLoginPage(wc)
        if (onLoginPage) break
        // 如果不是强制刷新，且已经有有效 Cookie 也没在登录页，说明已登录
        if (!options.forceReload && i >= 3 && (await this.hasAuthCookie(siteId))) {
          rt.consecutiveFailures = 0
          rt.backoffUntil = 0
          rt.lastLoginText = `${formatNowTimeText()} (${reason}：当前已处于登录态)`
          rt.isLoggingIn = false
          this.onStateChanged?.()
          return { ok: true, message: '当前已处于登录态' }
        }
        await SLEEP(500)
      }

      if (!onLoginPage) {
        return fail('未检测到登录表单（请确认页面是否停留在登录界面）')
      }

      // 生成谷歌验证码：若当前 30s 窗口剩余 <= 2 秒，等待下一个周期避免提交时刚过期
      let totpCode = ''
      if (cred.totpSecret) {
        let totp = generateTotpCode(cred.totpSecret)
        if (totp.remainingSec <= 2) {
          await SLEEP((totp.remainingSec + 1) * 1000)
          totp = generateTotpCode(cred.totpSecret)
        }
        totpCode = totp.code
      }

      const submitRes = await wc.executeJavaScript(
        buildFillAndSubmitScript(cred.username, cred.password, totpCode),
        true
      )
      if (!submitRes?.ok) {
        return fail(submitRes?.error || '填充登录表单失败')
      }

      // 轮询等待登录完成（最多 15 秒）：登录表单消失且拿到新 Cookie
      let loggedIn = false
      for (let i = 0; i < 30; i++) {
        await SLEEP(500)
        if (wc.isDestroyed()) return fail('登录过程中页面已关闭')
        const stillLogin = await this.isWebContentsOnLoginPage(wc)
        if (!stillLogin) {
          // 给 Cookie 写入一点缓冲时间
          await SLEEP(400)
          if (await this.hasAuthCookie(siteId)) {
            loggedIn = true
            break
          }
          // 即使 Cookie 名称不同，只要已离开登录页且稳定在后台域名下也视为成功
          if (wc.getURL().startsWith(profile.allowedOrigin)) {
            loggedIn = true
            break
          }
        } else if (i >= 4) {
          const pageErr = await wc.executeJavaScript(READ_LOGIN_ERROR_SCRIPT, true).catch(() => '')
          if (pageErr) {
            return fail(`登录被拒绝：${pageErr}`)
          }
        }
      }

      if (!loggedIn) {
        const pageErr = await wc.executeJavaScript(READ_LOGIN_ERROR_SCRIPT, true).catch(() => '')
        return fail(pageErr ? `登录失败：${pageErr}` : '提交登录后超时未跳转（请检查账号/密码/谷歌验证码密钥）')
      }

      // 立即落盘该站点的 Cookie 快照
      await snapshotSessionCookies(profile.partition)

      rt.consecutiveFailures = 0
      rt.backoffUntil = 0
      rt.lastError = ''
      rt.lastLoginText = `${formatNowTimeText()} (${reason}成功)`
      rt.isLoggingIn = false
      this.onStateChanged?.()
      this.onLoginSuccess?.(siteId)
      return { ok: true, message: `站点 ${siteId} 自动登录成功` }
    } catch (err: any) {
      return fail(`自动登录异常：${err?.message || String(err)}`)
    }
  }
}

