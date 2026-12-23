import { afterEach, describe, expect, test, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import { runScheduledTasks, type ScheduledRunDependencies } from './scheduledRun'
import { initializeKnowledgeRegistry } from './knowledgeRegistry'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function fixture(startedOn = '2026-10-23', pilot = true) {
  const dataDir = await mkdtemp(join(tmpdir(), 'scheduled-run-'))
  roots.push(dataDir)
  await mkdir(join(dataDir, 'agent-memory'), { recursive: true })
  await writeFile(join(dataDir, 'agent-memory', 'policy.json'), JSON.stringify({ startedOn }))
  if (pilot) {
    await mkdir(join(dataDir, 'knowledge-pilot'), { recursive: true })
    await writeFile(join(dataDir, 'knowledge-pilot', 'config.json'), '{}')
  }
  const dependencies = Object.fromEntries(['archive', 'pilot', 'report', 'weekly', 'discover', 'review'].map((stage) => [stage, vi.fn(async () => undefined)])) as unknown as ScheduledRunDependencies
  return { config: { dataDir, timezone: 'Asia/Shanghai', reportTime: '22:05', weeklyReviewTime: '22:20' } as AgentConfig, dependencies }
}
const local = (dateTime: string) => new Date(`${dateTime}+08:00`)
const calls = (dependency: ScheduledRunDependencies['archive']) => vi.mocked(dependency).mock.calls.map((call) => call[1])

describe('runScheduledTasks', () => {
  test('迁入独立注册后移除旧配置仍自动采集；停用与损坏表不静默回退', async () => {
    const { config, dependencies } = await fixture()
    const legacyPath = join(config.dataDir, 'knowledge-pilot', 'config.json')
    await writeFile(legacyPath, JSON.stringify({ version: 1, pilotId: 'knowledge-20261023', enabled: true,
      sources: [
        { scope: 'work', project: 'alert-agent', sessionIds: ['work-source'] },
        { scope: 'personal', project: '个人知识体系', sessionIds: ['personal-source'] },
      ] }))
    const registry = await initializeKnowledgeRegistry(config)
    await rm(legacyPath)
    const first = await runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies)
    expect(first.failedCount).toBe(0)
    expect(calls(dependencies.pilot)).toEqual(['2026-10-23'])
    const registryPath = join(config.dataDir, 'knowledge-runtime', 'registry.json')
    await writeFile(registryPath, JSON.stringify({ ...registry, enabled: false }))
    await runScheduledTasks(config, local('2026-10-24T12:30:00'), dependencies)
    expect(calls(dependencies.pilot)).toEqual(['2026-10-23'])
    await writeFile(legacyPath, '{}')
    await writeFile(registryPath, '{broken')
    await expect(runScheduledTasks(config, local('2026-10-24T22:06:00'), dependencies)).rejects.toThrow('损坏')
    expect(calls(dependencies.pilot)).toEqual(['2026-10-23'])
  })
  test('延迟一分钟仍处理已到期任务，且遵守时区与开始日', async () => {
    const { config, dependencies } = await fixture()
    const result = await runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies)
    expect(result.failedCount).toBe(0)
    for (const stage of ['archive', 'pilot', 'report', 'weekly', 'discover'] as const) expect(calls(dependencies[stage])).toEqual(['2026-10-23'])
    expect(calls(dependencies.review)).toEqual([])
    const receipt = JSON.parse(await readFile(join(config.dataDir, 'scheduled/runs/report-2026-10-23.json'), 'utf8'))
    expect(receipt).toMatchObject({ version: 1, stage: 'report', date: '2026-10-23', status: 'succeeded', attempts: 1 })
  })

  test('次日午间补昨日，晚间补多日且最多七个已到期日', async () => {
    const { config, dependencies } = await fixture()
    await runScheduledTasks(config, local('2026-10-24T12:31:00'), dependencies)
    expect(calls(dependencies.report)).toEqual(['2026-10-23'])
    vi.mocked(dependencies.report).mockClear()
    await runScheduledTasks(config, local('2026-11-03T22:06:00'), dependencies)
    expect(calls(dependencies.discover)).toEqual(['2026-10-23', '2026-11-03'])
    expect(calls(dependencies.report)).toEqual(['2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03'])
  })

  test('周日迟启动和周一恢复都处理周日复盘，成功后不重复', async () => {
    const { config, dependencies } = await fixture()
    await runScheduledTasks(config, local('2026-10-25T22:19:00'), dependencies)
    expect(calls(dependencies.review)).toEqual([])
    await runScheduledTasks(config, local('2026-10-26T12:30:00'), dependencies)
    expect(calls(dependencies.review)).toEqual(['2026-10-25'])
    await runScheduledTasks(config, local('2026-10-26T22:06:00'), dependencies)
    expect(calls(dependencies.review)).toEqual(['2026-10-25'])
  })

  test('独立记录失败并继续后续阶段，下次只重试失败生成及最近归档试点', async () => {
    const { config, dependencies } = await fixture()
    vi.mocked(dependencies.report).mockRejectedValueOnce(new Error('模型不可用'))
    const first = await runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies)
    expect(first.failedCount).toBe(1)
    expect(calls(dependencies.weekly)).toEqual(['2026-10-23'])
    const failed = JSON.parse(await readFile(join(config.dataDir, 'scheduled/runs/report-2026-10-23.json'), 'utf8'))
    expect(failed).toMatchObject({ status: 'failed', reason: '模型不可用', attempts: 1 })
    const second = await runScheduledTasks(config, local('2026-10-24T12:30:00'), dependencies)
    expect(second.failedCount).toBe(0)
    expect(calls(dependencies.report)).toEqual(['2026-10-23', '2026-10-23'])
    expect(calls(dependencies.archive)).toEqual(['2026-10-23', '2026-10-23'])
    expect(calls(dependencies.pilot)).toEqual(['2026-10-23', '2026-10-23'])
    expect(calls(dependencies.weekly)).toEqual(['2026-10-23', '2026-10-23'])
    const succeeded = JSON.parse(await readFile(join(config.dataDir, 'scheduled/runs/report-2026-10-23.json'), 'utf8'))
    expect(succeeded).toMatchObject({ status: 'succeeded', attempts: 2 })
  })

  test('旧日期全部成功后跳过，但最近两天仍补采试点', async () => {
    const { config, dependencies } = await fixture()
    await runScheduledTasks(config, local('2026-10-25T22:06:00'), dependencies)
    for (const dependency of Object.values(dependencies)) vi.mocked(dependency).mockClear()
    await runScheduledTasks(config, local('2026-10-25T22:07:00'), dependencies)
    expect(calls(dependencies.archive)).toEqual(['2026-10-24', '2026-10-25'])
    expect(calls(dependencies.pilot)).toEqual(['2026-10-24', '2026-10-25'])
    for (const stage of ['report', 'weekly', 'discover'] as const) expect(calls(dependencies[stage])).toEqual([])
  })

  test('未配置试点明确跳过，后来配置仍可补采', async () => {
    const { config, dependencies } = await fixture('2026-10-23', false)
    const result = await runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies)
    expect(result.failedCount).toBe(0)
    expect(result.outcomes.find((item) => item.stage === 'pilot')).toMatchObject({ status: 'skipped', reason: '知识试运行未配置' })
    expect(calls(dependencies.pilot)).toEqual([])
    await mkdir(join(config.dataDir, 'knowledge-pilot'), { recursive: true })
    await writeFile(join(config.dataDir, 'knowledge-pilot/config.json'), '{}')
    await runScheduledTasks(config, local('2026-10-24T12:30:00'), dependencies)
    expect(calls(dependencies.pilot)).toEqual(['2026-10-23'])
  })

  test('并发唤醒串行化，成功生成任务只执行一次', async () => {
    const { config, dependencies } = await fixture()
    const results = await Promise.all([
      runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies),
      runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies),
    ])
    expect(results.every((result) => result.failedCount === 0)).toBe(true)
    expect(calls(dependencies.report)).toEqual(['2026-10-23'])
    expect(calls(dependencies.weekly)).toEqual(['2026-10-23'])
    expect(calls(dependencies.discover)).toEqual(['2026-10-23'])
    expect(calls(dependencies.archive)).toEqual(['2026-10-23', '2026-10-23'])
  })

  test('明确跳过的日报不反复生成，策略日期损坏时拒绝历史补采', async () => {
    const { config, dependencies } = await fixture()
    vi.mocked(dependencies.report).mockResolvedValue({ skipped: { reason: '周末无工作' } })
    await runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies)
    await runScheduledTasks(config, local('2026-10-24T12:30:00'), dependencies)
    expect(calls(dependencies.report)).toEqual(['2026-10-23'])
    await writeFile(join(config.dataDir, 'agent-memory/policy.json'), JSON.stringify({ startedOn: '2026-02-31' }))
    await expect(runScheduledTasks(config, local('2026-10-24T22:06:00'), dependencies)).rejects.toThrow('startedOn')
    expect(calls(dependencies.report)).toEqual(['2026-10-23'])
  })

  test('周报模型失败保留具体原因并非零，下次重试后恢复成功', async () => {
    const { config, dependencies } = await fixture()
    vi.mocked(dependencies.weekly).mockResolvedValueOnce({ degraded: true, failureReason: '模型接口超时' })
    const first = await runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies)
    expect(first.failedCount).toBe(1)
    expect(first.outcomes.find((item) => item.stage === 'weekly')).toMatchObject({ status: 'failed', reason: '模型接口超时' })
    const path = join(config.dataDir, 'scheduled/runs/weekly-2026-10-23.json')
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ status: 'failed', attempts: 1 })
    expect(calls(dependencies.discover)).toEqual(['2026-10-23'])

    const second = await runScheduledTasks(config, local('2026-10-24T12:30:00'), dependencies)
    expect(second.failedCount).toBe(0)
    expect(calls(dependencies.report)).toEqual(['2026-10-23'])
    expect(calls(dependencies.weekly)).toEqual(['2026-10-23', '2026-10-23'])
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ status: 'succeeded', attempts: 2 })
  })

  test('降级日报不能写成功回执', async () => {
    const { config, dependencies } = await fixture()
    vi.mocked(dependencies.report).mockResolvedValue({ degraded: true })
    const result = await runScheduledTasks(config, local('2026-10-23T22:06:00'), dependencies)
    expect(result.failedCount).toBe(1)
    expect(result.outcomes.find((item) => item.stage === 'report')?.status).toBe('failed')
  })
})
