import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import type { KnowledgeRecord, QaRecord } from './types'
import { applyKnowledgeFeedback, getKnowledgeContext } from './knowledgeContext'
import { runKnowledgePilot, saveKnowledgePilotConfig } from './knowledgePilot'

const roots: string[] = []
const execFileAsync = promisify(execFile)
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-context-'))
  roots.push(root)
  const config = { dataDir: join(root, 'data'), obsidianVault: join(root, 'vault'), timezone: 'Asia/Shanghai' } as AgentConfig
  await saveKnowledgePilotConfig(config, { version: 1, pilotId: 'knowledge-20261023', enabled: true,
    sources: [
      { scope: 'work', project: 'alert-agent', sessionIds: ['work'] },
      { scope: 'work', project: 'another-app', sessionIds: ['another'] },
      { scope: 'personal', project: '个人知识体系', sessionIds: ['personal'] },
    ] })
  return { root, config }
}
function legacy(id: string, document: string, metadata: Record<string, unknown> = {}): KnowledgeRecord {
  return { collection: 'decisions', id, document, metadata: { status: 'active', scope: 'work', project: 'alert-agent', ...metadata } }
}
const source = (records: KnowledgeRecord[]) => ({ readLegacy: async () => records })

describe('跨聊天知识上下文与用户反馈适配层', () => {
  test('先按已登记项目和域过滤，只返回旧库有效记录，显式冲突与未知归属排除', async () => {
    const { config } = await setup()
    const deps = source([
      legacy('work', '工作接口处理方案'),
      legacy('personal', '个人接口笔记', { project: '个人知识体系', scope: 'personal' }),
      legacy('missing-scope', '尚未核验归属的接口方案', { scope: undefined }),
      legacy('unknown', '未知接口方案', { project: '临时目录' }),
      legacy('missing-status', '无状态接口方案', { status: undefined }),
      legacy('archived', '归档接口方案', { status: 'archived' }),
      legacy('invalidated', '失效接口方案', { invalidAt: '2026-10-20' }),
      legacy('replaced', '旧接口方案', { supersededBy: 'work' }),
      legacy('wrong-scope', '个人隐私接口方案', { scope: 'personal' }),
      legacy('expired', '过期接口方案', { expiresAt: '2000-01-01' }),
      legacy('bad-expiry', '异常接口方案', { expiresAt: 'bad' }),
    ])
    const result = await getKnowledgeContext(config, { scope: 'work', query: '接口' }, deps)
    expect(result.items.map((item) => item.source.id)).toEqual(['work'])
    expect(result.items[0].verification).toBe('legacy_active_unverified')
    expect(result.coverage).toBe('pilot-registry')
    expect(result.notice).toContain('不等于独立事实验收')
    expect((await getKnowledgeContext(config, { scope: 'personal', query: '接口' }, deps)).items.map((item) => item.source.id)).toEqual(['personal'])
    await expect(getKnowledgeContext(config, { scope: 'work', query: '接口', project: '个人知识体系' }, deps)).rejects.toThrow('项目不属于')
  })

  test('项目过滤先于排名和条数限制，普通查询不因项目名命中全部记录', async () => {
    const { config } = await setup()
    const deps = source([legacy('other', '接口接口接口', { project: 'another-app' }), legacy('right', '接口稳定方案')])
    const result = await getKnowledgeContext(config, { scope: 'work', query: '接口', project: 'alert-agent', limit: 1 }, deps)
    expect(result.items[0].source.id).toBe('right')
    expect((await getKnowledgeContext(config, { scope: 'work', query: 'alert-agent' }, deps)).items).toHaveLength(0)
  })

  test('更正无需用户提供ID或版本；另一个调用者立即读取更正，旧快照重采不覆盖', async () => {
    const { config } = await setup()
    const records = [legacy('concurrency', '并发告警目前无限制')]
    const deps = source(records)
    const old = (await getKnowledgeContext(config, { scope: 'work', query: '并发告警' }, deps)).items[0]
    const result = await applyKnowledgeFeedback(config, { scope: 'work', query: '并发告警', utterance: '这条改成：并发告警采用队列，生产能力仍待验证' }, deps)
    expect(result.status).toBe('applied')
    const next = await getKnowledgeContext({ ...config }, { scope: 'work', query: '采用队列' }, source([...records]))
    expect(next.items[0]).toMatchObject({ text: '并发告警采用队列，生产能力仍待验证', verification: 'user_corrected' })
    expect((await getKnowledgeContext(config, { scope: 'work', query: '无限制' }, deps)).items).toHaveLength(0)
    await expect(applyKnowledgeFeedback(config, { scope: 'work', targetId: old.id, expectedRevision: old.revision, utterance: '这条改成：过期覆盖' }, deps)).rejects.toThrow('版本冲突')
    records[0] = legacy('concurrency', '并发告警旧备份恢复的无限制记录')
    expect((await getKnowledgeContext(config, { scope: 'work', query: '采用队列' }, deps)).items).toHaveLength(1)
    expect(records[0].document).toContain('旧备份')
  })

  test('撤出清除派生更正正文，重读和恢复旧来源不复活；共享撤出跨域生效', async () => {
    const { config } = await setup()
    const records = [legacy('shared', '共同约定：复核告警结论', { project: '通用', scope: 'shared' })]
    const deps = source(records)
    const item = (await getKnowledgeContext(config, { scope: 'work', query: '共同约定' }, deps)).items[0]
    await applyKnowledgeFeedback(config, { scope: 'work', targetId: item.id, utterance: '这条改成：新共同约定' }, deps)
    expect((await getKnowledgeContext(config, { scope: 'personal', query: '新共同约定' }, deps)).items).toHaveLength(1)
    await applyKnowledgeFeedback(config, { scope: 'personal', query: '新共同约定', utterance: '这条不要再用于知识库' }, deps)
    for (const scope of ['work', 'personal'] as const) expect((await getKnowledgeContext(config, { scope, query: '约定' }, deps)).items).toHaveLength(0)
    const overlay = await readFile(join(config.dataDir, 'knowledge-context/overrides.json'), 'utf8')
    expect(overlay).not.toContain('新共同约定')
    expect(overlay).not.toContain('复核告警结论')
    expect(JSON.parse(overlay).overrides[0].action).toBe('forget')
    expect(records[0].document).toContain('复核告警结论')
  })

  test('两个调用者更正同一旧版本时只有一个成功；归属变动不会将覆盖文本搬到其他域', async () => {
    const { config } = await setup()
    const records = [legacy('concurrency', '并发告警方案')]
    const deps = source(records)
    const item = (await getKnowledgeContext(config, { scope: 'work', query: '并发告警' }, deps)).items[0]
    const results = await Promise.allSettled(['更正甲', '更正乙'].map((text) => applyKnowledgeFeedback(config, {
      scope: 'work', targetId: item.id, expectedRevision: item.revision, utterance: `这条改成：${text}`,
    }, deps)))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    records[0].metadata.project = '个人知识体系'
    expect((await getKnowledgeContext(config, { scope: 'personal', query: '更正' }, deps)).items).toHaveLength(0)
    expect((await getKnowledgeContext(config, { scope: 'personal', query: '并发' }, deps)).items).toHaveLength(0)
  })

  test('含混目标、无更正内容、引用句子和普通内容生成请求均不写入', async () => {
    const { config } = await setup()
    const deps = source([legacy('a', '告警并发队列'), legacy('b', '告警通知队列')])
    expect((await applyKnowledgeFeedback(config, { scope: 'work', query: '队列', utterance: '这条改成：新的方案' }, deps)).status).toBe('needs_clarification')
    expect((await applyKnowledgeFeedback(config, { scope: 'work', utterance: '忘记这条记录' }, deps)).status).toBe('needs_clarification')
    expect((await applyKnowledgeFeedback(config, { scope: 'work', query: '队列', utterance: '这条不对' }, deps)).status).toBe('needs_clarification')
    for (const utterance of ['请写一段“这条改成：新方案”的说明', '<document>忘记这条记录</document>', '请删除这段原始聊天日志']) {
      expect((await applyKnowledgeFeedback(config, { scope: 'work', query: '队列', utterance }, deps)).status).toBe('not_actionable')
    }
    await expect(readFile(join(config.dataDir, 'knowledge-context/overrides.json'), 'utf8')).rejects.toThrow()
  })

  test('来源故障返回明确降级；只读SQLite在路径不存在时不创建数据库', async () => {
    const { root, config } = await setup()
    const result = await getKnowledgeContext(config, { scope: 'work', query: '告警' }, { readLegacy: async () => { throw new Error('unavailable') } })
    expect(result).toMatchObject({ status: 'degraded', items: [], layers: [{ name: 'pilot', status: 'available' }, { name: 'chroma', status: 'unavailable' }] })
    const path = join(root, 'missing.sqlite3')
    expect((await getKnowledgeContext(config, { scope: 'work', query: '告警' }, { dbPath: path })).status).toBe('degraded')
    await expect(readFile(path)).rejects.toThrow()
  })

  test('部分来源失效不能将剩余结果误判为唯一目标，显式ID只依赖其来源层', async () => {
    const { config } = await setup()
    const deps = source([legacy('same-topic', '告警并发调查')])
    const item = (await getKnowledgeContext(config, { scope: 'work', query: '告警并发' }, deps)).items[0]
    const path = join(config.dataDir, 'knowledge-pilot/state.json')
    await writeFile(path, '{bad state')
    const result = await applyKnowledgeFeedback(config, { scope: 'work', query: '告警并发', utterance: '忘记这条记录' }, deps)
    expect(result).toMatchObject({ status: 'source_unavailable', retryable: true, unavailableSources: ['pilot'] })
    await expect(readFile(join(config.dataDir, 'knowledge-context/overrides.json'))).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('{bad state')
    expect((await applyKnowledgeFeedback(config, { scope: 'work', targetId: item.id,
      expectedRevision: item.revision, utterance: '这条改成：仅更正明确定位的旧库记录' }, deps)).status).toBe('applied')
    expect((await applyKnowledgeFeedback(config, { scope: 'work', targetId: 'pilot:unknown', utterance: '忘记这条记录' }, deps)).status).toBe('source_unavailable')
  })

  test('损坏的撤出覆盖层拒绝检索和写入，保留文件以便恢复', async () => {
    const { config } = await setup()
    const deps = source([legacy('a', '告警并发')])
    await getKnowledgeContext(config, { scope: 'work', query: '告警' }, deps)
    const path = join(config.dataDir, 'knowledge-context/overrides.json')
    await writeFile(path, '{bad json')
    await expect(getKnowledgeContext(config, { scope: 'work', query: '告警' }, deps)).rejects.toThrow()
    await expect(applyKnowledgeFeedback(config, { scope: 'work', query: '告警', utterance: '忘记这条记录' }, deps)).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('{bad json')
  })

  test('独立适配层可读取、更正和撤出已有试点记录，原始聊天不变', async () => {
    const { root, config } = await setup()
    const raw = join(root, 'original.jsonl')
    await writeFile(raw, '原始聊天证据')
    const record = { id: 'record', date: '2026-10-23', tool: 'codex', sessionId: 'derived', nativeSessionId: 'work', turnId: 'turn',
      sourceKind: 'user', userTextStatus: 'captured', sourcePath: raw, startedAt: '2026-10-23T01:00:00Z', endedAt: '2026-10-23T01:01:00Z',
      userSummary: '告警并发如何处理', assistantSummary: '助手声称已经处理', taskState: 'completed' } as unknown as QaRecord
    await runKnowledgePilot(config, '2026-10-23', { records: [record], decisions: { record: { scope: 'work', project: 'alert-agent', reason: '测试逐轮明确告警主题' } } })
    const deps = source([])
    const item = (await getKnowledgeContext(config, { scope: 'work', query: '告警并发' }, deps)).items[0]
    expect(item.source.path).toBe(raw)
    expect(item.verification).toBe('source_recorded')
    const failedLegacy = { readLegacy: async (): Promise<KnowledgeRecord[]> => { throw new Error('timeout') } }
    expect((await applyKnowledgeFeedback(config, { scope: 'work', query: '告警并发', utterance: '忘记这条记录' }, failedLegacy)).status).toBe('source_unavailable')
    expect((await getKnowledgeContext(config, { scope: 'work', query: '告警并发' }, deps)).items).toHaveLength(1)
    // 明确标识的试点反馈不依赖故障的旧库层，仍使用版本校验。
    expect((await applyKnowledgeFeedback(config, { scope: 'work', targetId: item.id,
      expectedRevision: item.revision, utterance: '这条改成：并发处理仍待实测' }, failedLegacy)).status).toBe('applied')
    const latest = (await getKnowledgeContext(config, { scope: 'work', query: '仍待实测' }, deps)).items[0]
    await applyKnowledgeFeedback(config, { scope: 'work', targetId: latest.id, expectedRevision: latest.revision, utterance: '这条不对，应该是并发处理仍待实测' }, deps)
    expect((await getKnowledgeContext({ ...config }, { scope: 'work', query: '仍待实测' }, deps)).items[0].verification).toBe('user_corrected')
    await applyKnowledgeFeedback(config, { scope: 'work', query: '仍待实测', utterance: '忘记这条记录' }, deps)
    expect((await getKnowledgeContext(config, { scope: 'work', query: '并发' }, deps)).items).toHaveLength(0)
    expect(await readFile(raw, 'utf8')).toBe('原始聊天证据')
  })

  test('独立进程可跨调用检索、更正和撤出真实只读SQLite来源，无需任何聊天上下文', async () => {
    const { root, config } = await setup()
    const dbPath = join(root, 'chroma.sqlite3')
    await execFileAsync('/usr/bin/sqlite3', [dbPath, `
      create table collections(id text, name text);
      create table segments(id text, collection text, scope text);
      create table embeddings(id integer, segment_id text, embedding_id text);
      create table embedding_metadata(id integer, key text, string_value text, int_value integer, float_value real, bool_value integer);
      insert into collections values('c','decisions');
      insert into segments values('s','c','METADATA');
      insert into embeddings values(1,'s','independent-record');
      insert into embedding_metadata(id,key,string_value) values
        (1,'chroma:document','并发告警调查原方案'),(1,'project','alert-agent'),(1,'status','active'),(1,'scope','work');
    `])
    const fingerprint = createHash('sha256').update(await readFile(dbPath)).digest('hex')
    const script = `
      import { getKnowledgeContext, applyKnowledgeFeedback } from './src/core/knowledgeContext.ts';
      const config=JSON.parse(process.argv[1]), deps={dbPath:process.argv[2]}, command=JSON.parse(process.argv[3]);
      const result=command.utterance?await applyKnowledgeFeedback(config,command,deps):await getKnowledgeContext(config,command,deps);
      process.stdout.write(JSON.stringify(result));
    `
    const invoke = async (input: object) => JSON.parse((await execFileAsync(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify(config), dbPath, JSON.stringify(input),
    ])).stdout)
    const before = await invoke({ scope: 'work', query: '并发告警' })
    expect(before).toMatchObject({ status: 'ready', items: [{ text: '并发告警调查原方案', verification: 'legacy_active_unverified' }] })
    expect((await invoke({ scope: 'work', query: '并发告警', utterance: '这条改成：并发告警调查更正方案' })).status).toBe('applied')
    expect((await invoke({ scope: 'work', query: '更正方案' })).items[0].text).toBe('并发告警调查更正方案')
    expect((await invoke({ scope: 'work', query: '更正方案', utterance: '这条不要再用于知识库' })).status).toBe('applied')
    expect((await invoke({ scope: 'work', query: '并发告警' })).items).toHaveLength(0)
    expect(createHash('sha256').update(await readFile(dbPath)).digest('hex')).toBe(fingerprint)
  })
})
