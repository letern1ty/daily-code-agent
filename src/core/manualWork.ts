import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import { discoverProjects } from './discoverProjects'
import { captureReportBackup } from './reportBackup'
import type { ManualWorkEntry, ProjectCategory, WorkItem } from './types'

export async function listManualWork(config: AgentConfig, date: string): Promise<ManualWorkEntry[]> {
  assertDate(date)
  try {
    const data = JSON.parse(await readFile(join(config.dataDir, 'manual-work', `${date}.json`), 'utf8')) as ManualWorkEntry[]
    return Array.isArray(data) ? data : []
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export async function addManualWork(
  config: AgentConfig,
  input: { date: string; project: string; category: ProjectCategory; requirement: string; progress: string; produced?: string; referenceUrl?: string; importance?: 'high' | 'normal' },
): Promise<ManualWorkEntry> {
  assertDate(input.date)
  const project = input.project.trim()
  const requirement = input.requirement.trim()
  const progress = input.progress.trim()
  if (!project || !requirement || !progress || project.length > 100 || requirement.length > 200 || progress.length > 1000 ||
      (input.produced?.length ?? 0) > 500 || (input.referenceUrl?.length ?? 0) > 500 ||
      (input.referenceUrl && !/^https?:\/\//i.test(input.referenceUrl)) ||
      !['work', 'personal'].includes(input.category) || !['high', 'normal', undefined].includes(input.importance)) {
    throw new Error('人工事项的项目、标题、进度或分类不合法')
  }
  const entry: ManualWorkEntry = {
    id: randomUUID(), date: input.date, project, category: input.category,
    requirement, progress, produced: input.produced?.trim() || undefined,
    referenceUrl: input.referenceUrl?.trim() || undefined,
    importance: input.importance ?? 'normal', createdAt: new Date().toISOString(),
  }
  const entries = await listManualWork(config, input.date)
  await assertCategoryConsistent(config, entry, entries)
  await captureReportBackup(config, 'daily', input.date)
  await writeEntries(config, input.date, [...entries, entry])
  return entry
}

export async function updateManualWork(config: AgentConfig, date: string, id: string, changes: Pick<ManualWorkEntry, 'project' | 'category' | 'requirement' | 'progress' | 'produced' | 'referenceUrl' | 'importance'>): Promise<ManualWorkEntry> {
  const entries = await listManualWork(config, date)
  const index = entries.findIndex((entry) => entry.id === id)
  if (index < 0) throw new Error('人工事项不存在')
  const updated = { ...entries[index], ...changes }
  validateEntry(updated)
  await assertCategoryConsistent(config, updated, entries.filter((entry) => entry.id !== id))
  await captureReportBackup(config, 'daily', date)
  entries[index] = updated
  await writeEntries(config, date, entries)
  return updated
}

export async function deleteManualWork(config: AgentConfig, date: string, id: string): Promise<void> {
  const entries = await listManualWork(config, date)
  if (!entries.some((entry) => entry.id === id)) throw new Error('人工事项不存在')
  await captureReportBackup(config, 'daily', date)
  await writeEntries(config, date, entries.filter((entry) => entry.id !== id))
}

export function manualWorkItems(entries: ManualWorkEntry[]): WorkItem[] {
  return entries.map((entry) => ({
    sourceId: `manual:${entry.id}`,
    sourceIds: [`manual:${entry.id}`],
    sourceLinkMethod: 'direct',
    project: entry.project,
    text: entry.progress,
    requirement: entry.requirement,
    progress: entry.progress,
    produced: entry.produced,
    importance: entry.importance,
    source: 'manual',
    confidence: 'high',
    evidence: [`人工录入：${entry.createdAt}`, ...(entry.referenceUrl ? [entry.referenceUrl] : [])],
  }))
}

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期不合法')
}

function validateEntry(entry: ManualWorkEntry): void {
  if (!entry.project.trim() || !entry.requirement.trim() || !entry.progress.trim() ||
      entry.project.length > 100 || entry.requirement.length > 200 || entry.progress.length > 1000 ||
      (entry.produced?.length ?? 0) > 500 || (entry.referenceUrl?.length ?? 0) > 500 ||
      (entry.referenceUrl && !/^https?:\/\//i.test(entry.referenceUrl)) ||
      !['work', 'personal'].includes(entry.category) || !['high', 'normal'].includes(entry.importance)) {
    throw new Error('人工事项的项目、标题、进度或分类不合法')
  }
}

async function assertCategoryConsistent(config: AgentConfig, entry: ManualWorkEntry, existing: ManualWorkEntry[]): Promise<void> {
  if (existing.some((item) => item.project === entry.project &&
      item.requirement.trim() === entry.requirement.trim() && item.progress.trim() === entry.progress.trim())) {
    throw new Error('同一天已存在相同项目、标题和进度的人工事项')
  }
  const knownProject = config.scanRoot
    ? (await discoverProjects(config.scanRoot)).find((project) => project.name === entry.project)
    : undefined
  if (knownProject && knownProject.category !== entry.category) {
    throw new Error(`项目“${entry.project}”已归为${knownProject.category === 'work' ? '公司' : '个人'}，人工事项需使用相同归属`)
  }
  if (existing.some((item) => item.project === entry.project && item.category !== entry.category)) {
    throw new Error(`项目“${entry.project}”已有不同归属的人工事项，请统一归属`)
  }
}

async function writeEntries(config: AgentConfig, date: string, entries: ManualWorkEntry[]): Promise<void> {
  const dir = join(config.dataDir, 'manual-work')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${date}.json`)
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, JSON.stringify(entries, null, 2), 'utf8')
  await rename(tempPath, path)
}
