import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AgentConfig } from './config'
import { createKnowledgeClassifier, validateKnowledgeClassificationResponse, type KnowledgeClassifierRequest, type KnowledgeClassificationDecision } from './knowledgeClassifier'
const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true }))) })
const config = { llmModel: 'deepseek-flash', llmBaseUrl: 'https://api.deepseek.com/v1', llmTimeoutMs: 1000, llmApiKey: 'isolated-test-key' } as AgentConfig
function request(): KnowledgeClassifierRequest {
  const userText = 'alert-agent告警接口需要排查'
  const assistantText = '仍需验证实际结果'
  return { projects: [{ project: 'alert-agent', scope: 'work' }, { project: '个人知识体系', scope: 'personal' }], samples: [{ id: 'item-1', userText, assistantText,
    source: { date: '2026-10-23', sessionId: 'session', turnId: 'turn', sourcePath: '/isolated/sessions/source.jsonl', sourceContentHash: createHash('sha256').update(JSON.stringify([userText, assistantText])).digest('hex') } }] }
}
function decision(req = request(), overrides: Partial<KnowledgeClassificationDecision> = {}): KnowledgeClassificationDecision { return { id: req.samples[0].id, sourceContentHash: req.samples[0].source.sourceContentHash,
  action: 'classify', confidence: 'high', scope: 'work', project: 'alert-agent', reason: '用户明确提到告警项目排查', evidenceQuotes: ['alert-agent告警接口'], ...overrides } }
async function options() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-classifier-')); directories.push(root)
  const promptPath = join(root, 'policy.md'); const body = '隔离测试策略，仅用于校验输入输出，不连接真实服务。'
  await writeFile(promptPath, body)
  return { promptPath, promptSha256: createHash('sha256').update(body).digest('hex') }
}
describe('knowledgeClassifier 隔离模型适配', () => {
  test('绑定完整提示词哈希、沿用模型且禁用DeepSeek思考，无工具调用', async () => {
    const opts = await options(); const req = request()
    const complete = vi.fn(async () => ({ content: JSON.stringify({ decisions: [decision(req)] }), finishReason: 'stop' }))
    const classify = createKnowledgeClassifier(config, opts, { complete })
    expect(await classify(req)).toEqual([decision(req)])
    expect(complete).toHaveBeenCalledTimes(1)
    const [payload, signal] = complete.mock.calls[0] as unknown as [{ model: string; thinking: unknown; messages: unknown[]; tools?: unknown }, AbortSignal]
    expect(payload).toHaveProperty('max_tokens', 4096); expect(payload.model).toBe('deepseek-flash'); expect(payload.thinking).toEqual({ type: 'disabled' }); expect(payload.tools).toBeUndefined()
    expect(payload.messages).toHaveLength(2); expect(signal.aborted).toBe(true)
  })
  test('未知、重复、缺失、错误哈希、伪造引文、额外字段和越域全部拒绝', () => {
    const req = request()
    for (const decisions of [[], [decision(), decision()], [decision(req, { id: 'unknown' })], [decision(req, { sourceContentHash: 'b'.repeat(64) })],
      [decision(req, { evidenceQuotes: ['不存在于原文'] })], [decision(req, { project: '第三项目' })], [decision(req, { scope: 'personal' })], [{ ...decision(), taskState: 'completed' }]]) {
      expect(() => validateKnowledgeClassificationResponse({ decisions }, req)).toThrow()
    }
    expect(() => validateKnowledgeClassificationResponse({ decisions: [decision()], unknown: true }, req)).toThrow()
  })
  test('非高置信建议只降级待分类，defer不能携带范围', () => {
    expect(validateKnowledgeClassificationResponse({ decisions: [decision(request(), { confidence: 'medium' })] }, request())[0]).toMatchObject({ action: 'defer', project: null, scope: null })
    expect(() => validateKnowledgeClassificationResponse({ decisions: [decision(request(), { action: 'defer' })] }, request())).toThrow()
  })
  test('只有继续等短泛词引文不能凭high分类，主题明确的完整引文仍可用', () => {
    const req = request(); req.samples[0].userText = '继续'; req.samples[0].assistantText = 'alert-agent告警接口需要排查'
    req.samples[0].source.sourceContentHash = createHash('sha256').update(JSON.stringify(['继续', req.samples[0].assistantText])).digest('hex')
    expect(validateKnowledgeClassificationResponse({ decisions: [decision(req, { evidenceQuotes: ['继续'] })] }, req)[0]).toMatchObject({ action: 'defer', project: null, scope: null })
    expect(validateKnowledgeClassificationResponse({ decisions: [decision(req, { evidenceQuotes: ['alert-agent告警接口'] })] }, req)[0].action).toBe('classify')
  })

  test('提示词变化、完整输入超长和正文哈希不符在请求前失败', async () => {
    const opts = await options(); const complete = vi.fn()
    await expect(createKnowledgeClassifier(config, { ...opts, promptSha256: 'a'.repeat(64) }, { complete })(request())).rejects.toThrow('哈希')
    await expect(createKnowledgeClassifier(config, { ...opts, maxInputChars: 1 }, { complete })(request())).rejects.toThrow('未截断')
    const changed = request(); changed.samples[0].userText += '变更'
    await expect(createKnowledgeClassifier(config, opts, { complete })(changed)).rejects.toThrow('哈希')
    expect(complete).not.toHaveBeenCalled()
  })
  test('超时真的Abort并有界返回，截断/工具/坏JSON失败，不返回占位', async () => {
    const opts = await options(); let signal: AbortSignal | undefined
    const classify = createKnowledgeClassifier(config, { ...opts, timeoutMs: 20 }, { complete: async (_body, s) => { signal = s; return new Promise(() => undefined) } })
    await expect(classify(request())).rejects.toThrow('超时'); expect(signal?.aborted).toBe(true)
    for (const response of [{ content: '{}', finishReason: 'length' }, { content: '{}', finishReason: 'stop', toolCalls: [{}] }, { content: 'bad json', finishReason: 'stop' }, { content: ' '.repeat(65_537), finishReason: 'stop' }]) {
      await expect(createKnowledgeClassifier(config, opts, { complete: async () => response })(request())).rejects.toThrow()
    }
  })
  test('模型错误只输出安全错误类别，不回显密钥或原始错误正文', async () => {
    const opts = await options()
    const classify = createKnowledgeClassifier(config, opts, { complete: async () => { throw Object.assign(new Error('isolated-test-key secret payload'), { status: 429 }) } })
    await expect(classify(request())).rejects.toThrow('HTTP 429')
    await expect(classify(request())).rejects.not.toThrow('isolated-test-key')
  })
})
