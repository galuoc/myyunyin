import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

/**
 * 常驻的 Codex 后台服务（codex app-server，stdio 上的 JSON-RPC）。
 *
 * 桌面版自己的 app-server 只和它自己的窗口通过管道通信，外部连不进去（连进去的话群里每个问题也会出现在 Codex 的对话列表里），
 * 所以程序自己常驻一个：第一次用时启动，之后所有提问复用，一直不退出（意外退出了下次提问自动重启），程序退出时一起关掉。登录用的是同一个账号（~/.codex）。
 *
 * 和每步启动一次 codex exec 比：
 * - 不用每步重启进程、重发整段提示词；Codex 在一个回合里直接调用我们注册的工具（dynamicTools，实验接口），可以并行查
 * - 关掉执行命令 / 插件，只读沙箱、不请求审批，baseInstructions 换成我们的分析师提示词 —— 它只能用我们给的工具
 */

const REQUEST_TIMEOUT_MS = 60_000

type Json = any

interface Pending {
  resolve: (v: Json) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

/** 某个线程上的事件回调：通知 + Codex 发过来的工具调用 */
export interface ThreadListener {
  onNotification: (method: string, params: Json) => void
  onToolCall: (params: Json) => Promise<{ text: string; success: boolean }>
}

/** 协议层面不兼容（Codex 更新改了接口 / 不支持实验接口）：调用方应退回 codex exec 方式 */
export class CodexProtocolError extends Error {}

class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | null = null
  private exePath = ''
  private ready: Promise<void> | null = null
  private nextId = 0
  private pending = new Map<number, Pending>()
  private listeners = new Map<string, ThreadListener>()
  private buf = ''
  private stderrTail = ''
  private quitHooked = false

  /** 确保服务在跑（换了 codex.exe 路径会重启） */
  public async ensure(exePath: string): Promise<void> {
    if (this.child && this.exePath !== exePath) this.stop()
    if (!this.ready) this.ready = this.start(exePath)
    try {
      await this.ready
    } catch (err) {
      this.stop()
      throw err
    }
  }

  private start(exePath: string): Promise<void> {
    this.exePath = exePath
    this.buf = ''
    this.stderrTail = ''
    const cwd = path.join(app.getPath('userData'), 'codex-work')
    fs.mkdirSync(cwd, { recursive: true })
    const child = spawn(exePath, ['app-server', '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'plugins'], {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => this.onData(d))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-2000)
    })
    child.stdin.on('error', () => {
      // 进程退出后写入会 EPIPE，在 exit 里统一处理
    })
    const onGone = (why: string) => {
      if (this.child !== child) return
      this.child = null
      this.ready = null
      const err = new Error(`Codex 后台服务已退出（${why}）${this.stderrTail ? `：${this.stderrTail.trim().split(/\r?\n/).slice(-2).join(' ')}` : ''}`)
      for (const p of this.pending.values()) {
        clearTimeout(p.timer)
        p.reject(err)
      }
      this.pending.clear()
      for (const l of this.listeners.values()) l.onNotification('__exit__', { message: err.message })
      this.listeners.clear()
    }
    child.on('error', (e) => onGone(e.message))
    child.on('exit', (code) => onGone(`退出码 ${code}`))
    if (!this.quitHooked) {
      this.quitHooked = true
      app.on('will-quit', () => this.stop())
    }
    return (async () => {
      try {
        await this.request('initialize', {
          clientInfo: { name: 'tab5-analyst', title: '数据分析', version: app.getVersion?.() || '1.0.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        })
      } catch (err: any) {
        throw new CodexProtocolError(`Codex 后台服务初始化失败：${err?.message || err}`)
      }
      this.notify('initialized')
    })()
  }

  public stop() {
    const child = this.child
    this.child = null
    this.ready = null
    try {
      child?.kill()
    } catch {
      // 已退出
    }
  }

  private write(msg: Json) {
    if (!this.child) throw new Error('Codex 后台服务没有运行')
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  public notify(method: string, params?: Json) {
    this.write(params === undefined ? { method } : { method, params })
  }

  public request(method: string, params: Json, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Json> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex 后台服务 ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.write({ id, method, params })
      } catch (err: any) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  public listen(threadId: string, l: ThreadListener) {
    this.listeners.set(threadId, l)
  }

  public unlisten(threadId: string) {
    this.listeners.delete(threadId)
  }

  private onData(d: string) {
    this.buf += d
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let msg: Json
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      this.onMessage(msg)
    }
  }

  private onMessage(msg: Json) {
    // 我们发出的请求的响应
    if (msg.id != null && !msg.method) {
      const p = this.pending.get(Number(msg.id))
      if (!p) return
      this.pending.delete(Number(msg.id))
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(String(msg.error?.message || JSON.stringify(msg.error))))
      else p.resolve(msg.result)
      return
    }
    // Codex 发来的请求
    if (msg.id != null && msg.method) {
      void this.onServerRequest(msg)
      return
    }
    // 通知：按线程分发
    const threadId = msg.params?.threadId
    if (threadId) this.listeners.get(String(threadId))?.onNotification(String(msg.method), msg.params)
  }

  private async onServerRequest(msg: Json) {
    const reply = (body: Json) => {
      try {
        this.write({ id: msg.id, ...body })
      } catch {
        // 服务已退出
      }
    }
    const method = String(msg.method)
    if (method === 'item/tool/call') {
      const l = this.listeners.get(String(msg.params?.threadId || ''))
      if (!l) return reply({ result: { contentItems: [{ type: 'inputText', text: '这个会话已结束' }], success: false } })
      try {
        const r = await l.onToolCall(msg.params)
        reply({ result: { contentItems: [{ type: 'inputText', text: r.text }], success: r.success } })
      } catch (err: any) {
        reply({ result: { contentItems: [{ type: 'inputText', text: `工具执行出错：${err?.message || err}` }], success: false } })
      }
      return
    }
    // 执行命令 / 改文件之类的审批一律拒绝（已经关掉了这些能力，正常不会出现）
    if (/requestApproval|Approval$/i.test(method)) return reply({ result: { decision: 'decline' } })
    reply({ error: { code: -32601, message: `不支持 ${method}` } })
  }
}

export const codexAppServer = new CodexAppServer()
