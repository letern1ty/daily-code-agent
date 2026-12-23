import express from 'express'
import type { Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AgentConfig } from '../core/config'
import type { KnowledgeRecord } from '../core/kbAudit'
import { applyKnowledgeFeedback } from '../core/knowledgeContext'
import { saveKnowledgePilotConfig } from '../core/knowledgePilot'
import { initializeKnowledgeRegistry } from '../core/knowledgeRegistry'
import type { KnowledgeDashboardItem } from '../core/knowledgePresentation'
import { createKnowledgeDashboardRouter } from './knowledgeDashboardRouter'

const roots: string[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-router-'))
  roots.push(root)
  const config = { dataDir: join(root, 'data'), obsidianVault: join(root, 'vault'), timezone: 'Asia/Shanghai' } as AgentConfig
  await saveKnowledgePilotConfig(config, { version: 1, pilotId: 'knowledge-20261023', enabled: true,
    sources: [{ scope: 'work', project: 'alert-agent', sessionIds: ['work'] },
      { scope: 'personal', project: '个人知识体系', sessionIds: ['personal'] }] })
  await initializeKnowledgeRegistry(config)
  const records: KnowledgeRecord[] = [{ collection: 'notes', id: 'same:id/中文', document: '旧词并发方案',
    metadata: { project: 'alert-agent', scope: 'work', status: 'active', type: 'bug', tags: '旧主题标签', title: '旧词并发排查' } },
  { collection: 'apis', id: 'same:id/中文', document: '另外接口方案', metadata: { project: 'alert-agent', scope: 'work', status: 'active', type: 'api', tags: '接口标签' } }]
  let fail = false
  const deps = { readLegacy: async () => {
    if (fail) throw new Error('/internal/secret?api_key=hidden')
    return records
  } }
  const app = express()
  app.use('/api/knowledge', createKnowledgeDashboardRouter(config, deps))
  const server = await new Promise<Server>(resolve => { const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate)) })
  servers.push(server)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('未取得隔离HTTP地址')
  const url = `http://127.0.0.1:${address.port}/api/knowledge`
  const request = async (path: string) => {
    const response = await fetch(`${url}${path}`)
    return { code: response.status, body: await response.json() as { items: KnowledgeDashboardItem[]; record: KnowledgeDashboardItem; total: number; topic?: string; topics: Array<{ topic: string; count: number; categories: Array<{ value: string; count: number }> }>; facets: { categories: Array<{ value: string; count: number }>; tags: Array<{ value: string; count: number }> }; [key: string]: unknown },
      cache: response.headers.get('cache-control') }
  }
  return { config, records, deps, request, failSource: () => { fail = true } }
}

test('HTTP只读合同：不泄露登记来源，列表分页/完整编码详情及更正撤出跨请求一致', async () => {
  const { config, deps, request } = await setup()
  const status = await request('/status')
  expect(status).toMatchObject({ code: 200, cache: 'no-store', body: { rollout: 'pilot', globalEnabled: false } })
  expect(JSON.stringify(status.body)).not.toMatch(/sessionId|roots|reason|registeredAt/)
  const page = await request('/items?scope=work&offset=1&limit=1')
  expect(page).toMatchObject({ code: 200, body: { total: 2, offset: 1, limit: 1 } })
  const item = (await request('/items?scope=work&q=旧词')).body.items[0]
  const detailPath = `/items/${encodeURIComponent(item.id)}?scope=work`
  expect((await request(detailPath)).body.record.id).toBe(item.id)
  expect((await request(`/items/${encodeURIComponent(item.id)}?scope=personal`)).code).toBe(404)
  await applyKnowledgeFeedback(config, { scope: 'work', targetId: item.id, utterance: '这条改成：新词队列说明' }, deps)
  expect((await request('/items?scope=work&q=旧词')).body.total).toBe(0)
  expect((await request('/items?scope=work&q=新词')).body.items[0].verification).toBe('user_corrected')
  expect((await request(detailPath)).body.record.text).toBe('新词队列说明')
  await applyKnowledgeFeedback(config, { scope: 'work', targetId: item.id, utterance: '忘记这条记录' }, deps)
  expect((await request(detailPath)).code).toBe(404)
  expect((await request('/items?scope=work')).body.total).toBe(1)
})
test('畸形及跨域项目参数400，不允许重复、嵌套参数、科学计数或缺省scope', async () => {
  const { request } = await setup()
  for (const query of ['', '?scope=shared', '?scope=work&scope=personal', '?scope[domain]=work', '?scope=work&limit=0',
    '?scope=work&limit=101', '?scope=work&limit=1e2', '?scope=work&offset=-1', '?scope=work&offset=9007199254740992',
    '?scope=work&project=个人知识体系', '?scope=work&q[]=secret', '?scope=work&extra=1', '?scope=work&category=unknown', '?scope=work&category=', '?scope=work&category[]=bug',
    '?scope=work&tag=', '?scope=work&tag=trailing%20', '?scope=work&tag=a&tag=b', `?scope=work&tag=${'x'.repeat(61)}`,  `?scope=work&q=${'x'.repeat(201)}`]) {
    expect((await request(`/items${query}`)).code, query).toBe(400)
  }
  for (const id of ['bad-id', 'chroma:notes:%ZZ', 'chroma::id', 'chroma:notes:id:extra']) {
    expect((await request(`/items/${encodeURIComponent(id)}?scope=work`)).code, id).toBe(400)
  }
  expect((await request('/items/%ZZ?scope=work')).code).toBe(400)
})
test('HTTP缺失与故障分开：局部degraded、目标来源故障503、registry停用503且不泄露异常', async () => {
  const { config, request, failSource } = await setup()
  expect((await request(`/items/${encodeURIComponent('chroma:notes:unknown')}?scope=work`)).code).toBe(404)
  failSource()
  const list = await request('/items?scope=work')
  expect(list).toMatchObject({ code: 200, body: { status: 'degraded', items: [], total: 0 } })
  const detail = await request(`/items/${encodeURIComponent('chroma:notes:unknown')}?scope=work`)
  expect(detail.code).toBe(503)
  expect(JSON.stringify([list.body, detail.body])).not.toMatch(/internal|api_key|hidden/)
  const path = join(config.dataDir, 'knowledge-runtime', 'registry.json')
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), enabled: false }))
  expect((await request('/status')).code).toBe(503)
  expect((await request('/items?scope=work')).code).toBe(503)
})

