import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AgentConfig } from './config'
import { ReportConflictError } from './reportHistory'
import { captureReportBackup } from './reportBackup'
import type { ReportRevisionState, ReportStatus } from './types'
import type { WeeklyRange } from './weeklyReport'

export async function getWeeklyRevision(config: AgentConfig, range: WeeklyRange): Promise<ReportRevisionState | undefined> {
  const key = weeklyKey(range)
  try { return JSON.parse(await readFile(join(config.dataDir, 'weekly-revisions', `${key}.json`), 'utf8')) as ReportRevisionState }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function saveGeneratedWeekly(
  config: AgentConfig, range: WeeklyRange, generatedMarkdown: string,
): Promise<{ markdown: string; protected: boolean; revision: ReportRevisionState }> {
  const path = weeklyPath(config, range)
  const current = await readOptional(path)
  const previous = await getWeeklyRevision(config, range)
  const protectedReport = current !== undefined && (
    !previous || previous.status !== 'pending' || previous.history.some((item) => item.source === 'manual') ||
    current !== previous.generatedMarkdown
  )
  if (current !== undefined) await captureReportBackup(config, 'weekly', weeklyKey(range))
  const markdown = protectedReport ? current! : generatedMarkdown
  const revision = nextRevision(range.from, previous, markdown, previous?.status ?? 'pending', protectedReport ? 'candidate' : 'generated', current)
  if (protectedReport) revision.candidateMarkdown = generatedMarkdown
  else {
    revision.generatedMarkdown = generatedMarkdown
    revision.candidateMarkdown = undefined
    await writeAtomic(path, generatedMarkdown)
  }
  await saveRevision(config, range, revision)
  return { markdown, protected: protectedReport, revision }
}

export async function saveWeeklyEdit(
  config: AgentConfig, range: WeeklyRange, markdown: string, expectedMarkdown: string, expectedVersion: number,
): Promise<ReportRevisionState> {
  const path = weeklyPath(config, range)
  const current = await readOptional(path)
  const previous = await getWeeklyRevision(config, range)
  assertCurrent(current, previous, expectedMarkdown, expectedVersion)
  await captureReportBackup(config, 'weekly', weeklyKey(range))
  const nextStatus = markdown === current ? previous?.status ?? 'pending' : 'pending'
  const revision = nextRevision(range.from, previous, markdown, nextStatus, 'manual', current)
  await writeAtomic(path, markdown)
  await saveRevision(config, range, revision)
  return revision
}

export async function setWeeklyStatus(
  config: AgentConfig, range: WeeklyRange, status: ReportStatus, expectedVersion: number,
): Promise<ReportRevisionState> {
  if (!['pending', 'confirmed', 'rewrite'].includes(status)) throw new Error('周报状态不合法')
  const current = await readOptional(weeklyPath(config, range))
  if (current === undefined) throw new Error('周报不存在')
  const previous = await getWeeklyRevision(config, range)
  assertCurrent(current, previous, current, expectedVersion)
  await captureReportBackup(config, 'weekly', weeklyKey(range))
  const revision = nextRevision(range.from, previous, current, status, 'status', current)
  await saveRevision(config, range, revision)
  return revision
}

export async function applyWeeklyCandidate(config: AgentConfig, range: WeeklyRange, expectedVersion: number): Promise<ReportRevisionState> {
  const previous = await getWeeklyRevision(config, range)
  if (!previous?.candidateMarkdown) throw new Error('没有待审的周报版本')
  const path = weeklyPath(config, range)
  const current = await readOptional(path)
  assertCurrent(current, previous, current, expectedVersion)
  await captureReportBackup(config, 'weekly', weeklyKey(range))
  const candidate = previous.candidateMarkdown
  const revision = nextRevision(range.from, previous, candidate, 'pending', 'generated', current)
  revision.generatedMarkdown = candidate
  revision.candidateMarkdown = undefined
  await writeAtomic(path, candidate)
  await saveRevision(config, range, revision)
  return revision
}

export async function restoreWeeklyRevision(config: AgentConfig, range: WeeklyRange, restoreVersion: number, expectedVersion: number): Promise<ReportRevisionState> {
  const previous = await getWeeklyRevision(config, range)
  const entry = previous?.history.find((item) => item.version === restoreVersion)
  if (!previous || !entry) throw new Error('指定的历史周报版本不存在')
  const path = weeklyPath(config, range)
  const current = await readOptional(path)
  assertCurrent(current, previous, current, expectedVersion)
  await captureReportBackup(config, 'weekly', weeklyKey(range))
  const revision = nextRevision(range.from, previous, entry.markdown, 'pending', 'manual', current)
  revision.candidateMarkdown = undefined
  await writeAtomic(path, entry.markdown)
  await saveRevision(config, range, revision)
  return revision
}

function weeklyKey(range: WeeklyRange): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(range.from) || !/^\d{4}-\d{2}-\d{2}$/.test(range.to) || range.to < range.from) {
    throw new Error('周报日期范围不合法')
  }
  return `${range.from}_${range.to}`
}

function weeklyPath(config: AgentConfig, range: WeeklyRange): string {
  return join(config.reportDir, 'weekly', `${weeklyKey(range)}.md`)
}

function nextRevision(date: string, previous: ReportRevisionState | undefined, markdown: string, status: ReportStatus, source: ReportRevisionState['history'][number]['source'], current?: string): ReportRevisionState {
  const history = [...(previous?.history ?? [])]
  if (!previous && current !== undefined) history.push({ version: 0, markdown: current, status: 'pending', source: 'imported', updatedAt: new Date().toISOString() })
  const version = (previous?.version ?? 0) + 1
  history.push({ version, markdown, status, source, updatedAt: new Date().toISOString() })
  return { date, version, status, generatedMarkdown: previous?.generatedMarkdown, candidateMarkdown: previous?.candidateMarkdown, history }
}

function assertCurrent(current: string | undefined, previous: ReportRevisionState | undefined, expectedMarkdown: string | undefined, expectedVersion: number): void {
  if (current !== expectedMarkdown || (previous?.version ?? 0) !== expectedVersion) throw new ReportConflictError('周报已更新，请刷新后再保存')
}

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, content, 'utf8')
  await rename(tempPath, path)
}

async function saveRevision(config: AgentConfig, range: WeeklyRange, revision: ReportRevisionState): Promise<void> {
  await writeAtomic(join(config.dataDir, 'weekly-revisions', `${weeklyKey(range)}.json`), JSON.stringify(revision, null, 2))
}
