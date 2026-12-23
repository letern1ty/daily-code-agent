import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import OpenAI from 'openai'
import type { AgentConfig } from './config'
import type { KnowledgeSourceInput } from './knowledgeSessionDiscovery'

export const KNOWLEDGE_CLASSIFIER_POLICY_VERSION = 'knowledge-background-v1'
export const KNOWLEDGE_CLASSIFIER_MAX_SOURCE_CHARS = 16_000
export interface KnowledgeClassifierSample {
  id: string
  source: KnowledgeSourceInput
  userText: string
  assistantText: string
}
export interface KnowledgeClassifierRequest {
  projects: Array<{ project: string; scope: 'work' | 'personal' }>
  samples: KnowledgeClassifierSample[]
}
export interface KnowledgeClassificationDecision {
  id: string
  sourceContentHash: string
  action: 'classify' | 'defer' | 'reject'
  scope: 'work' | 'personal' | null
  project: string | null
  confidence: 'high' | 'medium' | 'low'
  reason: string
  evidenceQuotes: string[]
}
export type KnowledgeClassifier = (request: KnowledgeClassifierRequest) => Promise<KnowledgeClassificationDecision[]>
export interface KnowledgeClassifierOptions { promptPath: string; promptSha256: string; timeoutMs?: number; maxInputChars?: number }
export interface KnowledgeClassifierCompletionRequest {
  model: string
  messages: Array<{ role: 'system' | 'user'; content: string }>
  response_format: { type: 'json_object' }
  max_tokens: 4096
  thinking?: { type: 'disabled' }
}
export interface KnowledgeClassifierDependencies {
  complete?: (request: KnowledgeClassifierCompletionRequest, signal: AbortSignal) => Promise<{
    content: string | null; finishReason: string | null; toolCalls?: unknown[]
  }>
}

export async function readVerifiedKnowledgeClassifierPrompt(options: KnowledgeClassifierOptions): Promise<string> {
  if (!isAbsolute(options.promptPath) || !/^[a-f0-9]{64}$/.test(options.promptSha256)) throw new Error('分类提示词必须提供绝对路径和SHA256。')
  const prompt = await readFile(options.promptPath, 'utf8')
  if (createHash('sha256').update(prompt).digest('hex') !== options.promptSha256) throw new Error('分类提示词哈希不匹配。')
  if (!prompt.trim() || prompt.length > 20_000) throw new Error('分类提示词为空或超过完整输入限制。')
  return prompt
}

/** 仅请求已配置模型的JSON建议，不给工具或执行能力；运行政策只从显式绑定的真源提示词加载。 */
export function createKnowledgeClassifier(config: AgentConfig, options: KnowledgeClassifierOptions, deps: KnowledgeClassifierDependencies = {}): KnowledgeClassifier {
  const timeoutMs = options.timeoutMs ?? config.llmTimeoutMs
  const maxInputChars = options.maxInputChars ?? 200_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxInputChars) || maxInputChars < 1) throw new Error('分类模型超时或输入上限无效。')
  return async (request) => {
    const prompt = await readVerifiedKnowledgeClassifierPrompt(options)
    validateRequest(request)
    const content = JSON.stringify(request)
    if (content.length + prompt.length > maxInputChars) throw new Error('完整分类输入超过上限，未截断、未调用模型。')
    if (!deps.complete && !config.llmApiKey) throw new Error('分类模型未配置凭据，不能生成占位结论。')
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('分类模型请求超时，已取消。')) }, timeoutMs)
    })
    try {
      const payload: KnowledgeClassifierCompletionRequest = { model: config.llmModel,
        response_format: { type: 'json_object' }, max_tokens: 4096,
        messages: [{ role: 'system', content: prompt }, { role: 'user', content }],
        ...(isDeepSeek(config) ? { thinking: { type: 'disabled' } as const } : {}),
      }
      const complete = deps.complete ?? (async (body: KnowledgeClassifierCompletionRequest, signal: AbortSignal) => {
        const client = new OpenAI({ apiKey: config.llmApiKey, baseURL: config.llmBaseUrl, maxRetries: 0, timeout: timeoutMs })
        const response = await client.chat.completions.create(body, { signal })
        if (response.choices.length !== 1) throw new Error('分类模型返回多份或缺少结果。')
        const choice = response.choices[0]
        return { content: choice.message.content, finishReason: choice.finish_reason, toolCalls: choice.message.tool_calls }
      })
      let response: Awaited<ReturnType<NonNullable<KnowledgeClassifierDependencies['complete']>>>
      try { response = await Promise.race([complete(payload, controller.signal), expired]) }
      catch (error) {
        // eslint-disable-next-line preserve-caught-error -- 供应商异常可能回显凭据或原文，不透传cause。
        if (controller.signal.aborted) throw new Error('分类模型请求超时，已取消。')
        const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? `（HTTP ${error.status}）` : ''
        // eslint-disable-next-line preserve-caught-error -- 只输出HTTP类别，避免供应商原始错误泄露凭据或源正文。
        throw new Error(`分类模型请求失败${status}，未产生可应用结论。`)
      }
      if (response.finishReason !== 'stop' || response.toolCalls?.length || !response.content || Buffer.byteLength(response.content, 'utf8') > 65_536) throw new Error('分类模型返回不完整、工具调用或空结果。')
      let parsed: unknown
      try { parsed = JSON.parse(response.content) } catch { throw new Error('分类模型返回无效JSON。') }
      return validateKnowledgeClassificationResponse(parsed, request)
    } finally {
      if (timer) clearTimeout(timer)
      controller.abort()
    }
  }
}

