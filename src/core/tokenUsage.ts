import type { DailyTokenUsage, TokenUsage } from './types'

interface OpenAITokenUsageShape {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export function estimateTokenUsage(input: unknown, output: unknown, model?: string): TokenUsage {
  const promptTokens = estimateTokenCount(input)
  const completionTokens = estimateTokenCount(output)
  return {
    source: 'estimated',
    model,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  }
}

export function normalizeOpenAITokenUsage(
  usage: OpenAITokenUsageShape | null | undefined,
  model?: string,
): TokenUsage | undefined {
  if (!usage || usage.total_tokens === undefined) {
    return undefined
  }

  const promptTokens = usage.prompt_tokens ?? 0
  const completionTokens = usage.completion_tokens ?? Math.max(usage.total_tokens - promptTokens, 0)
  return {
    source: 'openai',
    model,
    promptTokens,
    completionTokens,
    totalTokens: usage.total_tokens,
  }
}

export function describeTokenUsage(usage: DailyTokenUsage | undefined): string {
  if (!usage) {
    return ''
  }
  if (usage.source === 'coding_tools') {
    return `token ${formatTokenCount(usage.allTokens)}`
  }
  const prefix = usage.source === 'estimated' ? '约 ' : ''
  return `${prefix}token ${formatTokenCount(usage.totalTokens)}`
}

export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) {
    return `${trimFixed(count / 1_000_000)}m`
  }
  if (count >= 1000) {
    return `${trimFixed(count / 1000)}k`
  }
  return String(count)
}

function estimateTokenCount(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  if (!text.trim()) {
    return 0
  }
  const cjkCount = text.match(/[\u3400-\u9fff]/g)?.length ?? 0
  const nonCjkCount = text.length - cjkCount
  return Math.max(1, Math.ceil(cjkCount * 1.1 + nonCjkCount / 4))
}

function trimFixed(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '')
}
