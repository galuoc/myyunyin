import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { codexAppServer, CodexProtocolError } from './codexAppServer'

/**
 * 本机 Codex（OpenAI Codex 桌面版自带的 codex.exe，用 ChatGPT 账号登录，不需要 API Key）。
 *
 * 优先走常驻的 Codex 后台服务（codexAppServer.ts）：Codex 在一个回合里直接调用我们注册的工具，不用每步重启。
 * 后台服务的接口是实验性的，Codex 更新后不兼容时自动退回下面的 codex exec 方式：
 * - 关掉它执行命令 / 插件 / 联网 / 记忆，只读沙箱，工作目录是一个空目录 —— 它碰不到数据库和任何文件
 * - 用 --output-schema 约束它每次只输出一个 JSON：要调哪个工具（run_sql / export_csv …）和参数，或者最终回答
 * - 工具由程序执行（和其他服务商一样走只读子进程），结果拼回提示词再问下一轮；每轮都是一次独立的 codex exec（--ephemeral 不留会话）
 */

export interface CodexToolDef {
  name: string
  description: string
  inputSchema: unknown
}

export interface CodexAttachment {
  name: string
  kind: 'image' | 'pdf' | 'text'
  mediaType: string
  data: string
}

export interface CodexRunInput {
  exePath: string
  /** 空 = 用 Codex 自己设置里的默认模型 */
  model: string
  effort?: 'low' | 'medium' | 'high' | 'max'
  system: string
  history: { role: 'user' | 'assistant'; content: string; attachments?: CodexAttachment[] }[]
  tools: CodexToolDef[]
  maxRounds: number
  signal?: AbortSignal
  runTool: (name: string, input: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>
  validateToolInput: (name: string, input: unknown) => input is Record<string, unknown>
}

export interface CodexUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** 单轮最长等多久（含 Codex 启动、模型思考） */
const TURN_TIMEOUT_MS = 5 * 60_000
/** 拼回提示词的历史工具结果总长度上限，太长时前面的结果只留摘要 */
const TOOL_LOG_MAX_CHARS = 60_000

function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

/** 是否已经在 Codex 里用 ChatGPT（或 API Key）登录过 */
export function codexLoggedIn(): boolean {
  return fs.existsSync(path.join(codexHome(), 'auth.json'))
}

let cachedExe: string | null = null

/** 上次找到的 codex.exe（没找过 / 没找到为空） */
export function cachedCodexExe(): string {
  return cachedExe || ''
}

/**
 * 找 codex.exe：设置里填的路径 → PATH 里的 codex → Codex 桌面版（Microsoft Store 包，装在 WindowsApps 下，
 * 版本更新后路径会变，所以每次找不到就重新查一遍包的安装位置）
 */
export async function findCodexExe(override?: string): Promise<string | null> {
  const manual = String(override || '').trim().replace(/^"|"$/g, '')
  if (manual) return fs.existsSync(manual) ? manual : null
  if (cachedExe && fs.existsSync(cachedExe)) return cachedExe
  cachedExe = null
  const run = (file: string, args: string[]) =>
    new Promise<string>((resolve) =>
      execFile(file, args, { windowsHide: true, timeout: 20_000 }, (_err, stdout) => resolve(String(stdout || '').trim()))
    )
  if (process.platform === 'win32') {
    const onPath = (await run('where.exe', ['codex.exe'])).split(/\r?\n/).find((p) => p && fs.existsSync(p))
    if (onPath) return (cachedExe = onPath)
    const loc = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation',
    ])
    const candidate = loc ? path.join(loc, 'app', 'resources', 'codex.exe') : ''
    if (candidate && fs.existsSync(candidate)) return (cachedExe = candidate)
    return null
  }
  const onPath = (await run('which', ['codex'])).split('\n')[0]
  if (onPath && fs.existsSync(onPath)) return (cachedExe = onPath)
  return null
}

function workDir(): string {
  const dir = path.join(app.getPath('userData'), 'codex-work')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 最终输出的 JSON 格式：action 是工具名或 answer；工具参数放 args_json（字符串，各工具参数结构不同） */
function outputSchema(actions: string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'args_json', 'answer'],
    properties: {
      action: { type: 'string', enum: actions },
      args_json: { type: 'string', description: '调用工具时：工具参数的 JSON 字符串；回答时填空字符串' },
      answer: { type: 'string', description: '最终回答（Markdown）；调用工具时填空字符串' },
    },
  }
}

