import { mkdir, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { collectSnapshotWork, isChangedOnDate } from './snapshotCollect'

describe('collectSnapshotWork', () => {
  test('only includes non-git file changes inside the requested date window', async () => {
    const root = join(tmpdir(), `daily-code-agent-snapshot-${Date.now()}`)
    const projectPath = join(root, 'plain-app')
    const dataDir = join(root, '.data')
    await mkdir(projectPath, { recursive: true })
    await writeFile(join(projectPath, 'src.ts'), 'demo')
    await utimes(join(projectPath, 'src.ts'), new Date('2026-06-04T10:00:00+08:00'), new Date('2026-06-04T10:00:00+08:00'))

    const items = await collectSnapshotWork({ name: 'plain-app', path: projectPath, kind: 'folder', category: 'work' }, dataDir, '2026-06-03')

    expect(items).toEqual([])
  })

  test('recognizes file changes on the selected day', () => {
    expect(isChangedOnDate(new Date('2026-06-03T12:00:00+08:00').getTime(), '2026-06-03')).toBe(true)
    expect(isChangedOnDate(new Date('2026-06-04T00:00:00+08:00').getTime(), '2026-06-03')).toBe(false)
  })
})
