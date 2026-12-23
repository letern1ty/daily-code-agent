import { afterEach, expect, test, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AgentConfig } from './config'
import { recordKnowledgeBackgroundOutcome, writeKnowledgeBackgroundSchedule } from './knowledgeBackgroundSchedule'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), 'knowledge-background-schedule-'))
  directories.push(dataDir)
  return { dataDir } as AgentConfig
}
test('独立试点唤醒参数无shell，显式路径与哈希在真实plist解析后保持原值', async () => {
  const config = await setup()
  const projectRoot = join(config.dataDir, "项目 & ' 目录")
  const result = await writeKnowledgeBackgroundSchedule(config, { projectRoot, nodePath: '/usr/bin/node',
    promptPath: join(projectRoot, '分类.md'), promptSha256: 'a'.repeat(64) })
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c',
    'import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))', result.path])
  const plist = JSON.parse(stdout)
  expect(plist.StartInterval).toBe(900)
  expect(plist.RunAtLoad).toBe(false)
  expect(plist.WorkingDirectory).toBe(projectRoot)
  expect(plist.ProgramArguments).toContain(join(projectRoot, '分类.md'))
  expect(plist.ProgramArguments).toContain('--apply')
  expect(plist.ProgramArguments).not.toContain('/bin/zsh')
  expect(result.loaded).toBe(false)
  await expect(writeKnowledgeBackgroundSchedule(config, { projectRoot, nodePath: '/usr/bin/node', promptPath: '/tmp/prompt',
    promptSha256: 'a'.repeat(64), intervalSeconds: 1 })).rejects.toThrow()
})
test('并发连续失败三次仅通知一次，恢复后新的故障期可再通知', async () => {
  const config = await setup()
  const notify = vi.fn(async () => undefined)
  await Promise.all(Array.from({ length: 4 }, () => recordKnowledgeBackgroundOutcome(config, false, notify)))
  expect(notify).toHaveBeenCalledTimes(1)
  const state = await recordKnowledgeBackgroundOutcome(config, true, notify)
  expect(state.consecutiveFailures).toBe(0)
  await Promise.all(Array.from({ length: 3 }, () => recordKnowledgeBackgroundOutcome(config, false, notify)))
  expect(notify).toHaveBeenCalledTimes(2)
})
test('通知失败可重试，损坏健康回执不按空状态覆盖', async () => {
  const config = await setup()
  const notify = vi.fn(async () => { throw new Error('通知不可用') })
  for (let n = 0; n < 3; n++) await recordKnowledgeBackgroundOutcome(config, false, notify)
  expect(notify).toHaveBeenCalledTimes(1)
  const path = join(config.dataDir, 'knowledge-runtime', 'launcher-health.json')
  expect(JSON.parse(await readFile(path, 'utf8')).notificationFailed).toBe(true)
  await mkdir(join(config.dataDir, 'knowledge-runtime'), { recursive: true })
  await writeFile(path, '{broken')
  await expect(recordKnowledgeBackgroundOutcome(config, true, notify)).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe('{broken')
})
