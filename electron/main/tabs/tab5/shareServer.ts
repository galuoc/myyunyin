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
import { decryptKey, encryptKey, type Tab5AiAnalyst, type Tab5AiProposal, type Tab5AiSqlStep, type Tab5AiUsage } from './aiAnalyst'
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
export const TAB5_SHARE_MENUS = ['overview', 'daily', 'sameTime', 'orders', 'compare', 'channels', 'rewards', 'recall', 'abuse', 'rechargeTier', 'retentionUsers', 'sourceMembers', 'depositSeq', 'depositCount', 'withdrawChannels', 'betRatio', 'forecast'] as const
export type Tab5ShareMenu = (typeof TAB5_SHARE_MENUS)[number]

const MAX_BODY_BYTES = 256 * 1024
/** 响应超过这么大才 gzip */
const GZIP_MIN_BYTES = 32 * 1024
// AI 提问带整段对话和配置，还可能带图片 / 文件附件（合计 20MB，base64 后约 27MB）
const AI_MAX_BODY_BYTES = 32 * 1024 * 1024
// 访问记录：最多留 300 条，存到 userData，重启还在；窗口 6 轮询的接口不记
const ACCESS_LOG_MAX = 300
const ACCESS_LOG_SKIP = new Set(['/api/info', '/api/db-snapshot/status'])
const AI_REPLY_MAX_CHARS = 30_000

/** 别的电脑的一次请求（窗口 5「访问记录」里看）；AI 提问带上问题、回答、查过的 SQL、提的改动 */
export interface Tab5ShareLogEntry {
  id: string
  ts: number
  ip: string
  siteId: string
  url: string
  kind: 'query' | 'ai' | 'other' | 'denied'
  /** 查询的页面（menu）、AI 的活动（scope） */
  target: string
  /** 查询的日期段 + 筛选项摘要 */
  detail: string
  status: 'running' | 'ok' | 'error'
  error: string
  elapsedMs: number
  ai?: {
    question: string
    rounds: number
    reply: string
    model: string
    usage: Tab5AiUsage | null
    steps: Tab5AiSqlStep[]
    proposals: Tab5AiProposal[]
  }
}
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

const lastUserMessage = (messages: unknown): string => {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i--) if (list[i]?.role === 'user') return String(list[i].content || '')
  return ''
}

/** 一次请求在访问记录里怎么显示：查询哪个页面、哪段日期，AI 问的哪个活动、问了什么 */
function describeRequest(url: string, body: any): Pick<Tab5ShareLogEntry, 'kind' | 'target' | 'detail' | 'ai'> {
  switch (url) {
    case '/api/query': {
      const input = body?.input || {}
      const filters = input.filters && typeof input.filters === 'object' ? Object.keys(input.filters).filter((k) => input.filters[k]) : []
      const range = input.startDate ? `${input.startDate} ~ ${input.endDate || ''}` : ''
      return { kind: 'query', target: String(input.menu || ''), detail: [range, input.keyword ? `搜索 ${input.keyword}` : '', filters.length ? `筛选 ${filters.join('、')}` : ''].filter(Boolean).join(' · ') }
    }
    case '/api/ai-forecast-chat': {
      const input = body?.input || {}
      const messages = Array.isArray(input.messages) ? input.messages : []
      return {
        kind: 'ai',
        target: String(input.scope || ''),
        detail: (() => {
          const last = [...messages].reverse().find((m: any) => m?.role === 'user')
          const names = Array.isArray(last?.attachments) ? last.attachments.map((a: any) => String(a?.name || '附件')) : []
          return names.length ? `附件：${names.join('、')}` : ''
        })(),
        ai: {
          question: lastUserMessage(messages),
          rounds: messages.filter((m: any) => m?.role === 'user').length,
          reply: '',
          model: '',
          usage: null,
          steps: [],
          proposals: [],
        },
      }
    }
    case '/api/ai-config':
      return { kind: 'other', target: '', detail: '读取 AI 设置（模型 / 推理强度）' }
    case '/api/ai-forecast-stop':
      return { kind: 'other', target: String(body?.scope || ''), detail: '停止 AI 提问' }
    case '/api/mark-test-user':
      return { kind: 'other', target: '', detail: `标记测试会员：${String(body?.keyword || '')}` }
    case '/api/tab3-reports':
      return { kind: 'other', target: '', detail: '读取运营报表历史' }
    case '/api/db-snapshot/start':
      return { kind: 'other', target: '', detail: '整库同步：生成快照' }
    case '/api/db-snapshot/download':
      return { kind: 'other', target: '', detail: '整库同步：下载快照' }
    default:
      return { kind: 'other', target: '', detail: url }
  }
}

