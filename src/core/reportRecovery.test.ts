import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AgentConfig } from './config'
import { getReportRevision, saveGeneratedDailyReport, setDailyReportStatus } from './reportHistory'
import { previewFallbackRecovery, recoverFallbackReports } from './reportRecovery'
import { summarizeWorkItems } from './summarize'
import type { ReportRunMetadata } from './types'

vi.mock('./summarize', () => ({ summarizeWorkItems: vi.fn() }))

const date = '2025-01-10'
const banner = '> ⚠️ 本次为规则兜底（LLM 汇总未生效）\n\n# 2025-01-10\n'
const run: ReportRunMetadata = {
  date,
  projects: [{ name: 'demo', path: '/demo', kind: 'git', category: 'work' }],
  tags: [],
  rawItems: [{ project: 'demo', text: '修改了页面', source: 'commit', sourceId: 'source-1', confidence: 'high' }],
}

let root: string
let config: AgentConfig

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'report-recovery-'))
  config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data'), timezone: 'Asia/Shanghai', llmApiKey: 'test-key' } as AgentConfig
  await mkdir(join(config.dataDir, 'runs'), { recursive: true })
  await mkdir(config.reportDir, { recursive: true })
  await saveGeneratedDailyReport(config, date, banner)
  await writeFile(join(config.dataDir, 'runs', `${date}.json`), JSON.stringify(run))
  vi.mocked(summarizeWorkItems).mockResolvedValue({
    items: [{ project: 'demo', text: '页面改动', source: 'commit', requirement: '页面能力调整', progress: '完成页面能力调整', sourceIds: ['source-1'], confidence: 'high' }],
    reportTags: [], tokenUsage: { source: 'estimated', promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  })
})

afterEach(async () => {
  vi.resetAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('兜底日报按日期恢复', () => {
  test('预览只列出兜底日报，并拒绝非法或过长日期范围', async () => {
    await writeFile(join(config.reportDir, '2025-01-09.md'), '# 2025-01-09\n')
    expect((await previewFallbackRecovery(config, '2025-01-09', date)).recoverable).toEqual([date])
    await expect(previewFallbackRecovery(config, '2025-01-32', date)).rejects.toThrow('日期范围不合法')
    await expect(previewFallbackRecovery(config, '2024-01-01', date)).rejects.toThrow('日期范围不合法')
  })

  test('重用原始记录生成正文和运行证据，不重扫工作区', async () => {
    const result = await recoverFallbackReports(config, date, date)
    expect(result.results).toEqual([{ date, status: 'recovered' }])
    expect(vi.mocked(summarizeWorkItems)).toHaveBeenCalledWith(run.rawItems, [], config, run.projects)
    const markdown = await readFile(join(config.reportDir, `${date}.md`), 'utf8')
    expect(markdown).toContain('完成页面能力调整')
    expect(markdown).not.toContain('规则兜底')
    const savedRun = JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')) as ReportRunMetadata
    expect(savedRun.rawItems).toEqual(run.rawItems)
    expect(savedRun.items?.[0].id).toBeTruthy()
  })

  test('已确认日报只生成待审版本，模型失败保留原文', async () => {
    await setDailyReportStatus(config, date, 'confirmed')
    expect((await recoverFallbackReports(config, date, date)).results[0].status).toBe('candidate')
    expect(await readFile(join(config.reportDir, `${date}.md`), 'utf8')).toBe(banner)
    expect((await getReportRevision(config, date))?.candidateMarkdown).toContain('完成页面能力调整')
    vi.mocked(summarizeWorkItems).mockRejectedValueOnce(new Error('模型暂不可用'))
    expect((await recoverFallbackReports(config, date, date)).results).toEqual([{ date, status: 'failed', reason: '模型暂不可用' }])
    expect(await readFile(join(config.reportDir, `${date}.md`), 'utf8')).toBe(banner)
  })

  test('原始记录缺失或模型返回空摘要时不会擦除兜底正文', async () => {
    await writeFile(join(config.dataDir, 'runs', `${date}.json`), JSON.stringify({ ...run, rawItems: [] }))
    expect((await previewFallbackRecovery(config, date, date)).unavailable).toEqual([date])
    await writeFile(join(config.dataDir, 'runs', `${date}.json`), JSON.stringify(run))
    vi.mocked(summarizeWorkItems).mockResolvedValueOnce({ items: [], reportTags: [], tokenUsage: { source: 'estimated', promptTokens: 0, completionTokens: 0, totalTokens: 0 } })
    const result = await recoverFallbackReports(config, date, date)
    expect(result.results[0].status).toBe('failed')
    expect(await readFile(join(config.reportDir, `${date}.md`), 'utf8')).toBe(banner)
  })
})
