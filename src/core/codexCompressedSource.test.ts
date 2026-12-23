import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { constants, zstdCompressSync } from 'node:zlib'
import { afterEach, expect, test } from 'vitest'
import { collectCodexQaRecords, codexSourceIdentity } from './codexQaParser'
import type { AgentConfig } from './config'
import { saveKnowledgePilotConfig } from './knowledgePilot'
import { initializeKnowledgeRegistry, readKnowledgeRegistry } from './knowledgeRegistry'
import { discoverKnowledgeSessions, enrollKnowledgeSession, getKnowledgeSourceEvidence } from './knowledgeSessionDiscovery'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const date = '2026-10-23'
const window = { start: new Date('2026-10-22T16:00:00Z'), end: new Date('2026-10-23T16:00:00Z') }
const classify = () => ({ usefulness: 'useful' as const, usefulnessReason: '合成正文', decisionMethod: 'rules' as const, evidence: [] })
function content(user = 'alert-agent的队列如何管理', sessionId = 'compressed-new') {
  const event = (type: string, payload: object) => JSON.stringify({ type, timestamp: '2026-10-23T03:00:00Z', payload })
  return [event('session_meta', { id: sessionId, cwd: '/work/alert-agent', source: 'cli' }),
    event('event_msg', { type: 'task_started', turn_id: 'turn-one' }),
    event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }] }),
    event('event_msg', { type: 'task_complete', turn_id: 'turn-one', last_agent_message: '保留完整结论，仍待实测。' }), ''].join('\n')
}
async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-zstd-'))); directories.push(root)
  const codexRoot = join(root, 'codex'); await mkdir(join(codexRoot, 'sessions'), { recursive: true })
  const path = join(codexRoot, 'sessions/session.jsonl')
  const config = { dataDir: join(root, 'data'), timezone: 'Asia/Shanghai', obsidianVault: join(root, 'vault') } as AgentConfig
  await saveKnowledgePilotConfig(config, { version: 1, pilotId: 'knowledge-20261023', enabled: true, startedOn: date, sources: [
    { scope: 'work', project: 'alert-agent', sessionIds: ['old-work'] },
    { scope: 'personal', project: '个人知识体系', sessionIds: ['old-personal'] },
  ] })
  await initializeKnowledgeRegistry(config)
  return { root, codexRoot, path, config, deps: { codexRoot } }
}

test('普通与压缩格式保持原生轮次、稳定条目ID和完整正文哈希，扫描共存时只采一次', async () => {
  const { codexRoot, path } = await setup()
  await writeFile(path, content()); const plain = await collectCodexQaRecords(codexRoot, date, window, classify)
  await writeFile(`${path}.zst`, zstdCompressSync(content()))
  let calls = 0
  const both = await collectCodexQaRecords(codexRoot, date, window, () => { calls++; return classify() })
  expect(calls).toBe(1); expect(both.scannedSourcePaths).toEqual([path])
  await rm(path)
  const compressed = await collectCodexQaRecords(codexRoot, date, window, classify)
  expect(compressed.records).toHaveLength(1)
  expect(compressed.records[0]).toMatchObject({ id: plain.records[0].id, nativeSessionId: 'compressed-new', turnId: 'turn-one', sourceContentHash: plain.records[0].sourceContentHash })
  expect(codexSourceIdentity(compressed.records[0].sourcePath!)).toBe(codexSourceIdentity(path))
})

test.each(['garbage', 'truncated'] as const)('损坏或截断压缩容器失败，不能将前部有效JSON当成完整成功：%s', async kind => {
  const { codexRoot, path } = await setup()
  const valid = zstdCompressSync(content())
  await writeFile(`${path}.zst`, kind === 'garbage' ? Buffer.from('not-zstd') : valid.subarray(0, valid.length - 2))
  await expect(collectCodexQaRecords(codexRoot, date, window, classify)).rejects.toThrow()
})

test('已有来源压缩后旧路径核验仍匹配，重新发现和登记保存实际压缩证明且没有扩大范围', async () => {
  const { config, path, deps } = await setup()
  await writeFile(path, content())
  const sample = (await discoverKnowledgeSessions(config, { date }, deps)).candidates[0].sample
  await writeFile(`${path}.zst`, zstdCompressSync(await readFile(path))); await rm(path)
  expect((await getKnowledgeSourceEvidence(config, sample, deps)).userText).toBe('alert-agent的队列如何管理')
  const found = (await discoverKnowledgeSessions(config, { date }, deps)).candidates[0].sample
  expect(found.sourcePath).toBe(`${path}.zst`); expect(found.sourceContentHash).toBe(sample.sourceContentHash)
  expect(await enrollKnowledgeSession(config, { ...sample, project: 'alert-agent', reason: '合成源全文核验', expectedRevision: 1 }, deps)).toMatchObject({ status: 'registered', revision: 2 })
  const registry = (await readKnowledgeRegistry(config))!
  expect(registry.projects).toHaveLength(2)
  expect(registry.sources.find(source => source.sessionId === sample.sessionId)?.proof?.sourcePath).toBe(`${path}.zst`)
})

