import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { hasKnowledgeRuntimeConfiguration, initializeKnowledgeRegistry, readKnowledgeRegistry, registerReviewedKnowledgeSource, type RegisterReviewedKnowledgeSourceInput } from './knowledgeRegistry'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-registry-'))
  directories.push(root)
  const config = { dataDir: join(root, 'data'), timezone: 'Asia/Shanghai', obsidianVault: join(root, 'vault') } as AgentConfig
  const legacy = { version: 1, pilotId: 'knowledge-20261023', enabled: true, startedOn: '2026-10-23', sources: [
    { scope: 'work', project: 'alert-agent', roots: ['/work/alert-agent'], sessionIds: ['work-session'] },
    { scope: 'personal', project: '个人知识体系', sessionIds: ['personal-session'] },
  ] }
  const legacyPath = join(config.dataDir, 'knowledge-pilot', 'config.json')
  await mkdir(join(config.dataDir, 'knowledge-pilot'), { recursive: true })
  await writeFile(legacyPath, JSON.stringify(legacy))
  return { root, config, legacy, legacyPath, path: join(config.dataDir, 'knowledge-runtime', 'registry.json') }
}
function proof(root: string, changes: Partial<RegisterReviewedKnowledgeSourceInput> = {}): RegisterReviewedKnowledgeSourceInput {
  return { project: 'alert-agent', sessionId: 'new-work-session', reason: '调用方已核验本地来源中的真实用户轮次',
    sourcePath: join(root, 'rollout.jsonl'), turnId: 'turn-1', sourceContentHash: 'a'.repeat(64), expectedRevision: 1, ...changes }
}

