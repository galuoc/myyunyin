import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { readConfig, writeConfig } from '../../../core/configStore'

/**
 * Tab5 本地 AI：在本机用 llama.cpp 的 llama-server.exe 跑 GGUF 模型（如 Qwen3.5-9B），
 * 提供 OpenAI 兼容的 /v1/chat/completions（带工具调用）。
 * - 只监听 127.0.0.1，随机端口 + 随机 API Key，数据不出本机
 * - 201 / 106 两个站点共用一个模型进程（显存只够加载一份）
 * - 首次提问时自动启动；空闲超过设定分钟数自动停止，释放显存
 */

export interface LocalAiConfig {
  /** LocalDataAI 目录（含 runtime/llama、runtime/model），也可以直接填 llama-server.exe 所在目录 */
  rootDir: string
  /** 模型文件名（相对 rootDir 搜索到的 .gguf）或绝对路径 */
  modelFile: string
  ctxSize: number
  gpuLayers: number
  /** 提问时模型没启动就自动启动 */
  autoStart: boolean
  /** 空闲多少分钟后自动停止（0 = 不自动停止） */
  idleStopMinutes: number
}

export type LocalAiStatus = 'stopped' | 'starting' | 'running' | 'error'

export interface LocalAiState {
  status: LocalAiStatus
  config: LocalAiConfig
  serverExe: string
  models: string[]
  modelPath: string
  port: number
  startedAt: number
  lastUsedAt: number
  activeRequests: number
  error: string
  logTail: string
}

const DEFAULT_CONFIG: LocalAiConfig = {
  rootDir: 'C:\\Users\\galuo\\Documents\\Codex\\2026-12-02\\w\\outputs\\LocalDataAI',
  modelFile: 'Qwen3.6-27B-Q4_K_M.gguf',
  ctxSize: 32768,
  // 27B 放不进 10GB 显存：-1 = 交给 llama-server 按显存自动决定（-ngl auto + --fit）
  gpuLayers: -1,
  autoStart: true,
  idleStopMinutes: 30,
}

export const LOCAL_MODEL_ALIAS = 'local-qwen'
const START_TIMEOUT_MS = 180_000
/** 开启深度思考后单轮生成更长，超时放宽 */
const REQUEST_TIMEOUT_MS = 1_200_000
const REASONING_BUDGET = 4096
const LOG_TAIL_CHARS = 4000

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

/** 有限深度递归查找文件 */
function findFiles(dir: string, test: (name: string) => boolean, depth: number, out: string[] = []): string[] {
  if (depth < 0 || !dir || !fs.existsSync(dir)) return out
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isFile() && test(e.name)) out.push(full)
    else if (e.isDirectory() && !['python', 'mysql', '__pycache__', 'node_modules'].includes(e.name)) {
      findFiles(full, test, depth - 1, out)
    }
  }
  return out
}

function clampInt(v: unknown, min: number, max: number, def: number): number {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}

export interface LocalChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}

export class LocalLlamaServer {
  private proc: ChildProcess | null = null
  private status: LocalAiStatus = 'stopped'
  private port = 0
  private apiKey = ''
  private startedAt = 0
  private lastUsedAt = 0
  private activeRequests = 0
  private error = ''
  private logTail = ''
  private startPromise: Promise<void> | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private listeners = new Set<(state: LocalAiState) => void>()

