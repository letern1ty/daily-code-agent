import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import type { KnowledgeRecord } from './kbAudit'
import { applyKnowledgeFeedback, getKnowledgeContext } from './knowledgeContext'
import { getKnowledgeDashboardCatalog, getKnowledgeDashboardItem, getKnowledgeDashboardStatus, listKnowledgeDashboardItems } from './knowledgeDashboard'
import { hashLegacyKnowledgeRecord, reviewLegacyKnowledgeRecord } from './knowledgeLegacyReview'
import { runKnowledgePilot, saveKnowledgePilotConfig } from './knowledgePilot'
import type { QaRecord } from './types'
import { initializeKnowledgeRegistry } from './knowledgeRegistry'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function setup(records: KnowledgeRecord[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-dashboard-'))
  roots.push(root)
  const config = { dataDir: join(root, 'data'), obsidianVault: join(root, 'vault'), timezone: 'Asia/Shanghai' } as AgentConfig
  await saveKnowledgePilotConfig(config, { version: 1, pilotId: 'knowledge-20261023', enabled: true,
    sources: [{ scope: 'work', project: 'alert-agent', sessionIds: ['work'] },
      { scope: 'personal', project: '个人知识体系', sessionIds: ['personal'] }] })
  await initializeKnowledgeRegistry(config)
  return { root, config, records, deps: { readLegacy: async () => records } }
}
const record = (id: string, document: string, extra: Partial<KnowledgeRecord> = {}): KnowledgeRecord => ({
  collection: 'notes', id, document, metadata: { project: 'alert-agent', scope: 'work', status: 'active' }, ...extra,
})
const work = { scope: 'work' as const }

test('列表不受上下文20条上限约束，分页前统计全部有效记录，支持空查询与项目搜索', async () => {
  const { config, deps } = await setup(Array.from({ length: 37 }, (_, index) => record(`item-${index}`, `当前方案 ${index}`)))
  const page = await listKnowledgeDashboardItems(config, { ...work, offset: 20, limit: 10 }, deps)
  expect(page).toMatchObject({ status: 'ready', total: 37, offset: 20, limit: 10, coverage: 'pilot-registry' })
  expect(page.items).toHaveLength(10)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: 'ALERT-AGENT', limit: 100 }, deps)).items).toHaveLength(37)
  expect((await getKnowledgeContext(config, { ...work, query: 'alert-agent' }, deps)).items).toHaveLength(0)
  expect(await getKnowledgeDashboardStatus(config)).toEqual({ status: 'ready', rollout: 'pilot', globalEnabled: false,
    projects: [{ project: 'alert-agent', scope: 'work' }, { project: '个人知识体系', scope: 'personal' }] })
})
test('更正后只搜索当前内容，撤出详情不回退原文，同原始ID不同collection不碰撞', async () => {
  const { config, records, deps } = await setup([record('shared:id/中文', '旧词无限并发'),
    record('shared:id/中文', '另一集合保留方案', { collection: 'decisions' })])
  const first = (await listKnowledgeDashboardItems(config, { ...work, q: '旧词' }, deps)).items[0]
  const second = (await listKnowledgeDashboardItems(config, { ...work, q: '另一集合' }, deps)).items[0]
  expect(first.id).not.toBe(second.id)
  await applyKnowledgeFeedback(config, { ...work, targetId: first.id, utterance: '这条改成：新词限流队列' }, deps)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '旧词' }, deps)).total).toBe(0)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '新词' }, deps)).items[0].verification).toBe('user_corrected')
  expect((await getKnowledgeDashboardItem(config, { ...work, id: first.id }, deps)).record.text).toBe('新词限流队列')
  await applyKnowledgeFeedback(config, { ...work, targetId: first.id, utterance: '忘记这条记录' }, deps)
  await expect(getKnowledgeDashboardItem(config, { ...work, id: first.id }, deps)).rejects.toMatchObject({ statusCode: 404 })
  expect((await getKnowledgeDashboardItem(config, { ...work, id: second.id }, deps)).record.text).toBe('另一集合保留方案')
  expect(records[0].document).toBe('旧词无限并发')
})
test('范围补证只展示为历史参考，跨域不漏出，源改变补证即失效', async () => {
  const historical = record('legacy', '历史方案尚待验证', { metadata: { project: '通用' } })
  const { root, config, records, deps } = await setup([historical])
  const evidence = join(root, 'evidence.md')
  await writeFile(evidence, 'alert-agent历史范围证据')
  await reviewLegacyKnowledgeRecord(config, { collection: 'notes', id: historical.id,
    sourceContentHash: hashLegacyKnowledgeRecord(historical), scope: 'work', project: 'alert-agent', quality: 'complete',
    reason: '完整旧资料与本机项目证据明确指向alert-agent，只补范围保持历史身份。',
    evidence: [{ path: evidence, sha256: createHash('sha256').update(await readFile(evidence)).digest('hex') }], expectedRevision: 0 }, deps)
  const result = await listKnowledgeDashboardItems(config, work, deps)
  expect(result.items[0]).toMatchObject({ verification: 'historical_reference', scopeReview: { revision: 1 } })
  await expect(getKnowledgeDashboardItem(config, { scope: 'personal', id: result.items[0].id }, deps)).rejects.toMatchObject({ statusCode: 404 })
  records[0].document = '改过原始方案'
  expect((await listKnowledgeDashboardItems(config, work, deps)).total).toBe(0)
})
test('撤出、过期、失效标志均不进入当前列表，坏覆盖层拒绝raw回退', async () => {
  const { config, deps } = await setup([record('archived', '归档', { metadata: { status: 'archived', project: 'alert-agent', scope: 'work' } }),
    record('withdrawn', '撤出', { metadata: { status: 'active', project: 'alert-agent', scope: 'work', withdrawnAt: '2026-01-01' } }),
    record('expired', '过期', { metadata: { status: 'active', project: 'alert-agent', scope: 'work', expiresAt: '2000-01-01' } }), record('active', '有效')])
  expect((await listKnowledgeDashboardItems(config, work, deps)).items.map(item => item.source.id)).toEqual(['active'])
  await writeFile(join(config.dataDir, 'knowledge-context', 'overrides.json'), '{broken')
  await expect(listKnowledgeDashboardItems(config, work, deps)).rejects.toMatchObject({ statusCode: 503 })
})
test('单层故障明确degraded；缺失目标仅所属层故障才503，其他层故障不误报不存在', async () => {
  const { config, deps } = await setup([record('ok', '有效工作说明')])
  await writeFile(join(config.dataDir, 'knowledge-pilot', 'state.json'), '{broken')
  const result = await listKnowledgeDashboardItems(config, work, deps)
  expect(result).toMatchObject({ status: 'degraded', total: 1 })
  expect((await getKnowledgeDashboardItem(config, { ...work, id: result.items[0].id }, deps)).record.text).toBe('有效工作说明')
  await expect(getKnowledgeDashboardItem(config, { ...work, id: 'pilot:unknown' }, deps)).rejects.toMatchObject({ statusCode: 503 })
  await expect(getKnowledgeDashboardItem(config, { ...work, id: 'chroma:notes:unknown' }, deps)).rejects.toMatchObject({ statusCode: 404 })
  const failed = { readLegacy: async () => { throw new Error('/secret/credential?token=sensitive') } }
  expect((await listKnowledgeDashboardItems(config, work, failed)).status).toBe('degraded')
  await expect(getKnowledgeDashboardItem(config, { ...work, id: 'chroma:notes:unknown' }, failed)).rejects.toMatchObject({ statusCode: 503 })
})
test('HTTP入口不接受旧试点回退：独立registry缺失、损坏和停用均503', async () => {
  const { config, deps } = await setup([record('ok', '原库秘密')])
  const path = join(config.dataDir, 'knowledge-runtime', 'registry.json')
  const raw = await readFile(path, 'utf8')
  for (const value of [undefined, '{broken', JSON.stringify({ ...JSON.parse(raw), enabled: false })]) {
    if (value === undefined) await rm(path)
    else await writeFile(path, value)
    await expect(getKnowledgeDashboardStatus(config)).rejects.toMatchObject({ statusCode: 503 })
    await expect(listKnowledgeDashboardItems(config, work, deps)).rejects.toMatchObject({ statusCode: 503 })
  }
})

