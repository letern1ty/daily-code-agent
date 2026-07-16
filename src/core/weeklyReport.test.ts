import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { normalizeWeeklyLlmContent, runWeeklyReport, weekRangeContaining } from './weeklyReport'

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
    const root = join(tmpdir(), `weekly-${Date.now()}`)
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

    // 未配置 LLM key 时走规则兜底属预期行为，不算降级
    expect(result).toMatchObject({ from: '2026-06-29', to: '2026-07-05', degraded: undefined })
    expect(result.path).toBe(join(reportDir, 'weekly', '2026-06-29_2026-07-05.md'))
    const saved = await readFile(result.path, 'utf8')
    expect(saved).toContain('# 周报 2026-06-29 ~ 2026-07-05')
    expect(saved).toContain('- 06-29 🔴 登录链路重构')
    expect(saved).toContain('## 投入分布')
    // 投入分布分公司/个人两行
    expect(saved).toContain('公司（1 天）：未分组 1 天')
    expect(saved).toContain('个人（0 天）：无')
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
