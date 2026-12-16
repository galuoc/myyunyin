import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { app } from 'electron'
import { readConfig, writeConfig } from '../../core/configStore'
import { decryptKey, encryptKey, type Tab5AiAnalyst } from './aiAnalyst'
import type { Tab5Controller } from './controller'
import { ALLOWED_SITE_IDS, isSiteAllowed, type Tab1SiteId } from '../tab1/config'

/**
 * Tab5「数据共享服务」：在本机开一个只读 HTTP 接口，让别的电脑上的 Tab6（远程数据查看）连进来查本机的 SQLite。
 * - 开放 Tab6 页面要用的查询：原始数据纵览、数据检索、运营报表统计、渠道、优惠彩金结构；不能改数据、不能跑自定义 SQL
 * - 另有整库快照下载（/api/db-snapshot/*）：Tab6 隐藏功能「同步到本地」用，拿到的是对方整个数据库的只读副本
 * - 每个请求都要带访问密码（Authorization: Bearer <密码>），密码用 safeStorage 加密存在 browser-config.json
 */

export const TAB5_SHARE_DEFAULT_PORT = 18765

/** 远程可查询的菜单（与 Tab6 的 4 个页面一一对应） */
export const TAB5_SHARE_MENUS = ['overview', 'daily', 'sameTime', 'orders', 'compare', 'channels', 'rewards', 'recall', 'abuse', 'rechargeTier', 'retentionUsers', 'sourceMembers', 'depositSeq', 'betRatio', 'forecast'] as const
export type Tab5ShareMenu = (typeof TAB5_SHARE_MENUS)[number]

const MAX_BODY_BYTES = 256 * 1024
// 整库快照：生成后 30 分钟内没下载就删除
const SNAPSHOT_TTL_MS = 30 * 60_000

// 子进程脚本：只读打开数据库，用 VACUUM INTO 生成一份一致的快照（不阻塞主进程，同步照常写库也不影响）
const SNAPSHOT_CHILD_CODE = `
const { DatabaseSync } = require('node:sqlite')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', () => {
  let db
  try {
    const { dbPath, outPath } = JSON.parse(input)
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec("VACUUM INTO '" + outPath.replace(/'/g, "''") + "'")
    process.stdout.write(JSON.stringify({ ok: true }))
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: String((err && err.message) || err) }))
  } finally {
    try { db && db.close() } catch {}
  }
})
`