export class Tab5ShareServer {
  private server: http.Server | null = null
  private error = ''
  private lastAccessText = ''
  private snapshots = new Map<string, SnapshotJob>()
  /** 访问记录，新的在前 */
  private accessLog: Tab5ShareLogEntry[] = []
  private logSaveTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly deps: Tab5ShareDeps,
    private readonly notify: (state: Tab5ShareServerState) => void,
    /** 访问记录有新增 / 变化时推给界面（cleared = 清空了） */
    private readonly notifyLog: (e: { entry?: Tab5ShareLogEntry; cleared?: boolean }) => void = () => {}
  ) {
    this.loadLog()
    if (this.readStored().enabled) this.start()
  }

  // ---------- 访问记录 ----------

  private logPath() {
    return path.join(app.getPath('userData'), 'tab5-share-access-log.json')
  }

  private loadLog() {
    try {
      const list = JSON.parse(fs.readFileSync(this.logPath(), 'utf8'))
      // 上次关程序时还没跑完的，标成中断
      if (Array.isArray(list)) {
        this.accessLog = list.slice(0, ACCESS_LOG_MAX).map((e: Tab5ShareLogEntry) =>
          e.status === 'running' ? { ...e, status: 'error', error: '程序关闭，已中断' } : e
        )
      }
    } catch {
      // 没有记录文件
    }
  }

  private saveLogSoon() {
    if (this.logSaveTimer) return
    this.logSaveTimer = setTimeout(() => {
      this.logSaveTimer = null
      try {
        fs.writeFileSync(this.logPath(), JSON.stringify(this.accessLog))
      } catch (err) {
        console.error('[ShareServer] 保存访问记录失败:', err)
      }
    }, 2000)
  }

  private touchLog(entry: Tab5ShareLogEntry) {
    this.notifyLog({ entry })
    this.saveLogSoon()
  }

  private addLog(entry: Omit<Tab5ShareLogEntry, 'id' | 'ts' | 'status' | 'error' | 'elapsedMs'>): Tab5ShareLogEntry {
    const e: Tab5ShareLogEntry = { id: crypto.randomUUID(), ts: Date.now(), status: 'running', error: '', elapsedMs: 0, ...entry }
    this.accessLog.unshift(e)
    if (this.accessLog.length > ACCESS_LOG_MAX) this.accessLog.length = ACCESS_LOG_MAX
    this.touchLog(e)
    return e
  }

  public getAccessLog(): Tab5ShareLogEntry[] {
    return this.accessLog
  }

  public clearAccessLog() {
    this.accessLog = []
    this.notifyLog({ cleared: true })
    this.saveLogSoon()
  }

  /** 在本机停止对方电脑发来的、还在跑的 AI 提问 */
  public stopRemoteAi(id: string) {
    const e = this.accessLog.find((x) => x.id === id)
    if (e?.kind === 'ai' && e.status === 'running') {
      this.deps.getAiAnalyst(e.siteId === '106' ? '106' : '201').stopForecast(e.target, 'remote-forecast')
    }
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
    // 访问记录里的出错原因
    if (status >= 400 || (body as any)?.ok === false) (res as any).__logError = String((body as any)?.error || `HTTP ${status}`)
    const json = Buffer.from(JSON.stringify(body), 'utf8')
    // 查询结果可能有几十 MB（比如赠送领取几万行），JSON 字段名重复多，gzip 能压到 1/15 ~ 1/20；小的不压
    if ((res as any).__gzipOk && json.length >= GZIP_MIN_BYTES) {
      zlib.gzip(json, { level: 4 }, (err, gz) => {
        if (res.headersSent || res.destroyed) return
        if (err) {
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(json)
          return
        }
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' })
        res.end(gz)
      })
      return
    }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(json)
  }

  private readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<any> {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > maxBytes) {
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
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')
    const url = String(req.url || '')
    let log: Tab5ShareLogEntry | null = null
    // 对方的 fetch 默认带 Accept-Encoding: gzip（收到后自动解压，旧版本也一样），大的响应压缩后再发
    ;(res as any).__gzipOk = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
    // 不管从哪里返回，响应发完就把这条记录收尾（耗时、成功 / 出错）
    res.on('finish', () => {
      if (!log || log.status !== 'running') return
      log.elapsedMs = Date.now() - log.ts
      const err = (res as any).__logError as string | undefined
      log.status = res.statusCode < 400 && !err ? 'ok' : 'error'
      log.error = log.status === 'error' ? err || `HTTP ${res.statusCode}` : ''
      this.touchLog(log)
    })
    try {
      if (req.method !== 'POST') return this.send(res, 405, { ok: false, error: '只支持 POST' })
      const auth = String(req.headers.authorization || '')
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const password = this.getPassword()
      if (!password || !token || !safeEqual(token, password)) {
        log = this.addLog({ ip, siteId: '', url, kind: 'denied', target: '', detail: '访问密码错误' })
        return this.send(res, 401, { ok: false, error: '访问密码错误' })
      }
      const controllers = this.deps.getControllers()
      if (!controllers) return this.send(res, 503, { ok: false, error: '对方电脑的数据仓库未启用' })

      const body = await this.readBody(req, url === '/api/ai-forecast-chat' ? AI_MAX_BODY_BYTES : MAX_BODY_BYTES)
      const siteId: Tab1SiteId = body?.siteId === '106' ? '106' : '201'
      if (!ACCESS_LOG_SKIP.has(url)) log = this.addLog({ ip, siteId, url, ...describeRequest(url, body) })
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
          // 兼容旧版本客户端：它们不认识 codex，只看 hasApiKey / hasClaudeKey，会误报「对方电脑还没填 API Key」；
          // 这台电脑用本机 Codex 且已登录时都当作有 Key（实际提问都在这台电脑上用 Codex 回答）
          if (pub.provider === 'codex' && pub.codexLoggedIn) {
            pub.hasApiKey = true
            pub.hasClaudeKey = true
            // 旧版本显示 model 字段，换成实际用的 Codex 模型（新版本按 codexModel 显示，不受影响）
            if (pub.codexModel) pub.model = pub.codexModel
          }
          return this.send(res, 200, { ok: true, config: pub })
        }
        case '/api/ai-forecast-chat': {
          const entry = log
          const result = await this.deps
            .getAiAnalyst(siteId)
            .forecastChat(body?.input || {}, controllers[siteId].getAiContext(), (step) => {
              // 本机「访问记录」里实时看到对方的 AI 查了什么
              if (entry?.ai) {
                entry.ai.steps.push(step)
                this.touchLog(entry)
              }
            }, 'remote-forecast')
          if (entry?.ai) {
            entry.ai.reply = result.reply.length > AI_REPLY_MAX_CHARS ? `${result.reply.slice(0, AI_REPLY_MAX_CHARS)}…` : result.reply
            entry.ai.model = result.model
            entry.ai.usage = result.usage
            entry.ai.steps = result.steps
            entry.ai.proposals = result.proposals
          }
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
