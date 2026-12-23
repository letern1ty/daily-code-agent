import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import type { AgentConfig } from './config'
import type { QaRecord } from './types'
import { withArchiveLock } from './archiveStorage'
import * as archiveStorage from './archiveStorage'

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), discover: vi.fn() }))
vi.mock('./qaRecords', () => ({ refreshQaRecords: mocks.refresh }))
vi.mock('./discoverProjects', () => ({ discoverProjects: mocks.discover }))
import { isSessionArchiveComplete, runDailySessionArchive, verifySessionArchiveManifest } from './sessionArchive'
import { archivePaths, noteKeys, sha256 } from './sessionArchiveLayout'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'archive-lifecycle-'))
  const config = { dataDir: join(root, 'data'), obsidianVault: join(root, 'vault'), scanRoot: join(root, 'projects'), timezone: 'Asia/Shanghai' } as AgentConfig
  const record: QaRecord = {
    id: 'turn-1', date: '2026-10-23', tool: 'codex', sessionId: 'native-1', nativeSessionId: 'native-1', turnId: 'turn-1',
    sourcePath: join(root, 'source.jsonl'), cwd: join(root, 'projects', 'demo'), startedAt: '2026-10-23T01:00:00Z', endedAt: '2026-10-23T01:10:00Z',
    userSummary: '帮我核对接口参数', assistantSummary: '已核对接口 GET /api/demo，测试通过。', usefulness: 'useful', usefulnessReason: 'test', decisionMethod: 'rules',
    evidence: [], tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningOutputTokens: 0, reportedTotalTokens: 2, allTokens: 2 },
    includedInReport: true, sourceKind: 'user', taskState: 'completed', userTextStatus: 'captured', parserVersion: 2,
  }
  mocks.refresh.mockResolvedValue({ records: [record] })
  mocks.discover.mockResolvedValue([{ name: 'demo', path: join(root, 'projects', 'demo') }])
  return { root, config, record }
}