interface SnapshotJob {
  id: string
  siteId: Tab1SiteId
  status: 'running' | 'ready' | 'error'
  filePath: string
  size: number
  error: string
  createdAt: number
  timer: NodeJS.Timeout | null
}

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
  /** 窗口 6 连过来用活动预测 AI：用这台电脑的 AI 设置（Key / 模型 / 推理强度）和这台电脑的库 */
  getAiAnalyst: (siteId: Tab1SiteId) => Tab5AiAnalyst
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
  private snapshots = new Map<string, SnapshotJob>()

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
    for (const job of this.snapshots.values()) this.removeSnapshot(job)
  }

  // ---------- 整库快照（Tab6 同步到本地） ----------

  private snapshotDir(): string {
    return path.join(app.getPath('userData'), 'tab5-share-snapshots')
  }

  private removeSnapshot(job: SnapshotJob) {
    if (job.timer) clearTimeout(job.timer)
    this.snapshots.delete(job.id)
    fs.rmSync(job.filePath, { force: true })
  }

  private startSnapshot(siteId: Tab1SiteId, dbPath: string): SnapshotJob {
    // 同一个站点已有进行中 / 未下载的快照就复用，避免对方反复点导致磁盘被占满
    for (const job of this.snapshots.values()) {
      if (job.siteId === siteId && job.status !== 'error') return job
    }
    fs.mkdirSync(this.snapshotDir(), { recursive: true })
    const id = crypto.randomBytes(12).toString('hex')
    const job: SnapshotJob = {
      id,
      siteId,
      status: 'running',
      filePath: path.join(this.snapshotDir(), `${siteId}-${id}.db`),
      size: 0,
      error: '',
      createdAt: Date.now(),
      timer: null,
    }
    job.timer = setTimeout(() => this.removeSnapshot(job), SNAPSHOT_TTL_MS)
    this.snapshots.set(id, job)

    const child = spawn(process.execPath, ['-e', SNAPSHOT_CHILD_CODE], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => (stderr += c))
    child.on('close', () => {
      let out: any = null
      try {
        out = JSON.parse(stdout)
      } catch {
        // 进程异常退出
      }
      if (out?.ok && fs.existsSync(job.filePath)) {
        job.status = 'ready'
        job.size = fs.statSync(job.filePath).size
      } else {
        job.status = 'error'
        job.error = out?.error || stderr.trim().slice(0, 300) || '生成快照失败'
        fs.rmSync(job.filePath, { force: true })
      }
    })
    child.stdin.end(JSON.stringify({ dbPath, outPath: job.filePath }))
    return job
  }

  private snapshotStatus(job: SnapshotJob) {
    return { ok: true, jobId: job.id, status: job.status, size: job.size, error: job.error }
  }

  /** gzip 压缩后流式发送快照，发完删除 */
  private async sendSnapshot(res: http.ServerResponse, job: SnapshotJob) {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'X-Raw-Size': String(job.size),
      'X-Content-Gzip': '1',
    })
    try {
      await pipeline(fs.createReadStream(job.filePath), zlib.createGzip({ level: 6 }), res)
    } finally {
      this.removeSnapshot(job)
    }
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
      // 这个包不能看的站点也不对外提供
      if (req.url !== '/api/info' && !isSiteAllowed(siteId)) {
        return this.send(res, 403, { ok: false, error: `对方电脑的程序不提供 ${siteId} 站点的数据` })
      }
      this.lastAccessText = `${nowText()} · ${req.socket.remoteAddress || ''}`
      this.emit()

      switch (req.url) {
        case '/api/info': {
          const sites = ALLOWED_SITE_IDS.map((id) => ({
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
        // 窗口 6 手动把会员标成测试层级（只改对方本地库）
        case '/api/mark-test-user':
          return this.send(res, 200, controllers[siteId].markUserAsTest(String(body?.keyword || '')))
        // 活动预测 AI：Key 只在这台电脑用，不回传；查 SQL 用这台电脑的库
        case '/api/ai-config': {
          const { apiKeyMasked: _a, claudeKeyMasked: _c, extraNotes: _e, baseUrl: _b, ...pub } = this.deps.getAiAnalyst(siteId).getPublicConfig()
          return this.send(res, 200, { ok: true, config: pub })
        }
        case '/api/ai-forecast-chat': {
          const result = await this.deps
            .getAiAnalyst(siteId)
            .forecastChat(body?.input || {}, controllers[siteId].getAiContext(), () => {}, 'remote-forecast')
          // 导出文件在这台电脑上，对方打不开，不回传路径
          return this.send(res, 200, { ...result, files: [] })
        }
        case '/api/ai-forecast-stop':
          this.deps.getAiAnalyst(siteId).stopForecast(String(body?.scope || ''), 'remote-forecast')
          return this.send(res, 200, { ok: true })
        case '/api/tab3-reports':
          return this.send(res, 200, { ok: true, ...this.deps.getTab3Reports(siteId) })
        // 整库同步：先 start 生成快照，轮询 status 等 ready，再 download
        case '/api/db-snapshot/start': {
          const dbPath = controllers[siteId].getAiContext().dbPath
          return this.send(res, 200, this.snapshotStatus(this.startSnapshot(siteId, dbPath)))
        }
        case '/api/db-snapshot/status':
        case '/api/db-snapshot/download': {
          const job = this.snapshots.get(String(body?.jobId || ''))
          if (!job) return this.send(res, 404, { ok: false, error: '快照不存在或已过期，请重新同步' })
          if (req.url.endsWith('/status')) return this.send(res, 200, this.snapshotStatus(job))
          if (job.status !== 'ready') return this.send(res, 409, { ok: false, error: '快照还没生成好' })
          return await this.sendSnapshot(res, job)
        }
        default:
          return this.send(res, 404, { ok: false, error: '未知接口' })
      }
    } catch (err: any) {
      if (!res.headersSent) this.send(res, 500, { ok: false, error: err?.message || String(err) })
    }
  }
}
