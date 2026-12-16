import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { app } from 'electron'
import { readConfig, writeConfig } from '../../core/configStore'
import { decryptKey, encryptKey } from '../tab5/aiAnalyst'
import type { Tab5Controller } from '../tab5/controller'
import { normalizeTab1SiteId } from '../tab1/config'
import { TAB5_SHARE_DEFAULT_PORT } from '../tab5/shareServer'
import { TAB6_REQUEST_TIMEOUT_MS } from './config'

export interface Tab6DbSyncProgress {
  siteId: '201' | '106'
  phase: 'preparing' | 'downloading' | 'verifying' | 'replacing' | 'done' | 'error' | 'canceled'
  /** 已写入本地的（解压后）字节数 / 总字节数 */
  received: number
  total: number
  message: string
}

const SNAPSHOT_POLL_MS = 2_000
const SNAPSHOT_PREPARE_TIMEOUT_MS = 30 * 60_000
const PROGRESS_THROTTLE_MS = 300

/**
 * Tab6「远程数据」：不在本机同步任何数据，而是连另一台电脑上 Tab5 开启的「数据共享服务」查询它的数据库。
 * 请求都从主进程发出（渲染进程不直接访问网络），访问密码只存在主进程，不回传界面。
 */

export interface Tab6PublicConfig {
  serverUrl: string
  hasPassword: boolean
  siteId: '201' | '106'
  /** true = 已断开远程，Tab6 查看本机 Tab5 的数据 */
  useLocal: boolean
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

const aiRemoteError = (err?: string) =>
  err === '未知接口' ? '对方电脑的程序版本太旧，不支持活动预测 AI，请先更新对方的程序' : `对方电脑的 AI：${err || '没有响应'}`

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
      // 只能看这个包允许的站点
      siteId: normalizeTab1SiteId(s.siteId),
      useLocal: !!s.useLocal,
    }
  }

  /** password 传空字符串表示保持原值不变 */
  public saveConfig(patch: {
    serverUrl?: string
    password?: string
    siteId?: string
    useLocal?: boolean
  }): Tab6PublicConfig {
    const s = { ...this.readStored() }
    if (patch.serverUrl !== undefined) s.serverUrl = normalizeServerUrl(patch.serverUrl)
    if (patch.password && patch.password.trim()) {
      const k = encryptKey(patch.password.trim())
      s.passwordEnc = k.enc
      s.passwordPlain = k.plain
    }
    if (patch.siteId !== undefined) s.siteId = normalizeTab1SiteId(patch.siteId)
    if (patch.useLocal !== undefined) s.useLocal = !!patch.useLocal
    writeConfig({ tab6RemoteConfig: s })
    return this.getConfig()
  }

  private async post(path: string, body: unknown, timeoutMs = TAB6_REQUEST_TIMEOUT_MS): Promise<any> {
    const { serverUrl } = this.getConfig()
    if (!serverUrl) return { ok: false, error: '还没有填写对方电脑的地址' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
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

  /** 活动预测 AI 走对方电脑：对方的 AI 设置和库；旧版本程序没有这个接口 */
  public async aiGetConfig(): Promise<any> {
    const res = await this.post('/api/ai-config', { siteId: this.getConfig().siteId })
    return res?.ok ? { ...res.config, remote: true } : { remote: true, error: aiRemoteError(res?.error) }
  }

  public async aiForecastChat(input: any): Promise<any> {
    // AI 要查好几轮库、最高推理强度可能要十几分钟
    const res = await this.post('/api/ai-forecast-chat', { siteId: this.getConfig().siteId, input }, 30 * 60_000)
    if (res && typeof res.reply === 'string') return res
    return { ok: false, reply: '', steps: [], files: [], proposals: [], usage: null, model: '', error: aiRemoteError(res?.error) }
  }

  public aiForecastStop(scope: string): Promise<any> {
    return this.post('/api/ai-forecast-stop', { siteId: this.getConfig().siteId, scope })
  }

  public markUserAsTest(keyword: string): Promise<any> {
    return this.post('/api/mark-test-user', { siteId: this.getConfig().siteId, keyword })
  }

  public getTab3Reports(): Promise<any> {
    return this.post('/api/tab3-reports', { siteId: this.getConfig().siteId })
  }

  // ---------- 隐藏功能：把对方的数据库整库同步到本机 Tab5 ----------

  private dbSyncAbort: AbortController | null = null

  public isDbSyncing(): boolean {
    return !!this.dbSyncAbort
  }

  public cancelDbSync() {
    this.dbSyncAbort?.abort()
  }

  /**
   * 对方生成快照（VACUUM INTO）→ 轮询等待 → gzip 流式下载到本机临时文件 → 校验 → 替换本机同站点的 Tab5 库。
   * 本机原库会保留为 .bak-before-remote
   */
  public async syncDbToLocal(
    getLocal: (siteId: '201' | '106') => Tab5Controller | null,
    onProgress: (p: Tab6DbSyncProgress) => void
  ): Promise<{ ok: boolean; error?: string; siteId: '201' | '106' }> {
    const { serverUrl, siteId } = this.getConfig()
    const report = (phase: Tab6DbSyncProgress['phase'], message: string, received = 0, total = 0) =>
      onProgress({ siteId, phase, received, total, message })
    const fail = (error: string) => {
      report('error', error)
      return { ok: false, error, siteId }
    }

    if (this.dbSyncAbort) return { ok: false, error: '已有同步任务在进行', siteId }
    if (this.getConfig().useLocal) return fail('已断开远程，请先连接对方电脑')
    if (!serverUrl) return fail('还没有填写对方电脑的地址')
    const local = getLocal(siteId)
    if (!local) return fail('本机数据仓库（Tab5）未启用')
    if (local.isBusyWritingDb()) return fail(`本机 ${siteId} 库正在同步，请先在 Tab5 停止同步后再试`)

    const abort = new AbortController()
    this.dbSyncAbort = abort
    const tmpPath = path.join(app.getPath('userData'), `tab6-download-${siteId}.db`)
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    try {
      // 1. 对方生成快照
      report('preparing', '对方电脑正在生成数据库快照...')
      const started = await this.post('/api/db-snapshot/start', { siteId })
      if (!started?.ok) {
        // 旧版对方程序没有 db-snapshot 接口，会返回 404「未知接口」
        const oldVersion = !started?.error || started.error === '未知接口'
        return fail(oldVersion ? '对方电脑的程序版本过旧，不支持整库同步，请把对方程序更新到最新版后再试' : started.error)
      }
      const jobId = String(started.jobId)
      const t0 = Date.now()
      let status = started
      while (status.status === 'running') {
        if (abort.signal.aborted) throw new DOMException('canceled', 'AbortError')
        if (Date.now() - t0 > SNAPSHOT_PREPARE_TIMEOUT_MS) return fail('对方生成快照超时')
        await sleep(SNAPSHOT_POLL_MS)
        status = await this.post('/api/db-snapshot/status', { jobId })
        if (!status?.ok) return fail(status?.error || '查询快照进度失败')
        report('preparing', `对方电脑正在生成数据库快照...（已用 ${Math.round((Date.now() - t0) / 1000)} 秒）`)
      }
      if (status.status !== 'ready') return fail(`对方生成快照失败：${status.error || '未知错误'}`)
      const total = Number(status.size || 0)

      // 2. 下载（gzip 流式解压写盘）
      report('downloading', '正在下载...', 0, total)
      const resp = await fetch(`${serverUrl}/api/db-snapshot/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.getPassword()}` },
        body: JSON.stringify({ jobId }),
        signal: abort.signal,
      })
      if (!resp.ok || !resp.body) {
        const json: any = await resp.json().catch(() => null)
        return fail(json?.error || `下载失败 HTTP ${resp.status}`)
      }
      let received = 0
      let lastReport = 0
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          received += chunk.length
          const now = Date.now()
          if (now - lastReport > PROGRESS_THROTTLE_MS) {
            lastReport = now
            report('downloading', '正在下载...', received, total)
          }
          cb(null, chunk)
        },
      })
      const source = Readable.fromWeb(resp.body as any)
      const out = fs.createWriteStream(tmpPath)
      if (resp.headers.get('x-content-gzip') === '1') {
        await pipeline(source, zlib.createGunzip(), counter, out, { signal: abort.signal })
      } else {
        await pipeline(source, counter, out, { signal: abort.signal })
      }
      report('downloading', '下载完成', received, total)

      // 3. 校验
      report('verifying', '正在校验数据库...', received, total)
      if (total && received !== total) return fail(`下载不完整（${received} / ${total} 字节），请重试`)
      const verifyError = verifySqliteFile(tmpPath)
      if (verifyError) return fail(verifyError)

      // 4. 替换本机库
      report('replacing', '正在替换本机数据库...', received, total)
      const res = local.replaceDatabaseFile(tmpPath)
      if (!res.ok) return fail(res.error || '替换本地库失败')
      report('done', `同步完成，本机 Tab5 的 ${siteId} 库已更新（原库已备份）`, received, total)
      return { ok: true, siteId }
    } catch (err: any) {
      if (err?.name === 'AbortError' || abort.signal.aborted) {
        report('canceled', '已取消同步')
        return { ok: false, error: '已取消', siteId }
      }
      return fail(`同步失败：${err?.cause?.code || err?.message || err}`)
    } finally {
      this.dbSyncAbort = null
      fs.rmSync(tmpPath, { force: true })
    }
  }
}

/** 确认下载的文件是 Tab5 的 SQLite 库，返回错误说明，正常返回空字符串 */
function verifySqliteFile(filePath: string): string {
  try {
    const fd = fs.openSync(filePath, 'r')
    const head = Buffer.alloc(16)
    fs.readSync(fd, head, 0, 16, 0)
    fs.closeSync(fd)
    if (head.toString('latin1') !== 'SQLite format 3\u0000') return '下载的文件不是 SQLite 数据库'
    const db = new DatabaseSync(filePath, { readOnly: true })
    try {
      const rows = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'recharges', 'withdraws', 'rewards')`)
        .all()
      if (rows.length < 4) return '下载的数据库缺少 Tab5 的数据表'
    } finally {
      db.close()
    }
    return ''
  } catch (err: any) {
    return `数据库校验失败：${err?.message || err}`
  }
}