const EFFORT_FLAG: Record<NonNullable<CodexRunInput['effort']>, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  // GPT-6.3 Astra 的档位：low / medium / high / xhigh / max / ultra / persistent；ultra、persistent 是长时间自主工作用的，一次要好几分钟，群里问答不适合
  max: 'max',
}

interface TurnResult {
  text: string
  usage: CodexUsage
  model?: string
}

/** 跑一次 codex exec：提示词从 stdin 进，读 --json 事件流里最后一条 agent_message */
function runCodexTurn(
  exePath: string,
  prompt: string,
  schemaPath: string,
  opts: { model?: string; effort?: CodexRunInput['effort']; images?: string[]; signal?: AbortSignal }
): Promise<TurnResult> {
  const args = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--no-read-memories',
    '-s',
    'read-only',
    '-C',
    workDir(),
    '--disable',
    'shell_tool',
    '--disable',
    'unified_exec',
    '--disable',
    'plugins',
    '--web-search',
    'disabled',
    '--json',
    '--output-schema',
    schemaPath,
  ]
  if (opts.model) args.push('-m', opts.model)
  if (opts.effort) args.push('--effort', EFFORT_FLAG[opts.effort])
  for (const img of opts.images || []) args.push('-i', img)
  args.push('-')

  return new Promise<TurnResult>((resolve, reject) => {
    const child = spawn(exePath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const usage: CodexUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    let text = ''
    let errorMsg = ''
    let buf = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const kill = () => {
      try {
        child.kill()
      } catch {
        // 已退出
      }
    }
    const onAbort = () => {
      kill()
      const e = new Error('已停止')
      e.name = 'AbortError'
      finish(() => reject(e))
    }
    const timer = setTimeout(() => {
      kill()
      finish(() => reject(new Error(`Codex 超过 ${TURN_TIMEOUT_MS / 60_000} 分钟没有回应`)))
    }, TURN_TIMEOUT_MS)
    if (opts.signal?.aborted) return onAbort()
    opts.signal?.addEventListener('abort', onAbort)

    const onLine = (line: string) => {
      if (!line.trim()) return
      let ev: any
      try {
        ev = JSON.parse(line)
      } catch {
        return
      }
      if (ev?.type === 'item.completed' && ev.item?.type === 'agent_message') text = String(ev.item.text || '')
      else if (ev?.type === 'turn.completed' && ev.usage) {
        usage.inputTokens += Number(ev.usage.input_tokens || 0)
        usage.cacheReadTokens += Number(ev.usage.cached_input_tokens || 0)
        usage.outputTokens += Number(ev.usage.output_tokens || 0) + Number(ev.usage.reasoning_output_tokens || 0)
      } else if (ev?.type === 'turn.failed') errorMsg = String(ev.error?.message || 'Codex 回合失败')
      else if (ev?.type === 'error') errorMsg = String(ev.message || ev.error?.message || 'Codex 出错')
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i))
        buf = buf.slice(i + 1)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => {
      stderr = (stderr + d).slice(-4000)
    })
    child.on('error', (err) => finish(() => reject(new Error(`启动 Codex 失败：${err.message}`))))
    child.on('close', (code) => {
      if (buf) onLine(buf)
      finish(() => {
        if (text) resolve({ text, usage })
        else {
          const detail = errorMsg || stderr.trim().split(/\r?\n/).slice(-3).join(' ') || `退出码 ${code}`
          const hint = /login|auth|401|unauthori/i.test(detail) ? '（请打开 Codex 桌面版确认已登录 ChatGPT）' : ''
          reject(new Error(`Codex 没有返回结果：${detail.slice(0, 400)}${hint}`))
        }
      })
    })
    child.stdin.on('error', () => {
      // 进程提前退出时写 stdin 会报 EPIPE，结果在 close 里处理
    })
    child.stdin.end(prompt, 'utf8')
  })
}

function attachmentText(a: CodexAttachment): string {
  if (a.kind === 'text') return `\n<附件 name="${a.name}">\n${a.data}\n</附件>`
  if (a.kind === 'pdf') return `\n（附件「${a.name}」是 PDF，本机 Codex 读不了 PDF，如需要请让用户转成图片或表格）`
  return `\n（附件图片「${a.name}」已随本次提问一起发给你）`
}

