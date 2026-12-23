import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile, chmod, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { fileGovernanceDashboard, readRegisteredOriginal } from './fileGovernanceDashboard'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
async function setup() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'file-governance-view-')))
  dirs.push(dir)
  const location = join(dir, 'dashboard.json')
  const path = join(dir, '说明.md')
  const content = '经过核验的说明'
  await writeFile(path, content)
  const file = { id: 'a', scope: 'work', path, task: 't', project: 'p', role: 'evidence', status: 'identified', taskStatus: 'closed',
    sizeBytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), reason: '依据', references: ['b'], knowledgeIds: [], updatedAt: '2026-11-18T01:00:00Z' }
  const data = { schemaVersion: 1, updatedAt: file.updatedAt, rules: { generation: '登记', closeout: '固定交付', periodic: '复核', protection: '保护原件' },
    coverage: [{ id: 'secret', scope: 'personal', path: '', label: '私人卷', kind: '卷占用', status: 'offline', allocatedBytes: null, files: null, errors: null, scannedAt: null, detail: '离线' }],
    assets: [file, {...file, id: 'b', path: join(dir, '私有标题.md'), scope: 'personal', references: ['a']}],
    receipts: [{ id: 'r', assetId: 'b', action: 'restore', at: file.updatedAt, bytes: 3, reason: '仅私人可读'}] }
  async function save() { await writeFile(location, JSON.stringify(data), {mode: 0o600}) }
  await save()
  return { path, location, data, save, content, dir }
}
test('工作域只收到本域文件和引用，私有路径、覆盖与回执不进入传输，按范围分页', async () => {
  const {location} = await setup()
  const base = {scope: 'work' as const, q: '', filter: '', offset: 0}
  for (const view of ['assets','coverage','receipts'] as const) {
    const data = await fileGovernanceDashboard(location, {} as AgentConfig, {...base, view})
    expect(data.counts).toMatchObject({assets: 1, coverage: 0, receipts: 0})
    expect(JSON.stringify(data)).not.toMatch(/私有标题|私人卷|仅私人可读/)
    if (view === 'assets') expect(data.assets[0]).toMatchObject({references: [], referencedBy: [], preview: true})
  }
  const beyond = await fileGovernanceDashboard(location, {} as AgentConfig, {...base, view: 'assets', offset: 12})
  expect(beyond.total).toBe(1)
  expect(beyond.assets).toEqual([])
})
test('验证登记版本、角色、范围及文件身份，变化后不提供原件', async () => {
  const s = await setup()
  expect((await readRegisteredOriginal(s.location, 'work', 'a')).bytes.toString()).toBe(s.content)
  await expect(readRegisteredOriginal(s.location, 'personal', 'a')).rejects.toMatchObject({statusCode:404})
  await writeFile(s.path, '另一份同长的说明')
  await expect(readRegisteredOriginal(s.location, 'work', 'a')).rejects.toMatchObject({statusCode:404})
  await rm(s.path)
  const target = join(s.dir, 'target.md')
  await writeFile(target, s.content)
  await symlink(target, s.path)
  await expect(readRegisteredOriginal(s.location, 'work', 'a')).rejects.toMatchObject({statusCode:404})
  await chmod(s.location, 0o644)
  await expect(readRegisteredOriginal(s.location, 'work', 'a')).rejects.toMatchObject({statusCode:503})
})
test('同内容复核独立于清理资格；同组文件仍按范围、原角色和原状态展示', async () => {
  const s = await setup()
  const sample = s.data.assets[0]
  const review = {kind:'same-content', groupId:'group-1', reason:'需核实各自的引用', relatedIds:['b','c']}
  const assets = [{...sample, role:'work', review}, s.data.assets[1],
    {...sample, id:'c', role:'delivery', path: join(s.dir,'正式交付.md')}]
  await writeFile(s.location, JSON.stringify({...s.data,assets}))
  const page = await fileGovernanceDashboard(s.location, {} as AgentConfig, {scope:'work',view:'assets',q:'',filter:'same-content',offset:0})
  expect(page.total).toBe(1)
  expect(page.counts).toMatchObject({sameContent:1,sameContentGroups:1,candidates:0})
  expect(page.assets[0]).toMatchObject({role:'work',status:'identified',review:{related:[{id:'c'}]}})
  expect(JSON.stringify(page)).not.toContain('私有标题')
  const empty = await fileGovernanceDashboard(s.location, {} as AgentConfig, {scope:'personal',view:'assets',q:'',filter:'same-content',offset:0})
  expect(empty.total).toBe(0)
})

test('待分类计数与列表只含在位文件，历史资产及清除回执仍可查', async () => {
  const s = await setup()
  const model = s.data.assets[0]
  const statuses = ['discovered', 'identified', 'restored', 'changed', 'purged', 'missing', 'quarantined', 'pending-restore']
  const assets = statuses.map(status => ({...model, id: status, path: join(s.dir, status), status, role: 'unclassified'}))
  const receipt = {...s.data.receipts[0], assetId: 'purged', action: 'purge'}
  await writeFile(s.location, JSON.stringify({...s.data, assets, receipts: [receipt]}))
  const query = {scope: 'work' as const, view: 'assets' as const, q: '', filter: 'unclassified', offset: 0}
  const list = await fileGovernanceDashboard(s.location, {} as AgentConfig, query)
  expect(list.counts.unclassified).toBe(4)
  expect(list.total).toBe(4)
  expect(list.assets.map(row => row.id).sort()).toEqual(['changed', 'discovered', 'identified', 'restored'])
  const historical = await fileGovernanceDashboard(s.location, {} as AgentConfig, {...query, filter: '', asset: 'purged'})
  expect(historical.assets[0]?.status).toBe('purged')
  const receipts = await fileGovernanceDashboard(s.location, {} as AgentConfig, {...query, view: 'receipts', filter: ''})
  expect(receipts.receipts).toMatchObject([{assetId: 'purged', action: 'purge'}])
})
