import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { applyWeeklyCandidate, getWeeklyRevision, restoreWeeklyRevision, saveGeneratedWeekly, saveWeeklyEdit, setWeeklyStatus } from './weeklyHistory'

describe('weekly revisions', () => {
  test('returns a confirmed weekly report to pending after editing its body', async () => {
    const root = join(tmpdir(), `weekly-reconfirm-${Date.now()}-${Math.random()}`)
    const config = { dataDir: join(root, '.data'), reportDir: join(root, 'reports') } as AgentConfig
    const range = { from: '2026-06-15', to: '2026-06-21' }
    await saveGeneratedWeekly(config, range, '# original')
    await setWeeklyStatus(config, range, 'confirmed', 1)
    const updated = await saveWeeklyEdit(config, range, '# changed', '# original', 2)
    expect(updated.status).toBe('pending')
  })

  test('keeps a confirmed edit while generating a reviewable candidate and can restore it', async () => {
    const root = join(tmpdir(), `weekly-revision-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const config = { dataDir: join(root, '.data'), reportDir: join(root, 'reports') } as AgentConfig
    const range = { from: '2026-06-08', to: '2026-06-14' }
    await saveGeneratedWeekly(config, range, '# week v1')
    await saveWeeklyEdit(config, range, '# my week', '# week v1', 1)
    await setWeeklyStatus(config, range, 'confirmed', 2)
    const result = await saveGeneratedWeekly(config, range, '# week v2')
    expect(result).toMatchObject({ protected: true, markdown: '# my week' })
    expect((await getWeeklyRevision(config, range))?.candidateMarkdown).toBe('# week v2')
    await expect(saveWeeklyEdit(config, range, '# stale', '# week v1', 1)).rejects.toThrow('更新')
    const applied = await applyWeeklyCandidate(config, range, result.revision.version)
    expect(applied.status).toBe('pending')
    expect((await saveGeneratedWeekly(config, range, '# week v3')).markdown).toBe('# week v2')
    const restored = await restoreWeeklyRevision(config, range, 2, 6)
    expect(restored.history.at(-1)?.markdown).toBe('# my week')
  })
})