/** 把最后一条用户消息里的图片写成临时文件，交给 codex -i */
function writeImages(history: CodexRunInput['history'], dir: string): string[] {
  const last = [...history].reverse().find((m) => m.role === 'user')
  const out: string[] = []
  for (const a of last?.attachments || []) {
    if (a.kind !== 'image') continue
    const ext = /png/i.test(a.mediaType) ? 'png' : /webp/i.test(a.mediaType) ? 'webp' : /gif/i.test(a.mediaType) ? 'gif' : 'jpg'
    const p = path.join(dir, `img_${out.length}.${ext}`)
    fs.writeFileSync(p, Buffer.from(a.data, 'base64'))
    out.push(p)
  }
  return out
}

function buildPrompt(input: CodexRunInput, toolLog: string[], forceAnswer: boolean): string {
  const toolSpec = input.tools
    .map((t) => `### ${t.name}\n${t.description}\n参数 JSON Schema：${JSON.stringify(t.inputSchema)}`)
    .join('\n\n')
  const convo = input.history
    .map((m) => `【${m.role === 'user' ? '用户' : '你之前的回答'}】\n${m.content}${(m.attachments || []).map(attachmentText).join('')}`)
    .join('\n\n')
  // 工具结果太长时，较早的结果只留前面一段
  let log = toolLog.join('\n\n')
  if (log.length > TOOL_LOG_MAX_CHARS) {
    const keepTail = toolLog.slice(-3).join('\n\n')
    const head = toolLog
      .slice(0, -3)
      .map((s) => s.slice(0, 600) + (s.length > 600 ? '…（较早的结果已截断）' : ''))
      .join('\n\n')
    log = `${head}\n\n${keepTail}`
  }
  return `${input.system}

# 你的工作方式（重要）
你不能执行任何命令、读写任何文件、上网；只能通过输出 JSON 让程序替你调用下面的工具，程序会把结果发回给你。
每次只输出一个 JSON 对象：
- 调用工具：{"action":"<工具名>","args_json":"<参数 JSON 字符串>","answer":""}
- 已经有足够数据作答：{"action":"answer","args_json":"","answer":"<给用户的最终回答，Markdown>"}
一次只调一个工具；数字必须来自工具结果，不要编造。

## 可用工具
${toolSpec || '（本次没有工具，直接回答）'}

# 对话
${convo}
${log ? `\n# 你已经调用过的工具和结果（按顺序）\n${log}\n` : ''}
${forceAnswer ? '\n# 工具调用次数已用完：现在必须 action=answer，根据已有结果作答，数据不够的地方直说。' : '\n# 现在输出下一步的 JSON。'}`
}

async function runCodexAnalysisExec(input: CodexRunInput): Promise<{ reply: string; usage: CodexUsage; model: string }> {
  const usage: CodexUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tab5-codex-'))
  try {
    const images = writeImages(input.history, tmp)
    const toolNames = input.tools.map((t) => t.name)
    const schemaAll = path.join(tmp, 'schema.json')
    const schemaAnswer = path.join(tmp, 'schema-answer.json')
    fs.writeFileSync(schemaAll, JSON.stringify(outputSchema([...toolNames, 'answer'])), 'utf8')
    fs.writeFileSync(schemaAnswer, JSON.stringify(outputSchema(['answer'])), 'utf8')
    const toolLog: string[] = []
    for (let round = 0; round < input.maxRounds; round++) {
      const forceAnswer = round === input.maxRounds - 1 || toolNames.length === 0
      const res = await runCodexTurn(input.exePath, buildPrompt(input, toolLog, forceAnswer), forceAnswer ? schemaAnswer : schemaAll, {
        model: input.model,
        effort: input.effort,
        images,
        signal: input.signal,
      })
      usage.inputTokens += res.usage.inputTokens
      usage.outputTokens += res.usage.outputTokens
      usage.cacheReadTokens += res.usage.cacheReadTokens
      let out: any
      try {
        out = JSON.parse(res.text)
      } catch {
        // 没按格式输出：当成最终回答
        return { reply: res.text, usage, model: input.model || 'Codex 默认模型' }
      }
      const action = String(out?.action || 'answer')
      if (action === 'answer' || !toolNames.includes(action)) {
        return { reply: String(out?.answer || res.text), usage, model: input.model || 'Codex 默认模型' }
      }
      let args: unknown = {}
      try {
        args = JSON.parse(String(out?.args_json || '{}'))
      } catch {
        args = null
      }
      const result = input.validateToolInput(action, args)
        ? await input.runTool(action, args)
        : { content: JSON.stringify({ error: 'args_json 不是合法的参数 JSON，请按工具的参数格式重新调用' }), isError: true }
      toolLog.push(`## 第 ${round + 1} 次：${action}\n参数：${String(out?.args_json || '')}\n结果${result.isError ? '（出错）' : ''}：${result.content}`)
    }
    throw new Error('查询轮次过多，已停止')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

