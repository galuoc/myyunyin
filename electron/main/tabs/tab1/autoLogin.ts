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

  private async clearAuthCookies(siteId: Tab1SiteId): Promise<void> {
    const profile = getTab1SiteProfile(siteId)
    try {
      const ses = session.fromPartition(profile.partition)
      // 注意：新系统 IAM-ACCESS 的 Cookie path 是 /sys-admin，必须用 profile.apiBase 查询才能查到并清除！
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
  }

  private async getFreshTotpCode(totpSecret: string): Promise<string> {
    if (!totpSecret) return ''
    let totp = generateTotpCode(totpSecret)
    // 仅在最后 1 秒即将翻窗时稍等下一个周期，避免无谓等待
    if (totp.remainingSec <= 1) {
      await SLEEP((totp.remainingSec + 0.35) * 1000)
      totp = generateTotpCode(totpSecret)
    }
    return totp.code
  }

  /**
   * 兜底：若 ses.fetch 响应携带 Set-Cookie 但未被自动写入分区 Cookie Jar，手动解析写入
   */
  private async applySetCookieHeadersIfNeeded(
    siteId: Tab1SiteId,
    loginUrl: string,
    res: Response
  ): Promise<void> {
    if (await this.hasAuthCookie(siteId)) return
    const profile = getTab1SiteProfile(siteId)
    const ses = session.fromPartition(profile.partition)
    const headersAny = res.headers as any
    const rawList: string[] =
      typeof headersAny?.getSetCookie === 'function'
        ? headersAny.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie') as string]
          : []
    if (!rawList.length) return

    const urlObj = new URL(loginUrl)
    for (const raw of rawList) {
      const parts = raw.split(';').map((p) => p.trim()).filter(Boolean)
      if (!parts.length) continue
      const eqIdx = parts[0].indexOf('=')
      if (eqIdx <= 0) continue
      const name = parts[0].slice(0, eqIdx).trim()
      const value = parts[0].slice(eqIdx + 1).trim()
      if (!name || !value) continue

      const cookieDetails: Electron.CookiesSetDetails = {
        url: loginUrl,
        name,
        value,
        path: '/',
        secure: urlObj.protocol === 'https:',
      }
      for (const attr of parts.slice(1)) {
        const [kRaw, ...vRest] = attr.split('=')
        const k = kRaw.trim().toLowerCase()
        const v = vRest.join('=').trim()
        if (k === 'path' && v) cookieDetails.path = v
        else if (k === 'domain' && v) cookieDetails.domain = v
        else if (k === 'httponly') cookieDetails.httpOnly = true
        else if (k === 'secure') cookieDetails.secure = true
        else if (k === 'max-age') {
          const sec = Number(v)
          if (Number.isFinite(sec)) cookieDetails.expirationDate = Math.floor(Date.now() / 1000) + sec
        } else if (k === 'expires') {
          const ts = Date.parse(v)
          if (Number.isFinite(ts)) cookieDetails.expirationDate = Math.floor(ts / 1000)
        } else if (k === 'samesite') {
          const low = v.toLowerCase()
          if (low === 'strict') cookieDetails.sameSite = 'strict'
          else if (low === 'lax') cookieDetails.sameSite = 'lax'
          else if (low === 'none') cookieDetails.sameSite = 'no_restriction'
        }
      }
      await ses.cookies.set(cookieDetails).catch(() => {})
    }
  }

  /**
   * 极速直连登录：直接通过该站点独立分区的 ses.fetch 调用 /sys-admin/auth/login，
   * 无需等待完整浏览器页面重载与 SPA 渲染，通常 0.3~0.8s 内完成并写入 IAM-ACCESS Cookie。
   */
  private async performDirectApiLogin(
    siteId: Tab1SiteId,
    cred: { username: string; password: string; totpSecret: string }
  ): Promise<
    | { status: 'ok' }
    | { status: 'fail'; message: string }
    | { status: 'fallback'; reason: string }
  > {
    const profile = getTab1SiteProfile(siteId)
    const loginUrl = `${profile.allowedOrigin}/sys-admin/auth/login`
    const ses = session.fromPartition(profile.partition)

    await this.clearAuthCookies(siteId)
    const totpCode = await this.getFreshTotpCode(cred.totpSecret)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    try {
      const res = await ses.fetch(loginUrl, {
        method: 'POST',
        credentials: 'include',
        headers: {
          accept: 'application/json',
          'accept-language': 'zh-CN',
          'cache-control': 'no-cache',
          'content-type': 'application/json',
          lang: 'zh-CN',
          origin: profile.allowedOrigin,
          pragma: 'no-cache',
          referer: `${profile.allowedOrigin}/login`,
        },
        body: JSON.stringify({
          username: cred.username,
          password: cred.password,
          totpCode: totpCode || '',
        }),
        signal: controller.signal,
      })

      const text = await res.text().catch(() => '')
      let json: any = null
      if (text) {
        try {
          json = JSON.parse(text)
        } catch {}
      }

      if (res.status === 404 || res.status === 405) {
        return { status: 'fallback', reason: `HTTP ${res.status}` }
      }

      if (res.status === 403 || json?.code === 403) {
        const msg = json?.msg || json?.message || 'Deny'
        return { status: 'fail', message: `登录被拒绝：${msg}（HTTP 403，请检查 VPN/IP 白名单）` }
      }

      if (json && typeof json === 'object') {
        const hasErrorCode =
          typeof json.code === 'number' && json.code !== 200 && json.code !== 0
        if (hasErrorCode || json.success === false) {
          const msg = json.msg || json.message || `错误码 ${json.code}`
          return { status: 'fail', message: `登录被拒绝：${msg}` }
        }
      }

      if (!res.ok) {
        const msg = json?.msg || json?.message
        if (msg) return { status: 'fail', message: `登录被拒绝：${msg}（HTTP ${res.status}）` }
        if (res.status >= 500) {
          return { status: 'fail', message: `登录接口服务异常（HTTP ${res.status}）` }
        }
        return { status: 'fallback', reason: `HTTP ${res.status}` }
      }

      // 确认新的认证 Cookie 已写入该站点独立分区
      await this.applySetCookieHeadersIfNeeded(siteId, loginUrl, res)
      if (await this.hasAuthCookie(siteId)) {
        return { status: 'ok' }
      }

      return { status: 'fallback', reason: '接口返回 200 但未写入认证 Cookie' }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { status: 'fail', message: '登录接口请求超时（12s，请检查网络或 VPN）' }
      }
      return { status: 'fallback', reason: err?.message || String(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  private async waitForDomReady(wc: WebContents, timeoutMs = 4000): Promise<void> {
    if (wc.isDestroyed()) return
    if (!wc.isLoadingMainFrame()) return
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        wc.removeListener('dom-ready', finish)
        wc.removeListener('did-finish-load', finish)
        wc.removeListener('did-fail-load', finish)
        wc.removeListener('destroyed', finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      wc.once('dom-ready', finish)
      wc.once('did-finish-load', finish)
      wc.once('did-fail-load', finish)
      wc.once('destroyed', finish)
    })
  }

  /**
   * 兜底方案：通过页面 DOM 自动填充并点击登录（仅当直连登录接口不可用时触发）
   */
  private async performDomAutoLogin(
    siteId: Tab1SiteId,
    cred: { username: string; password: string; totpSecret: string },
    options: { forceReload?: boolean }
  ): Promise<{ ok: boolean; message?: string }> {
    const profile = getTab1SiteProfile(siteId)
    const loginPageUrl = `${profile.allowedOrigin}/login`

    const view = this.ensureSiteView(siteId)
    if (!view || view.webContents.isDestroyed()) {
      return { ok: false, message: `无法获取站点 ${siteId} 的浏览器视图` }
    }
    const wc = view.webContents

    if (options.forceReload) {
      await this.clearAuthCookies(siteId)
      try {
        await wc.loadURL(loginPageUrl)
      } catch (err: any) {
        if (err && err.errno !== -3 && err.code !== 'ERR_ABORTED') {
          return { ok: false, message: `重新加载登录页失败: ${err.message || err}` }
        }
      }
    } else if (!wc.getURL().startsWith(profile.allowedOrigin)) {
      try {
        await wc.loadURL(loginPageUrl)
      } catch (err: any) {
        if (err && err.errno !== -3 && err.code !== 'ERR_ABORTED') {
          return { ok: false, message: `打开站点页面失败: ${err.message || err}` }
        }
      }
    }

    // 只需等主文档 dom-ready（最多 4s），不必傻等所有外链/静态资源 did-finish-load
    await this.waitForDomReady(wc, 4000)

    // 轮询等待 SPA 挂载登录表单（每 200ms 检测一次，最多 8s）
    let onLoginPage = false
    for (let i = 0; i < 40; i++) {
      if (wc.isDestroyed()) return { ok: false, message: '页面已关闭' }
      onLoginPage = await this.isWebContentsOnLoginPage(wc)
      if (onLoginPage) break
      await SLEEP(200)
    }

    if (!onLoginPage) {
      return { ok: false, message: '未检测到登录表单（请确认页面是否停留在登录界面）' }
    }

    const totpCode = await this.getFreshTotpCode(cred.totpSecret)
    const submitRes = await wc.executeJavaScript(
      buildFillAndSubmitScript(cred.username, cred.password, totpCode),
      true
    )
    if (!submitRes?.ok) {
      return { ok: false, message: submitRes?.error || '填充登录表单失败' }
    }

    // 每 200ms 轮询等待登录完成（最多 12s）
    for (let i = 0; i < 60; i++) {
      await SLEEP(200)
      if (wc.isDestroyed()) return { ok: false, message: '登录过程中页面已关闭' }
      const stillLogin = await this.isWebContentsOnLoginPage(wc)
      if (!stillLogin) {
        if (await this.hasAuthCookie(siteId)) {
          return { ok: true }
        }
        await SLEEP(200)
        if ((await this.hasAuthCookie(siteId)) || wc.getURL().startsWith(profile.allowedOrigin)) {
          return { ok: true }
        }
      } else if (i >= 5) {
        const pageErr = await wc.executeJavaScript(READ_LOGIN_ERROR_SCRIPT, true).catch(() => '')
        if (pageErr) {
          return { ok: false, message: `登录被拒绝：${pageErr}` }
        }
      }
    }

    const pageErr = await wc.executeJavaScript(READ_LOGIN_ERROR_SCRIPT, true).catch(() => '')
    return {
      ok: false,
      message: pageErr
        ? `登录失败：${pageErr}`
        : '提交登录后超时未跳转（请检查账号/密码/谷歌验证码密钥）',
    }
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
    const startedAt = Date.now()

    rt.isLoggingIn = true
    rt.lastAttemptAt = startedAt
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
      // 非强制模式：若页面未停留在登录页且已有有效 Cookie，直接返回
      if (!options.forceReload) {
        const existingView = this.getSiteView(siteId)
        const onLogin =
          existingView && !existingView.webContents.isDestroyed()
            ? await this.isWebContentsOnLoginPage(existingView.webContents)
            : false
        if (!onLogin && (await this.hasAuthCookie(siteId))) {
          rt.consecutiveFailures = 0
          rt.backoffUntil = 0
          rt.lastLoginText = `${formatNowTimeText()} (${reason}：当前已处于登录态)`
          rt.isLoggingIn = false
          this.onStateChanged?.()
          return { ok: true, message: '当前已处于登录态' }
        }
      }

      // 优先走极速直连登录接口（不依赖页面重载/SPA 渲染，通常 < 1s 完成）
      const directRes = await this.performDirectApiLogin(siteId, cred)
      let usedDirectApi = false
      if (directRes.status === 'ok') {
        usedDirectApi = true
      } else if (directRes.status === 'fail') {
        return fail(directRes.message)
      } else {
        // 仅当登录接口路径变更或返回非预期结构时，自动降级到优化后的页面 DOM 登录
        const domRes = await this.performDomAutoLogin(siteId, cred, options)
        if (!domRes.ok) {
          return fail(domRes.message || '自动登录失败')
        }
      }

      // 立即落盘该站点的 Cookie 快照
      await snapshotSessionCookies(profile.partition)

      // 若是直连接口登录成功，异步刷新已存在的 Tab1 视图（让停留在 /login 的页面自动进后台，但不阻塞返回）
      if (usedDirectApi) {
        const existingView = this.getSiteView(siteId)
        if (existingView && !existingView.webContents.isDestroyed()) {
          const curUrl = existingView.webContents.getURL() || ''
          if (
            options.forceReload ||
            /\/login(?:[/?#]|$)/i.test(curUrl) ||
            !curUrl.startsWith(profile.allowedOrigin)
          ) {
            void existingView.webContents.loadURL(profile.url).catch(() => {})
          }
        }
      }

      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1)
      rt.consecutiveFailures = 0
      rt.backoffUntil = 0
      rt.lastError = ''
      rt.lastLoginText = `${formatNowTimeText()} (${reason}成功 ${elapsedSec}s)`
      rt.isLoggingIn = false
      this.onStateChanged?.()
      this.onLoginSuccess?.(siteId)
      return { ok: true, message: `站点 ${siteId} 自动登录成功（耗时 ${elapsedSec}s）` }
    } catch (err: any) {
      return fail(`自动登录异常：${err?.message || String(err)}`)
    }
  }
}