export function validateKnowledgeClassificationResponse(value: unknown, request: KnowledgeClassifierRequest): KnowledgeClassificationDecision[] {
  validateRequest(request)
  if (!isObject(value) || Object.keys(value).some((key) => key !== 'decisions') || !Array.isArray(value.decisions) || value.decisions.length !== request.samples.length) throw new Error('分类结果条数或根结构无效。')
  const expected = new Map(request.samples.map((sample) => [sample.id, sample]))
  const seen = new Set<string>()
  return value.decisions.map((raw) => {
    const keys = ['id', 'sourceContentHash', 'action', 'scope', 'project', 'confidence', 'reason', 'evidenceQuotes']
    if (!isObject(raw) || Object.keys(raw).length !== keys.length || Object.keys(raw).some((key) => !keys.includes(key)) ||
      typeof raw.id !== 'string' || !expected.has(raw.id) || seen.has(raw.id)) throw new Error('分类决策字段、身份或重复项无效。')
    seen.add(raw.id)
    const sample = expected.get(raw.id)!
    if (raw.sourceContentHash !== sample.source.sourceContentHash || typeof raw.action !== 'string' || !['classify', 'defer', 'reject'].includes(raw.action) ||
      typeof raw.confidence !== 'string' || !['high', 'medium', 'low'].includes(raw.confidence) || typeof raw.reason !== 'string' || !raw.reason.trim() || raw.reason.length > 1_000 ||
      !Array.isArray(raw.evidenceQuotes) || raw.evidenceQuotes.length > 4 || raw.evidenceQuotes.some((quote) =>
        typeof quote !== 'string' || !quote.trim() || quote.length > 500 || (!sample.userText.includes(quote) && !sample.assistantText.includes(quote)))) throw new Error('分类决策哈希、理由或原文引文不匹配。')
    if (raw.action === 'classify') {
      if (!request.projects.some((project) => project.project === raw.project && project.scope === raw.scope) || !raw.evidenceQuotes.length) throw new Error('分类目标不在既有项目范围或缺少原文引文。')
    } else if (raw.scope !== null || raw.project !== null) throw new Error('待定或拒绝决策不能携带范围归属。')
    const decision = raw as unknown as KnowledgeClassificationDecision
    if (decision.action === 'classify' && !decision.evidenceQuotes.some((quote) => {
      const normalized = quote.replace(/[。！!，,、\s]/g, '')
      return normalized.length >= 4 && !/^(继续|继续吧|好的|收到|可以|嗯|好|同意|是的|没问题)$/.test(normalized)
    })) return { ...decision, action: 'defer', scope: null, project: null, confidence: 'low', reason: '原文引文只有短泛指或缺少主题证据，保持待分类。' }
    if (decision.action === 'classify' && decision.confidence !== 'high') return { ...decision, action: 'defer', scope: null, project: null, reason: `置信度不足，保持待分类：${decision.reason}`.slice(0, 1_000) }
    return decision
  })
}
function validateRequest(request: KnowledgeClassifierRequest) {
  if (!request || !Array.isArray(request.projects) || request.projects.length !== 2 || !Array.isArray(request.samples) || request.samples.length < 1 || request.samples.length > 5) throw new Error('分类输入仅允许两域项目与1到5条完整来源。')
  if (new Set(request.projects.map((p) => p.project)).size !== 2 || new Set(request.projects.map((p) => p.scope)).size !== 2 || request.projects.some((p) => !p.project.trim() || !['work', 'personal'].includes(p.scope))) throw new Error('分类项目范围无效。')
  if (new Set(request.samples.map((s) => s.id)).size !== request.samples.length || request.samples.some((s) => !s.id || !/^[a-f0-9]{64}$/.test(s.source.sourceContentHash) ||
    typeof s.userText !== 'string' || !s.userText.trim() || typeof s.assistantText !== 'string' || !s.source.sessionId?.trim() || !s.source.turnId?.trim() ||
    !isAbsolute(s.source.sourcePath) || !/^\d{4}-\d{2}-\d{2}$/.test(s.source.date) || createHash('sha256').update(JSON.stringify([s.userText, s.assistantText])).digest('hex') !== s.source.sourceContentHash)) throw new Error('分类样本缺少完整正文或哈希不匹配。')
}
function isObject(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function isDeepSeek(config: Pick<AgentConfig, 'llmBaseUrl' | 'llmModel'>) {
  try { return /(^|\.)deepseek\.com$/i.test(new URL(config.llmBaseUrl).hostname) && /^deepseek-/i.test(config.llmModel) } catch { return false }
}