async function testCodexConnectionExec(exePath: string, model: string, signal?: AbortSignal): Promise<string> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tab5-codex-'))
  try {
    const schema = path.join(tmp, 'schema.json')
    fs.writeFileSync(schema, JSON.stringify(outputSchema(['answer'])), 'utf8')
    const res = await runCodexTurn(exePath, '连通性测试：answer 只填「连接成功」四个字。', schema, { model, effort: 'low', signal })
    try {
      return String(JSON.parse(res.text)?.answer || res.text)
    } catch {
      return res.text
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ───────────────────────── 常驻后台服务方式 ─────────────────────────

/** 后台服务方式不兼容（这次运行内记住，之后直接用 codex exec，不再每次先试一遍） */
let serverUnsupported = ''
/** 一个问题最多跑多久 */
const SERVER_TURN_TIMEOUT_MS = 10 * 60_000

function abortError(): Error {
  const e = new Error('已停止')
  e.name = 'AbortError'
  return e
}

/** 新线程的第一条输入：之前的对话 + 这次的问题（附件里的文本 / 表格直接拼进去，图片单独作为图片输入） */
function buildServerInput(history: CodexRunInput['history'], tmpDir: string): any[] {
  const last = history[history.length - 1]
  const earlier = history.slice(0, -1)
  const fmt = (m: CodexRunInput['history'][number]) =>
    `${m.content}${(m.attachments || []).map(attachmentText).join('')}`
  const text = earlier.length
    ? `# 之前的对话\n${earlier.map((m) => `【${m.role === 'user' ? '用户' : '你之前的回答'}】\n${fmt(m)}`).join('\n\n')}\n\n# 用户现在的问题\n${last ? fmt(last) : ''}`
    : last
      ? fmt(last)
      : ''
  return [
    { type: 'text', text, text_elements: [] },
    ...writeImages(history, tmpDir).map((p) => ({ type: 'localImage', path: p })),
  ]
}

async function runViaServer(
  input: CodexRunInput,
  tmpDir: string
): Promise<{ reply: string; usage: CodexUsage; model: string }> {
  if (input.signal?.aborted) throw abortError()
  try {
    await codexAppServer.ensure(input.exePath)
  } catch (err: any) {
    throw err instanceof CodexProtocolError ? err : new CodexProtocolError(err?.message || String(err))
  }
  let th: any
  try {
    th = await codexAppServer.request('thread/start', {
      cwd: workDir(),
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ephemeral: true,
      ...(input.model ? { model: input.model } : {}),
      baseInstructions:
        `${input.system}\n\n# 工作方式\n你不能执行命令、读写文件或上网，只能调用提供给你的工具查数据；数字必须来自工具结果，不要编造。` +
        `互不依赖的查询可以同时调用多个工具。查完后直接给用户最终回答。`,
      dynamicTools: input.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.inputSchema })),
    })
  } catch (err: any) {
    throw new CodexProtocolError(`Codex 后台服务不支持自定义工具：${err?.message || err}`)
  }
  const threadId = String(th?.thread?.id || '')
  if (!threadId) throw new CodexProtocolError('Codex 后台服务没有返回会话 ID')
  const model = String(th?.model || input.model || 'Codex 默认模型')
  const usage: CodexUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const maxCalls = Math.max(1, input.maxRounds) * 2
  let calls = 0
  let reply = ''
  let lastError = ''
  let turnId = ''

  try {
    const turn = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        void interrupt()
        reject(new Error(`Codex 超过 ${SERVER_TURN_TIMEOUT_MS / 60_000} 分钟没有答完`))
      }, SERVER_TURN_TIMEOUT_MS)
      const interrupt = () =>
        turnId ? codexAppServer.request('turn/interrupt', { threadId, turnId }).catch(() => {}) : Promise.resolve()
      const onAbort = () => {
        void interrupt()
        reject(abortError())
      }
      const done = () => {
        clearTimeout(timer)
        input.signal?.removeEventListener('abort', onAbort)
      }
      input.signal?.addEventListener('abort', onAbort)
      codexAppServer.listen(threadId, {
        onNotification: (method, params) => {
          if (method === 'item/completed' && params?.item?.type === 'agentMessage') reply = String(params.item.text || reply)
          else if (method === 'thread/tokenUsage/updated' && params?.tokenUsage?.total) {
            const t = params.tokenUsage.total
            usage.inputTokens = Number(t.inputTokens || 0)
            usage.cacheReadTokens = Number(t.cachedInputTokens || 0)
            usage.cacheWriteTokens = Number(t.cacheWriteInputTokens || 0)
            usage.outputTokens = Number(t.outputTokens || 0) + Number(t.reasoningOutputTokens || 0)
          } else if (method === 'error' && params?.error?.message && !params.willRetry) lastError = String(params.error.message)
          else if (method === 'turn/completed') {
            done()
            resolve(params.turn)
          } else if (method === '__exit__') {
            done()
            reject(new Error(String(params?.message || 'Codex 后台服务已退出')))
          }
        },
        onToolCall: async (params) => {
          calls++
          const name = String(params?.tool || '')
          if (calls > maxCalls) return { text: '查询次数已用完：请根据已经查到的结果直接作答，数据不够的地方直说。', success: false }
          const args = params?.arguments
          if (!input.validateToolInput(name, args)) return { text: `${name} 的参数不对，请按参数格式重新调用`, success: false }
          const r = await input.runTool(name, args)
          return { text: r.content, success: !r.isError }
        },
      })
      codexAppServer
        .request('turn/start', {
          threadId,
          input: buildServerInput(input.history, tmpDir),
          ...(input.effort ? { effort: EFFORT_FLAG[input.effort] } : {}),
        })
        .then((r: any) => {
          turnId = String(r?.turn?.id || '')
          if (input.signal?.aborted) void interrupt()
        })
        .catch((err: any) => {
          done()
          reject(new Error(`Codex 开始回答失败：${err?.message || err}`))
        })
    })
    const status = String(turn?.status || '')
    if (status === 'failed') {
      const msg = String(turn?.error?.message || lastError || 'Codex 回答失败')
      const hint = /login|auth|401|unauthori/i.test(msg) ? '（请打开 Codex 桌面版确认已登录 ChatGPT）' : ''
      throw new Error(`${msg}${hint}`)
    }
    if (status === 'interrupted') throw abortError()
    if (!reply.trim()) throw new Error(lastError || 'Codex 没有给出回答')
    return { reply, usage, model }
  } finally {
    codexAppServer.unlisten(threadId)
    codexAppServer.request('thread/unsubscribe', { threadId }).catch(() => {})
  }
}

