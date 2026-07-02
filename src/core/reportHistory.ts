import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import type { DailyReportRecord, DailyTokenUsage, ReportRunMetadata, ReportTag, TokenUsage } from './types'

export type { DailyReportRecord, ReportRunMetadata } from './types'

export async function listDailyReports(config: AgentConfig): Promise<DailyReportRecord[]> {
  await mkdir(config.reportDir, { recursive: true })
  const files = await readdir(config.reportDir)
  const markdownFiles = files.filter((file) => /^\d{4}-\d{2}-\d{2}\.md$/.test(file)).sort().reverse()

  return Promise.all(
    markdownFiles.map(async (file) => {
      const date = file.replace(/\.md$/, '')
      const runMetadata = await readRunMetadata(config, date)
      return {
        date,
        markdown: await readFile(join(config.reportDir, file), 'utf8'),
        reportTags: runMetadata.reportTags,
        ...(runMetadata.tokenUsage ? { tokenUsage: runMetadata.tokenUsage } : {}),
        ...(runMetadata.summaryTokenUsage ? { summaryTokenUsage: runMetadata.summaryTokenUsage } : {}),
      }
    }),
  )
}

export async function saveDailyReport(config: AgentConfig, date: string, markdown: string): Promise<DailyReportRecord> {
  await mkdir(config.reportDir, { recursive: true })
  await writeFile(join(config.reportDir, `${date}.md`), markdown, 'utf8')
  const runMetadata = await readRunMetadata(config, date)
  return {
    date,
    markdown,
    reportTags: runMetadata.reportTags,
    ...(runMetadata.tokenUsage ? { tokenUsage: runMetadata.tokenUsage } : {}),
    ...(runMetadata.summaryTokenUsage ? { summaryTokenUsage: runMetadata.summaryTokenUsage } : {}),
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
): Promise<{ reportTags: ReportTag[]; tokenUsage?: DailyTokenUsage; summaryTokenUsage?: TokenUsage }> {
  try {
    const run = JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')) as {
      reportTags?: ReportTag[]
      tokenUsage?: DailyTokenUsage
      summaryTokenUsage?: TokenUsage
    }
    return {
      reportTags: run.reportTags ?? [],
      tokenUsage: run.tokenUsage,
      summaryTokenUsage: run.summaryTokenUsage,
    }
  } catch {
    return { reportTags: [] }
  }
}