test('试点目标可搜索，更正后旧目标不继续命中，另一层故障不妨碍有效详情', async () => {
  const { root, config, deps } = await setup()
  const raw = join(root, 'original.jsonl')
  await writeFile(raw, '原始聊天证据保持不变')
  const sample = { id: 'record', date: '2026-10-23', tool: 'codex', sessionId: 'derived', nativeSessionId: 'work', turnId: 'turn',
    sourceKind: 'user', userTextStatus: 'captured', sourcePath: raw, startedAt: '2026-10-23T01:00:00Z', endedAt: '2026-10-23T01:01:00Z',
    userSummary: '独有旧目标', assistantSummary: '助手自述当前方案', taskState: 'completed' } as unknown as QaRecord
  await runKnowledgePilot(config, '2026-10-23', { records: [sample], decisions: {
    record: { scope: 'work', project: 'alert-agent', reason: '隔离样本逐轮明确属于告警项目' },
  } })
  const item = (await listKnowledgeDashboardItems(config, { ...work, q: '独有旧目标' }, deps)).items[0]
  expect(item.source.kind).toBe('pilot')
  await applyKnowledgeFeedback(config, { ...work, targetId: item.id, utterance: '这条改成：用户修正后的新正文' }, deps)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '独有旧目标' }, deps)).total).toBe(0)
  const failedLegacy = { readLegacy: async (): Promise<KnowledgeRecord[]> => { throw new Error('不可用') } }
  expect(await getKnowledgeDashboardItem(config, { ...work, id: item.id }, failedLegacy))
    .toMatchObject({ status: 'degraded', record: { verification: 'user_corrected', text: '用户修正后的新正文' } })
  await applyKnowledgeFeedback(config, { ...work, targetId: item.id, utterance: '忘记这条记录' }, failedLegacy)
  await expect(getKnowledgeDashboardItem(config, { ...work, id: item.id }, failedLegacy)).rejects.toMatchObject({ statusCode: 404 })
  expect(await readFile(raw, 'utf8')).toBe('原始聊天证据保持不变')
})