  public onState(fn: (state: LocalAiState) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit() {
    const s = this.getState()
    for (const fn of this.listeners) {
      try {
        fn(s)
      } catch {
        // 某个监听出错不影响其他
      }
    }
  }

  // ---------- 配置 ----------

  public getConfig(): LocalAiConfig {
    const s = readConfig().tab5LocalAi || {}
    return {
      rootDir: String(s.rootDir ?? DEFAULT_CONFIG.rootDir).trim(),
      modelFile: String(s.modelFile ?? DEFAULT_CONFIG.modelFile).trim(),
      ctxSize: clampInt(s.ctxSize, 2048, 262144, DEFAULT_CONFIG.ctxSize),
      gpuLayers: clampInt(s.gpuLayers, -1, 999, DEFAULT_CONFIG.gpuLayers),
      autoStart: s.autoStart ?? DEFAULT_CONFIG.autoStart,
      idleStopMinutes: clampInt(s.idleStopMinutes, 0, 24 * 60, DEFAULT_CONFIG.idleStopMinutes),
    }
  }

  public saveConfig(patch: Partial<LocalAiConfig>): LocalAiState {
    const cur = this.getConfig()
    const next: LocalAiConfig = {
      rootDir: String(patch.rootDir ?? cur.rootDir).trim().replace(/^"|"$/g, ''),
      modelFile: String(patch.modelFile ?? cur.modelFile).trim().replace(/^"|"$/g, ''),
      ctxSize: clampInt(patch.ctxSize ?? cur.ctxSize, 2048, 262144, DEFAULT_CONFIG.ctxSize),
      gpuLayers: clampInt(patch.gpuLayers ?? cur.gpuLayers, -1, 999, DEFAULT_CONFIG.gpuLayers),
      autoStart: patch.autoStart ?? cur.autoStart,
      idleStopMinutes: clampInt(patch.idleStopMinutes ?? cur.idleStopMinutes, 0, 24 * 60, DEFAULT_CONFIG.idleStopMinutes),
    }
    writeConfig({ tab5LocalAi: next })
    this.scheduleIdleStop()
    this.emit()
    return this.getState()
  }

  /** llama-server.exe 路径：rootDir 本身是 exe、rootDir 下、或 rootDir/runtime/llama 下 */
  public findServerExe(cfg = this.getConfig()): string {
    const root = cfg.rootDir
    if (!root) return ''
    if (/\.exe$/i.test(root)) return fs.existsSync(root) ? root : ''
    const direct = path.join(root, 'llama-server.exe')
    if (fs.existsSync(direct)) return direct
    return findFiles(root, (n) => n.toLowerCase() === 'llama-server.exe', 4)[0] || ''
  }

  /** rootDir 下可用的模型（排除多模态投影文件 mmproj） */
  public listModels(cfg = this.getConfig()): string[] {
    const root = /\.exe$/i.test(cfg.rootDir) ? path.dirname(cfg.rootDir) : cfg.rootDir
    return findFiles(root, (n) => /\.gguf$/i.test(n) && !/mmproj/i.test(n), 4)
  }

  public resolveModelPath(cfg = this.getConfig()): string {
    const f = cfg.modelFile
    if (f && path.isAbsolute(f)) return fs.existsSync(f) ? f : ''
    const models = this.listModels(cfg)
    return models.find((m) => path.basename(m).toLowerCase() === f.toLowerCase()) || models[0] || ''
  }

  /** 程序文件和模型都找得到 */
  public isConfigured(): boolean {
    const cfg = this.getConfig()
    return !!this.findServerExe(cfg) && !!this.resolveModelPath(cfg)
  }

  /** 能直接提问：已在运行，或允许自动启动且文件齐全 */
  public isReady(): boolean {
    return this.status === 'running' || (this.getConfig().autoStart && this.isConfigured())
  }

  public getState(): LocalAiState {
    const cfg = this.getConfig()
    return {
      status: this.status,
      config: cfg,
      serverExe: this.findServerExe(cfg),
      models: this.listModels(cfg),
      modelPath: this.resolveModelPath(cfg),
      port: this.port,
      startedAt: this.startedAt,
      lastUsedAt: this.lastUsedAt,
      activeRequests: this.activeRequests,
      error: this.error,
      logTail: this.logTail.slice(-LOG_TAIL_CHARS),
    }
  }

  // ---------- 启停 ----------

  private appendLog(chunk: Buffer | string) {
    this.logTail = (this.logTail + chunk.toString()).slice(-LOG_TAIL_CHARS * 2)
  }

  public start(): Promise<void> {
    if (this.status === 'running') return Promise.resolve()
    if (this.startPromise) return this.startPromise
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async doStart(): Promise<void> {
    const cfg = this.getConfig()
    const exe = this.findServerExe(cfg)
    const model = this.resolveModelPath(cfg)
    if (!exe) {
      this.status = 'error'
      this.error = `在「${cfg.rootDir || '(未填写)'}」下找不到 llama-server.exe`
      this.emit()
      throw new Error(this.error)
    }
    if (!model) {
      this.status = 'error'
      this.error = `找不到模型文件 ${cfg.modelFile || '(未填写)'}`
      this.emit()
      throw new Error(this.error)
    }

    this.status = 'starting'
    this.error = ''
    this.logTail = ''
    this.port = await freePort()
    this.apiKey = crypto.randomBytes(24).toString('hex')
    this.emit()

    const args = [
      '-m', model,
      '--host', '127.0.0.1',
      '--port', String(this.port),
      '-ngl', cfg.gpuLayers < 0 ? 'auto' : String(cfg.gpuLayers),
      '-c', String(cfg.ctxSize),
      '-np', '1',
      '--alias', LOCAL_MODEL_ALIAS,
      '--api-key', this.apiKey,
      '--jinja',
      // 深度思考默认开启；思考内容由 llama-server 拆到 reasoning_content，不混进正文
      '--reasoning', 'on',
      // 27B 部分层在内存里跑得慢，单轮思考限 4096 token，避免一次提问等太久
      '--reasoning-budget', String(REASONING_BUDGET),
      '--offline',
      '--no-ui',
    ]
    const child = spawn(exe, args, { cwd: path.dirname(exe), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    this.proc = child
    child.stdout?.on('data', (c) => this.appendLog(c))
    child.stderr?.on('data', (c) => this.appendLog(c))
    child.on('exit', (code) => {
      if (this.proc !== child) return
      this.proc = null
      this.port = 0
      if (this.status !== 'stopped') {
        this.status = 'error'
        this.error = `模型进程已退出（代码 ${code}），请查看日志`
      }
      this.clearIdleTimer()
      this.emit()
    })
    child.on('error', (err) => {
      this.appendLog(`\n[spawn error] ${err?.message || err}\n`)
    })

    const deadline = Date.now() + START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (this.proc !== child) break
      try {
        const resp = await fetch(`http://127.0.0.1:${this.port}/health`, { signal: AbortSignal.timeout(2000) })
        if (resp.ok) {
          this.status = 'running'
          this.startedAt = Date.now()
          this.lastUsedAt = Date.now()
          this.scheduleIdleStop()
          this.emit()
          return
        }
      } catch {
        // 还在加载模型
      }
      await new Promise((r) => setTimeout(r, 800))
    }
    const msg = this.proc === child ? '模型启动超时' : this.error || '模型进程启动失败'
    this.stop()
    this.status = 'error'
    this.error = msg
    this.emit()
    throw new Error(`${msg}\n${this.logTail.slice(-800)}`)
  }

  public stop(): LocalAiState {
    this.clearIdleTimer()
    this.status = 'stopped'
    const child = this.proc
    this.proc = null
    this.port = 0
    if (child && child.exitCode === null) {
      try {
        child.kill()
      } catch {
        // 进程可能已经退出
      }
    }
    this.emit()
    return this.getState()
  }

  public async restart(): Promise<LocalAiState> {
    this.stop()
    this.error = ''
    try {
      await this.start()
    } catch {
      // 错误已记录在 state.error
    }
    return this.getState()
  }

  private clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private scheduleIdleStop() {
    this.clearIdleTimer()
    const min = this.getConfig().idleStopMinutes
    if (!min || this.status !== 'running') return
    this.idleTimer = setTimeout(() => {
      if (this.activeRequests > 0) return this.scheduleIdleStop()
      this.stop()
    }, min * 60_000)
  }

  // ---------- 调用 ----------

  /** POST /v1/chat/completions；未启动时按配置自动启动 */
  public async chatCompletion(
    body: {
      messages: LocalChatMessage[]
      tools?: any[]
      tool_choice?: 'auto' | 'none'
      max_tokens?: number
      temperature?: number
      /** 深度思考，默认开启（每次提问都思考） */
      thinking?: boolean
    },
    signal: AbortSignal
  ): Promise<any> {
    if (this.status !== 'running') {
      if (!this.getConfig().autoStart) throw new Error('本地模型未启动，请到 Tab5「本地 AI 模型」页面点启动')
      await this.start()
    }
    this.activeRequests++
    this.lastUsedAt = Date.now()
    this.emit()
    try {
      const thinking = body.thinking ?? true
      const payload: Record<string, any> = {
        model: LOCAL_MODEL_ALIAS,
        temperature: body.temperature ?? 0.2,
        // 思考过程也计入输出 token，上限要留足
        max_tokens: body.max_tokens ?? (thinking ? 12288 : 2048),
        messages: body.messages,
        chat_template_kwargs: { enable_thinking: thinking },
      }
      if (body.tools?.length) {
        payload.tools = body.tools
        payload.tool_choice = body.tool_choice || 'auto'
      }
      const resp = await fetch(`http://127.0.0.1:${this.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      })
      const text = await resp.text()
      let json: any = null
      try {
        json = JSON.parse(text)
      } catch {
        // 非 JSON
      }
      if (!resp.ok) throw new Error(`本地模型返回 HTTP ${resp.status}: ${json?.error?.message || text.slice(0, 300)}`)
      return json
    } finally {
      this.activeRequests--
      this.lastUsedAt = Date.now()
      this.scheduleIdleStop()
      this.emit()
    }
  }

  public async test(): Promise<{ ok: boolean; reply?: string; error?: string; elapsedMs?: number }> {
    const t0 = Date.now()
    try {
      const json = await this.chatCompletion(
        { messages: [{ role: 'user', content: '只回复「连接成功」四个字' }], max_tokens: 32, thinking: false },
        AbortSignal.timeout(START_TIMEOUT_MS + 60_000)
      )
      return { ok: true, reply: String(json?.choices?.[0]?.message?.content || '').trim(), elapsedMs: Date.now() - t0 }
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) }
    }
  }
}

/** 全局唯一的本地模型进程 */
export const localLlama = new LocalLlamaServer()
