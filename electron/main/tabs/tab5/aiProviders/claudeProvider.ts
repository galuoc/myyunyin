import Anthropic from '@anthropic-ai/sdk'

/**
 * Tab5「AI 数据分析」的 Claude 实现：官方 SDK + 手动工具调用循环（流式 + finalMessage）。
 * - 自适应思考 + effort（按接口设置的推理强度，默认 high）：数据分析需要多步推理
 * - 系统提示（含表结构）较大，开启自动提示缓存，多轮查库时只有新增部分按全价计费
 * - Opus 5.5 / Sonnet 5.5 / Fable 5.1 开启服务端拒答回退（fallbacks: "default"），被安全分类器拒绝时自动换模型重跑
 */

// 支持服务端拒答回退的模型（Haiku 5.5 没有服务端回退）
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1'])
const MAX_TOKENS = 64_000
// 工具参数在流式中途被截断成非法 JSON 时，同一轮最多重发的次数
const MAX_JSON_RETRIES = 2

export interface ClaudeToolDef {
  name: string
  description: string
  inputSchema: Anthropic.Beta.BetaTool['input_schema']
}

export interface ClaudeUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface ClaudeAttachment {
  name: string
  kind: 'image' | 'pdf' | 'text'
  mediaType: string
  data: string
}

export interface ClaudeRunInput {
  apiKey: string
  model: string
  system: string
  history: { role: 'user' | 'assistant'; content: string; attachments?: ClaudeAttachment[] }[]
  tools: ClaudeToolDef[]
  maxRounds: number
  /** 推理强度（Claude 现有模型都支持 low ~ max） */
  effort?: 'low' | 'medium' | 'high' | 'max'
  signal?: AbortSignal
  /** 执行一次工具调用；input 已校验为对象 */
  runTool: (name: string, input: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>
  /** 校验模型给出的工具参数是否完整（流式工具参数服务端不再校验） */
  validateToolInput: (name: string, input: unknown) => input is Record<string, unknown>
}

/** 把 SDK 的类型化异常转成中文提示，从具体到宽泛逐个判断 */
function describeClaudeError(err: unknown): Error {
  if (err instanceof Anthropic.APIUserAbortError) {
    const e = new Error('已停止')
    e.name = 'AbortError'
    return e
  }
  if (err instanceof Anthropic.AuthenticationError) return new Error('Claude API Key 无效（401），请检查后重新填写')
  if (err instanceof Anthropic.PaymentRequiredError) return new Error('Anthropic 账户余额不足（402），请到 Console 的 Billing 页面充值')
  if (err instanceof Anthropic.PermissionDeniedError) return new Error(`当前 Key 无权使用该模型（403）：${err.message}`)
  if (err instanceof Anthropic.NotFoundError) return new Error(`模型不存在或当前账号不可用（404）：${err.message}`)
  if (err instanceof Anthropic.RateLimitError) return new Error('请求过于频繁或超出账户额度（429），请稍后再试或检查 Console 的用量限制')
  if (err instanceof Anthropic.OverloadedError || err instanceof Anthropic.ServiceUnavailableError) {
    return new Error('Claude 服务繁忙，请稍后再试')
  }
  if (err instanceof Anthropic.BadRequestError) return new Error(`请求参数错误（400）：${err.message}`)
  if (err instanceof Anthropic.APIConnectionError) return new Error('无法连接 Anthropic 服务器，请检查网络或代理设置')
  if (err instanceof Anthropic.APIError) return new Error(`Claude 接口返回 HTTP ${err.status ?? '-'}：${err.message}`)
  return err instanceof Error ? err : new Error(String(err))
}

/** 带附件的用户消息：附件块放在问题文字之前 */
function toMessageParam(m: ClaudeRunInput['history'][number]): Anthropic.Beta.BetaMessageParam {
  if (m.role !== 'user' || !m.attachments?.length) return { role: m.role, content: m.content }
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = m.attachments.map((a) => {
    if (a.kind === 'image') {
      return {
        type: 'image',
        source: { type: 'base64', media_type: a.mediaType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp', data: a.data },
      }
    }
    if (a.kind === 'pdf') {
      return { type: 'document', title: a.name, source: { type: 'base64', media_type: 'application/pdf', data: a.data } }
    }
    return { type: 'text', text: `附件《${a.name}》内容：\n${a.data}` }
  })
  blocks.push({ type: 'text', text: m.content })
  return { role: 'user', content: blocks }
}

function textOf(msg: Anthropic.Beta.BetaMessage): string {
  return msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

function addUsage(total: ClaudeUsage, msg: Anthropic.Beta.BetaMessage) {
  total.inputTokens += msg.usage.input_tokens || 0
  total.outputTokens += msg.usage.output_tokens || 0
  total.cacheReadTokens += msg.usage.cache_read_input_tokens || 0
  total.cacheWriteTokens += msg.usage.cache_creation_input_tokens || 0
}

export async function runClaudeAnalysis(
  input: ClaudeRunInput
): Promise<{ reply: string; model: string; usage: ClaudeUsage }> {
  const client = new Anthropic({ apiKey: input.apiKey })
  const usage: ClaudeUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const tools: Anthropic.Beta.BetaTool[] = input.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
    strict: true,
    eager_input_streaming: true,
  }))
  const messages: Anthropic.Beta.BetaMessageParam[] = input.history.map(toMessageParam)
  const withFallback = FALLBACK_MODELS.has(input.model)
  let servedModel = input.model
  let jsonRetries = 0