test('压缩不放宽身份或完整后文校验，存在但坏plain不能改读良好压缩副本', async () => {
  const { config, path, deps } = await setup()
  const user = 'alert-agent' + '长正文'.repeat(80) + '末尾原文'
  await writeFile(path, content(user))
  const sample = (await discoverKnowledgeSessions(config, { date }, deps)).candidates[0].sample
  await writeFile(`${path}.zst`, zstdCompressSync(content(user))); await rm(path)
  await expect(getKnowledgeSourceEvidence(config, { ...sample, sessionId: 'forged' }, deps)).rejects.toThrow('身份不匹配')
  await writeFile(`${path}.zst`, zstdCompressSync(content(user.replace('末尾原文', '末尾已变'))))
  await expect(getKnowledgeSourceEvidence(config, sample, deps)).rejects.toThrow('已变化')
  await writeFile(`${path}.zst`, zstdCompressSync(content(user)))
  await writeFile(path, 'corrupt-line\n')
  await expect(getKnowledgeSourceEvidence(config, sample, deps)).rejects.toThrow('没有有效事件')
})

test('同名压缩回退的符号链接仍经过realpath边界检查，不能读库外文件', async () => {
  const { root, config, path, deps } = await setup()
  await writeFile(path, content())
  const sample = (await discoverKnowledgeSessions(config, { date }, deps)).candidates[0].sample
  await rm(path)
  const outside = join(root, 'outside.jsonl.zst'); await writeFile(outside, zstdCompressSync(content()))
  await symlink(outside, `${path}.zst`)
  await expect(getKnowledgeSourceEvidence(config, sample, deps)).rejects.toThrow('符号链接')
})

test('旧路径存在悬空链接时拒绝，不能用压缩回退掩盖坏路径', async () => {
  const { root, config, path, deps } = await setup()
  await writeFile(path, content())
  const sample = (await discoverKnowledgeSessions(config, { date }, deps)).candidates[0].sample
  await rm(path); await writeFile(`${path}.zst`, zstdCompressSync(content()))
  await symlink(join(root, 'missing.jsonl'), path)
  await expect(getKnowledgeSourceEvidence(config, sample, deps)).rejects.toThrow('ENOENT')
})

test('无内容长度的流式帧、原始块、RLE块和跳过帧可以完整解析', async () => {
  const { codexRoot, path } = await setup()
  const user = Buffer.from(content())
  const header = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0])
  const block = Buffer.alloc(3); block.writeUIntLE((user.length << 3) | 1, 0, 3)
  const rle = Buffer.alloc(3); rle.writeUIntLE((3 << 3) | 3, 0, 3)
  const skip = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0])
  await writeFile(`${path}.zst`, Buffer.concat([skip, header, block, user, header, rle, Buffer.from('\n')]))
  expect((await collectCodexQaRecords(codexRoot, date, window, classify)).records).toHaveLength(1)
})

test('第二个拼接帧截断仍失败，即使第一帧已经包含完整问答', async () => {
  const { codexRoot, path } = await setup()
  const first = zstdCompressSync(content()); const second = zstdCompressSync('\n'.repeat(100))
  await writeFile(`${path}.zst`, Buffer.concat([first, second.subarray(0, second.length - 1)]))
  await expect(collectCodexQaRecords(codexRoot, date, window, classify)).rejects.toThrow('截断')
})

test('带校验和帧损坏或缺失校验和都拒绝，不将前部问答计为成功', async () => {
  const { codexRoot, path } = await setup()
  const valid = zstdCompressSync(content(), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  await writeFile(`${path}.zst`, valid)
  expect((await collectCodexQaRecords(codexRoot, date, window, classify)).records).toHaveLength(1)
  await writeFile(`${path}.zst`, valid.subarray(0, valid.length - 1))
  await expect(collectCodexQaRecords(codexRoot, date, window, classify)).rejects.toThrow('截断')
  valid[valid.length - 1] ^= 1
  await writeFile(`${path}.zst`, valid)
  await expect(collectCodexQaRecords(codexRoot, date, window, classify)).rejects.toThrow()
})

test('多正常帧连接不丢后段，JSON和中文UTF8跨帧仍保持完整正文哈希', async () => {
  const { codexRoot, path } = await setup()
  const raw = Buffer.from(content('alert-agent告警中文分段'))
  await writeFile(path, raw)
  const plain = (await collectCodexQaRecords(codexRoot, date, window, classify)).records[0]
  const split = raw.indexOf(Buffer.from('告警')) + 1
  await writeFile(`${path}.zst`, Buffer.concat([zstdCompressSync(raw.subarray(0, split)), zstdCompressSync(raw.subarray(split))]))
  await rm(path)
  const compressed = (await collectCodexQaRecords(codexRoot, date, window, classify)).records[0]
  expect(compressed).toMatchObject({ id: plain.id, sourceContentHash: plain.sourceContentHash, userSummary: 'alert-agent告警中文分段' })
})
