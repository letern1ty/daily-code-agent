import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import { readLegacyProjectTokenUsage, refreshMonthlyProjectStats } from './projectStats'
import { captureReportBackup } from './reportBackup'
import type { DailyReportRecord, DailyTokenUsage, ProjectTokenUsage, ReportRevisionState, ReportRunMetadata, ReportStatus, ReportTag, TokenUsage } from './types'

export type { DailyReportRecord, ReportRunMetadata } from './types'

export class ReportConflictError extends Error {}

export async function listDailyReports(config: AgentConfig): Promise<DailyReportRecord[]> {
  await mkdir(config.reportDir, { recursive: true })
  const files = await readdir(config.reportDir)
  const markdownFiles = files.filter((file) => /^\d{4}-\d{2}-\d{2}\.md$/.test(file)).sort().reverse()

  return Promise.all(
    markdownFiles.map(async (file) => {
      const date = file.replace(/\.md$/, '')
      const runMetadata = await readRunMetadata(config, date)
      const revision = await getReportRevision(config, date)
      return {
        date,
        markdown: await readFile(join(config.reportDir, file), 'utf8'),
        reportTags: runMetadata.reportTags,
        ...(runMetadata.tokenUsage ? { tokenUsage: runMetadata.tokenUsage } : {}),
        ...(runMetadata.summaryTokenUsage ? { summaryTokenUsage: runMetadata.summaryTokenUsage } : {}),
        ...(runMetadata.projectTokenUsage ? { projectTokenUsage: runMetadata.projectTokenUsage } : {}),
        ...(runMetadata.projectCategories ? { projectCategories: runMetadata.projectCategories } : {}),
        ...(revision ? { status: revision.status, version: revision.version, candidateMarkdown: revision.candidateMarkdown } : {}),
      }
    }),
  )
}

export async function saveDailyReport(
  config: AgentConfig,
  date: string,
  markdown: string,
  expectedMarkdown?: string,
  expectedVersion?: number,
): Promise<DailyReportRecord> {
  assertDate(date)
  await mkdir(config.reportDir, { recursive: true })
  const path = join(config.reportDir, `${date}.md`)
  const previousMarkdown = await readOptional(path)
  const previous = await getReportRevision(config, date)
  assertCurrent(previousMarkdown, previous, expectedMarkdown, expectedVersion)
  await captureReportBackup(config, 'daily', date)
  const nextStatus = markdown === previousMarkdown ? previous?.status ?? 'pending' : 'pending'
  const revision = nextRevision(date, previous, markdown, nextStatus, 'manual', previousMarkdown)
  await writeAtomic(path, markdown)
  await saveRevision(config, revision)
  const runMetadata = await readRunMetadata(config, date)
  return {
    date,
    markdown,
    reportTags: runMetadata.reportTags,
    ...(runMetadata.tokenUsage ? { tokenUsage: runMetadata.tokenUsage } : {}),
    ...(runMetadata.summaryTokenUsage ? { summaryTokenUsage: runMetadata.summaryTokenUsage } : {}),
    ...(runMetadata.projectTokenUsage ? { projectTokenUsage: runMetadata.projectTokenUsage } : {}),
    ...(runMetadata.projectCategories ? { projectCategories: runMetadata.projectCategories } : {}),
    status: revision.status,
    version: revision.version,
    candidateMarkdown: revision.candidateMarkdown,
  }
}

export async function setDailyReportStatus(
  config: AgentConfig,
  date: string,
  status: ReportStatus,
  expectedVersion?: number,
): Promise<ReportRevisionState> {
  assertDate(date)
  if (!['pending', 'confirmed', 'rewrite'].includes(status)) throw new Error('日报状态不合法')
  const markdown = await readOptional(join(config.reportDir, `${date}.md`))
  if (markdown === undefined) throw new Error('日报不存在')
  const previous = await getReportRevision(config, date)
  assertCurrent(markdown, previous, markdown, expectedVersion)
  await captureReportBackup(config, 'daily', date)
  const revision = nextRevision(date, previous, markdown, status, 'status', markdown)
  await saveRevision(config, revision)
  return revision
}

