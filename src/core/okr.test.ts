import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { buildOkrBoard, isWeekWithinQuarter, loadOkr, parseOkrSection, setMilestoneDone } from './okr'

describe('parseOkrSection', () => {
  test('extracts KR-keyed progress lines from the OKR section only', () => {
    const md = [
      '# 周报 2026-07-13 ~ 2026-07-19',
      '## 本周重点',
      '- **KR9.9**：这行在本周重点里，不该被抽取',
      '## OKR 进展',
      '- **KR1.1**：完成 UI 还原度闭环与场景 Skill。',
      '- **KR1.2**：本周无直接进展。',
    ].join('\n')
    expect(parseOkrSection(md)).toEqual([
      ['KR1.1', '完成 UI 还原度闭环与场景 Skill。'],
      ['KR1.2', '本周无直接进展。'],
    ])
  })

  test('returns empty when there is no OKR section', () => {
    expect(parseOkrSection('# 周报\n## 本周重点\n- 干了活')).toEqual([])
  })
})

describe('buildOkrBoard', () => {
  test('computes milestone progress and attaches weekly notes per KR', async () => {
    const root = join(tmpdir(), `okr-board-${Date.now()}`)
    await mkdir(join(root, '.data'), { recursive: true })
    await mkdir(join(root, 'reports', 'weekly'), { recursive: true })
    await writeFile(
      join(root, '.data', 'okr.json'),
      JSON.stringify({
        quarter: '2026Q3',
        objectives: [
          {
            id: 'O1',
            title: 'demo',
            keyResults: [
              {
                id: 'KR1.1',
                title: '通用工作流',
                milestones: [
                  { id: 'KR1.1-m1', title: 'a', done: true },
                  { id: 'KR1.1-m2', title: 'b', done: true },
                  { id: 'KR1.1-m3', title: 'c', done: false },
                  { id: 'KR1.1-m4', title: 'd', done: false },
                ],
              },
            ],
          },
        ],
      }),
      'utf8',
    )
    await writeFile(
      join(root, 'reports', 'weekly', '2026-07-13_2026-07-19.md'),
      '# 周报\n## OKR 进展\n- **KR1.1**：完成场景 Skill。\n',
      'utf8',
    )
    await writeFile(join(root, 'reports', 'weekly', '2026-06-15_2026-06-21.md'), '# 周报\n## OKR 进展\n- **KR1.1**：上季度进展。\n')

    const board = await buildOkrBoard(makeConfig(root))
    const kr = board!.objectives[0].keyResults[0]
    expect(kr.progress).toBe(50)
    expect(kr.notes).toEqual([{ week: '07-13~07-19', note: '完成场景 Skill。' }])
  })

  test('excludes cross-quarter weeks when daily KR attribution is unavailable', () => {
    expect(isWeekWithinQuarter('2026-07-13', '2026-07-19', '2026Q3')).toBe(true)
    expect(isWeekWithinQuarter('2026-06-29', '2026-07-05', '2026Q3')).toBe(false)
    expect(isWeekWithinQuarter('2026-09-28', '2026-10-04', '2026Q3')).toBe(false)
  })

  test('setMilestoneDone flips a milestone and recomputes progress', async () => {
    const root = join(tmpdir(), `okr-toggle-${Date.now()}`)
    await mkdir(join(root, '.data'), { recursive: true })
    await writeFile(
      join(root, '.data', 'okr.json'),
      JSON.stringify({
        quarter: '2026Q3',
        objectives: [
          { id: 'O1', title: 'demo', keyResults: [{ id: 'KR1.1', title: 't', milestones: [{ id: 'm1', title: 'a', done: false }] }] },
        ],
      }),
      'utf8',
    )
    await setMilestoneDone(makeConfig(root), 'KR1.1', 'm1', true)
    const board = await buildOkrBoard(makeConfig(root))
    expect(board!.objectives[0].keyResults[0].progress).toBe(100)
  })
})

describe('loadOkr', () => {
  test('loads objectives from .data/okr.json', async () => {
    const root = join(tmpdir(), `okr-${Date.now()}`)
    await mkdir(join(root, '.data'), { recursive: true })
    await writeFile(
      join(root, '.data', 'okr.json'),
      JSON.stringify({
        quarter: '2026Q3',
        objectives: [
          { id: 'O1', title: '效果可度量', type: '承诺型', keyResults: [{ id: 'KR1.1', title: '通用AI工作流', isNew: true }] },
        ],
      }),
      'utf8',
    )

    const okr = await loadOkr(makeConfig(root))
    expect(okr?.quarter).toBe('2026Q3')
    expect(okr?.objectives[0].keyResults[0]).toMatchObject({ id: 'KR1.1', isNew: true })
  })

  test('returns null when the file is missing or empty', async () => {
    const root = join(tmpdir(), `okr-empty-${Date.now()}`)
    await mkdir(join(root, '.data'), { recursive: true })
    expect(await loadOkr(makeConfig(root))).toBeNull()

    await writeFile(join(root, '.data', 'okr.json'), JSON.stringify({ quarter: 'x', objectives: [] }), 'utf8')
    expect(await loadOkr(makeConfig(root))).toBeNull()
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