describe('新增归档生命周期', () => {
  test('候选隔离、真实日期、无永久原子双写，重跑幂等且产物可校验', async () => {
    const { config } = await setup()
    const first = await runDailySessionArchive(config, '2026-10-23')
    expect(first).toMatchObject({ promotionMode: 'candidate-only', syncedCount: 0, skippedCount: 0, deferredCount: 1 })
    const candidates = JSON.parse(await readFile(first.candidatePath!, 'utf8'))
    expect(candidates.candidates[0]).toMatchObject({ date: '2026-10-23', lifecycle: 'candidate', sourceRecordId: 'turn-1' })
    await expect(readFile(join(config.obsidianVault!, '30 经验沉淀', 'API', `${candidates.candidates[0].id}.md`))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await isSessionArchiveComplete(config, '2026-10-23')).toBe(true)
    const second = await runDailySessionArchive(config, '2026-10-23')
    expect(await readFile(second.candidatePath!, 'utf8')).toBe(await readFile(first.candidatePath!, 'utf8'))
    const manifest = JSON.parse(await readFile(second.manifestPath, 'utf8'))
    expect(manifest).toMatchObject({ version: 3, archiveLayout: 'compact-v1', status: 'complete', promotionMode: 'candidate-only' })
    expect(manifest.outcomes[0].status).toBe('deferred')
    expect(manifest.files).toHaveLength(8)
    expect(manifest.emptyNotes).toEqual(['solutionPath', 'supersedeCandidatePath'])
    expect(await readFile(first.notePath!, 'utf8')).not.toContain('同日期《全项目-Agent已验证解决方案》')
  })

  test('人工修改过的 Markdown 保留，机器产物损坏后可按原签名重建', async () => {
    const { config } = await setup()
    const date = '2026-10-23'
    const result = await runDailySessionArchive(config, date)
    const before = await readFile(result.manifestPath, 'utf8')
    const original = await readFile(result.factPath!, 'utf8')
    const corrected = original + '\n用户核对过的补充证据\n'
    await writeFile(result.factPath!, corrected)
    expect(await isSessionArchiveComplete(config, date)).toBe(false)
    await expect(runDailySessionArchive(config, date)).rejects.toThrow('冲突')
    expect(await readFile(result.factPath!, 'utf8')).toBe(corrected)
    expect(await readFile(result.manifestPath, 'utf8')).toBe(before)
    await writeFile(result.factPath!, original)
    await writeFile(result.candidatePath!, 'damaged')
    expect(await isSessionArchiveComplete(config, date)).toBe(false)
    await runDailySessionArchive(config, date)
    expect(await isSessionArchiveComplete(config, date)).toBe(true)
    await rm(result.candidatePath!)
    expect(await isSessionArchiveComplete(config, date)).toBe(false)
  })

  test('已有未登记的正文优先保留，冲突不会写入一半归档', async () => {
    const { config } = await setup()
    const date = '2026-10-23'
    const paths = archivePaths(config, date)
    await mkdir(dirname(paths.factPath), { recursive: true })
    await writeFile(paths.factPath, '人工识别的独有证据')
    await expect(runDailySessionArchive(config, date)).rejects.toThrow('未经回执登记')
    expect(await readFile(paths.factPath, 'utf8')).toBe('人工识别的独有证据')
    await expect(readFile(paths.notePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('无结果日仅留回执；再次运行不会生空文件，迟到的真实记录可归档', async () => {
    const { config, root, record } = await setup()
    mocks.refresh.mockResolvedValue({ records: [] })
    const date = '2026-10-23'
    const first = await runDailySessionArchive(config, date)
    const originalReceipt = await readFile(first.manifestPath, 'utf8')
    const result = await runDailySessionArchive(config, date)
    expect(await readFile(result.manifestPath, 'utf8')).toBe(originalReceipt)
    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'))
    expect(manifest).toMatchObject({ manifestOnly: true, sessionCount: 0, emptyNotes: [...noteKeys], files: [] })
    expect(await readdir(join(root,'data/agent-memory'))).toEqual(expect.arrayContaining(['locks','runs']))
    expect((await readdir(join(root,'data/agent-memory'))).sort()).toEqual(['locks', 'runs'])
    await expect(readdir(join(root,'vault'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await isSessionArchiveComplete(config, date)).toBe(true)
    for (const change of [
      { summaryCount: 1 }, { candidateCount: 3 }, { includedSessionCount: 1 }, { sessionCount: 1 },
      { excludedSessionCount: 2 }, { sourceReferences: [{}] }, { outcomes: [{ id: 'bogus' }] },
      { outputSummary: { ...manifest.outputSummary, artifactBytes: 5 } },
      { emptyNotes: noteKeys.slice(1) }, { emptyNotes: [...noteKeys, 'notePath'] },
      { outputSummary: { ...manifest.outputSummary, activeFactCount: 1 } },
      { outputSummary: { ...manifest.outputSummary, pendingClassificationCount: 1 } },
      { date: '2026-10-24' }, { factPath: archivePaths(config,date).factPath },
      { files: [{ path: result.manifestPath, sha256: '0'.repeat(64) }] },
    ]) expect(await verifySessionArchiveManifest(config,date,{ ...manifest, ...change })).toBe(false)
    mocks.refresh.mockResolvedValue({ records: [record] })
    const updated = await runDailySessionArchive(config,date)
    expect(updated.notePath).toEqual(archivePaths(config,date).notePath)
    expect(await isSessionArchiveComplete(config,date)).toBe(true)
  })

  test('只采到无结果的会话时把来源指针留在唯一回执；真实待办仍生成纪要', async () => {
    const { config, record, root } = await setup()
    const date = record.date
    const noise: QaRecord = { ...record, usefulness: 'not_useful', includedInReport: false, userSummary: '无内容的测试原文',
      assistantSummary: 'new session', sourceLine: 12 }
    const internal: QaRecord = { ...noise, id: 'internal', sessionId: 'internal-session', sourceKind: 'subagent' }
    mocks.refresh.mockResolvedValue({ records: [noise, internal] })
    const result = await runDailySessionArchive(config, date)
    const receiptText = await readFile(result.manifestPath, 'utf8')
    const receipt = JSON.parse(receiptText)
    expect(receipt).toMatchObject({ manifestOnly: true, sessionCount: 2, includedSessionCount: 1, excludedSessionCount: 1,
      summaryCount: 0, files: [], sourceReferences: [
        { tool: 'codex', project: 'demo', sessionId: noise.sessionId, recordId: noise.id, endedAt: noise.endedAt, sourcePath: noise.sourcePath, sourceLine: 12, excluded: false },
        { sessionId: internal.sessionId, recordId: internal.id, excluded: true },
      ] })
    expect(receiptText).not.toContain(noise.userSummary)
    expect(receiptText).not.toContain(noise.assistantSummary)
    expect((await readdir(join(root, 'data/agent-memory'))).sort()).toEqual(['locks', 'runs'])
    await expect(readdir(join(root, 'vault'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await isSessionArchiveComplete(config, date)).toBe(true)
    expect(await verifySessionArchiveManifest(config, date, { ...receipt, sourceReferences: receipt.sourceReferences.slice(1) })).toBe(false)
    mocks.refresh.mockResolvedValueOnce({ records: [] })
    await expect(runDailySessionArchive(config, date)).rejects.toThrow('会话指针冲突')
    expect(await readFile(result.manifestPath, 'utf8')).toBe(receiptText)
    const stray = archivePaths(config, date).indexPath
    await mkdir(dirname(stray), { recursive: true })
    await writeFile(stray, '用户补充的索引')
    expect(await isSessionArchiveComplete(config, date)).toBe(false)
    await expect(runDailySessionArchive(config, date)).rejects.toThrow('冲突')
    expect(await readFile(stray, 'utf8')).toBe('用户补充的索引')
    await rm(stray)
    mocks.refresh.mockResolvedValue({ records: [noise, { ...record, id: 'pending', taskState: 'in_progress',
      assistantSummary: '阻塞于测试账号缺少权限，待管理员确认。' }] })
    const pending = await runDailySessionArchive(config, date)
    expect(await readFile(pending.notePath!, 'utf8')).toContain('待管理员确认')
    expect(await readFile(pending.indexPath!, 'utf8')).toContain(noise.sessionId)
    expect(await isSessionArchiveComplete(config, date)).toBe(true)
  })

  test('来源突然变空、解析失败时保留原有内容和成功回执', async () => {
    const { config } = await setup()
    const result = await runDailySessionArchive(config,'2026-10-23')
    const before = await readFile(result.manifestPath,'utf8')
    mocks.refresh.mockResolvedValueOnce({ records: [] })
    await expect(runDailySessionArchive(config,'2026-10-23')).rejects.toThrow('冲突')
    mocks.refresh.mockRejectedValueOnce(new Error('来源不可读取'))
    await expect(runDailySessionArchive(config,'2026-10-23')).rejects.toThrow('来源不可读取')
    expect(await readFile(result.manifestPath,'utf8')).toBe(before)
    expect(await isSessionArchiveComplete(config,'2026-10-23')).toBe(true)
  })

  test('支持原九文件回执、已迁移 v2 和早期保留件；显式重跑历史也不覆盖人工证据', async () => {
    const { config } = await setup()
    const date = '2026-10-23'
    const paths = archivePaths(config,date)
    const result = await runDailySessionArchive(config,date)
    const current = JSON.parse(await readFile(result.manifestPath,'utf8'))
    const old = { ...current, version: 2 }
    delete old.archiveLayout
    delete old.emptyNotes
    delete old.manifestOnly
    old.files = old.files.filter((f: { path: string }) => f.path !== paths.supersedeData)
    for (const key of ['solutionPath', 'supersedeCandidatePath'] as const) {
      await mkdir(dirname(paths[key]), { recursive:true })
      await writeFile(paths[key],'旧模板')
      old[key]=paths[key]
      old.files.push({path:paths[key],sha256:sha256('旧模板')})
    }
    expect(await verifySessionArchiveManifest(config,date,old)).toBe(true)
    const compact = { ...current, version: 2, files: current.files.filter((f:{path:string})=>f.path!==paths.supersedeData), historicalCompaction:true }
    for (const key of compact.emptyNotes as Array<'solutionPath'|'supersedeCandidatePath'>) await rm(paths[key])
    expect(await verifySessionArchiveManifest(config,date,compact)).toBe(true)
    expect(await verifySessionArchiveManifest(config,date,{ ...compact, files:compact.files.slice(1) })).toBe(false)
    const legacy = { ...compact, version:undefined, parserVersion:undefined, status:undefined, retainedFiles:compact.files, files:undefined }
    await writeFile(result.manifestPath,JSON.stringify(legacy))
    mocks.refresh.mockRejectedValue(new Error('历史不得重新采集'))
    expect((await runDailySessionArchive(config,date)).notePath).toEqual(paths.notePath)
    await writeFile(paths.notePath,'手工更正')
    await expect(runDailySessionArchive(config,date)).rejects.toThrow('保留件校验失败')
    expect(await readFile(paths.notePath,'utf8')).toBe('手工更正')
    expect(await readFile(result.manifestPath,'utf8')).toBe(JSON.stringify(legacy))
  })

  test('解析失败保留失败回执并抛错，不创建成功产物', async () => {
    const { config } = await setup()
    mocks.refresh.mockRejectedValueOnce(new Error('损坏的来源日志'))
    await expect(runDailySessionArchive(config, '2026-10-23')).rejects.toThrow('损坏的来源日志')
    const manifest = JSON.parse(await readFile(join(config.dataDir, 'agent-memory/runs/2026-10-23.json'), 'utf8'))
    expect(manifest.status).toBe('failed')
    expect(await isSessionArchiveComplete(config, '2026-10-23')).toBe(false)
  })

  test('中途写入失败恢复本次写入的全部文件，之后可重试', async () => {
    const { config } = await setup()
    const date = '2026-10-23'
    const paths = archivePaths(config, date)
    const originalWrite = archiveStorage.writeAtomicText
    const failure = vi.spyOn(archiveStorage, 'writeAtomicText').mockImplementation(async (path, text, encoding) => {
      if (path === paths.factPath) throw new Error('模拟空间不足')
      return originalWrite(path, text, encoding)
    })
    try {
      await expect(runDailySessionArchive(config, date)).rejects.toThrow('模拟空间不足')
    } finally {
      failure.mockRestore()
    }
    for (const path of Object.values(paths)) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await isSessionArchiveComplete(config, date)).toBe(false)
    await runDailySessionArchive(config, date)
    expect(await isSessionArchiveComplete(config, date)).toBe(true)
  })

  test('子代理与未完成轮次不会成为永久知识候选', async () => {
    const { config, record } = await setup()
    mocks.refresh.mockResolvedValue({ records: [{ ...record, sourceKind: 'subagent' }, { ...record, id: 'incomplete', taskState: 'in_progress' }] })
    const result = await runDailySessionArchive(config, '2026-10-23')
    expect(result.candidateCount).toBe(0)
    const facts = JSON.parse(await readFile(join(config.dataDir, 'agent-memory/facts/2026-10-23.json'), 'utf8'))
    expect(facts.facts).toHaveLength(1)
    expect(facts.facts[0]).toMatchObject({ status: 'blocked', verificationState: 'unverified' })
  })

  test('同日期并发归档拒绝覆盖，释放后能够重试', async () => {
    const { config } = await setup()
    await withArchiveLock(config.dataDir, '2026-10-23', async () => {
      await expect(runDailySessionArchive(config, '2026-10-23')).rejects.toThrow('正在运行')
    })
    expect((await runDailySessionArchive(config, '2026-10-23')).promotionMode).toBe('candidate-only')
  })
})