export async function saveGeneratedDailyReport(
  config: AgentConfig,
  date: string,
  markdown: string,
): Promise<{ markdown: string; protected: boolean; revision: ReportRevisionState }> {
  assertDate(date)
  const path = join(config.reportDir, `${date}.md`)
  const currentMarkdown = await readOptional(path)
  const previous = await getReportRevision(config, date)
  const protectedReport = currentMarkdown !== undefined && (
    !previous || previous.status === 'confirmed' || previous.status === 'rewrite' ||
    previous.history.some((entry) => entry.source === 'manual') ||
    currentMarkdown !== previous.generatedMarkdown
  )
  if (currentMarkdown !== undefined) await captureReportBackup(config, 'daily', date)
  if (protectedReport) {
    const revision = nextRevision(date, previous, currentMarkdown, previous?.status ?? 'pending', 'candidate', currentMarkdown)
    revision.candidateMarkdown = markdown
    await saveRevision(config, revision)
    return { markdown: currentMarkdown, protected: true, revision }
  }
  const revision = nextRevision(date, previous, markdown, 'pending', 'generated', currentMarkdown)
  revision.generatedMarkdown = markdown
  revision.candidateMarkdown = undefined
  await writeAtomic(path, markdown)
  await saveRevision(config, revision)
  return { markdown, protected: false, revision }
}

export async function saveDailyRunEvidence(
  config: AgentConfig,
  date: string,
  generated: { protected: boolean; revision: ReportRevisionState },
  run: ReportRunMetadata,
): Promise<void> {
  assertDate(date)
  const content = JSON.stringify(run, null, 2)
  const runDir = join(config.dataDir, 'runs')
  await mkdir(runDir, { recursive: true })
  await writeAtomic(join(runDir, `${date}${generated.protected ? '.candidate' : ''}.json`), content)
  if (!generated.protected) {
    await writeAtomic(join(config.dataDir, 'report-revisions', `${date}.v${generated.revision.version}.run.json`), content)
  }
}

export async function applyGeneratedCandidate(
  config: AgentConfig,
  date: string,
  expectedVersion?: number,
): Promise<DailyReportRecord> {
  assertDate(date)
  const previous = await getReportRevision(config, date)
  if (!previous?.candidateMarkdown) throw new Error('没有待审的生成版本')
  const path = join(config.reportDir, `${date}.md`)
  const markdown = await readOptional(path)
  assertCurrent(markdown, previous, markdown, expectedVersion)
  const candidateRun = await readOptional(join(config.dataDir, 'runs', `${date}.candidate.json`))
  const existingRun = await readOptional(join(config.dataDir, 'runs', `${date}.json`))
  if (existingRun !== undefined && candidateRun === undefined) throw new Error('候选版本的来源记录缺失，请重新生成后再采用')
  if (candidateRun !== undefined) {
    const run = JSON.parse(candidateRun) as { reportMarkdownSha256?: string }
    const expectedHash = createHash('sha256').update(previous.candidateMarkdown).digest('hex')
    if (run.reportMarkdownSha256 !== expectedHash) throw new Error('候选版本与来源记录不匹配，请重新生成后再采用')
  }
  await captureReportBackup(config, 'daily', date)
  const candidate = previous.candidateMarkdown
  const revision = nextRevision(date, previous, candidate, 'pending', 'generated', markdown)
  revision.generatedMarkdown = candidate
  revision.candidateMarkdown = undefined
  await writeAtomic(path, candidate)
  await saveRevision(config, revision)
  if (candidateRun !== undefined) {
    const runPath = join(config.dataDir, 'runs', `${date}.json`)
    const previousRun = existingRun
    if (previousRun !== undefined) {
      await writeAtomic(join(config.dataDir, 'report-revisions', `${date}.v${previous.version}.run.json`), previousRun)
    }
    await writeAtomic(runPath, candidateRun)
    await writeAtomic(join(config.dataDir, 'report-revisions', `${date}.v${revision.version}.run.json`), candidateRun)
  }
  await refreshStatsAfterRunChange(config, date)
  const reports = await listDailyReports(config)
  return reports.find((report) => report.date === date)!
}

export async function restoreDailyReportRevision(
  config: AgentConfig,
  date: string,
  restoreVersion: number,
  expectedVersion?: number,
): Promise<DailyReportRecord> {
  assertDate(date)
  const previous = await getReportRevision(config, date)
  const historical = previous?.history.find((entry) => entry.version === restoreVersion)
  if (!previous || !historical) throw new Error('指定的历史版本不存在')
  const path = join(config.reportDir, `${date}.md`)
  const markdown = await readOptional(path)
  assertCurrent(markdown, previous, markdown, expectedVersion)
  const oldRun = await readOptional(join(config.dataDir, 'report-revisions', `${date}.v${restoreVersion}.run.json`))
  const runPath = join(config.dataDir, 'runs', `${date}.json`)
  const currentRun = await readOptional(runPath)
  await captureReportBackup(config, 'daily', date)
  const revision = nextRevision(date, previous, historical.markdown, 'pending', 'manual', markdown)
  revision.candidateMarkdown = undefined
  await writeAtomic(path, historical.markdown)
  await saveRevision(config, revision, false)
  if (currentRun !== undefined) {
    await writeAtomic(join(config.dataDir, 'report-revisions', `${date}.v${previous.version}.run.json`), currentRun)
  }
  if (oldRun !== undefined) {
    await writeAtomic(runPath, oldRun)
    await writeAtomic(join(config.dataDir, 'report-revisions', `${date}.v${revision.version}.run.json`), oldRun)
  } else await rm(runPath, { force: true })
  await refreshStatsAfterRunChange(config, date)
  const reports = await listDailyReports(config)
  return reports.find((report) => report.date === date)!
}

