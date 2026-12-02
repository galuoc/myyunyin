import crypto from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import { readConfig, writeConfig } from '../../core/configStore'
import { decryptKey, encryptKey } from './aiAnalyst'
import type { Tab5Controller } from './controller'
import type { Tab1SiteId } from '../tab1/config'

/**
 * Tab5「数据共享服务」：在本机开一个只读 HTTP 接口，让别的电脑上的 Tab6（远程数据查看）连进来查本机的 SQLite。
 * - 只开放 4 个页面要用的查询：原始数据纵览、数据检索、运营报表统计、优惠彩金结构，不能同步、不能改数据、不能跑自定义 SQL
 * - 每个请求都要带访问密码（Authorization: Bearer <密码>），密码用 safeStorage 加密存在 browser-config.json
 */

export const TAB5_SHARE_DEFAULT_PORT = 18765

/** 远程可查询的菜单（与 Tab6 的 4 个页面一一对应） */
export const TAB5_SHARE_MENUS = ['overview', 'orders', 'compare', 'channels', 'rewards'] as const
export type Tab5ShareMenu = (typeof TAB5_SHARE_MENUS)[number]

const MAX_BODY_BYTES = 256 * 1024

export interface Tab5ShareServerState {
  enabled: boolean
  running: boolean
  port: number
  password: string
  addresses: string[]
  error: string
  lastAccessText: string
}

export interface Tab5ShareDeps {
  getControllers: () => Record<Tab1SiteId, Tab5Controller> | null
  /** Tab3 里保存的后台报表历史（运营报表统计的回退值、人工填写的广告费等） */
  getTab3Reports: (siteId: Tab1SiteId) => {
    dailyOpHistory: any[]
    dataCategoryHistory: any[]
    rechargeChannelHistory: any[]
  }
}

function lanAddresses(): string[] {
  const list: string[] = []
  for (const items of Object.values(os.networkInterfaces())) {
    for (const it of items || []) {
      if (it.family === 'IPv4' && !it.internal) list.push(it.address)
    }
  }
  return list
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest()
  const hb = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(ha, hb)
}

function nowText(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export class Tab5ShareServer {
  private server: http.Server | null = null
  private error = ''
  private lastAccessText = ''

  constructor(
    private readonly deps: Tab5ShareDeps,
    private readonly notify: (state: Tab5ShareServerState) => void
  ) {
    if (this.readStored().enabled) this.start()
  }

  // ---------- 配置 ----------

  private readStored() {
    return readConfig().tab5ShareServer || {}
  }

  private getPassword(): string {
    const s = this.readStored()
    return decryptKey(s.passwordEnc, s.passwordPlain)
  }

  private getPort(): number {
    const p = Number(this.readStored().port)
    return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : TAB5_SHARE_DEFAULT_PORT
  }

  public getState(): Tab5ShareServerState {
    return {
      enabled: !!this.readStored().enabled,
      running: !!this.server?.listening,
      port: this.getPort(),
      // 本机界面要把密码告诉对方，所以这里回传明文；不会经过网络
      password: this.getPassword(),
      addresses: lanAddresses(),
      error: this.error,
      lastAccessText: this.lastAccessText,
    }
  }

  private emit() {
    this.notify(this.getState())
  }

  /** password 传空字符串表示重新随机生成 */
  public saveConfig(patch: { enabled?: boolean; port?: number; password?: string }): Tab5ShareServerState {
    const s = { ...this.readStored() }
    if (patch.port !== undefined) {
      const p = Math.floor(Number(patch.port))
      if (Number.isInteger(p) && p >= 1024 && p <= 65535) s.port = p
    }
    if (patch.password !== undefined) {
      const pwd = patch.password.trim() || crypto.randomBytes(9).toString('base64url')
      const k = encryptKey(pwd)
      s.passwordEnc = k.enc
      s.passwordPlain = k.plain
    }
    if (patch.enabled !== undefined) s.enabled = patch.enabled
    // 第一次开启时没有密码，自动生成一个
    if (s.enabled && !decryptKey(s.passwordEnc, s.passwordPlain)) {
      const k = encryptKey(crypto.randomBytes(9).toString('base64url'))
      s.passwordEnc = k.enc
      s.passwordPlain = k.plain
    }
    writeConfig({ tab5ShareServer: s })

    this.stop()
    if (s.enabled) this.start()
    else this.emit()
    return this.getState()
  }

  // ---------- 服务 ----------

  private start() {
    this.error = ''
    const server = http.createServer((req, res) => void this.handle(req, res))
    server.on('error', (err: any) => {
      this.error = err?.code === 'EADDRINUSE' ? `端口 ${this.getPort()} 已被占用，请换一个端口` : err?.message || String(err)
      this.server = null
      this.emit()
    })
    server.listen(this.getPort(), '0.0.0.0', () => this.emit())
    this.server = server
  }

  private stop() {
    this.server?.close()
    this.server?.closeAllConnections?.()
    this.server = null
  }

  public destroy() {
    this.stop()
  }

  private send(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  private readBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY_BYTES) {
          reject(new Error('请求体过大'))
          req.destroy()
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
        } catch {
          reject(new Error('请求格式错误'))
        }
      })
      req.on('error', reject)
    })
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      if (req.method !== 'POST') return this.send(res, 405, { ok: false, error: '只支持 POST' })
      const auth = String(req.headers.authorization || '')
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const password = this.getPassword()
      if (!password || !token || !safeEqual(token, password)) {
        return this.send(res, 401, { ok: false, error: '访问密码错误' })
      }
      const controllers = this.deps.getControllers()
      if (!controllers) return this.send(res, 503, { ok: false, error: '对方电脑的数据仓库未启用' })

      const body = await this.readBody(req)
      const siteId: Tab1SiteId = body?.siteId === '106' ? '106' : '201'
      this.lastAccessText = `${nowText()} · ${req.socket.remoteAddress || ''}`
      this.emit()

      switch (req.url) {
        case '/api/info': {
          const sites = (['201', '106'] as Tab1SiteId[]).map((id) => ({
            ...controllers[id].getPayload(),
            // 本机路径、同步日志、待办任务不对外
            dbPath: '',
            logs: [],
            pendingResyncs: {},
          }))
          return this.send(res, 200, { ok: true, sites })
        }
        case '/api/query': {
          const menu = String(body?.input?.menu || '')
          if (!(TAB5_SHARE_MENUS as readonly string[]).includes(menu)) {
            return this.send(res, 403, { ok: false, error: '不允许查询这个页面' })
          }
          const result = await controllers[siteId].queryAnalytics({ ...body.input, menu: menu as Tab5ShareMenu })
          return this.send(res, 200, result)
        }
        case '/api/tab3-reports':
          return this.send(res, 200, { ok: true, ...this.deps.getTab3Reports(siteId) })
        default:
          return this.send(res, 404, { ok: false, error: '未知接口' })
      }
    } catch (err: any) {
      if (!res.headersSent) this.send(res, 500, { ok: false, error: err?.message || String(err) })
    }
  }
}