test('HTTP分类标签筛选与facets同层生效，更正后旧展示信息不能召回', async () => {
  const { config, deps, request } = await setup()
  const page = await request('/items?scope=work&category=bug&tag=旧主题标签&limit=1')
  expect(page).toMatchObject({ code: 200, body: { total: 1 } })
  expect(page.body.facets.categories).toEqual([{ value: 'bug', count: 1 }, { value: 'api', count: 1 }])
  expect(page.body.facets.tags).toContainEqual({ value: '接口标签', count: 1 })
  const item = page.body.items[0]
  expect(item.presentation).toMatchObject({ title: '旧词并发排查', category: 'bug' })
  await applyKnowledgeFeedback(config, { scope: 'work', targetId: item.id, utterance: '这条改成：待办：完成新的备份演练。' }, deps)
  const changed = await request(`/items/${encodeURIComponent(item.id)}?scope=work`)
  expect(changed.body.record.presentation.category).toBe('todo')
  expect((await request('/items?scope=work&q=旧词并发排查')).body.total).toBe(0)
  expect((await request('/items?scope=work&tag=旧主题标签')).body.total).toBe(0)
  expect((await request('/items?scope=work&category=todo')).body.total).toBe(1)
})

test('HTTP目录与主题列表/详情形成缩小链路，不泄正文且保留旧project权限', async () => {
  const { records, request } = await setup()
  records.push({ collection: 'notes', id: 'shared', document: 'CATALOG_BODY_MUST_NOT_EXPOSE',
    metadata: { project: '通用', scope: 'shared', status: 'active', type: 'note', tags: '共享标签' } },
  { collection: 'notes', id: 'private', document: 'PRIVATE_CATALOG_BODY', metadata: { project: '个人知识体系', scope: 'personal', status: 'active' } })
  const catalog = await request('/catalog?scope=work')
  expect(catalog).toMatchObject({ code: 200, cache: 'no-store', body: { scope: 'work', total: 3 } })
  expect(catalog.body.topics.map(topic => topic.topic).sort()).toEqual(['alert-agent', '通用'])
  expect(JSON.stringify(catalog.body)).not.toMatch(/CATALOG_BODY|PRIVATE_CATALOG_BODY|sourcePath|sessionId/)
  const page = await request('/items?scope=work&topic=通用')
  expect(page).toMatchObject({ code: 200, body: { topic: '通用', total: 1 } })
  expect(page.body.items.every(item => item.project === '通用')).toBe(true)
  expect(page.body.facets.tags.some(tag => tag.value === '旧主题标签')).toBe(false)
  const id = encodeURIComponent(page.body.items[0].id)
  expect((await request(`/items/${id}?scope=work&topic=通用`)).body.topic).toBe('通用')
  expect((await request(`/items/${id}?scope=work&topic=alert-agent`)).code).toBe(404)
  expect((await request('/items?scope=work&topic=不存在')).body.total).toBe(0)
  expect((await request(`/items/${id}?scope=work&topic=不存在`)).code).toBe(404)
  expect((await request('/items?scope=work&topic=个人知识体系')).body.total).toBe(0)
  expect((await request('/items?scope=work&project=通用&topic=通用')).code).toBe(400)
  expect((await request('/catalog?scope=personal')).body.total).toBe(2)
})
test('HTTP目录仅接收scope，topic空/重复/数组/超长/控制字符均400', async () => {
  const { request } = await setup()
  for (const query of ['', '?scope=shared', '?scope=work&project=alert-agent', '?scope=work&topic=通用', '?scope=work&q=a',
    '?scope=work&extra=1', '?scope=work&limit=20', '?scope=work&scope=personal', '?scope[]=work']) {
    expect((await request(`/catalog${query}`)).code, query).toBe(400)
  }
  const detail = `/items/${encodeURIComponent('chroma:notes:same%3Aid%2F%E4%B8%AD%E6%96%87')}`
  for (const topicQuery of ['topic=', 'topic=%20', 'topic=a&topic=b', 'topic[]=a', `topic=${'x'.repeat(201)}`, 'topic=a%00b', 'topic=a%0Ab', 'topic=a%09b', 'topic=%20a']) {
    expect((await request(`/items?scope=work&${topicQuery}`)).code, topicQuery).toBe(400)
    expect((await request(`${detail}?scope=work&${topicQuery}`)).code, topicQuery).toBe(400)
  }
})
