import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { initializeKnowledgeRegistry, readKnowledgeRegistry } from './knowledgeRegistry'
import { saveKnowledgePilotConfig, runKnowledgePilot, getKnowledgePilotPending, classifyKnowledgePilotItem } from './knowledgePilot'
import { discoverKnowledgeSessions, enrollKnowledgeSession, getKnowledgeSourceEvidence, knowledgeDiscoveryDayWindow } from './knowledgeSessionDiscovery'
import { getKnowledgeContext, applyKnowledgeFeedback } from './knowledgeContext'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-discovery-'))
  directories.push(root)
  const config = { dataDir: join(root, 'data'), timezone: 'Asia/Shanghai', obsidianVault: join(root, 'vault') } as AgentConfig
  const codexRoot = join(root, 'codex')
  await mkdir(join(codexRoot, 'sessions'), { recursive: true })
  await saveKnowledgePilotConfig(config, { version: 1, pilotId: 'knowledge-20261023', enabled: true, startedOn: '2026-10-23', sources: [
    { scope: 'work', project: 'alert-agent', sessionIds: ['old-work'] },
    { scope: 'personal', project: '个人知识体系', sessionIds: ['old-personal'] },
  ] })
  await initializeKnowledgeRegistry(config)
  return { root, config, codexRoot, deps: { codexRoot } }
}
async function session(codexRoot: string, id: string, users: string[], options: { cwd?: string; subagent?: boolean } = {}) {
  const event = (type: string, payload: object) => JSON.stringify({ type, timestamp: '2026-10-23T03:00:00Z', payload })
  const events = [event('session_meta', { id, cwd: options.cwd ?? '/unrelated', source: options.subagent ? 'subagent' : 'cli',
    ...(options.subagent ? { parent_session_id: 'parent' } : {}) })]
  for (const [index, user] of users.entries()) events.push(
    event('event_msg', { type: 'task_started', turn_id: `turn-${index}` }),
    event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }] }),
    event('event_msg', { type: 'task_complete', turn_id: `turn-${index}`, last_agent_message: '提供思路，仍须核验。' }),
  )
  const path = join(codexRoot, 'sessions', `${id}.jsonl`)
  await writeFile(path, `${events.join('\n')}\n`)
  return path
}

