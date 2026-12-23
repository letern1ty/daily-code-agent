import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { loadItemStages, setItemStage } from './itemStages'

describe('item stages', () => {
  test('stores an explicit stage without inferring publication from code activity', async () => {
    const root = join(tmpdir(), `item-stage-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const config = { dataDir: join(root, '.data'), reportDir: join(root, 'reports') } as AgentConfig
    await mkdir(join(config.dataDir, 'runs'), { recursive: true })
    const date = '2026-06-08'
    const runPath = join(config.dataDir, 'runs', `${date}.json`)
    await writeFile(runPath, JSON.stringify({ items: [{ id: 'item-1', project: 'demo', text: '完成开发', source: 'commit', confidence: 'high' }] }))
    const updated = await setItemStage(config, date, 'item-1', 'verified')
    expect(updated.deliveryStage).toBe('verified')
    expect(await loadItemStages(config, date)).toEqual({ 'item-1': 'verified' })
    expect(JSON.parse(await readFile(runPath, 'utf8')).items[0].deliveryStage).toBe('verified')
    await expect(setItemStage(config, date, 'missing', 'released')).rejects.toThrow('不存在')
  })
})
