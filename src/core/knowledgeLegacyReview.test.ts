import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { getCurrentLegacyReview, hashLegacyKnowledgeRecord, readKnowledgeLegacyReviews, readLegacyKnowledgeRecords,
  reviewLegacyKnowledgeRecord, type KnowledgeLegacyRecord, type ReviewLegacyKnowledgeInput } from './knowledgeLegacyReview'

const execFileAsync = promisify(execFile)
const directories: string[] = []
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const projectScopes = { 'work-app': 'work', '个人主题': 'personal' } as const
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'legacy-review-'))
  directories.push(root)
  const config = { dataDir: join(root, 'data'), timezone: 'UTC' } as AgentConfig
  const runtime = join(config.dataDir, 'knowledge-runtime')
  await mkdir(runtime, { recursive: true })
  const registry = { version: 1, revision: 1, enabled: true, rollout: 'pilot', projects: [
    { project: 'work-app', scope: 'work', roots: [join(root, 'work')], reason: '受控工作项目' },
    { project: '个人主题', scope: 'personal', roots: [], reason: '受控个人主题' },
  ], sources: [] }
  const registryPath = join(runtime, 'registry.json')
  await writeFile(registryPath, JSON.stringify(registry))
  const evidencePath = join(root, 'full-source.md')
  const evidence = '这是完整来源。work-app 的本地告警接口用于公司工作项目；当前记录是历史来源，不代表线上验收。\n'
  await writeFile(evidencePath, evidence)
  return { root, config, registry, registryPath, tablePath: join(runtime, 'legacy-reviews.json'), evidencePath, evidence }
}
function record(changes: Partial<KnowledgeLegacyRecord> = {}): KnowledgeLegacyRecord {
  return { collection: 'apis', id: 'legacy-api', document: 'work-app 在当时讨论过本地告警接口；真实线上接入尚未核验。',
    metadata: { project: '通用', date: '2026-10-01', type: 'api' }, ...changes }
}
function input(source: KnowledgeLegacyRecord, env: Awaited<ReturnType<typeof setup>>, changes: Partial<ReviewLegacyKnowledgeInput> = {}): ReviewLegacyKnowledgeInput {
  return { collection: source.collection, id: source.id, sourceContentHash: hashLegacyKnowledgeRecord(source), scope: 'work', project: 'work-app',
    reason: '完整正文点名工作项目，与独立来源中的工作接口范围一致；只补历史归属，不验收事实。',
    evidence: [{ path: env.evidencePath, sha256: sha(env.evidence), claim: 'work-app 的本地告警接口用于公司工作项目' }],
    quality: 'complete', expectedRevision: 0, ...changes }
}
const depsFor = (source: KnowledgeLegacyRecord) => ({ readLegacy: async () => [structuredClone(source)] })

