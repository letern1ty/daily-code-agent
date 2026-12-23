import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, expect, test } from 'vitest'
import { beginSourceDateIndex } from './codexSourceDateIndex'
import { collectCodexQaRecords } from './codexQaParser'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
const old = { start: new Date('2026-10-22T16:00:00Z'), end: new Date('2026-10-23T16:00:00Z') }
const later = { start: new Date('2026-11-02T16:00:00Z'), end: new Date('2026-11-03T16:00:00Z') }
const at = Date.parse('2026-10-23T03:00:00Z')
const classify = () => ({ usefulness: 'useful' as const, usefulnessReason: 'test', decisionMethod: 'rules' as const, evidence: [] })
const events = () => [
  { type: 'session_meta', payload: { id: 'index-session', source: 'cli' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 'one' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'private user body' }] } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'one', last_agent_message: 'private assistant body' } },
].map(e => JSON.stringify({ ...e, timestamp: '2026-10-23T03:00:00Z' })).join('\n') + '\n'
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'source-date-')); dirs.push(root)
  await mkdir(join(root, 'sessions'))
  const source = join(root, 'sessions/source.jsonl.zst'); await writeFile(source, zstdCompressSync(events()))
  return { root, source, cache: join(root, 'index') }
}

test('冷热结果相同，真实时间不相交时命中提示；只保存日期元数据及私有权限', async () => {
  const { root, source, cache } = await setup()
  const plain = await collectCodexQaRecords(root, '2026-10-23', old, classify)
  const cold = await collectCodexQaRecords(root, '2026-10-23', old, classify, { sourceIndexDirectory: cache })
  const warm = await collectCodexQaRecords(root, '2026-10-23', old, classify, { sourceIndexDirectory: cache })
  expect(cold.records).toEqual(plain.records); expect(warm).toEqual(cold)
  expect((await beginSourceDateIndex(source, cache, 5, later)).canSkip).toBe(true)
  const skipped = await collectCodexQaRecords(root, '2026-11-03', later, classify, { sourceIndexDirectory: cache })
  expect(skipped.scannedSourcePaths).toEqual([source]); expect(skipped.indexedSkippedSources).toBe(1)
  expect(skipped.scannedSessionIds).toEqual([plain.records[0].nativeSessionId])
  const names = await readdir(cache); expect(names).toHaveLength(1); expect(names[0]).toMatch(/^[a-f0-9]{4}\.json$/)
  const f = join(cache, names[0]); const text = await readFile(f, 'utf8')
  expect(text).not.toContain('private'); expect(text).not.toContain(source)
  expect((await stat(f)).mode & 0o777).toBe(0o600)
})

test('变更、替换或解析版本变化均使范围提示失效；解析期间变化不提交', async () => {
  const { source, cache } = await setup()
  const first = await beginSourceDateIndex(source, cache, 5, later)
  await first.complete({ min: at, max: at }); expect((await beginSourceDateIndex(source, cache, 5, later)).canSkip).toBe(true)
  expect((await beginSourceDateIndex(source, cache, 6, later)).canSkip).toBe(false)
  await writeFile(source, zstdCompressSync(events() + '\n'))
  expect((await beginSourceDateIndex(source, cache, 5, later)).canSkip).toBe(false)
  await first.complete({ min: at, max: at }); expect((await beginSourceDateIndex(source, cache, 5, later)).canSkip).toBe(false)
  const next = await beginSourceDateIndex(source, cache, 5, later)
  await rm(source); await writeFile(source, zstdCompressSync(events()))
  await next.complete({ min: at, max: at }); expect((await beginSourceDateIndex(source, cache, 5, later)).canSkip).toBe(false)
})

test('坏结构、误损和大索引退回解析；索引路径不可写不阻断有效来源', async () => {
  const { source, root, cache } = await setup()
  await (await beginSourceDateIndex(source, cache, 5, later)).complete({ min: at, max: at })
  const file = join(cache, (await readdir(cache))[0])
  const entry = JSON.parse(await readFile(file, 'utf8')); entry.bounds.min = 0
  await writeFile(file, JSON.stringify(entry)); expect((await beginSourceDateIndex(source, cache, 5, later)).canSkip).toBe(false)
  await writeFile(file, 'x'.repeat(9000)); expect((await beginSourceDateIndex(source, cache, 5, later)).canSkip).toBe(false)
  const blocked = join(root, 'blocked'); await writeFile(blocked, 'not-directory')
  expect((await collectCodexQaRecords(root, '2026-10-23', old, classify, { sourceIndexDirectory: blocked })).records).toHaveLength(1)
})

test('显式来源读取完全绕过提示，包括看似有效但不匹配窗口的缓存', async () => {
  const { source, root, cache } = await setup()
  await (await beginSourceDateIndex(source, cache, 5, old)).complete({ min: 0, max: 0 })
  expect((await collectCodexQaRecords(root, '2026-10-23', old, classify, { sourceIndexDirectory: cache, sourcePaths: [source] })).records).toHaveLength(1)
})

test('新文件不会被旧索引忽略，UTC边界支持不同本地日窗口，重复并发原子写保持可读', async () => {
  const { root, source, cache } = await setup()
  const snapshots = await Promise.all(Array.from({ length: 4 }, () => beginSourceDateIndex(source, cache, 5, later)))
  await Promise.all(snapshots.map(i => i.complete({ min: at, max: at })))
  expect((await beginSourceDateIndex(source, cache, 5, { start: new Date(at), end: new Date(at + 1) })).canSkip).toBe(false)
  expect((await beginSourceDateIndex(source, cache, 5, { start: new Date(at - 1), end: new Date(at) })).canSkip).toBe(true)
  await writeFile(join(root, 'sessions/new.jsonl'), events().replace('index-session', 'new-session'))
  const result = await collectCodexQaRecords(root, '2026-10-23', old, classify, { sourceIndexDirectory: cache })
  expect(result.records).toHaveLength(2)
})

test('数字时间戳沿用原parser行为，未支持的时间戳形式不建立空日期索引', async () => {
  const { root, source, cache } = await setup()
  const numeric = events().split('\n').filter(Boolean).map(line => ({ ...JSON.parse(line), timestamp: at })).map(e => JSON.stringify(e)).join('\n')
  await writeFile(source, zstdCompressSync(numeric))
  const cold = await collectCodexQaRecords(root, '2026-10-23', old, classify, { sourceIndexDirectory: cache })
  const warm = await collectCodexQaRecords(root, '2026-10-23', old, classify, { sourceIndexDirectory: cache })
  expect(cold.records).toHaveLength(1); expect(warm.records).toEqual(cold.records)
  expect(warm.indexedSkippedSources).toBe(0)
})
