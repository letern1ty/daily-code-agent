import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import { captureReportBackup } from './reportBackup'
import type { ReportRunMetadata, WorkItem } from './types'

export type DeliveryStage = NonNullable<WorkItem['deliveryStage']>

export async function loadItemStages(config: AgentConfig, date: string): Promise<Record<string, DeliveryStage>> {
  assertDate(date)
  try {
    const data = JSON.parse(await readFile(join(config.dataDir, 'item-stages', `${date}.json`), 'utf8')) as Record<string, DeliveryStage>
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

export async function setItemStage(config: AgentConfig, date: string, itemId: string, stage: DeliveryStage): Promise<WorkItem> {
  assertDate(date)
  if (!['in_progress', 'implemented', 'verified', 'released'].includes(stage)) throw new Error('条目状态不合法')
  const runPath = join(config.dataDir, 'runs', `${date}.json`)
  const run = JSON.parse(await readFile(runPath, 'utf8')) as ReportRunMetadata
  const item = run.items?.find((candidate) => candidate.id === itemId)
  if (!item) throw new Error('日报条目不存在')
  await captureReportBackup(config, 'daily', date)
  const stages = await loadItemStages(config, date)
  stages[itemId] = stage
  const dir = join(config.dataDir, 'item-stages')
  await mkdir(dir, { recursive: true })
  await writeAtomic(join(dir, `${date}.json`), JSON.stringify(stages, null, 2))
  item.deliveryStage = stage
  await writeAtomic(runPath, JSON.stringify(run, null, 2))
  return item
}

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日报日期不合法')
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, content, 'utf8')
  await rename(tempPath, path)
}
