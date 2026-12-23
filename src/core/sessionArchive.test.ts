import { describe, expect, test } from 'vitest'
import { buildArchiveArtifacts, buildSupersedeCandidates, classifyMemoryCandidate, pruneTransientArchiveArtifacts, rankSessionFacts, selectMemoryCandidates } from './sessionArchive'
import type { ArchiveFact } from './sessionArchive'
import type { AgentConfig } from './config'
import type { QaRecord } from './types'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const record = (assistantSummary: string): QaRecord => ({ id: 'r1', date: '2026-08-05', tool: 'codex', sessionId: 's1', sourcePath: '/tmp/s1', startedAt: '2026-08-05T10:00:00.000Z', endedAt: '2026-08-05T11:00:00.000Z', userSummary: '处理问题', assistantSummary, usefulness: 'useful', usefulnessReason: '命中规则', decisionMethod: 'rules', evidence: [], tokenUsage: { inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, reportedTotalTokens: 0, allTokens: 1 }, includedInReport: true })

describe('sessionArchive', () => {
  test('classifies reproducible API facts with a stable source-derived id', () => {
    const candidate = classifyMemoryCandidate(record('确认接口 GET /api/report 返回日报记录。'), 'demo')
    expect(candidate).toMatchObject({ collection: 'apis', type: 'api', project: 'demo', sourceSessionId: 's1' })
    expect(candidate?.id).toMatch(/^demo-api-2026-08-05-/)
  })

  test('does not archive non-useful records', () => {
    expect(classifyMemoryCandidate({ ...record('收到'), usefulness: 'not_useful' }, 'demo')).toBeUndefined()
  })

  test('keeps generic progress only in the daily brief, not in permanent memory', () => {
    expect(classifyMemoryCandidate(record('已完成页面样式调整并通过构建。'), 'demo')).toBeUndefined()
  })

  test('only queues explainable cross-date supersede candidates without changing fact status', () => {
    const previous: ArchiveFact = {
      id: 'old', project: 'demo', fact: '登录流程阻塞，src/login.ts 需要修复并完成验证。', status: 'blocked', asOf: '2026-08-04T11:00:00.000Z', sourceSessionId: 'session-1', sourceTime: '2026-08-04T11:00:00.000Z', modifiedPaths: ['src/login.ts'], confidence: 'high',
    }
    const current: ArchiveFact = {
      id: 'new', project: 'demo', fact: '登录流程已修复，src/login.ts 已完成回归验证。', status: 'active', asOf: '2026-08-05T11:00:00.000Z', sourceSessionId: 'session-1', sourceTime: '2026-08-05T11:00:00.000Z', modifiedPaths: ['src/login.ts'], confidence: 'high',
    }
    const unrelated: ArchiveFact = {
      ...previous, id: 'unrelated', project: 'other', sourceSessionId: 'session-2', asOf: '2026-08-04T12:00:00.000Z', sourceTime: '2026-08-04T12:00:00.000Z',
    }
    const unrelatedSameSession: ArchiveFact = {
      ...previous, id: 'same-session-unrelated', fact: '部署监控指标需要补充告警。', modifiedPaths: ['src/monitor.ts'],
    }
    const candidates = buildSupersedeCandidates('2026-08-05', [current], [previous, unrelated, unrelatedSameSession])

    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ project: 'demo', previousFactId: 'old', currentFactId: 'new', confidence: 'high' })
    expect(candidates[0].score).toBeGreaterThanOrEqual(0.86)
    expect(previous.status).toBe('blocked')
    expect(current.status).toBe('active')
  })

  test('searches only active and blocked facts, never superseded audit facts', () => {
    const active: ArchiveFact = { id: 'active', project: 'demo', fact: '登录流程已修复并完成回归验证。', status: 'active', asOf: '2026-08-05T11:00:00.000Z', sourceSessionId: 's1', sourceTime: '2026-08-05T11:00:00.000Z', modifiedPaths: [], confidence: 'high' }
    const blocked: ArchiveFact = { ...active, id: 'blocked', fact: '登录流程鉴权失败，需要继续处理。', status: 'blocked', asOf: '2026-08-05T10:00:00.000Z' }
    const superseded: ArchiveFact = { ...active, id: 'superseded', fact: '登录流程尚未完成。', status: 'superseded', asOf: '2026-08-04T10:00:00.000Z' }
    const results = rankSessionFacts('登录流程状态', [active, blocked, superseded], 'demo', 3)

    expect(results.map((result) => result.fact.id)).toEqual(expect.arrayContaining(['active', 'blocked']))
    expect(results.every((result) => result.fact.status !== 'superseded')).toBe(true)
  })

  test('caps permanent memory per project and type without dropping the daily brief source records', () => {
    const candidates = Array.from({ length: 4 }, (_, index) => classifyMemoryCandidate(record(`接口 API 返回值错误 ${index}`), 'demo')!)
    expect(selectMemoryCandidates(candidates)).toHaveLength(3)
  })

  test('renders only useful final conclusions in the main archive and isolates raw records', () => {
    const completed = record('已修复登录问题，构建通过、回归通过。')
    const duplicate = { ...completed, id: 'r2', endedAt: '2026-08-05T12:00:00.000Z' }
    const greeting = { ...record('你好！有什么想一起处理的吗？'), id: 'r3', usefulness: 'not_useful' as const, includedInReport: false }
    const temporary = { ...record('已完成临时验证，测试通过。'), id: 'r4', sessionId: 'tmp-session' }
    const blockedAfterTest = { ...record('测试通过，但仍因鉴权失败无法发布。'), id: 'r5', sessionId: 'blocked-session' }
    const testOnly = { ...record('测试通过。'), id: 'r6', sessionId: 'test-only-session' }
    const notStarted = { ...record('尚未执行实际落地。'), id: 'r7', endedAt: '2026-08-05T10:30:00.000Z' }
    const artifacts = buildArchiveArtifacts('2026-08-05', [
      { project: 'demo', record: completed, section: '已验证方案' },
      { project: 'demo', record: duplicate, section: '已验证方案' },
      { project: 'demo', record: greeting, section: '其他有效结论' },
      { project: 'tmp.example', record: temporary, section: '已验证方案' },
      { project: 'demo', record: blockedAfterTest, section: '风险与待办' },
      { project: 'demo', record: notStarted, section: '风险与待办' },
      { project: 'demo', record: testOnly, section: '已验证方案' },
    ], 1)

    expect(artifacts.summaryCount).toBe(6)
    expect(artifacts.summaryMarkdown).toContain('## demo')
    expect(artifacts.summaryMarkdown).toContain('### 已验证方案')
    expect(artifacts.summaryMarkdown).toContain('### 风险与待办')
    expect(artifacts.summaryMarkdown.indexOf('测试通过，但仍因鉴权失败无法发布')).toBeGreaterThan(artifacts.summaryMarkdown.indexOf('### 风险与待办'))
    expect(artifacts.summaryMarkdown).toContain('尚未执行实际落地')
    expect(artifacts.summaryMarkdown).toContain('## 待人工归属')
    expect(artifacts.facts).toHaveLength(5)
    expect(artifacts.facts.filter((fact) => fact.status === 'superseded')).toHaveLength(0)
    expect(artifacts.indexMarkdown).toContain('你好！有什么想一起处理')
    expect(artifacts.facts.some((fact) => fact.status === 'blocked' && fact.fact.includes('鉴权失败'))).toBe(true)
    expect(artifacts.facts.some((fact) => fact.status === 'blocked' && fact.fact.includes('尚未执行实际落地'))).toBe(true)
    expect(artifacts.facts.some((fact) => fact.project === 'tmp.example')).toBe(false)
    expect(artifacts.factsMarkdown).toContain('AI 默认只读取 `active` 和 `blocked` 事实')
    expect(artifacts.factsMarkdown).not.toContain('status: superseded')
    expect(artifacts.solutions).toHaveLength(0)
    expect(artifacts.facts.every((fact) => fact.verificationState === 'unverified' && fact.confidence === 'medium')).toBe(true)
    expect(artifacts.solutionsMarkdown).toContain('跨环境复用必须重新验证')
    expect(artifacts.solutionsMarkdown).not.toContain('鉴权失败')
    expect(artifacts.solutionsMarkdown).not.toContain('测试通过。')
  })

  test('prunes only transient archive artifacts older than the configured retention period', async () => {
    const root = join(tmpdir(), `archive-retention-${Date.now()}`)
    const vault = join(root, 'vault')
    const dataDir = join(root, 'data')
    const factsDir = join(dataDir, 'agent-memory', 'facts')
    const candidatesDir = join(dataDir, 'agent-memory', 'supersede-candidates')
    const notesDir = join(vault, '30 经验沉淀', '会话纪要')
    await Promise.all([mkdir(factsDir, { recursive: true }), mkdir(candidatesDir, { recursive: true }), mkdir(notesDir, { recursive: true })])
    await Promise.all([
      writeFile(join(factsDir, '2026-08-01.audit.json'), '{}'),
      writeFile(join(factsDir, '2026-07-01.audit.json'), '{}'),
      writeFile(join(factsDir, '2026-07-01.json'), '{}'),
      writeFile(join(candidatesDir, '2026-07-01.json'), '{}'),
      writeFile(join(notesDir, '2026-07-01-全项目-Agent会话索引.md'), 'raw'),
      writeFile(join(notesDir, '2026-07-01-全项目-Agent沟通纪要.md'), 'summary'),
    ])

    const result = await pruneTransientArchiveArtifacts({ dataDir, obsidianVault: vault, archiveTransientRetentionDays: 30 } as AgentConfig, '2026-08-01')

    expect(result.removedFiles).toHaveLength(3)
    await expect(readFile(join(factsDir, '2026-08-01.audit.json'), 'utf8')).resolves.toBe('{}')
    await expect(readFile(join(factsDir, '2026-07-01.json'), 'utf8')).resolves.toBe('{}')
    await expect(readFile(join(notesDir, '2026-07-01-全项目-Agent沟通纪要.md'), 'utf8')).resolves.toBe('summary')
  })
})