/** 分析：优先常驻后台服务，接口不兼容时退回每步一次 codex exec */
export async function runCodexAnalysis(input: CodexRunInput): Promise<{ reply: string; usage: CodexUsage; model: string }> {
  if (!serverUnsupported) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tab5-codex-'))
    try {
      return await runViaServer(input, tmp)
    } catch (err: any) {
      if (!(err instanceof CodexProtocolError)) throw err
      serverUnsupported = err.message
      console.warn('[codex] 后台服务方式不可用，改用 codex exec：', err.message)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
  return runCodexAnalysisExec(input)
}

export async function testCodexConnection(exePath: string, model: string, signal?: AbortSignal): Promise<string> {
  if (!serverUnsupported) {
    try {
      const res = await runCodexAnalysis({
        exePath,
        model,
        effort: 'low',
        system: '你是连通性测试助手。',
        history: [{ role: 'user', content: '只回复「连接成功」四个字' }],
        tools: [],
        maxRounds: 1,
        signal,
        runTool: async () => ({ content: '', isError: true }),
        validateToolInput: (_n, i): i is Record<string, unknown> => !!i,
      })
      return `${res.reply}（${serverUnsupported ? 'codex exec 方式' : `常驻后台服务 · ${res.model}`}）`
    } catch (err) {
      if (!serverUnsupported) throw err
    }
  }
  return `${await testCodexConnectionExec(exePath, model, signal)}（codex exec 方式）`
}