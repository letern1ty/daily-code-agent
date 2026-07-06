import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { getWeeklyStatusItems, guessWorkStatus, parseWeeklyWorkItems, saveWeeklyStatus, writeWeeklyStatusItems } from './weeklyStatus'

const SAMPLE_MARKDOWN = [
  '# 周报 2026-06-29 ~ 2026-07-05',
  '',
  '## 本周重点',
  '1. **足球前瞻与专家卡片**（va-lottery-fed）：完成玩法筛选接口对接与样式收口。',
  '2. **DSL 校验器需求**（colorbox-ai-hub）：完成两轮评审但均被 block，止步分析阶段。',
  '',
  '## 其他进展',
  '- **bbs-passport-fed**：重构 PC 验证码链路，持续联调中',
  '',
  '## 投入分布',
  '- 公司（5 天）：游戏与竞彩 4 天',
].join('\n')

describe('weeklyStatus', () => {
  test('parses work items from highlight and other sections only', () => {
    const items = parseWeeklyWorkItems(SAMPLE_MARKDOWN)
    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({ title: '足球前瞻与专家卡片', project: 'va-lottery-fed', section: 'highlight', aiGuess: 'done' })
    // 阻断类关键词优先于"完成"
    expect(items[1]).toMatchObject({ title: 'DSL 校验器需求', aiGuess: 'undone' })
    expect(items[2]).toMatchObject({ title: 'bbs-passport-fed', section: 'other' })
    // 投入分布小节不产生条目
    expect(items.find((item) => item.title.includes('公司'))).toBeUndefined()
  })

  test('duplicate titles in the same section get distinct ids', () => {
    const markdown = ['## 本周重点', '1. **接口联调**（a-fed）：完成第一轮。', '2. **接口联调**（b-fed）：完成第二轮。'].join('\n')
    const items = parseWeeklyWorkItems(markdown)
    expect(items).toHaveLength(2)
    expect(items[0].id).not.toBe(items[1].id)
  })

  test('guessWorkStatus prioritizes blockers, defaults to doing, and explains itself', () => {
    expect(guessWorkStatus('完成需求评审并通过')).toMatchObject({ aiGuess: 'done' })
    expect(guessWorkStatus('完成评审但被阻断')).toMatchObject({ aiGuess: 'undone' })
    expect(guessWorkStatus('继续推进联调')).toMatchObject({ aiGuess: 'doing' })
    expect(guessWorkStatus('完成评审但被阻断').aiReason).toContain('阻断')
    expect(guessWorkStatus('完成需求评审并通过').aiReason).toContain('完成')
  })

  test('sidecar item snapshot takes precedence over markdown parsing', async () => {
    const root = join(tmpdir(), `weekly-sidecar-${Date.now()}`)
    await mkdir(root, { recursive: true })
    const config = makeConfig(root)
    const range = { from: '2026-06-29', to: '2026-07-05' }

    await writeWeeklyStatusItems(config, range, [
      {
        id: 'abcdefabcdef',
        title: '快照条目',
        section: 'highlight',
        aiGuess: 'doing',
        aiReason: '证据不足，默认进行中',
        evidence: ['06-30 日报：推进中'],
      },
    ])
    await saveWeeklyStatus(config, range, 'abcdefabcdef', 'done')

    const items = await getWeeklyStatusItems(config, range, SAMPLE_MARKDOWN)
    // markdown 里有 3 条，但快照是结构化真源
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ title: '快照条目', status: 'done', evidence: ['06-30 日报：推进中'] })
  })

  test('persists user confirmation and merges it back', async () => {
    const root = join(tmpdir(), `weekly-status-${Date.now()}`)
    await mkdir(root, { recursive: true })
    const config = makeConfig(root)
    const range = { from: '2026-06-29', to: '2026-07-05' }

    const before = await getWeeklyStatusItems(config, range, SAMPLE_MARKDOWN)
    expect(before.every((item) => item.status === undefined)).toBe(true)

    await saveWeeklyStatus(config, range, before[1].id, 'undone')
    await saveWeeklyStatus(config, range, before[0].id, 'done')

    const after = await getWeeklyStatusItems(config, range, SAMPLE_MARKDOWN)
    expect(after[0].status).toBe('done')
    expect(after[1].status).toBe('undone')
    expect(after[2].status).toBeUndefined()
  })
})

function makeConfig(root: string): AgentConfig {
  return {
    scanRoot: root,
    reportDir: join(root, 'reports'),
    reportTime: '21:00',
    weeklyReportTime: '09:00',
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
