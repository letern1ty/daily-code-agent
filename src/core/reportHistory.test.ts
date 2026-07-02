import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { listDailyReports } from './reportHistory'

describe('listDailyReports', () => {
  test('loads daily markdown cards with report tags sorted by date desc', async () => {
    const root = join(tmpdir(), `daily-report-history-${Date.now()}`)
    const reportDir = join(root, 'reports')
    const dataDir = join(root, '.data')
    await mkdir(join(dataDir, 'runs'), { recursive: true })
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(reportDir, '2026-06-03.md'), '# 2026-06-03\n\n## deeptalk\n- 调整深聊入口')
    await writeFile(join(reportDir, '2026-06-04.md'), '# 2026-06-04\n\n## bbs-pc-web\n- 调整列表')
    await writeFile(
      join(dataDir, 'runs', '2026-06-04.json'),
      JSON.stringify({
        tokenUsage: {
          source: 'estimated',
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
        },
        reportTags: [
          {
            id: 'project-investment-ai-deeptalk',
            label: 'AI DeepTalk',
            group: '项目投入',
            reason: 'AI 分析匹配',
            confidence: 'medium',
          },
        ],
      }),
    )

    const reports = await listDailyReports({ reportDir, dataDir } as AgentConfig)

    expect(reports).toEqual([
      {
        date: '2026-06-04',
        markdown: '# 2026-06-04\n\n## bbs-pc-web\n- 调整列表',
        reportTags: [
          {
            id: 'project-investment-ai-deeptalk',
            label: 'AI DeepTalk',
            group: '项目投入',
            reason: 'AI 分析匹配',
            confidence: 'medium',
          },
        ],
        tokenUsage: {
          source: 'estimated',
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
        },
      },
      {
        date: '2026-06-03',
        markdown: '# 2026-06-03\n\n## deeptalk\n- 调整深聊入口',
        reportTags: [],
      },
    ])
  })
})
