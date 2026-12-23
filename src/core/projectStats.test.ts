import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { collectProjectStats, monthRange, renderProjectStatsMarkdown, writeProjectStats } from './projectStats'

describe('projectStats', () => {
  test('aggregates effort days and requirements per project across runs', async () => {
    const root = await makeRunsFixture()
    const result = await collectProjectStats(makeConfig(root), { from: '2026-07-01', to: '2026-07-31' })

    expect(result.reportDays).toBe(2)
    const lottery = result.stats.find((stat) => stat.project === 'va-lottery-fed')
    expect(lottery).toMatchObject({
      days: ['2026-07-01', '2026-07-02'],
      requirements: ['足球前瞻页面优化', 'UI样式调整'],
      highRequirements: ['足球前瞻页面优化'],
    })
    // "、" 合并的多项目条目按项目拆开分别计天
    const iceberg = result.stats.find((stat) => stat.project === 'iceberg')
    expect(iceberg?.days).toEqual(['2026-07-01'])
    // 个人项目分类来自 run.projects
    const personal = result.stats.find((stat) => stat.project === 'daily-code-agent')
    expect(personal?.category).toBe('personal')
    // 不在 run.projects 里的项目分类来自 run.projectCategories
    const kb = result.stats.find((stat) => stat.project === 'hupu-kb')
    expect(kb?.category).toBe('personal')
    // 投入天数降序
    expect(result.stats[0].project).toBe('va-lottery-fed')
    // 公司/个人各取活跃日期并集
    expect(result.categoryDays).toEqual({ work: 2, personal: 2, unknown: 0 })
    // 工具桶伪项目（claude-code/codex/opencode）被排除，不产生「未分组」
    expect(result.stats.find((stat) => stat.project === 'claude-code')).toBeUndefined()
    expect(result.systemStats.find((stat) => stat.system === '未分组')).toBeUndefined()
  })

  test('range filtering excludes runs outside the window', async () => {
    const root = await makeRunsFixture()
    const result = await collectProjectStats(makeConfig(root), { from: '2026-07-02', to: '2026-07-02' })
    expect(result.reportDays).toBe(1)
    expect(result.stats.find((stat) => stat.project === 'iceberg')).toBeUndefined()
  })

  test('renders markdown table with personal suffix and day counts', async () => {
    const root = await makeRunsFixture()
    const result = await collectProjectStats(makeConfig(root), { from: '2026-07-01', to: '2026-07-31' })
    const markdown = renderProjectStatsMarkdown(result)

    expect(markdown).toContain('# 项目活跃统计（2026-07-01 ~ 2026-07-31）')
    expect(markdown).toContain('| 项目 | 体系 | 项目活跃天数 | 会话归属 token | 需求数 | 重点需求 | 活跃日期 |')
    expect(markdown).toContain('| va-lottery-fed | 游戏与竞彩 | 2 | 170 | 2 | 足球前瞻页面优化 | 07-01、07-02 |')
    expect(markdown).toContain('| daily-code-agent（个人） | AI工程 | 1 | 30 |')
    // 体系小计：天数为成员项目活跃日期并集，公司/个人分开合计，个人体系带后缀
    expect(markdown).toContain('## 按体系')
    expect(markdown).toContain('> 公司 2 天 ｜ 个人 2 天 ｜ 未归类 0 天')
    expect(markdown).toContain('| 游戏与竞彩 | 2 | va-lottery-fed |')
    expect(markdown).toContain('| Colorbox | 1 | iceberg |')
    expect(markdown).toContain('| AI工程（个人） | 1 | daily-code-agent |')
  })

  test('renders placeholder when no runs exist', async () => {
    const root = join(tmpdir(), `stats-empty-${Date.now()}`)
    const result = await collectProjectStats(makeConfig(root), { from: '2026-07-01', to: '2026-07-31' })
    expect(renderProjectStatsMarkdown(result)).toContain('没有日报运行数据')
  })

  test('writeProjectStats persists the monthly file', async () => {
    const root = await makeRunsFixture()
    const { path } = await writeProjectStats(makeConfig(root), monthRange('2026-07'), '2026-07')
    expect(path).toBe(join(root, 'reports', 'stats', '2026-07.md'))
    expect(await readFile(path, 'utf8')).toContain('项目活跃统计（2026-07-01 ~ 2026-07-31）')
  })

  test('monthRange covers the full calendar month', () => {
    expect(monthRange('2026-07')).toEqual({ from: '2026-07-01', to: '2026-07-31' })
    expect(monthRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
  })

  test('keeps unknown token sessions outside company and personal totals', async () => {
    const root = join(tmpdir(), `stats-unknown-${Date.now()}`)
    const runDir = join(root, '.data', 'runs')
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, '2026-07-03.json'), JSON.stringify({
      date: '2026-07-03', items: [], projectTokenUsage: {
        '未归类': { allTokens: 100, reportedTotalTokens: 80, events: 1, tools: { codex: 100 } },
      },
    }))
    const result = await collectProjectStats(makeConfig(root), { from: '2026-07-03', to: '2026-07-03' })
    expect(result.categoryDays).toEqual({ work: 0, personal: 0, unknown: 1 })
    expect(result.stats[0]).toMatchObject({ project: '未归类', category: 'unknown', tokenUsage: { allTokens: 100 } })
    expect(renderProjectStatsMarkdown(result)).toContain('未归类会话活跃 1 天')
  })
})