test('展示分类/标签可筛选，facets统计范围+项目+搜索全集而非当前页或当前filter', async () => {
  const examples = [
    record('bug-a', '连接异常排查', { metadata: { project: 'alert-agent', scope: 'work', status: 'active', type: 'bug', tags: '连接,共有', title: '连接问题的定位方法' } }),
    record('bug-b', '连接重试的修复', { metadata: { project: 'alert-agent', scope: 'work', status: 'active', type: 'bug', tags: '重试,共有' } }),
    record('api', '接口参数与返回值', { metadata: { project: 'alert-agent', scope: 'work', status: 'active', type: 'api', tags: '参数,共有' } }),
    record('personal', '连接故障的个人笔记', { metadata: { project: '个人知识体系', scope: 'personal', status: 'active', type: 'bug', tags: '私人标签' } }),
  ]
  const { config, deps } = await setup(examples)
  const all = await listKnowledgeDashboardItems(config, { ...work, category: 'bug', tag: '共有', limit: 1 }, deps)
  expect(all.total).toBe(2); expect(all.items).toHaveLength(1)
  expect(all.facets.categories).toEqual([{ value: 'bug', count: 2 }, { value: 'api', count: 1 }])
  expect(all.facets.tags).toContainEqual({ value: '共有', count: 3 })
  expect(all.facets.tags).not.toContainEqual(expect.objectContaining({ value: '私人标签' }))
  const search = await listKnowledgeDashboardItems(config, { ...work, q: '连接', category: 'api', offset: 100 }, deps)
  expect(search.total).toBe(0)
  expect(search.facets.categories).toEqual([{ value: 'bug', count: 2 }])
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '定位方法' }, deps)).total).toBe(1)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '参数' }, deps)).total).toBe(1)
  const first = (await listKnowledgeDashboardItems(config, { ...work, q: '定位方法' }, deps)).items[0]
  expect((await getKnowledgeDashboardItem(config, { ...work, id: first.id }, deps)).record.presentation).toEqual(first.presentation)
})
test('更正后旧metadata不再影响标题/标签/分类/搜索和facets；撤出后详情不回填', async () => {
  const { config, records, deps } = await setup([record('old-hints', '旧问题的修复记录', { metadata: {
    project: 'alert-agent', scope: 'work', status: 'active', type: 'bug', title: '旧故障主题', tags: '旧专属标签',
  } })])
  const first = (await listKnowledgeDashboardItems(config, work, deps)).items[0]
  expect(first.presentation.title).toBe('旧故障主题')
  await applyKnowledgeFeedback(config, { ...work, targetId: first.id, utterance: '这条改成：待办：下周完成备份恢复演练。' }, deps)
  const after = await listKnowledgeDashboardItems(config, work, deps)
  expect(after.items[0].presentation.category).toBe('todo')
  expect(after.items[0].presentationHints).toBeUndefined()
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '旧故障主题' }, deps)).total).toBe(0)
  expect((await listKnowledgeDashboardItems(config, { ...work, tag: '旧专属标签' }, deps)).total).toBe(0)
  expect(after.facets.tags.some(tag => tag.value === '旧专属标签')).toBe(false)
  await applyKnowledgeFeedback(config, { ...work, targetId: first.id, utterance: '忘记这条记录' }, deps)
  expect((await listKnowledgeDashboardItems(config, work, deps)).facets).toEqual({ categories: [], tags: [] })
  await expect(getKnowledgeDashboardItem(config, { ...work, id: first.id }, deps)).rejects.toMatchObject({ statusCode: 404 })
  expect(records[0].metadata.title).toBe('旧故障主题')
})

