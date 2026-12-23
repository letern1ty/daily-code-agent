import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, test } from 'vitest'
import { createWorkerConfig, handleKnowledgeRequest } from './knowledgeMcpWorker'

const directories: string[] = []
const execFileAsync = promisify(execFile)
const worker = resolve('src/knowledgeMcpWorker.ts')
const loader = resolve('node_modules/tsx/dist/loader.mjs')
afterEach(async () => { await Promise.all(directories.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-worker-'))
  directories.push(root)
  const dataDir = join(root, 'data')
  await mkdir(join(dataDir, 'knowledge-runtime'), { recursive: true })
  const registry = { version: 1, revision: 3, enabled: true, rollout: 'pilot', projects: [
    { project: 'work-app', scope: 'work', roots: [join(root, 'work')], reason: '受控工作项目' },
    { project: 'personal-topic', scope: 'personal', roots: [], reason: '受控个人主题' },
  ], sources: [{ sessionId: 'admin-source', project: 'work-app', reason: 'ADMIN_SOURCE_MUST_STAY_PRIVATE', registeredAt: '2026-10-23T00:00:00Z' }] }
  await writeFile(join(dataDir, 'knowledge-runtime', 'registry.json'), JSON.stringify(registry))
  return { root, dataDir, dbPath: join(root, 'missing.sqlite3'), vaultPath: join(root, 'selected-vault'), timezone: 'Asia/Shanghai' }
}
async function runWorker(input: string, options: Awaited<ReturnType<typeof setup>>, argv?: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
    const child = spawn(process.execPath, ['--import', loader, worker, ...(argv ?? [
      '--data-dir', options.dataDir, '--db-path', options.dbPath, '--vault-path', options.vaultPath, '--timezone', options.timezone,
    ])], { cwd: options.root, env: { PATH: process.env.PATH, TSX_DISABLE_CACHE: '1' } })
    let stdout = '', stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('worker测试超时')) }, 10_000)
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code) => { clearTimeout(timer); resolveResult({ code, stdout, stderr }) })
    child.stdin.end(input)
  })
}
describe('知识MCP JSON worker隔离边界', () => {
  test('配置显式隔离，缺路径、相对路径和根目录均拒绝，不推导HOME或.env默认值', () => {
    for (const options of [
      { dataDir: '', dbPath: '/tmp/db', timezone: 'UTC' },
      { dataDir: 'relative', dbPath: '/tmp/db', timezone: 'UTC' },
      { dataDir: '/tmp/data', dbPath: '/', timezone: 'UTC' },
      { dataDir: '/tmp/data', dbPath: '/tmp/db', timezone: 'invalid-zone' },
    ]) expect(() => createWorkerConfig({ ...options, vaultPath: '/tmp/vault' })).toThrow()
    for (const vaultPath of ['', 'relative', '/']) {
      expect(() => createWorkerConfig({ dataDir: '/tmp/data', dbPath: '/tmp/db', vaultPath, timezone: 'UTC' })).toThrow()
    }
    const config = createWorkerConfig({ dataDir: '/tmp/isolated-data', dbPath: '/tmp/isolated-db', vaultPath: '/tmp/explicit-vault', timezone: 'UTC' })
    expect(config.dataDir).toBe('/tmp/isolated-data')
    expect(config.obsidianVault).toBe('/tmp/explicit-vault')
    expect(config.llmApiKey).toBeUndefined()
    expect(config.hupuKbAgentPath).toBeUndefined()
  })
  test('health真实读取独立注册表，只回统计，不回管理员sources、roots或proof', async () => {
    const options = await setup()
    const result = await handleKnowledgeRequest({ id: 'health-1', operation: 'health', arguments: {} }, options)
    expect(result).toMatchObject({ ok: true, result: { status: 'ready', retrieval: 'lexical', registry: { revision: 3, projectCount: 2 } } })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('ADMIN_SOURCE')
    expect(serialized).not.toContain('work-app')
    expect(serialized).not.toContain('sources')
    await writeFile(join(options.dataDir, 'knowledge-runtime', 'registry.json'), '{bad ADMIN_SECRET')
    expect(await handleKnowledgeRequest({ id: 'health-2', operation: 'health', arguments: {} }, options)).toMatchObject({
      ok: false, error: { code: 'REGISTRY_UNAVAILABLE' },
    })
  })
  test('不存在独立注册表时拒绝旧配置回退，也不创建空数据库', async () => {
    const options = await setup()
    await rm(join(options.dataDir, 'knowledge-runtime', 'registry.json'))
    await mkdir(join(options.dataDir, 'knowledge-pilot'), { recursive: true })
    await writeFile(join(options.dataDir, 'knowledge-pilot', 'config.json'), '{}')
    expect(await handleKnowledgeRequest({ id: 'missing', operation: 'context', arguments: { scope: 'work', query: '告警' } }, options))
      .toMatchObject({ ok: false, error: { code: 'REGISTRY_UNAVAILABLE' } })
    await expect(readFile(options.dbPath)).rejects.toThrow()
  })
  test('未知操作、额外管理员字段、缺scope和非法limit均拒绝', async () => {
    const options = await setup()
    for (const value of [
      { id: 'bad', operation: 'register_source', arguments: {} },
      { id: 'bad', operation: 'health', arguments: { sources: true } },
      { id: 'bad', operation: 'context', arguments: { query: '告警' } },
      { id: 'bad', operation: 'context', arguments: { scope: 'work', query: '告警', limit: 21 } },
      { id: 'bad', operation: 'feedback', arguments: { scope: 'work', utterance: '忘记这条', dbPath: '/hidden' } },
    ]) expect((await handleKnowledgeRequest(value, options)).ok).toBe(false)
  })
  test('真实进程在canary .env目录导入，不加载配置环境；输出不夹带.env内容', async () => {
    const options = await setup()
    await writeFile(join(options.root, '.env'), 'KNOWLEDGE_MCP_ENV_CANARY=must-not-load\n')
    const code = 'await import(' + JSON.stringify(pathToFileURL(worker).href) + '); console.log(JSON.stringify({ injected: process.env.KNOWLEDGE_MCP_ENV_CANARY !== undefined }))'
    const result = await execFileAsync(process.execPath, ['--import', loader, '--input-type', 'module', '--eval', code], {
      cwd: options.root, env: { PATH: process.env.PATH, TSX_DISABLE_CACHE: '1' },
    })
    expect(JSON.parse(result.stdout)).toEqual({ injected: false })
    expect(result.stderr).toBe('')
    const health = await runWorker(JSON.stringify({ id: 'canary', operation: 'health', arguments: {} }), options)
    expect(health.code).toBe(0)
    expect(JSON.parse(health.stdout)).toMatchObject({ id: 'canary', ok: true })
    expect(health.stdout.trim().split('\n')).toHaveLength(1)
    expect(health.stdout).not.toContain('must-not-load')
  })
  test('真实进程对畸形/超限输入只返回结构化错误，不回显正文', async () => {
    const options = await setup()
    const malformed = await runWorker('{PRIVATE_MALFORMED_BODY', options)
    expect(malformed.code).toBe(1)
    expect(JSON.parse(malformed.stdout)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(malformed.stdout).not.toContain('PRIVATE_MALFORMED_BODY')
    const oversized = await runWorker('x'.repeat(70_000), options)
    expect(JSON.parse(oversized.stdout)).toMatchObject({ ok: false, error: { code: 'INPUT_LIMIT' } })
    const missing = await runWorker('{}', options, [])
    expect(missing.code).toBe(1)
    expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, error: { code: 'INVALID_CONFIG' } })
  })
  test('来源不可用保持degraded和source_unavailable，不将不存在的SQLite创建为空库', async () => {
    const options = await setup()
    const context = await runWorker(JSON.stringify({ id: 'read', operation: 'context', arguments: { scope: 'work', query: '队列' } }), options)
    expect(JSON.parse(context.stdout)).toMatchObject({ ok: true, result: { status: 'degraded', retrieval: 'lexical', items: [] } })
    const feedback = await runWorker(JSON.stringify({ id: 'feedback', operation: 'feedback', arguments: {
      scope: 'work', query: '队列', utterance: '忘记这条记录',
    } }), options)
    expect(JSON.parse(feedback.stdout)).toMatchObject({ ok: true, result: { status: 'source_unavailable' } })
    await expect(readFile(options.dbPath)).rejects.toThrow()
    await expect(readFile(join(options.dataDir, 'knowledge-context', 'overrides.json'))).rejects.toThrow()
  })
})