export async function getReportRevision(config: AgentConfig, date: string): Promise<ReportRevisionState | undefined> {
  assertDate(date)
  try {
    return JSON.parse(await readFile(join(config.dataDir, 'report-revisions', `${date}.json`), 'utf8')) as ReportRevisionState
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function nextRevision(
  date: string,
  previous: ReportRevisionState | undefined,
  markdown: string,
  status: ReportStatus,
  source: 'generated' | 'manual' | 'status' | 'candidate',
  previousMarkdown?: string,
): ReportRevisionState {
  const history = previous?.history ? [...previous.history] : []
  if (!previous && previousMarkdown !== undefined) {
    history.push({ version: 0, markdown: previousMarkdown, status: 'pending', source: 'imported', updatedAt: new Date().toISOString() })
  }
  const version = (previous?.version ?? 0) + 1
  history.push({ version, markdown, status, source, updatedAt: new Date().toISOString() })
  return { date, version, status, generatedMarkdown: previous?.generatedMarkdown, candidateMarkdown: previous?.candidateMarkdown, history }
}

function assertCurrent(markdown: string | undefined, revision: ReportRevisionState | undefined, expectedMarkdown?: string, expectedVersion?: number): void {
  if (expectedMarkdown !== undefined && expectedMarkdown !== markdown) throw new ReportConflictError('日报已在其他位置更新，请刷新后再保存')
  if (expectedVersion !== undefined && expectedVersion !== (revision?.version ?? 0)) throw new ReportConflictError('日报版本已更新，请刷新后再保存')
}

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日报日期不合法')
}

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, content, 'utf8')
  await rename(tempPath, path)
}

async function saveRevision(config: AgentConfig, revision: ReportRevisionState, snapshotCurrentRun = true): Promise<void> {
  const dir = join(config.dataDir, 'report-revisions')
  await mkdir(dir, { recursive: true })
  await writeAtomic(join(dir, `${revision.date}.json`), JSON.stringify(revision, null, 2))
  const snapshotPath = join(dir, `${revision.date}.v${revision.version}.run.json`)
  if (!snapshotCurrentRun) {
    await rm(snapshotPath, { force: true })
    return
  }
  const run = await readOptional(join(config.dataDir, 'runs', `${revision.date}.json`))
  if (run !== undefined) await writeAtomic(snapshotPath, run)
  else await rm(snapshotPath, { force: true })
}

async function refreshStatsAfterRunChange(config: AgentConfig, date: string): Promise<void> {
  try {
    await refreshMonthlyProjectStats(config, date)
  } catch (error) {
    console.warn('[daily-code-agent] refreshMonthlyProjectStats failed:', error instanceof Error ? error.message : error)
  }
}

export async function getDailyRunMetadata(config: AgentConfig, date: string): Promise<ReportRunMetadata> {
  try {
    return JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')) as ReportRunMetadata
  } catch {
    return {}
  }
}

async function readRunMetadata(
  config: AgentConfig,
  date: string,
): Promise<{
  reportTags: ReportTag[]
  tokenUsage?: DailyTokenUsage
  summaryTokenUsage?: TokenUsage
  projectTokenUsage?: ProjectTokenUsage
  projectCategories?: Record<string, 'work' | 'personal'>
}> {
  try {
    const run = JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')) as ReportRunMetadata
    const projectTokenUsage = run.projectTokenUsage ?? (await readLegacyProjectTokenUsage(config, date, run))
    return {
      reportTags: run.reportTags ?? [],
      tokenUsage: run.tokenUsage,
      summaryTokenUsage: run.summaryTokenUsage,
      ...(Object.keys(projectTokenUsage).length ? { projectTokenUsage } : {}),
      projectCategories: run.projectCategories,
    }
  } catch {
    return { reportTags: [] }
  }
}