describe('新会话来源发现与原文核验登记', () => {
  test('真实解析给出稳定私有建议，忽略子代理、控制块、无信号和已登记会话，不直接分域', async () => {
    const { config, codexRoot, deps } = await setup()
    await session(codexRoot, 'work-new', ['请分析alert-agent的并发控制'], { cwd: '/work/alert-agent' })
    await session(codexRoot, 'personal-new', ['我想整理个人知识体系和新对话记录'])
    await session(codexRoot, 'old-work', ['继续alert-agent'])
    await session(codexRoot, 'subagent', ['alert-agent'], { subagent: true })
    await session(codexRoot, 'control', ['<codex_internal_context source="goal"><objective>整理知识库</objective>自动控制</codex_internal_context>'])
    await session(codexRoot, 'other', ['帮我做晚餐'])
    const result = await discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)
    expect(result.candidates.map((candidate) => candidate.sessionId)).toEqual(['personal-new', 'work-new'])
    expect(result.contributesObservation).toBe(false)
    expect(result.candidates.every((candidate) => candidate.status === 'pending_review')).toBe(true)
    expect((await readKnowledgeRegistry(config))?.sources).toHaveLength(2)
    const next = await discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)
    expect(next.candidates.map((candidate) => candidate.id)).toEqual(result.candidates.map((candidate) => candidate.id))
    await expect(readFile(join(config.dataDir, 'knowledge-pilot/state.json'))).rejects.toThrow()
  })

  test('原文核验不截断用户正文，哈希或身份变化不能登记', async () => {
    const { config, codexRoot, deps } = await setup()
    const user = `alert-agent告警方案：${'前文'.repeat(100)}关键后文：仍需设备核验。`
    await session(codexRoot, 'new-session', [user])
    const result = await discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)
    const sample = result.candidates[0].sample
    expect(sample.userSummary).not.toContain('关键后文')
    const source = await getKnowledgeSourceEvidence(config, sample, deps)
    expect(source.userText).toBe(user)
    expect(source.assistantText).toContain('仍须核验')
    await session(codexRoot, 'new-session', [user.replace('仍需设备核验', '已经实际核验')])
    await expect(enrollKnowledgeSession(config, { ...sample, project: 'alert-agent', reason: '已核验完整原文', expectedRevision: 1 }, deps)).rejects.toThrow('已变化')
    await expect(getKnowledgeSourceEvidence(config, { ...sample, sessionId: 'forged' }, deps)).rejects.toThrow('身份不匹配')
    expect((await readKnowledgeRegistry(config))?.sources).toHaveLength(2)
  })

  test('登记重读实际来源且保持幂等，新会话混合主题仍逐轮待分类', async () => {
    const { config, codexRoot, deps } = await setup()
    await session(codexRoot, 'mixed-new', ['请完善alert-agent告警方案', '个人知识体系中的婚礼笔记应该怎样归档'])
    const sample = (await discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)).candidates[0].sample
    const input = { ...sample, project: 'alert-agent', reason: '读取真实原文，首轮明确为已选告警工作项目；后续仍逐轮分类', expectedRevision: 1 }
    expect(await enrollKnowledgeSession(config, input, deps)).toMatchObject({ status: 'registered', revision: 2 })
    expect(await enrollKnowledgeSession(config, input, deps)).toMatchObject({ status: 'already_registered', revision: 2 })
    await runKnowledgePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    const pending = await getKnowledgePilotPending(config)
    expect(pending).toHaveLength(2)
    expect((await getKnowledgeContext(config, { scope: 'work', query: '婚礼' }, { readLegacy: async () => [] })).items).toHaveLength(0)
    for (const item of pending) await classifyKnowledgePilotItem(config, { id: item.id, expectedRevision: item.revision,
      scope: item.userSummary.includes('婚礼') ? 'personal' : 'work',
      project: item.userSummary.includes('婚礼') ? '个人知识体系' : 'alert-agent', reason: '隔离用例按实际轮次正文区分工作与个人' })
    expect((await getKnowledgeContext(config, { scope: 'work', query: '婚礼' }, { readLegacy: async () => [] })).items).toHaveLength(0)
    expect((await getKnowledgeContext(config, { scope: 'personal', query: '婚礼' }, { readLegacy: async () => [] })).items).toHaveLength(1)
  })

  test('原始日志越界、符号链接、非人类来源和第三项目均拒绝', async () => {
    const { root, config, codexRoot, deps } = await setup()
    const path = await session(codexRoot, 'new-session', ['alert-agent处理'])
    const sample = (await discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)).candidates[0].sample
    const input = { ...sample, project: 'alert-agent', reason: '核对来源', expectedRevision: 1 }
    await expect(enrollKnowledgeSession(config, { ...input, project: '其他项目' }, deps)).rejects.toThrow('既有')
    const outside = join(root, 'outside.jsonl')
    await writeFile(outside, await readFile(path))
    await expect(enrollKnowledgeSession(config, { ...input, sourcePath: outside }, deps)).rejects.toThrow('本地Codex')
    const link = join(codexRoot, 'sessions/escape.jsonl')
    await symlink(outside, link)
    await expect(enrollKnowledgeSession(config, { ...input, sourcePath: link }, deps)).rejects.toThrow('符号链接')
    await session(codexRoot, 'new-session', ['alert-agent处理'], { subagent: true })
    await expect(enrollKnowledgeSession(config, input, deps)).rejects.toThrow('不是人类')
  })

  test('旧聊天来源与旧配置移除后，独立接口仍能检索、更正和撤出已记录知识', async () => {
    const { config, codexRoot } = await setup()
    await session(codexRoot, 'old-work', ['alert-agent并发队列'])
    await runKnowledgePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    const pending = (await getKnowledgePilotPending(config))[0]
    await classifyKnowledgePilotItem(config, { id: pending.id, expectedRevision: pending.revision, scope: 'work', project: 'alert-agent', reason: '实际用户原文为工作告警队列' })
    const registry = (await readKnowledgeRegistry(config))!
    await writeFile(join(config.dataDir, 'knowledge-runtime/registry.json'), JSON.stringify({ ...registry, revision: 2, sources: [] }))
    await rm(join(config.dataDir, 'knowledge-pilot/config.json'))
    const legacy = { readLegacy: async () => [] }
    expect((await getKnowledgeContext(config, { scope: 'work', query: '并发队列' }, legacy)).items).toHaveLength(1)
    expect((await applyKnowledgeFeedback(config, { scope: 'work', query: '并发队列', utterance: '这条改成：并发队列仍待实测' }, legacy)).status).toBe('applied')
    expect((await getKnowledgeContext(config, { scope: 'work', query: '仍待实测' }, legacy)).items).toHaveLength(1)
    expect((await applyKnowledgeFeedback(config, { scope: 'work', query: '仍待实测', utterance: '这条不要再用于知识库' }, legacy)).status).toBe('applied')
    expect((await getKnowledgeContext(config, { scope: 'work', query: '实测' }, legacy)).items).toHaveLength(0)
  })

  test('时区边界遵循本地日历，夏令时日23/25小时；无效日期与缺表明确失败', async () => {
    expect(knowledgeDiscoveryDayWindow('2026-10-23', 'Asia/Shanghai').start.toISOString()).toBe('2026-10-22T16:00:00.000Z')
    const spring = knowledgeDiscoveryDayWindow('2026-03-08', 'America/New_York')
    expect(spring.end.getTime() - spring.start.getTime()).toBe(23 * 3600000)
    const autumn = knowledgeDiscoveryDayWindow('2026-11-01', 'America/New_York')
    expect(autumn.end.getTime() - autumn.start.getTime()).toBe(25 * 3600000)
    expect(() => knowledgeDiscoveryDayWindow('2026-02-31', 'Asia/Shanghai')).toThrow('日期')
    expect(() => knowledgeDiscoveryDayWindow('2011-12-30', 'Pacific/Apia')).toThrow('不存在')
    const { config, deps } = await setup()
    await expect(discoverKnowledgeSessions(config, { date: '2026-02-31' }, deps)).rejects.toThrow('日期')
    await rm(join(config.dataDir, 'knowledge-runtime/registry.json'))
    await expect(discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)).rejects.toThrow('尚未初始化')
    expect(await readFile(join(config.dataDir, 'knowledge-pilot/config.json'), 'utf8')).toContain('old-work')
  })

  test('核验明确来源只读取该日志，不受另一份损坏来源阻塞，批发现仍报告失败', async () => {
    const { config, codexRoot, deps } = await setup()
    await session(codexRoot, 'source-one', ['请处理alert-agent告警'])
    const sample = (await discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)).candidates[0].sample
    await writeFile(join(codexRoot, 'sessions/broken.jsonl'), 'not-json\n')
    expect((await getKnowledgeSourceEvidence(config, sample, deps)).userText).toBe('请处理alert-agent告警')
    expect((await enrollKnowledgeSession(config, { ...sample, project: 'alert-agent', reason: '已核验这一份来源', expectedRevision: 1 }, deps)).status).toBe('registered')
    await expect(discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)).rejects.toThrow('没有有效事件')
  })
})

