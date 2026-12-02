import { readConfig, writeConfig } from '../../core/configStore'
import { decryptKey, encryptKey } from '../tab5/aiAnalyst'
import { TAB5_SHARE_DEFAULT_PORT } from '../tab5/shareServer'
import { TAB6_REQUEST_TIMEOUT_MS } from './config'

/**
 * Tab6「远程数据」：不在本机同步任何数据，而是连另一台电脑上 Tab5 开启的「数据共享服务」查询它的数据库。
 * 请求都从主进程发出（渲染进程不直接访问网络），访问密码只存在主进程，不回传界面。
 */

export interface Tab6PublicConfig {
  serverUrl: string
  hasPassword: boolean
  siteId: '201' | '106'
}

/** 用户可能只填 IP 或 IP:端口，补全成 http://IP:端口 */
function normalizeServerUrl(raw: string): string {
  let s = String(raw || '').trim().replace(/\/+$/, '')
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`
  try {
    const u = new URL(s)
    if (!u.port && u.protocol === 'http:') u.port = String(TAB5_SHARE_DEFAULT_PORT)
    return `${u.protocol}//${u.host}`
  } catch {
    return s
  }
}

export class Tab6Controller {
  private readStored() {
    return readConfig().tab6RemoteConfig || {}
  }

  private getPassword(): string {
    const s = this.readStored()
    return decryptKey(s.passwordEnc, s.passwordPlain)
  }

  public getConfig(): Tab6PublicConfig {
    const s = this.readStored()
    return {
      serverUrl: s.serverUrl || '',
      hasPassword: !!this.getPassword(),
      siteId: s.siteId === '106' ? '106' : '201',
    }
  }

  /** password 传空字符串表示保持原值不变 */
  public saveConfig(patch: { serverUrl?: string; password?: string; siteId?: string }): Tab6PublicConfig {
    const s = { ...this.readStored() }
    if (patch.serverUrl !== undefined) s.serverUrl = normalizeServerUrl(patch.serverUrl)
    if (patch.password && patch.password.trim()) {
      const k = encryptKey(patch.password.trim())
      s.passwordEnc = k.enc
      s.passwordPlain = k.plain
    }
    if (patch.siteId !== undefined) s.siteId = patch.siteId === '106' ? '106' : '201'
    writeConfig({ tab6RemoteConfig: s })
    return this.getConfig()
  }

  private async post(path: string, body: unknown): Promise<any> {
    const { serverUrl } = this.getConfig()
    if (!serverUrl) return { ok: false, error: '还没有填写对方电脑的地址' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TAB6_REQUEST_TIMEOUT_MS)
    try {
      const resp = await fetch(`${serverUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.getPassword()}` },
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      })
      const json: any = await resp.json().catch(() => null)
      if (!json) return { ok: false, error: `对方返回了无法识别的内容（HTTP ${resp.status}）` }
      if (!resp.ok && json.ok !== false) return { ok: false, error: `HTTP ${resp.status}` }
      return json
    } catch (err: any) {
      if (err?.name === 'AbortError') return { ok: false, error: '连接超时，对方电脑没有响应' }
      return {
        ok: false,
        error: `连不上 ${serverUrl}：请确认对方电脑已打开程序并开启了「数据共享」，且两台电脑网络互通（${err?.cause?.code || err?.message || err}）`,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 对方两个站点的数据库概况（表行数、库大小、上次同步时间等） */
  public getInfo(): Promise<any> {
    return this.post('/api/info', {})
  }

  public queryAnalytics(input: any): Promise<any> {
    return this.post('/api/query', { siteId: this.getConfig().siteId, input })
  }

  public getTab3Reports(): Promise<any> {
    return this.post('/api/tab3-reports', { siteId: this.getConfig().siteId })
  }

}
