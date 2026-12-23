import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AgentConfig } from './config'
import type { QaRecord } from './types'
import { initializeKnowledgeRegistry, readKnowledgeRegistry, registerReviewedKnowledgeSource } from './knowledgeRegistry'
import {
  getKnowledgePilotHandoff, getKnowledgePilotStatus, reviseKnowledgePilotItem,
  runKnowledgePilot as capturePilot, saveKnowledgePilotConfig, searchKnowledgePilot, getKnowledgePilotPending, classifyKnowledgePilotItem,
  type KnowledgePilotConfig,
} from './knowledgePilot'

const directories: string[] = []
const execFileAsync = promisify(execFile)
afterEach(async () => { vi.useRealTimers(); await Promise.all(directories.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-pilot-'))
  directories.push(root)
  const config = {
    dataDir: join(root, 'data'), obsidianVault: join(root, 'vault'), timezone: 'Asia/Shanghai',
  } as AgentConfig
  const pilot: KnowledgePilotConfig = {
    version: 1, pilotId: 'knowledge-20261023', enabled: true, startedOn: '2026-10-23',
    sources: [
      { scope: 'work', project: 'va-gamecenter-fed', roots: ['/work/va-gamecenter-fed'] },
      { scope: 'personal', project: '个人知识体系', sessionIds: ['personal-session'] },
    ],
  }
  await saveKnowledgePilotConfig(config, pilot)
  return { root, config, pilot }
}
function record(overrides: Partial<QaRecord> & Record<string, unknown> = {}): QaRecord {
  return {
    id: 'record-1', date: '2026-10-23', tool: 'codex', sessionId: 'derived-session',
    nativeSessionId: 'work-session', turnId: 'turn-1', sourceKind: 'user', userTextStatus: 'captured',
    sourcePath: '/raw/work.jsonl', sourceLine: 10, parserVersion: 2, cwd: '/work/va-gamecenter-fed',
    startedAt: '2026-10-23T01:00:00Z', endedAt: '2026-10-23T01:01:00Z',
    userSummary: '如何接入游戏参数', assistantSummary: '助手声称已完成接入', taskState: 'in_progress',
    usefulness: 'useful', usefulnessReason: '', decisionMethod: 'rules', evidence: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      reasoningOutputTokens: 0, reportedTotalTokens: 0, allTokens: 0 }, includedInReport: true,
    ...overrides,
  } as QaRecord
}

// 测试样本的范围由用例明确给定，生产采集不从目录自动获得这一决定。
async function runKnowledgePilot(config: AgentConfig, date?: string, options: Parameters<typeof capturePilot>[2] = {}) {
  const decisions = Object.fromEntries((options.records ?? []).map((item) => [item.id, {
    scope: item.nativeSessionId === 'personal-session' ? 'personal' as const : 'work' as const,
    project: item.nativeSessionId === 'personal-session' ? '个人知识体系' : 'va-gamecenter-fed', reason: '控制用例逐轮核验',
  }]))
  return capturePilot(config, date, { ...options, decisions })
}

describe('knowledgePilot 私有试运行', () => {
  test('按原生会话和目录分域，排除子代理、缺失用户正文、其他工具和相似前缀目录', async () => {
    const { config } = await setup()
    const result = await runKnowledgePilot(config, '2026-10-23', { records: [
      record(),
      record({ id: 'personal', turnId: 'personal-turn', nativeSessionId: 'personal-session', cwd: '/personal', userSummary: '个人参数笔记' }),
      record({ id: 'subagent', turnId: 'subagent', sourceKind: 'subagent' }),
      record({ id: 'missing', turnId: 'missing', userTextStatus: 'missing' }),
      record({ id: 'claude', turnId: 'claude', tool: 'claude-code' }),
      record({ id: 'neighbor', turnId: 'neighbor', cwd: '/work/va-gamecenter-fed-copy' }),
    ] })
    expect(result).toMatchObject({ status: 'completed', accepted: 2, excluded: 4, mode: 'controlled' })
    const work = await searchKnowledgePilot(config, { query: '参数', scope: 'work' })
    const personal = await searchKnowledgePilot(config, { query: '参数', scope: 'personal' })
    expect(work.items).toHaveLength(1)
    expect(personal.items).toHaveLength(1)
    expect(work.items[0]).toMatchObject({ scope: 'work', verification: 'source_recorded', taskState: 'in_progress' })
    const handoff = await getKnowledgePilotHandoff(config, { scope: 'work' })
    expect(handoff.markdown).toContain('副作用未知先核验')
    expect(handoff.markdown).toContain('助手自述未独立核验')
    expect(handoff.markdown).not.toContain('个人参数笔记')
    expect(await readFile(join(config.obsidianVault!, '_system/pilots/knowledge-20261023/personal.md'), 'utf8')).toContain('source: generated')
  })

  test('重采不重复，快照完成状态可更新，跨日同一轮次不重复', async () => {
    const { config } = await setup()
    await runKnowledgePilot(config, '2026-10-23', { records: [record()] })
    const duplicate = await runKnowledgePilot(config, '2026-10-23', { records: [record()] })
    expect(duplicate).toMatchObject({ added: 0, updated: 0 })
    const updated = await runKnowledgePilot(config, '2026-10-24', { records: [record({
      id: 'new-snapshot-id', date: '2026-10-24', endedAt: '2026-10-24T01:00:00Z', taskState: 'interrupted',
    })] })
    expect(updated).toMatchObject({ added: 0, updated: 1 })
    expect((await getKnowledgePilotHandoff(config, { scope: 'work' })).items).toHaveLength(1)
    expect((await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0].taskState).toBe('interrupted')
  })

  test('纠正立即检索生效，重采不覆盖；忘记永久阻止补采回流并擦除派生正文', async () => {
    const { config } = await setup()
    await runKnowledgePilot(config, '2026-10-23', { records: [record()] })
    const item = (await searchKnowledgePilot(config, { query: '接入', scope: 'work' })).items[0]
    const corrected = await reviseKnowledgePilotItem(config, {
      id: item.id, expectedRevision: item.revision, action: 'correct', text: '最终更正：仍需设备实测',
    })
    expect(corrected.revision).toBe(2)
    expect((await searchKnowledgePilot(config, { query: '声称', scope: 'work' })).items).toHaveLength(0)
    expect((await searchKnowledgePilot(config, { query: '设备实测', scope: 'work' })).items).toHaveLength(1)
    await runKnowledgePilot(config, '2026-10-23', { records: [record({ assistantSummary: '重采旧结论' })] })
    expect((await searchKnowledgePilot(config, { query: '设备实测', scope: 'work' })).items[0].revision).toBe(2)
    await reviseKnowledgePilotItem(config, { id: item.id, expectedRevision: 2, action: 'forget' })
    await runKnowledgePilot(config, '2026-10-23', { records: [record()] })
    expect((await searchKnowledgePilot(config, { query: '参数', scope: 'work' })).items).toHaveLength(0)
    const state = await readFile(join(config.dataDir, 'knowledge-pilot/state.json'), 'utf8')
    expect(state).not.toContain('设备实测')
    expect(state).not.toContain('声称已完成')
    expect((await getKnowledgePilotStatus(config)).counts.forgotten).toBe(1)
  })

  test('同进程并发修订串行化，过期版本不能覆盖', async () => {
    const { config } = await setup()
    await runKnowledgePilot(config, '2026-10-23', { records: [record()] })
    const item = (await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0]
    const revisions = await Promise.allSettled(['更正甲', '更正乙'].map((text) =>
      reviseKnowledgePilotItem(config, { id: item.id, expectedRevision: 1, action: 'correct', text })))
    expect(revisions.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(revisions.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const failure = revisions.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect(String(failure.reason)).toContain('版本冲突')
    expect((await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0].revision).toBe(2)
  })

  test('两个独立 Node 进程修改同一版本，仅一方成功', async () => {
    const { config } = await setup()
    await runKnowledgePilot(config, '2026-10-23', { records: [record()] })
    const item = (await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0]
    const script = `
      import { reviseKnowledgePilotItem } from './src/core/knowledgePilot.ts';
      try {
        await reviseKnowledgePilotItem(JSON.parse(process.argv[1]), {
          id: process.argv[2], expectedRevision: 1, action: 'correct', text: process.argv[3]
        });
        process.stdout.write('success');
      } catch (error) {
        process.stdout.write(error.message);
      }
    `
    const results = await Promise.all(['进程甲', '进程乙'].map((text) => execFileAsync(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify(config), item.id, text,
    ])))
    expect(results.filter((result) => result.stdout.includes('success'))).toHaveLength(1)
    expect(results.filter((result) => result.stdout.includes('版本冲突'))).toHaveLength(1)
    expect((await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0].revision).toBe(2)
  })

  test('真实解析入口使用独立临时缓存，历史日期补采只累计今天一次观察', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-23T04:00:00Z'))
    const { root, config } = await setup()
    const codexRoot = join(root, 'codex')
    const sessions = join(codexRoot, 'sessions')
    await mkdir(sessions, { recursive: true })
    const event = (type: string, payload: unknown) => JSON.stringify({ type, timestamp: '2026-10-23T01:00:00Z', payload })
    await writeFile(join(sessions, 'native.jsonl'), [
      event('session_meta', { id: 'work-session', cwd: '/work/va-gamecenter-fed', source: 'cli' }),
      event('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修复游戏参数' }] }),
      event('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已提供方案，仍待核验' }] }),
      event('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n'), 'utf8')
    const run = await runKnowledgePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    expect(run).toMatchObject({ status: 'completed', mode: 'live', accepted: 0, pendingClassification: 1 })
    const pending = (await getKnowledgePilotPending(config))[0]
    await classifyKnowledgePilotItem(config, { id: pending.id, expectedRevision: pending.revision, scope: 'work', project: 'va-gamecenter-fed', reason: '核对该轮原文仅讨论游戏参数' })
    await runKnowledgePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    const status = await getKnowledgePilotStatus(config)
    expect(status.observedDays).toHaveLength(1)
    expect(status.observationReady).toBe(false)
    await expect(readFile(join(config.dataDir, 'qa-records/2026-10-23.json'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(config.dataDir, 'knowledge-pilot/scratch', run.id, 'qa-records/2026-10-23.json'), 'utf8')).rejects.toThrow()
    const savedRun = JSON.parse(await readFile(join(config.dataDir, 'knowledge-pilot/runs', `${run.id}.json`), 'utf8'))
    expect(savedRun.status).toBe('completed')
  })

  test('当天 live 待分类捕获在次日核验后计回原观察日，重跑历史日期不重复计数', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-23T04:00:00Z'))
    const { root, config } = await setup()
    const codexRoot = join(root, 'codex')
    await writeLiveLog(codexRoot, '2026-10-23', 'work-session', '/work/va-gamecenter-fed', '工作接口核验')
    await writeLiveLog(codexRoot, '2026-10-23', 'personal-session', '/private', '个人知识整理')
    const captured = await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    expect(captured).toMatchObject({ accepted: 0, pendingClassification: 2, mode: 'live' })
    expect((await getKnowledgePilotStatus(config)).observedDays).toEqual([])
    vi.setSystemTime(new Date('2026-10-24T04:00:00Z'))
    for (const item of await getKnowledgePilotPending(config)) {
      const personal = item.nativeSessionId === 'personal-session'
      await classifyKnowledgePilotItem(config, { id: item.id, expectedRevision: item.revision,
        scope: personal ? 'personal' : 'work', project: personal ? '个人知识体系' : 'va-gamecenter-fed', reason: '次日逐轮核验同一份原始正文' })
    }
    expect((await getKnowledgePilotStatus(config)).observedDays).toEqual(['2026-10-23'])
    const replayed = await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    expect(replayed.accepted).toBe(2)
    expect(await getKnowledgePilotStatus(config)).toMatchObject({
      observedDays: ['2026-10-23'], scopeObservedDays: { work: ['2026-10-23'], personal: ['2026-10-23'] },
      observationReady: false, readyForExpansion: false,
    })
    const state = JSON.parse(await readFile(join(config.dataDir, 'knowledge-pilot/state.json'), 'utf8'))
    expect(state.runs.find((run: { id: string }) => run.id === captured.id).liveCaptures).toHaveLength(2)
    expect(state.runs.find((run: { id: string }) => run.id === captured.id).liveCaptures.every((sample: { capturedAt: string; reviewHash: string }) =>
      sample.capturedAt === '2026-10-23T04:00:00.000Z' && /^[a-f0-9]{64}$/.test(sample.reviewHash))).toBe(true)
    expect(state.runs.find((run: { id: string }) => run.id === replayed.id).liveCaptures).toBeUndefined()
  })

  test('首次历史回放、受控样本和没有捕获明细的旧回执不能补造观察证据', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-24T04:00:00Z'))
    const { root, config } = await setup()
    const codexRoot = join(root, 'codex')
    await writeLiveLog(codexRoot, '2026-10-23', 'work-session', '/work/va-gamecenter-fed', '历史工作接口核验')
    await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    const item = (await getKnowledgePilotPending(config))[0]
    await classifyKnowledgePilotItem(config, { id: item.id, expectedRevision: item.revision,
      scope: 'work', project: 'va-gamecenter-fed', reason: '核验历史回放内容' })
    await runKnowledgePilot(config, '2026-10-24', { records: [record({ date: '2026-10-24', endedAt: '2026-10-24T02:00:00Z' })] })
    const path = join(config.dataDir, 'knowledge-pilot/state.json')
    const state = JSON.parse(await readFile(path, 'utf8'))
    state.runs.push({ id: 'legacy-no-captures', date: '2026-10-23', startedAt: '2026-10-23T04:00:00Z',
      mode: 'live', status: 'completed', accepted: 1, scopes: { work: 1, personal: 0 } })
    await writeFile(path, JSON.stringify(state))
    expect(await getKnowledgePilotStatus(config)).toMatchObject({ observedDays: [], observationReady: false })
    expect(JSON.parse(await readFile(path, 'utf8')).runs.find((run: { id: string }) => run.id === 'legacy-no-captures').liveCaptures).toBeUndefined()
  })

  test('同轮正文发生变化时，旧捕获哈希不能替代新内容的真实观察证据', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-23T04:00:00Z'))
    const { root, config } = await setup()
    const codexRoot = join(root, 'codex')
    await writeLiveLog(codexRoot, '2026-10-23', 'work-session', '/work/va-gamecenter-fed', '工作接口核验'.repeat(40) + '最初结尾')
    await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    const original = (await getKnowledgePilotPending(config))[0]
    await classifyKnowledgePilotItem(config, { id: original.id, expectedRevision: original.revision,
      scope: 'work', project: 'va-gamecenter-fed', reason: '先核验最初完整来源正文' })
    expect((await getKnowledgePilotStatus(config)).observedDays).toEqual(['2026-10-23'])
    vi.setSystemTime(new Date('2026-10-24T04:00:00Z'))
    await writeLiveLog(codexRoot, '2026-10-23', 'work-session', '/work/va-gamecenter-fed', '工作接口核验'.repeat(40) + '变化结尾')
    await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    const pending = await getKnowledgePilotPending(config)
    expect(pending).toHaveLength(1)
    const item = pending[0]
    expect(item.scope).toBe('unclassified')
    await classifyKnowledgePilotItem(config, { id: item.id, expectedRevision: item.revision,
      scope: 'work', project: 'va-gamecenter-fed', reason: '核验的是变化后的正文' })
    expect(item.userSummary).toBe(original.userSummary)
    expect(item.sourceContentHash).not.toBe(original.sourceContentHash)
    expect((await getKnowledgePilotStatus(config)).observedDays).toEqual([])
  })

  test('已更正和已忘记条目不会由真实捕获证据重新成为观察样本', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-23T04:00:00Z'))
    const { root, config } = await setup()
    const codexRoot = join(root, 'codex')
    await writeLiveLog(codexRoot, '2026-10-23', 'work-session', '/work/va-gamecenter-fed', '需要修复工作参数')
    await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    const pending = (await getKnowledgePilotPending(config))[0]
    const classified = await classifyKnowledgePilotItem(config, { id: pending.id, expectedRevision: pending.revision,
      scope: 'work', project: 'va-gamecenter-fed', reason: '核验本轮真实工作诉求' })
    expect((await getKnowledgePilotStatus(config)).observedDays).toEqual(['2026-10-23'])
    const corrected = await reviseKnowledgePilotItem(config, { id: classified.id, expectedRevision: classified.revision,
      action: 'correct', text: '更正：真实结果仍需验证' })
    await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    expect((await getKnowledgePilotStatus(config)).observedDays).toEqual([])
    expect((await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0].correction).toBe('更正：真实结果仍需验证')
    await reviseKnowledgePilotItem(config, { id: corrected.id, expectedRevision: corrected.revision, action: 'forget' })
    await capturePilot(config, '2026-10-23', { refreshOptions: { codexRoot } })
    expect(await getKnowledgePilotStatus(config)).toMatchObject({ observedDays: [], counts: { forgotten: 1, work: 0 } })
    expect((await getKnowledgePilotPending(config))).toHaveLength(0)
  })

  test('跨日重复 goal 自动续跑和纯设置事件均不贡献观察样本', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-23T04:00:00Z'))
    const { root, config } = await setup()
    const codexRoot = join(root, 'codex')
    const goal = '<codex_internal_context source="goal">\n<objective>继续完成试点任务</objective>\nBudget: 10000 tokens\nContinue automatically\n</codex_internal_context>'
    for (const date of ['2026-10-23', '2026-10-24']) {
      vi.setSystemTime(new Date(`${date}T04:00:00Z`))
      await writeLiveLog(codexRoot, date, 'work-session', '/work/va-gamecenter-fed', goal)
      await writeFile(join(codexRoot, 'sessions', 'settings-only.jsonl'), [
        JSON.stringify({ type: 'session_meta', timestamp: `${date}T01:00:00Z`, payload: { id: 'personal-session', cwd: '/private' } }),
        JSON.stringify({ type: 'event_msg', timestamp: `${date}T01:00:00Z`, payload: { type: 'thread_settings_applied', model: 'configured-model' } }),
      ].join('\n'))
      await capturePilot(config, date, { refreshOptions: { codexRoot } })
    }
    const status = await getKnowledgePilotStatus(config)
    expect(status).toMatchObject({ observedDays: [], counts: { work: 0, personal: 0, pendingClassification: 0 }, observationReady: false })
    expect(status.runs.every((run) => run.accepted === 0 && run.liveCaptures?.length === 0)).toBe(true)
  })

  test('配置、检索范围和数据校验失败时明确报错，不产生假完成', async () => {
    const { config, pilot } = await setup()
    await expect(saveKnowledgePilotConfig(config, { ...pilot, sources: [{ scope: 'personal', project: '个人', roots: ['/personal'] }] })).rejects.toThrow('会话白名单')
    await expect(saveKnowledgePilotConfig(config, { ...pilot, startedOn: '2026-02-31' })).rejects.toThrow('日期')
    await expect(searchKnowledgePilot(config, { query: 'a', scope: undefined! })).rejects.toThrow('范围')
    await expect(searchKnowledgePilot(config, { query: 'a', scope: 'work', limit: -1 })).rejects.toThrow('条数')
    await expect(runKnowledgePilot(config, '2026-10-23', { records: [record({ sourcePath: 'relative.jsonl' })] })).rejects.toThrow('绝对来源路径')
    expect((await getKnowledgePilotStatus(config)).lastRun?.status).toBe('failed')
  })

  test('同一记录同时匹配两域时排除；控制记录和历史补跑不能伪造七天观察通过', async () => {
    const { config, pilot } = await setup()
    await saveKnowledgePilotConfig(config, { ...pilot, sources: [
      ...pilot.sources, { scope: 'personal', project: '混域样本', sessionIds: ['work-session'] },
    ] })
    const result = await runKnowledgePilot(config, '2026-10-23', { records: [record()] })
    expect(result).toMatchObject({ accepted: 0, ambiguous: 1 })
    for (let index = 23; index < 30; index++) {
      await runKnowledgePilot(config, `2026-10-${index}`, { records: [record({ date: `2026-10-${index}` })] })
    }
    expect(await getKnowledgePilotStatus(config)).toMatchObject({ observedDays: [], observationReady: false })
  })

  test('损坏状态不能静默丢失，手工视图拒绝覆盖且回执失败', async () => {
    const { config } = await setup()
    const view = join(config.obsidianVault!, '_system/pilots/knowledge-20261023')
    await mkdir(view, { recursive: true })
    await writeFile(join(view, 'work.md'), '手工记录', 'utf8')
    await expect(runKnowledgePilot(config, '2026-10-23', { records: [record()] })).rejects.toThrow('手工内容')
    expect(await readFile(join(view, 'work.md'), 'utf8')).toBe('手工记录')
    expect(await getKnowledgePilotStatus(config)).toMatchObject({ viewStatus: 'failed', lastRun: { status: 'failed' } })
    await writeFile(join(config.dataDir, 'knowledge-pilot/state.json'), '{bad json', 'utf8')
    await expect(getKnowledgePilotStatus(config)).rejects.toThrow()
    expect(await readFile(join(config.dataDir, 'knowledge-pilot/state.json'), 'utf8')).toBe('{bad json')
  })

  test('仅回收已确认进程不存在的锁，历史补采不算真实观察日', async () => {
    const { config } = await setup()
    const child = await execFileAsync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'])
    await writeFile(join(config.dataDir, 'knowledge-pilot/write.lock'), JSON.stringify({ pid: Number(child.stdout) }))
    expect((await getKnowledgePilotStatus(config)).observedDays).toEqual([])
    const path = join(config.dataDir, 'knowledge-pilot/state.json')
    const state = JSON.parse(await readFile(path, 'utf8').catch(() => '{"version":1,"items":[],"runs":[],"queries":[],"viewStatus":"pending"}'))
    state.runs.push({ id: 'historical', mode: 'live', status: 'completed', accepted: 1, date: '2026-10-22', startedAt: new Date().toISOString(), scopes: { work: 1, personal: 0 } })
    await writeFile(path, JSON.stringify(state))
    expect(await getKnowledgePilotStatus(config)).toMatchObject({ observedDays: [], readyForExpansion: false })
  })

  test('千条受控样本检索耗时可量测并保留日期和计数', async () => {
    const { config } = await setup()
    await runKnowledgePilot(config, '2026-10-23', { records: Array.from({ length: 1000 }, (_, index) => record({
      id: `record-${index}`, turnId: `turn-${index}`, userSummary: `工作参数样本 ${index}`,
    })) })
    const result = await searchKnowledgePilot(config, { query: '样本 999', scope: 'work', limit: 1 })
    expect(result.items).toHaveLength(1)
    expect(result.items[0].userSummary).toContain('999')
    expect(result.elapsedMs).toBeLessThan(2000)
    const status = await getKnowledgePilotStatus(config)
    expect(status.queries.at(-1)).toMatchObject({ count: 1, scope: 'work' })
    expect(status.queries.at(-1)?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(status.observationReady).toBe(false)
  })

  test('整场来源标签不自动归属，混合聊天逐轮核验后才进入对应域', async () => {
    const { config } = await setup()
    await capturePilot(config, '2026-10-23', { records: [
      record({ id: 'work-1', turnId: 'work-1', userSummary: '工作接口参数核对' }),
      record({ id: 'private-2', turnId: 'private-2', userSummary: '个人婚礼预算' }),
      record({ id: 'work-3', turnId: 'work-3', userSummary: '继续工作接口核对' }),
    ] })
    expect((await searchKnowledgePilot(config, { scope: 'work', query: '婚礼' })).items).toEqual([])
    const pending = await getKnowledgePilotPending(config)
    expect(pending).toHaveLength(3)
    for (const item of pending) {
      const personal = item.recordId === 'private-2'
      await classifyKnowledgePilotItem(config, { id: item.id, expectedRevision: item.revision,
        scope: personal ? 'personal' : 'work', project: personal ? '个人知识体系' : 'va-gamecenter-fed', reason: '隔离用例逐轮核对主题' })
    }
    expect((await searchKnowledgePilot(config, { scope: 'work', query: '婚礼' })).items).toEqual([])
    expect((await searchKnowledgePilot(config, { scope: 'personal', query: '婚礼' })).items).toHaveLength(1)
    expect((await getKnowledgePilotHandoff(config, { scope: 'work' })).markdown).not.toContain('婚礼')
  })

  test('独立注册后移除旧配置和原会话登记，已有两域记录仍可读取、修订和忘记', async () => {
    const { config } = await setup()
    await runKnowledgePilot(config, '2026-10-23', { records: [record(), record({ id: 'private', turnId: 'private',
      nativeSessionId: 'personal-session', cwd: '/private', userSummary: '个人知识体系参数笔记' })] })
    await initializeKnowledgeRegistry(config)
    await rm(join(config.dataDir, 'knowledge-pilot', 'config.json'))
    const registry = (await readKnowledgeRegistry(config))!
    await writeFile(join(config.dataDir, 'knowledge-runtime', 'registry.json'), JSON.stringify({ ...registry, revision: 2, sources: [] }))
    expect((await searchKnowledgePilot(config, { scope: 'work', query: '参数' })).items).toHaveLength(1)
    expect((await searchKnowledgePilot(config, { scope: 'personal', query: '参数' })).items).toHaveLength(1)
    const item = (await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0]
    const corrected = await reviseKnowledgePilotItem(config, { id: item.id, expectedRevision: item.revision, action: 'correct', text: '独立运行后仍需真实设备验证' })
    expect((await searchKnowledgePilot(config, { scope: 'work', query: '真实设备' })).items).toHaveLength(1)
    await reviseKnowledgePilotItem(config, { id: item.id, expectedRevision: corrected.revision, action: 'forget' })
    expect(await getKnowledgePilotStatus(config)).toMatchObject({ counts: { forgotten: 1, personal: 1, work: 0 }, readyForExpansion: false })
  })

  test('登记新会话只更新采集白名单，混合正文保持逐轮待分类', async () => {
    const { root, config, pilot } = await setup()
    await saveKnowledgePilotConfig(config, { ...pilot, sources: [
      { scope: 'work', project: 'va-gamecenter-fed', sessionIds: ['old-work-session'] }, pilot.sources[1],
    ] })
    const registry = await initializeKnowledgeRegistry(config)
    await registerReviewedKnowledgeSource(config, { project: 'va-gamecenter-fed', sessionId: 'new-work-session', reason: '调用方核验了该来源中的工作轮次',
      sourcePath: join(root, 'source.jsonl'), turnId: 'reviewed-turn', sourceContentHash: 'a'.repeat(64), expectedRevision: registry.revision })
    await rm(join(config.dataDir, 'knowledge-pilot', 'config.json'))
    const run = await capturePilot(config, '2026-10-23', { records: [record({ nativeSessionId: 'new-work-session', cwd: '/different',
      userSummary: '这轮同时涉及个人安排和工作接口' })] })
    expect(run).toMatchObject({ pendingClassification: 1, accepted: 0, excluded: 0 })
    expect((await getKnowledgePilotPending(config))[0]).toMatchObject({ scope: 'unclassified', proposedScope: 'work' })
    expect((await searchKnowledgePilot(config, { scope: 'work', query: '个人' })).items).toEqual([])
    expect((await searchKnowledgePilot(config, { scope: 'personal', query: '个人' })).items).toEqual([])
    const pending = (await getKnowledgePilotPending(config))[0]
    await classifyKnowledgePilotItem(config, { id: pending.id, expectedRevision: pending.revision, scope: 'personal', project: '个人知识体系', reason: '逐轮重读后采用个人范围' })
    expect((await searchKnowledgePilot(config, { scope: 'personal', query: '个人' })).items).toHaveLength(1)
    await expect(saveKnowledgePilotConfig(config, pilot)).rejects.toThrow('独立知识注册表')
  })

  test('独立注册表损坏时不回退旧配置绕过范围', async () => {
    const { config } = await setup()
    await initializeKnowledgeRegistry(config)
    await writeFile(join(config.dataDir, 'knowledge-runtime', 'registry.json'), '{broken')
    await expect(getKnowledgePilotStatus(config)).rejects.toThrow('损坏')
    await expect(capturePilot(config, '2026-10-23', { records: [record()] })).rejects.toThrow('损坏')
  })

  test('旧日期补采及同时间未完成快照不能覆盖最新完成状态', async () => {
    const { config } = await setup()
    await runKnowledgePilot(config, '2026-10-24', { records: [record({ date: '2026-10-24', endedAt: '2026-10-24T01:00:00Z', taskState: 'completed', assistantSummary: '最新完成记录' })] })
    await runKnowledgePilot(config, '2026-10-23', { records: [record({ assistantSummary: '旧进行中记录' })] })
    await runKnowledgePilot(config, '2026-10-24', { records: [record({ date: '2026-10-24', endedAt: '2026-10-24T01:00:00.000Z', taskState: 'in_progress', assistantSummary: '晚提交旧快照' })] })
    const item = (await getKnowledgePilotHandoff(config, { scope: 'work' })).items[0]
    expect(item).toMatchObject({ date: '2026-10-24', taskState: 'completed', assistantSummary: '最新完成记录', revision: 1 })
  })
})

async function writeLiveLog(codexRoot: string, date: string, sessionId: string, cwd: string, user: string) {
  const directory = join(codexRoot, 'sessions')
  await mkdir(directory, { recursive: true })
  const event = (type: string, payload: unknown) => JSON.stringify({ type, timestamp: `${date}T01:00:00Z`, payload })
  await writeFile(join(directory, `${sessionId}.jsonl`), [
    event('session_meta', { id: sessionId, cwd, source: 'cli' }),
    event('event_msg', { type: 'thread_settings_applied', model: 'configured-model' }),
    event('event_msg', { type: 'task_started', turn_id: `turn-${date}` }),
    event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }] }),
    event('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '已记录来源，仍需核验结果' }] }),
    event('event_msg', { type: 'task_complete', turn_id: `turn-${date}` }),
  ].join('\n'))
}