test('同主题正文更正删除mock后，派生摘要标签搜索和facets不能重加旧概念', async () => {
  const { config, deps } = await setup([record('same-topic', 'get_alert_info 的 MCP 工具只有mock数据，已说明错误码。', {
    metadata: { project: 'alert-agent', scope: 'work', status: 'active', type: 'api', tags: 'mock,错误码' },
  })])
  const first = (await listKnowledgeDashboardItems(config, { ...work, q: 'mock' }, deps)).items[0]
  expect(first.presentation.tags).toContain('mock')
  const corrected = 'get_alert_info 的 MCP 接口尚未发布，具体参数与返回结构均待确认。'
  await applyKnowledgeFeedback(config, { ...work, targetId: first.id, utterance: `这条改成：${corrected}` }, deps)
  const result = await listKnowledgeDashboardItems(config, work, deps)
  expect(result.items[0].presentation.summary).toBe(corrected)
  expect(result.facets.tags.some(tag => /mock|错误码/.test(tag.value))).toBe(false)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: 'mock' }, deps)).total).toBe(0)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '错误码' }, deps)).total).toBe(0)
  expect((await listKnowledgeDashboardItems(config, { ...work, q: '尚未发布' }, deps)).total).toBe(1)
})

test('目录按有效item.project全量分组，超过首页20条仍完整统计且不返回正文或来源', async () => {
  const examples = Array.from({ length: 25 }, (_, index) => record(`work-${index}`, '工作正文不应出现在目录结果', {
    metadata: { project: 'alert-agent', scope: 'work', status: 'active', type: 'bug' },
  }))
  examples.push(record('shared', '共享指南的正文', { metadata: { project: '通用', scope: 'shared', status: 'active', type: 'guide' } }),
    record('personal', 'PRIVATE_BODY_MARKER', { metadata: { project: '个人知识体系', scope: 'personal', status: 'active', type: 'note' } }))
  const { config, deps } = await setup(examples)
  const catalog = await getKnowledgeDashboardCatalog(config, work, deps)
  expect(catalog).toMatchObject({ status: 'ready', coverage: 'pilot-registry', scope: 'work', total: 26 })
  expect(catalog.topics).toContainEqual({ topic: 'alert-agent', count: 25, categories: [{ value: 'bug', count: 25 }] })
  expect(catalog.topics).toContainEqual({ topic: '通用', count: 1, categories: [{ value: 'guide', count: 1 }] })
  expect(Object.keys(catalog).sort()).toEqual(['coverage', 'layers', 'notice', 'scope', 'status', 'topics', 'total'])
  expect(JSON.stringify(catalog)).not.toMatch(/PRIVATE_BODY_MARKER|工作正文|共享指南的正文|sessionId|sourcePath/)
  const personal = await getKnowledgeDashboardCatalog(config, { scope: 'personal' }, deps)
  expect(personal.total).toBe(2)
  expect(personal.topics.map(topic => topic.topic).sort()).toEqual(['个人知识体系', '通用'])
})
test('topic只缩小授权有效层，支持通用阅读但不放宽project登记规则，facets只统计当前topic', async () => {
  const { config, deps } = await setup([record('work', '工作接口', { metadata: {
    project: 'alert-agent', scope: 'work', status: 'active', type: 'api', tags: '工作标签',
  } }), record('shared', '共享笔记', { metadata: { project: '通用', scope: 'shared', status: 'active', type: 'note', tags: '共享标签' } }),
  record('private', '私人正文', { metadata: { project: '个人知识体系', scope: 'personal', status: 'active' } })])
  const shared = await listKnowledgeDashboardItems(config, { ...work, topic: '通用', limit: 1 }, deps)
  expect(shared).toMatchObject({ topic: '通用', total: 1 })
  expect(shared.items[0].project).toBe('通用')
  expect(shared.facets.categories).toEqual([{ value: 'note', count: 1 }])
  expect(shared.facets.tags.some(tag => tag.value === '工作标签')).toBe(false)
  expect((await listKnowledgeDashboardItems(config, { ...work, topic: '通用', q: '工作接口' }, deps)).total).toBe(0)
  const detail = await getKnowledgeDashboardItem(config, { ...work, topic: '通用', id: shared.items[0].id }, deps)
  expect(detail).toMatchObject({ topic: '通用', record: { project: '通用' } })
  await expect(getKnowledgeDashboardItem(config, { ...work, topic: 'alert-agent', id: shared.items[0].id }, deps)).rejects.toMatchObject({ statusCode: 404 })
  for (const topic of ['不存在的主题', '个人知识体系']) {
    expect((await listKnowledgeDashboardItems(config, { ...work, topic }, deps)).items).toEqual([])
    await expect(getKnowledgeDashboardItem(config, { ...work, topic, id: shared.items[0].id }, deps)).rejects.toMatchObject({ statusCode: 404 })
  }
  await expect(listKnowledgeDashboardItems(config, { ...work, project: '通用', topic: '通用' }, deps)).rejects.toMatchObject({ statusCode: 400 })
  expect((await listKnowledgeDashboardItems(config, { ...work, project: 'alert-agent', topic: '通用' }, deps)).total).toBe(0)
})
test('更正撤出与源失效即时更新目录类别和数量，来源故障明确degraded不回raw', async () => {
  const { config, records, deps } = await setup([record('mutable', '原故障', { metadata: {
    project: 'alert-agent', scope: 'work', status: 'active', type: 'bug',
  } })])
  const first = (await listKnowledgeDashboardItems(config, work, deps)).items[0]
  await applyKnowledgeFeedback(config, { ...work, targetId: first.id, utterance: '这条改成：待办：完成备份恢复演练。' }, deps)
  expect((await getKnowledgeDashboardCatalog(config, work, deps)).topics).toEqual([
    { topic: 'alert-agent', count: 1, categories: [{ value: 'todo', count: 1 }] },
  ])
  records[0].metadata.withdrawnAt = '2026-10-26'
  expect((await getKnowledgeDashboardCatalog(config, work, deps)).total).toBe(0)
  delete records[0].metadata.withdrawnAt
  await applyKnowledgeFeedback(config, { ...work, targetId: first.id, utterance: '忘记这条记录' }, deps)
  expect((await getKnowledgeDashboardCatalog(config, work, deps)).topics).toEqual([])
  const failed = await getKnowledgeDashboardCatalog(config, work, { readLegacy: async () => { throw new Error('secret-source-path') } })
  expect(failed).toMatchObject({ status: 'degraded', total: 0, topics: [] })
  expect(JSON.stringify(failed)).not.toContain('secret-source-path')
  await writeFile(join(config.dataDir, 'knowledge-runtime', 'registry.json'), '{broken')
  await expect(getKnowledgeDashboardCatalog(config, work, deps)).rejects.toMatchObject({ statusCode: 503 })
})