async function makeRunsFixture(): Promise<string> {
  const root = join(tmpdir(), `stats-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const runDir = join(root, '.data', 'runs')
  await mkdir(runDir, { recursive: true })
  await writeFile(
    join(root, 'project-aliases.json'),
    JSON.stringify({
      aliases: [
        { project: 'va-lottery-fed', system: '游戏与竞彩' },
        { project: 'iceberg', system: 'Colorbox' },
        { project: 'daily-code-agent', system: 'AI工程' },
        { project: 'hupu-kb', system: '知识库基建' },
      ],
    }),
    'utf8',
  )
  const projects = [
    { name: 'va-lottery-fed', path: '/code/va-lottery-fed', kind: 'git', category: 'work' },
    { name: 'iceberg', path: '/code/iceberg', kind: 'git', category: 'work' },
    { name: 'daily-code-agent', path: '/personal/daily-code-agent', kind: 'git', category: 'personal' },
  ]
  await writeFile(
    join(runDir, '2026-07-01.json'),
    JSON.stringify({
      date: '2026-07-01',
      projects,
      items: [
        { project: 'va-lottery-fed', text: '', source: 'commit', confidence: 'medium', requirement: '足球前瞻页面优化', importance: 'high' },
        { project: 'iceberg、va-lottery-fed', text: '', source: 'commit', confidence: 'medium', requirement: '足球前瞻页面优化' },
        { project: 'daily-code-agent', text: '', source: 'qa', confidence: 'medium', requirement: '日报统计设计' },
        // 工具桶伪项目不参与统计
        { project: 'claude-code', text: '', source: 'qa', confidence: 'low', requirement: '研发问答结论' },
      ],
      projectTokenUsage: {
        'va-lottery-fed': { allTokens: 120, reportedTotalTokens: 80, events: 2, tools: { codex: 120 } },
        'daily-code-agent': { allTokens: 30, reportedTotalTokens: 20, events: 1, tools: { 'claude-code': 30 } },
      },
    }),
    'utf8',
  )
  await writeFile(
    join(runDir, '2026-07-02.json'),
    JSON.stringify({
      date: '2026-07-02',
      projects,
      // 不在 projects 里的项目（知识库虚拟项目、被排除采集的项目）用 projectCategories 补分类
      projectCategories: { 'hupu-kb': 'personal' },
      items: [
        { project: 'va-lottery-fed', text: '', source: 'commit', confidence: 'medium', requirement: 'UI样式调整' },
        { project: 'hupu-kb', text: '', source: 'qa', confidence: 'medium', requirement: '知识库治理' },
      ],
      projectTokenUsage: {
        'va-lottery-fed': { allTokens: 50, reportedTotalTokens: 40, events: 1, tools: { codex: 50 } },
      },
    }),
    'utf8',
  )
  // 范围外的运行数据不应被统计
  await writeFile(
    join(runDir, '2026-06-30.json'),
    JSON.stringify({
      date: '2026-06-30',
      projects,
      items: [{ project: 'va-lottery-fed', text: '', source: 'commit', confidence: 'medium', requirement: '历史需求' }],
    }),
    'utf8',
  )
  return root
}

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