describe('旧知识范围补证侧层', () => {
  test('完整指纹按键稳定，正文空白、typed值、嵌套结构和原始存储列变化均失配', () => {
    const a = record({ metadata: { b: 1, a: '1', nested: { z: false, x: [1, 2] } } })
    expect(hashLegacyKnowledgeRecord(a)).toBe(hashLegacyKnowledgeRecord({ ...a, metadata: { nested: { x: [1, 2], z: false }, a: '1', b: 1 } }))
    for (const changed of [
      { ...a, document: a.document + '\n' }, { ...a, id: 'another' },
      { ...a, metadata: { ...a.metadata, b: '1' } }, { ...a, metadata: { ...a.metadata, nested: { z: 'false', x: [1, 2] } } },
      { ...a, metadata: { ...a.metadata, nested: [['z', false], ['x', [1, 2]]] } },
    ]) expect(hashLegacyKnowledgeRecord(changed)).not.toBe(hashLegacyKnowledgeRecord(a))
    const raw = record({ metadata: { value: 1 }, metadataStorage: [{ key: 'value', string_value: null, int_value: 1, float_value: null, bool_value: null }] })
    expect(hashLegacyKnowledgeRecord(raw)).not.toBe(hashLegacyKnowledgeRecord({ ...raw,
      metadataStorage: [{ key: 'value', string_value: null, int_value: null, float_value: 1, bool_value: null }] }))
    expect(() => hashLegacyKnowledgeRecord(record({ metadata: { integer: 2 ** 53 } }))).toThrow()
    expect(() => hashLegacyKnowledgeRecord({ ...raw, metadataStorage: [{ key: 'value', string_value: null, int_value: 2 ** 53, float_value: null, bool_value: null }] })).toThrow()
    expect(() => hashLegacyKnowledgeRecord({ ...raw, metadataStorage: [{ key: 'value', string_value: null, int_value: null, float_value: null, bool_value: 2 }] })).toThrow()
  })

  test('无表可用且不落盘；缺scope/status补证仅历史来源，不改原metadata或补shared', async () => {
    const env = await setup(), source = record()
    expect(await readKnowledgeLegacyReviews(env.config)).toEqual({ version: 1, revision: 0, reviews: [] })
    await expect(readFile(env.tablePath)).rejects.toThrow()
    const original = structuredClone(source)
    const table = await reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))
    expect(table).toMatchObject({ version: 1, revision: 1, reviews: [{ scope: 'work', project: 'work-app', quality: 'complete',
      kind: 'historical_reference', verification: 'source_recorded', revision: 1, registryRevision: 1 }] })
    expect(getCurrentLegacyReview(source, table, projectScopes)).toEqual(table.reviews[0])
    expect(source).toEqual(original)
    expect(source.metadata.status).toBeUndefined()
    expect(source.metadata.scope).toBeUndefined()
    expect(await readKnowledgeLegacyReviews(env.config)).toEqual(table)
  })

  test('来源正文/任意metadata变化或当前项目范围变化自动失效，无关追加会话不影响映射', async () => {
    const env = await setup(), source = record()
    const table = await reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))
    expect(getCurrentLegacyReview({ ...source, document: source.document + '补充' }, table, projectScopes)).toBeUndefined()
    expect(getCurrentLegacyReview({ ...source, metadata: { ...source.metadata, date: '2026-10-02' } }, table, projectScopes)).toBeUndefined()
    expect(getCurrentLegacyReview(source, table, { 'work-app': 'personal' })).toBeUndefined()
    expect(getCurrentLegacyReview(source, table, {})).toBeUndefined()
    expect(getCurrentLegacyReview(source, table, { ...projectScopes })).toBeDefined()
    const changed = input(source, env, { expectedRevision: 1 })
    await expect(reviewLegacyKnowledgeRecord(env.config, changed, { readLegacy: async () => [{ ...source, document: source.document + '变化' }] })).rejects.toThrow('指纹')
    expect((await readKnowledgeLegacyReviews(env.config)).revision).toBe(1)
  })

  test('未知/跨域项目、shared、标签单独作理由与证据hash/摘录不匹配均拒绝', async () => {
    const env = await setup(), source = record()
    for (const changes of [
      { project: 'unknown' }, { project: '个人主题' }, { scope: 'shared' as 'work' }, { reason: '只依据 project=通用' },
      { evidence: [] }, { evidence: [{ path: env.evidencePath, sha256: 'a'.repeat(64) }] },
      { evidence: [{ path: env.evidencePath, sha256: sha(env.evidence), claim: '不在完整证据中的声明' }] },
      { evidence: [{ path: env.root, sha256: sha(env.evidence) }] },
    ]) await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env, changes), depsFor(source))).rejects.toThrow()
    await expect(readFile(env.tablePath)).rejects.toThrow()
    const conflicting = record({ metadata: { project: '个人主题' } })
    await expect(reviewLegacyKnowledgeRecord(env.config, input(conflicting, env), depsFor(conflicting))).rejects.toThrow('另一登记域')
  })

  test('显式坏状态、过期/坏时间、撤出标记、占位与截断都不能以complete复活', async () => {
    const env = await setup()
    for (const metadata of [
      ...['invalid', 'archived', 'superseded', 'expired', 'completed'].map((status) => ({ status })),
      { invalidAt: '2026-10-01' }, { supersededBy: 'new' }, { withdrawnAt: '2026-10-01' },
      { expiresAt: '2000-01-01' }, { expiresAt: 'bad-date' }, { scope: 'personal' },
    ]) {
      const source = record({ metadata })
      await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))).rejects.toThrow()
    }
    for (const document of ['', 'Codex 本地日志未可靠还原用户问题；助手声称已修复。', '用户诉求缺失；助手声称已修复。', '这是正文 [truncated]', '这是半截链接…']) {
      const source = record({ document })
      await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))).rejects.toThrow('占位')
    }
    const source = record()
    await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env, { quality: 'partial' as 'complete' }), depsFor(source))).rejects.toThrow('质量')
    await expect(readFile(env.tablePath)).rejects.toThrow()
  })

  test('源在核验期间或注册表在核验期间变化，拒绝保存', async () => {
    const env = await setup(), source = record()
    let reads = 0
    await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), { readLegacy: async () => {
      reads++
      return [reads === 1 ? source : { ...source, document: source.document + '变化' }]
    } })).rejects.toThrow('期间完整来源变化')
    reads = 0
    await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), { readLegacy: async () => {
      if (++reads === 2) await writeFile(env.registryPath, JSON.stringify({ ...env.registry, revision: 2 }))
      return [source]
    } })).rejects.toThrow('注册范围变化')
    await expect(readFile(env.tablePath)).rejects.toThrow()
  })

  test('坏表、未知事实等级、坏overlay和已forget均失败，不覆盖原表或另建撤出表', async () => {
    const env = await setup(), source = record()
    for (const bad of ['{broken', JSON.stringify({ version: 1, revision: 0, reviews: [{}] })]) {
      await writeFile(env.tablePath, bad)
      await expect(readKnowledgeLegacyReviews(env.config)).rejects.toThrow('损坏')
      await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))).rejects.toThrow('损坏')
      expect(await readFile(env.tablePath, 'utf8')).toBe(bad)
    }
    await rm(env.tablePath)
    const table = await reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))
    await writeFile(env.tablePath, JSON.stringify({ ...table, reviews: [{ ...table.reviews[0], verification: 'verified' }] }))
    await expect(readKnowledgeLegacyReviews(env.config)).rejects.toThrow('损坏')
    await rm(env.tablePath)
    const overlayDir = join(env.config.dataDir, 'knowledge-context')
    await mkdir(overlayDir, { recursive: true })
    const overlayPath = join(overlayDir, 'overrides.json')
    await writeFile(overlayPath, '{broken')
    await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))).rejects.toThrow()
    const overlay = JSON.stringify({ version: 1, overrides: [{ id: 'chroma:apis:legacy-api', scope: 'work', project: 'work-app', revision: 1, action: 'forget' }] })
    await writeFile(overlayPath, overlay)
    await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))).rejects.toThrow('已被用户撤出')
    expect(await readFile(overlayPath, 'utf8')).toBe(overlay)
    await expect(readFile(env.tablePath)).rejects.toThrow()
  })

  test('缺失/损坏/停用注册表不能回退旧配置', async () => {
    const env = await setup(), source = record()
    for (const contents of [undefined, '{broken', JSON.stringify({ ...env.registry, enabled: false })]) {
      if (contents === undefined) await rm(env.registryPath)
      else await writeFile(env.registryPath, contents)
      await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env), depsFor(source))).rejects.toThrow()
    }
    await expect(readFile(env.tablePath)).rejects.toThrow()
  })

  test('拒绝不安全版本和无法递增的版本上限，防止CAS加一不变', async () => {
    const env = await setup(), source = record()
    await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env, { expectedRevision: 2 ** 53 }), depsFor(source))).rejects.toThrow('安全')
    await writeFile(env.tablePath, JSON.stringify({ version: 1, revision: 2 ** 53, reviews: [] }))
    await expect(readKnowledgeLegacyReviews(env.config)).rejects.toThrow('损坏')
    await writeFile(env.tablePath, JSON.stringify({ version: 1, revision: Number.MAX_SAFE_INTEGER, reviews: [] }))
    await expect(reviewLegacyKnowledgeRecord(env.config, input(source, env, { expectedRevision: Number.MAX_SAFE_INTEGER }), depsFor(source))).rejects.toThrow('安全上限')
    expect((await readKnowledgeLegacyReviews(env.config)).revision).toBe(Number.MAX_SAFE_INTEGER)
  })

  test('真实独立Node进程同时使用表版本0时，只允许一份CAS写入', async () => {
    const env = await setup(), source = record()
    const packetPath = join(env.root, 'packet.json')
    await writeFile(packetPath, JSON.stringify({ config: env.config, input: input(source, env), source }))
    const moduleUrl = pathToFileURL(resolve('src/core/knowledgeLegacyReview.ts')).href
    const code = `import {readFile} from 'node:fs/promises';const m=await import(${JSON.stringify(moduleUrl)});const p=JSON.parse(await readFile(process.argv[1],'utf8'));try{await m.reviewLegacyKnowledgeRecord(p.config,p.input,{readLegacy:async()=>[p.source]});console.log('applied')}catch(e){console.log(e.message.includes('版本冲突')?'conflict':'unexpected')}`
    const outputs = await Promise.all([0, 1].map(() => execFileAsync(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'),
      '--input-type', 'module', '--eval', code, packetPath], { env: { PATH: process.env.PATH, TSX_DISABLE_CACHE: '1' } })))
    expect(outputs.map((item) => item.stdout.trim()).sort()).toEqual(['applied', 'conflict'])
    expect(await readKnowledgeLegacyReviews(env.config)).toMatchObject({ revision: 1, reviews: [expect.objectContaining({ revision: 1 })] })
  })

  test('真实SQLite只读保留typed列，补证不改库；typed列改动使原review失效；缺库/坏表不创建或修复', async () => {
    const env = await setup(), dbPath = join(env.root, 'legacy.sqlite3')
    await execFileAsync('/usr/bin/sqlite3', [dbPath, `
      create table collections(id text,name text);create table segments(id text,collection text,scope text);
      create table embeddings(id integer,segment_id text,embedding_id text);
      create table embedding_metadata(id integer,key text,string_value text,int_value integer,float_value real,bool_value integer);
      insert into collections values('c','apis');insert into segments values('s','c','METADATA');insert into embeddings values(1,'s','legacy-api');
      insert into embedding_metadata values(1,'chroma:document','完整历史接口说明',null,null,null);
      insert into embedding_metadata values(1,'project','通用',null,null,null);
      insert into embedding_metadata values(1,'number',null,1,null,null);
      insert into embedding_metadata values(1,'bool',null,null,null,0);
    `])
    const originalHash = sha(await readFile(dbPath))
    const [source] = await readLegacyKnowledgeRecords(env.config, { dbPath })
    expect(source.metadata).toEqual({ bool: false, number: 1, project: '通用' })
    expect(source.metadataStorage?.map((cell) => cell.key)).toEqual(['bool', 'number', 'project'])
    const table = await reviewLegacyKnowledgeRecord(env.config, input(source, env), { dbPath })
    expect(getCurrentLegacyReview(source, table, projectScopes)).toBeDefined()
    expect(sha(await readFile(dbPath))).toBe(originalHash)
    await execFileAsync('/usr/bin/sqlite3', [dbPath, "update embedding_metadata set string_value='1',int_value=null where key='number'"])
    const [changed] = await readLegacyKnowledgeRecords(env.config, { dbPath })
    expect(changed.metadata.number).toBe('1')
    expect(getCurrentLegacyReview(changed, table, projectScopes)).toBeUndefined()
    const missing = join(env.root, 'missing.sqlite3')
    await expect(readLegacyKnowledgeRecords(env.config, { dbPath: missing })).rejects.toThrow()
    await expect(readFile(missing)).rejects.toThrow()
    await execFileAsync('/usr/bin/sqlite3', [dbPath, 'drop table embedding_metadata'])
    const brokenHash = sha(await readFile(dbPath))
    await expect(readLegacyKnowledgeRecords(env.config, { dbPath })).rejects.toThrow()
    expect(sha(await readFile(dbPath))).toBe(brokenHash)
  })
})
