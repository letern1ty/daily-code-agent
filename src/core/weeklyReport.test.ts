import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AgentConfig } from './config'
import { normalizeWeeklyLlmContent, runWeeklyReport, weekRangeContaining } from './weeklyReport'

const { completionCreate } = vi.hoisted(() => ({ completionCreate: vi.fn() }))
vi.mock('openai', () => ({ default: class {
  chat = { completions: { create: completionCreate } }
} }))
vi.mock('./async', async (importOriginal) => ({
  ...await importOriginal<typeof import('./async')>(),
  LLM_RETRY_DELAYS_MS: [],
}))
const roots: string[] = []
afterEach(async () => {
  completionCreate.mockReset()
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function testRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'weekly-'))
  roots.push(root)
  return root
}

describe('weeklyReport', () => {
  test('weekRangeContaining returns Monday to Sunday of the containing week', () => {
    // 2026-07-01 是周三
    expect(weekRangeContaining('2026-07-01')).toEqual({ from: '2026-06-29', to: '2026-07-05' })
    // 边界：周一与周日归属同一周
    expect(weekRangeContaining('2026-06-29')).toEqual({ from: '2026-06-29', to: '2026-07-05' })
    expect(weekRangeContaining('2026-07-05')).toEqual({ from: '2026-06-29', to: '2026-07-05' })
  })

  test('normalizeWeeklyLlmContent strips accidental code fences', () => {
    expect(normalizeWeeklyLlmContent('```markdown\n# 周报 2026-06-29 ~ 2026-07-05\n\n## 本周重点\n```')).toBe(
      '# 周报 2026-06-29 ~ 2026-07-05\n\n## 本周重点',
    )
    expect(normalizeWeeklyLlmContent('  # 周报 x\n正文  ')).toBe('# 周报 x\n正文')
  })

  test('falls back to rule-based weekly when LLM is not configured', async () => {
    const root = await testRoot()
    const reportDir = join(root, 'reports')
    const runDir = join(root, '.data', 'runs')
    await mkdir(reportDir, { recursive: true })
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(reportDir, '2026-06-29.md'),
      '# 2026-06-29\n\n## demo-project\n\n### 🔴 登录链路重构\n- 进度：完成收口\n',
      'utf8',
    )
    await writeFile(
      join(runDir, '2026-06-29.json'),
      JSON.stringify({
        date: '2026-06-29',
        projects: [{ name: 'demo-project', path: '/code/demo-project', kind: 'git', category: 'work' }],
        items: [{ project: 'demo-project', text: '', source: 'commit', confidence: 'medium', requirement: '登录链路重构' }],
      }),
      'utf8',
    )

    const result = await runWeeklyReport(makeConfig(root), '2026-07-01')

    // 未配置 LLM key 时走规则拼装属预期行为
    expect(result).toMatchObject({ from: '2026-06-29', to: '2026-07-05', degraded: false })
    expect(result.failureReason).toBeUndefined()
    expect(completionCreate).not.toHaveBeenCalled()
    expect(result.path).toBe(join(reportDir, 'weekly', '2026-06-29_2026-07-05.md'))
    const saved = await readFile(result.path, 'utf8')
    expect(saved).toContain('# 周报 2026-06-29 ~ 2026-07-05')
    expect(saved).toContain('- 06-29 🔴 登录链路重构')
    expect(saved).toContain('## 项目活跃日期')
    // 活跃日期分公司/个人两行，允许同日重叠。
    expect(saved).toContain('公司（1 天）：未分组 1 天')
    expect(saved).toContain('个人（0 天）：无')
  })
  test('真实模型异常保留兜底文件，并返回可供调度重试的失败状态', async () => {
    const root = await testRoot()
    const config = { ...makeConfig(root), llmApiKey: 'isolated-test-key' }
    await mkdir(config.reportDir, { recursive: true })
    await writeFile(join(config.reportDir, '2026-06-29.md'), '# 日报\n\n### 登录链路重构\n')
    completionCreate.mockRejectedValue(new Error('隔离测试模拟模型超时'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const failed = await runWeeklyReport(config, '2026-07-01')
    expect(failed).toMatchObject({ degraded: true, failureReason: '隔离测试模拟模型超时' })
    expect(await readFile(failed.path, 'utf8')).toContain('规则兜底')
    expect(completionCreate).toHaveBeenCalledTimes(1)

    completionCreate.mockResolvedValue({ choices: [{ message: { content: '# 周报 2026-06-29 ~ 2026-07-05\n\n## 本周重点\n- 已完成核验。' } }] })
    const recovered = await runWeeklyReport(config, '2026-07-01')
    expect(recovered.degraded).toBe(false)
    expect(recovered.failureReason).toBeUndefined()
    expect(await readFile(recovered.path, 'utf8')).toContain('已完成核验')
  })

  test('已配置 key 但无日报素材时仍是正常兜底，不产生失败状态', async () => {
    const root = await testRoot()
    const result = await runWeeklyReport({ ...makeConfig(root), llmApiKey: 'isolated-test-key' }, '2026-07-01')
    expect(result.degraded).toBe(false)
    expect(result.failureReason).toBeUndefined()
    expect(completionCreate).not.toHaveBeenCalled()
    expect(await readFile(result.path, 'utf8')).toContain('本周无日报数据')
  })
})

function makeConfig(root: string): AgentConfig {
  return {
    scanRoot: root,
    reportDir: join(root, 'reports'),
    reportTime: '21:00',
    timezone: 'Asia/Shanghai',
    llmProvider: 'openai',
    llmBaseUrl: 'https://api.openai.com/v1',
    llmModel: 'gpt-4.1-mini',
    llmTimeoutMs: 90_000,
    aliasesPath: join(root, 'project-aliases.json'),
    authorEmails: [],
    dataDir: join(root, '.data'),
    profileDir: join(root, 'profiles'),
    tagDir: join(root, 'tags'),
    excludedProjects: [],
  }
}