  try {
    for (let round = 0; round < input.maxRounds; round++) {
      const isLastRound = round === input.maxRounds - 1
      const stream = client.beta.messages.stream(
        {
          model: input.model,
          max_tokens: MAX_TOKENS,
          system: input.system,
          // 自动缓存最后一个可缓存块：每一轮都复用上一轮的前缀（系统提示 + 已有查询结果）
          cache_control: { type: 'ephemeral' },
          thinking: { type: 'adaptive' },
          output_config: { effort: input.effort ?? 'high' },
          // 最后一轮不再允许调用工具，让模型基于已有结果作答；没有工具（纯文字分析）时两个都不传
          ...(tools.length
            ? { tools, tool_choice: isLastRound ? ({ type: 'none' } as const) : ({ type: 'auto' } as const) }
            : {}),
          messages,
          ...(withFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        },
        { signal: input.signal }
      )

      let msg: Anthropic.Beta.BetaMessage
      try {
        msg = await stream.finalMessage()
        jsonRetries = 0
      } catch (err) {
        // 只有工具参数无法解析时才重发本轮，接口错误直接抛出
        if (err instanceof Anthropic.APIError || jsonRetries++ >= MAX_JSON_RETRIES) throw err
        round--
        continue
      }
      addUsage(usage, msg)
      servedModel = msg.model || servedModel

      if (msg.stop_reason === 'refusal') {
        const category = msg.stop_details?.category
        throw new Error(`Claude 拒绝回答这个问题${category ? `（类别：${category}）` : ''}，请换一种问法`)
      }
      if (msg.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: msg.content })
        continue
      }

      const toolUses = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
      if (toolUses.length === 0) {
        if (msg.stop_reason === 'max_tokens') throw new Error('回答超出长度上限被截断，请把问题拆小一些再问')
        return { reply: textOf(msg), model: servedModel, usage }
      }
      // 工具参数在 max_tokens 处被截断时可能解析成残缺对象，不能执行
      if (msg.stop_reason === 'max_tokens') throw new Error('查询语句生成到一半超出长度上限，请把问题拆小一些再问')

      // 本轮输出（含思考块）原样追加，保持对话只增不改
      messages.push({ role: 'assistant', content: msg.content })
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = []
      for (const tu of toolUses) {
        if (!input.validateToolInput(tu.name, tu.input)) {
          results.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            is_error: true,
            content: JSON.stringify({ INVALID_JSON: JSON.stringify(tu.input) }),
          })
          continue
        }
        const res = await input.runTool(tu.name, tu.input)
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: res.content, is_error: res.isError })
      }
      // 同一轮的所有工具结果放在同一条 user 消息里
      messages.push({ role: 'user', content: results })
    }
    throw new Error('查询轮次过多，已停止')
  } catch (err) {
    throw describeClaudeError(err)
  }
}

export async function testClaudeConnection(apiKey: string, model: string, signal?: AbortSignal): Promise<string> {
  const client = new Anthropic({ apiKey })
  try {
    const msg = await client.messages.create(
      {
        model,
        max_tokens: 1024,
        output_config: { effort: 'low' },
        messages: [{ role: 'user', content: '只回复「连接成功」四个字' }],
      },
      { signal }
    )
    if (msg.stop_reason === 'refusal') return '（模型拒答，但连接正常）'
    return msg.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()
  } catch (err) {
    throw describeClaudeError(err)
  }
}