describe('knowledgeRegistry 独立项目与来源登记', () => {
  test('运行探测优先独立注册表，停用或损坏不能借旧配置继续', async () => {
    const { config, path, legacyPath } = await setup()
    expect(await hasKnowledgeRuntimeConfiguration(config)).toBe(true)
    const registry = await initializeKnowledgeRegistry(config)
    await rm(legacyPath)
    expect(await hasKnowledgeRuntimeConfiguration(config)).toBe(true)
    await writeFile(legacyPath, '{}')
    await writeFile(path, JSON.stringify({ ...registry, enabled: false }))
    expect(await hasKnowledgeRuntimeConfiguration(config)).toBe(false)
    await writeFile(path, '{broken')
    await expect(hasKnowledgeRuntimeConfiguration(config)).rejects.toThrow('损坏')
    await rm(path)
    await rm(legacyPath)
    expect(await hasKnowledgeRuntimeConfiguration(config)).toBe(false)
  })
  test('仅显式初始化迁入既有两域，旧配置移走后仍能幂等读取', async () => {
    const { config, legacyPath } = await setup()
    expect(await readKnowledgeRegistry(config)).toBeUndefined()
    const first = await initializeKnowledgeRegistry(config)
    expect(first).toMatchObject({ version: 1, revision: 1, enabled: true, rollout: 'pilot', startedOn: '2026-10-23', projects: [
      { project: 'alert-agent', scope: 'work', roots: ['/work/alert-agent'] },
      { project: '个人知识体系', scope: 'personal', roots: [] },
    ], sources: [{ sessionId: 'work-session', project: 'alert-agent' }, { sessionId: 'personal-session', project: '个人知识体系' }] })
    expect(JSON.stringify(first)).not.toContain('ownerThread')
    await rename(legacyPath, `${legacyPath}.archived`)
    expect(await readKnowledgeRegistry(config)).toEqual(first)
    expect(await initializeKnowledgeRegistry(config)).toEqual(first)
  })

  test('追加既有项目的新来源，重复登记幂等且不改写旧凭据', async () => {
    const { root, config } = await setup()
    await initializeKnowledgeRegistry(config)
    const input = proof(root)
    const next = await registerReviewedKnowledgeSource(config, input)
    expect(next.revision).toBe(2)
    expect(next.sources.at(-1)).toMatchObject({ sessionId: input.sessionId, project: 'alert-agent', reason: input.reason,
      proof: { sourcePath: input.sourcePath, turnId: input.turnId, sourceContentHash: input.sourceContentHash } })
    expect(await registerReviewedKnowledgeSource(config, { ...input, reason: '重复发现时保留首次凭据' })).toEqual(next)
    expect((await readKnowledgeRegistry(config))?.sources).toHaveLength(3)
    await expect(registerReviewedKnowledgeSource(config, proof(root, { sessionId: 'another-session' }))).rejects.toThrow('版本冲突')
    await expect(registerReviewedKnowledgeSource(config, proof(root, { sessionId: 'personal-session' }))).rejects.toThrow('其他项目')
    await expect(registerReviewedKnowledgeSource(config, proof(root, { project: '其他新项目', expectedRevision: 2 }))).rejects.toThrow('既有项目')
  })

  test('两个并发登记使用相同版本时只能追加一份，失败方重新核验版本', async () => {
    const { root, config } = await setup()
    await initializeKnowledgeRegistry(config)
    const results = await Promise.allSettled(['new-a', 'new-b'].map((sessionId) => registerReviewedKnowledgeSource(config, proof(root, { sessionId }))))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect(String(rejected.reason)).toContain('版本冲突')
    expect(await readKnowledgeRegistry(config)).toMatchObject({ revision: 2, sources: expect.any(Array) })
    expect((await readKnowledgeRegistry(config))?.sources).toHaveLength(3)
  })

  test('字段校验、未知项目、跨域来源和空理由不能扩大白名单', async () => {
    const { root, config } = await setup()
    await initializeKnowledgeRegistry(config)
    for (const invalid of [
      { reason: '' }, { sessionId: '../escape' }, { turnId: 'invalid\nturn' }, { sourcePath: 'relative.jsonl' },
      { sourceContentHash: 'short-hash' }, { expectedRevision: 0 },
    ]) await expect(registerReviewedKnowledgeSource(config, proof(root, invalid))).rejects.toThrow()
    expect((await readKnowledgeRegistry(config))?.revision).toBe(1)
    expect((await readKnowledgeRegistry(config))?.sources).toHaveLength(2)
  })

  test('损坏注册表不能按缺失回退，global阶段或第三项目不能写入', async () => {
    const { config, path } = await setup()
    const first = await initializeKnowledgeRegistry(config)
    await writeFile(path, '{broken')
    await expect(readKnowledgeRegistry(config)).rejects.toThrow('损坏')
    await expect(initializeKnowledgeRegistry(config)).rejects.toThrow('损坏')
    expect(await readFile(path, 'utf8')).toBe('{broken')
    await writeFile(path, JSON.stringify({ ...first, rollout: 'global' }))
    await expect(readKnowledgeRegistry(config)).rejects.toThrow('损坏')
    await writeFile(path, JSON.stringify({ ...first, projects: [...first.projects, { project: '第三项目', scope: 'work', roots: [], reason: '越界' }] }))
    await expect(readKnowledgeRegistry(config)).rejects.toThrow('损坏')
  })

  test('迁入不能增加第三项目、跨项目重复会话或个人目录来源', async () => {
    const { config, legacyPath, legacy } = await setup()
    for (const sources of [
      [...legacy.sources, { scope: 'work', project: '新项目', sessionIds: ['new'] }],
      [legacy.sources[0], { scope: 'personal', project: '个人知识体系', sessionIds: ['work-session'] }],
      [legacy.sources[0], { scope: 'personal', project: '个人知识体系', roots: ['/personal'], sessionIds: ['personal-session'] }],
    ]) {
      await writeFile(legacyPath, JSON.stringify({ ...legacy, sources }))
      await expect(initializeKnowledgeRegistry(config)).rejects.toThrow()
      expect(await readKnowledgeRegistry(config)).toBeUndefined()
    }
  })

  test('来源清空不删除项目表，旧会话不作为运行所有者', async () => {
    const { config, path, legacyPath } = await setup()
    const first = await initializeKnowledgeRegistry(config)
    await writeFile(path, JSON.stringify({ ...first, revision: 2, sources: [] }))
    await rm(legacyPath)
    expect(await readKnowledgeRegistry(config)).toMatchObject({ revision: 2, sources: [], projects: first.projects })
  })
})
