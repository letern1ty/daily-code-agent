import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import type { DailyRunHealth } from './types'

export async function saveDailyRunHealth(config: AgentConfig, health: DailyRunHealth): Promise<void> {
  const dir = join(config.dataDir, 'run-health')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${health.date}.json`)
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, JSON.stringify(health, null, 2), 'utf8')
  await rename(tempPath, path)
}

export async function listDailyRunHealth(config: AgentConfig, limit = 30): Promise<DailyRunHealth[]> {
  const dir = join(config.dataDir, 'run-health')
  let files: string[]
  try { files = await readdir(dir) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const dates = files.filter((file) => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort().reverse().slice(0, limit)
  const records = await Promise.all(dates.map(async (file) => {
    try { return JSON.parse(await readFile(join(dir, file), 'utf8')) as DailyRunHealth }
    catch { return null }
  }))
  return records.filter((record): record is DailyRunHealth => record !== null)
}