test('内部keyset采用相同二进制顺序，登记导致列表收缩后第101条仍可访问', async () => {
  const { config, codexRoot, deps } = await setup()
  for (let index = 0; index < 105; index++) await session(codexRoot, `s-${String(index).padStart(3, '0')}`, ['alert-agent分页核验'])
  const first = await discoverKnowledgeSessions(config, { date: '2026-10-23', limit: 100 }, deps)
  expect(first).toMatchObject({ hasMore: true, nextAfterSessionId: 's-099', candidateCount: 105 })
  let revision = 1
  for (const candidate of first.candidates.slice(0, 3)) {
    revision = (await enrollKnowledgeSession(config, { ...candidate.sample, project: 'alert-agent', reason: '完整原文核验分页案例', expectedRevision: revision }, deps)).revision
  }
  const second = await discoverKnowledgeSessions(config, { date: '2026-10-23', limit: 100, afterSessionId: first.nextAfterSessionId! }, deps)
  expect(second.candidates.map(candidate => candidate.sessionId)).toEqual(['s-100', 's-101', 's-102', 's-103', 's-104'])
  expect(second).toMatchObject({ hasMore: false, candidateCount: 102, nextAfterSessionId: 's-104' })
  expect(second.sourceFingerprint).toBe(first.sourceFingerprint)
  await session(codexRoot, 'a-late', ['alert-agent分页期间新到达任务'])
  const reset = await discoverKnowledgeSessions(config, { date: '2026-10-23', limit: 100, afterSessionId: first.nextAfterSessionId!,
    expectedSourceFingerprint: first.sourceFingerprint }, deps)
  expect(reset.cursorReset).toBe(true)
  expect(reset.candidates[0].sessionId).toBe('a-late')
  expect(reset.sourceFingerprint).not.toBe(first.sourceFingerprint)
  await expect(discoverKnowledgeSessions(config, { date: '2026-10-23', expectedSourceFingerprint: 'bad' }, deps)).rejects.toThrow('集合指纹')
  await expect(discoverKnowledgeSessions(config, { date: '2026-10-23', afterSessionId: 'bad/path' }, deps)).rejects.toThrow('游标')
}, 15000)

test('源集合指纹覆盖路径提示依赖，modifiedPaths重排和重复不造成无意义漂移', async () => {
  const { config, codexRoot, deps } = await setup()
  const path = await session(codexRoot, 'hidden', ['修复待处理问题'])
  const raw = await readFile(path, 'utf8')
  const first = await discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)
  const changePaths = async (paths: string[][]) => {
    const lines = raw.trimEnd().split('\n')
    lines.splice(lines.length - 1, 0, ...paths.map(entries => JSON.stringify({ type: 'event_msg', timestamp: '2026-10-23T03:00:00Z',
      payload: { type: 'patch_apply_end', changes: Object.fromEntries(entries.map(entry => [entry, { type: 'update' }])) } })))
    await writeFile(path, lines.join('\n'))
    return discoverKnowledgeSessions(config, { date: '2026-10-23' }, deps)
  }
  const paths = ['/work/alert-agent/src/z.ts', '/work/alert-agent/src/a.ts']
  const changed = await changePaths([paths])
  expect(first.candidates).toHaveLength(0)
  expect(changed.candidates).toHaveLength(1)
  expect(changed.sourceFingerprint).not.toBe(first.sourceFingerprint)
  expect((await changePaths([[...paths].reverse(), paths])).sourceFingerprint).toBe(changed.sourceFingerprint)
})
