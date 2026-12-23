import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { applyKnowledgeFeedback, getKnowledgeContext } from './knowledgeContext'
import { saveKnowledgePilotConfig } from './knowledgePilot'
import { initializeKnowledgeRegistry } from './knowledgeRegistry'
import { hashLegacyKnowledgeRecord, reviewLegacyKnowledgeRecord, type KnowledgeLegacyRecord } from './knowledgeLegacyReview'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'legacy-context-'))
  roots.push(root)
  const config = { dataDir: join(root, 'data'), obsidianVault: join(root, 'vault'), timezone: 'Asia/Shanghai' } as AgentConfig
  await saveKnowledgePilotConfig(config, { version: 1, pilotId: 'knowledge-20261023', enabled: true,
    sources: [{ scope: 'work', project: 'alert-agent', sessionIds: ['work'] },
      { scope: 'personal', project: '个人知识体系', sessionIds: ['personal'] }] })
  await initializeKnowledgeRegistry(config)
  const evidence = join(root, 'source.md')
  await writeFile(evidence, '历史接口方案来自alert-agent文档，仅验证范围，不代表上线。')
  const records: KnowledgeLegacyRecord[] = [{ collection: 'apis', id: 'missing-scope', document: '历史告警接口方案待验证', metadata: { project: '通用' } }]
  const deps = { readLegacy: async () => records }
  const review = async (expectedRevision: number) => reviewLegacyKnowledgeRecord(config, {
    collection: 'apis', id: records[0].id, sourceContentHash: hashLegacyKnowledgeRecord(records[0]), scope: 'work', project: 'alert-agent',
    reason: '完整旧正文与已核对本机文档一致指向告警项目，补工作范围且保持历史参考身份。',
    evidence: [{ path: evidence, sha256: createHash('sha256').update(await readFile(evidence)).digest('hex') }],
    quality: 'complete', expectedRevision,
  }, deps)
  return { config, records, deps, review }
}
test('缺scope/status旧记录补证后仅当前域历史参考；源变更不沿用补证', async () => {
  const { config, records, deps, review } = await setup()
  expect((await getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)).items).toHaveLength(0)
  await review(0)
  const result = await getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)
  expect(result.items[0]).toMatchObject({ project: 'alert-agent', scope: 'work', verification: 'historical_reference', scopeReview: { revision: 1 } })
  expect((await getKnowledgeContext(config, { scope: 'personal', query: '告警接口' }, deps)).items).toHaveLength(0)
  records[0].document = '来源被修改后的告警接口内容'
  expect((await getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)).items).toHaveLength(0)
})
test('范围补证修订进入反馈CAS，更正和撤出仍由同一覆盖层生效', async () => {
  const { config, records, deps, review } = await setup()
  await review(0)
  const old = (await getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)).items[0]
  await review(1)
  await expect(applyKnowledgeFeedback(config, { scope: 'work', targetId: old.id, expectedRevision: old.revision,
    utterance: '这条改成：过期版本误写' }, deps)).rejects.toThrow('版本冲突')
  const corrected = await applyKnowledgeFeedback(config, { scope: 'work', targetId: old.id, utterance: '这条改成：告警接口新说明，仍待真实联调' }, deps)
  const next = (await getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)).items[0]
  expect(corrected).toMatchObject({ status: 'applied', revision: next.revision })
  expect(next).toMatchObject({ verification: 'user_corrected', text: '告警接口新说明，仍待真实联调' })
  await applyKnowledgeFeedback(config, { scope: 'work', targetId: next.id, expectedRevision: next.revision, utterance: '忘记这条记录' }, deps)
  expect((await getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)).items).toHaveLength(0)
  await expect(review(2)).rejects.toThrow()
  expect(records[0].document).toBe('历史告警接口方案待验证')
})
test('既有补证失效时不能借原active标签回退；坏侧表明确失败', async () => {
  const { config, records, deps, review } = await setup()
  records[0].metadata = { project: 'alert-agent', scope: 'work', status: 'active' }
  await review(0)
  records[0].document = '变更后的告警接口方案'
  expect((await getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)).items).toHaveLength(0)
  await writeFile(join(config.dataDir, 'knowledge-runtime', 'legacy-reviews.json'), '{broken')
  await expect(getKnowledgeContext(config, { scope: 'work', query: '告警接口' }, deps)).rejects.toThrow('侧表损坏')
})
