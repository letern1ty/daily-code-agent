import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { addManualWork, deleteManualWork, listManualWork, manualWorkItems, updateManualWork } from './manualWork'
import { renderDailyMarkdown } from './renderMarkdown'

describe('manual work', () => {
  test('rejects a category that conflicts with an existing scanned project', async () => {
    const root = join(tmpdir(), `manual-category-${Date.now()}-${Math.random()}`)
    const scanRoot = join(root, 'code')
    await mkdir(join(scanRoot, 'existing-project'), { recursive: true })
    const config = { dataDir: join(root, '.data'), reportDir: join(root, 'reports'), scanRoot } as AgentConfig
    await expect(addManualWork(config, {
      date: '2026-06-13', project: 'existing-project', category: 'personal',
      requirement: '补充记录', progress: '完成复盘',
    })).rejects.toThrow('已归为公司')
  })

  test('persists a non-code achievement with explicit attribution and renders its source', async () => {
    const root = join(tmpdir(), `manual-work-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const config = { dataDir: join(root, '.data'), reportDir: join(root, 'reports') } as AgentConfig
    await addManualWork(config, {
      date: '2026-06-13', project: 'personal-planning', category: 'personal',
      requirement: '整理职业规划', progress: '完成三个方向的访谈提纲', produced: '访谈提纲', importance: 'high',
    })
    const entries = await listManualWork(config, '2026-06-13')
    expect(entries).toHaveLength(1)
    await expect(addManualWork(config, {
      date: '2026-06-13', project: 'personal-planning', category: 'personal',
      requirement: '整理职业规划', progress: '完成三个方向的访谈提纲',
    })).rejects.toThrow('已存在相同')
    expect(entries[0]).toMatchObject({ category: 'personal', project: 'personal-planning', importance: 'high' })
    const markdown = renderDailyMarkdown({
      date: '2026-06-13', items: manualWorkItems(entries), projectCategories: { 'personal-planning': 'personal' },
    })
    expect(markdown).toContain('## personal-planning（个人）')
    expect(markdown).toContain('### 🔴 整理职业规划')
    expect(markdown).toContain('来源：（人工录入）')
    const updated = await updateManualWork(config, '2026-06-13', entries[0].id, {
      project: 'personal-planning', category: 'personal', requirement: '整理职业访谈', progress: '完成四个方向的提纲', produced: '提纲', referenceUrl: '', importance: 'normal',
    })
    expect(updated.id).toBe(entries[0].id)
    expect((await listManualWork(config, '2026-06-13'))[0].progress).toBe('完成四个方向的提纲')
    await deleteManualWork(config, '2026-06-13', entries[0].id)
    expect(await listManualWork(config, '2026-06-13')).toEqual([])
  })
})
