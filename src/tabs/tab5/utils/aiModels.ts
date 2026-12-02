import type { Tab5AiProvider, Tab5AiUsage } from '../../../types/browser'

export interface ModelPreset {
  id: string
  label: string
  /** 美元 / 每百万 token */
  input: number
  output: number
  /** 缓存命中读取单价；未给出时按输入价的 10% 估算 */
  cacheRead?: number
}

export const PROVIDERS: { id: Tab5AiProvider; label: string }[] = [
  { id: 'openai', label: 'OpenAI ChatGPT' },
  { id: 'claude', label: 'Anthropic Claude' },
]

export const OPENAI_PRESETS: ModelPreset[] = [
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', input: 8, output: 40 },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', input: 2, output: 10 },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', input: 1, output: 5 },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', input: 0.1, output: 0.5 },
]

export const CLAUDE_PRESETS: ModelPreset[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5（推荐）', input: 4, output: 20, cacheRead: 0.2 },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', input: 2, output: 10, cacheRead: 0.2 },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', input: 0.1, output: 0.5 },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1（最强）', input: 10, output: 50, cacheRead: 0.25 },
]

export const ALL_PRESETS = [...OPENAI_PRESETS, ...CLAUDE_PRESETS]

export function formatCost(model: string | undefined, usage: Tab5AiUsage | undefined): string {
  if (!usage) return ''
  const cacheRead = usage.cacheReadTokens || 0
  const cacheWrite = usage.cacheWriteTokens || 0
  const tokens =
    `输入 ${usage.inputTokens.toLocaleString('en-US')}` +
    (cacheRead ? ` + 缓存命中 ${cacheRead.toLocaleString('en-US')}` : '') +
    (cacheWrite ? ` + 写入缓存 ${cacheWrite.toLocaleString('en-US')}` : '') +
    ` / 输出 ${usage.outputTokens.toLocaleString('en-US')} tokens`
  const preset = ALL_PRESETS.find((m) => m.id === model)
  if (!preset) return `${model || ''} · ${tokens}`
  const usd =
    (usage.inputTokens * preset.input +
      cacheWrite * preset.input * 1.25 +
      cacheRead * (preset.cacheRead ?? preset.input * 0.1) +
      usage.outputTokens * preset.output) /
    1_000_000
  return `${preset.label} · ${tokens} · 约 $${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3)}`
}
