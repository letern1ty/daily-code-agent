import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { loadOkr } from './okr'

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
