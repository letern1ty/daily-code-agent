import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { differenceInCalendarDays, format, isValid, parseISO } from 'date-fns'
import type { AgentConfig } from './config'
import { getTodayInTimezone } from './codingTokenUsage'
import { getDailyRunMetadata, listDailyReports, saveDailyRunEvidence, saveGeneratedDailyReport } from './reportHistory'
import { refreshMonthlyProjectStats } from './projectStats'
import { hasDegradedBanner, renderDailyMarkdown } from './renderMarkdown'
import { summarizeWorkItems } from './summarize'
import type { ReportRunMetadata, WorkItem } from './types'

export interface RecoveryPreview {
  from: string
  to: string
  modelEnabled: boolean
  recoverable: string[]
  unavailable: string[]
}

export type RecoveryResult = { date: string; status: 'recovered' | 'candidate' | 'failed' | 'skipped'; reason?: string }

function validateRange(config: AgentConfig, from: string, to: string): void {
  const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && isValid(parseISO(value)) && format(parseISO(value), 'yyyy-MM-dd') === value
  if (!validDate(from) || !validDate(to) || from > to || to > getTodayInTimezone(config.timezone) ||
      differenceInCalendarDays(parseISO(to), parseISO(from)) > 30) {
    throw new Error('日期范围不合法：请选择截至今天、最长 31 天的时间段')
  }
}

export async function previewFallbackRecovery(config: AgentConfig, from: string, to: string): Promise<RecoveryPreview> {
  validateRange(config, from, to)
  const reports = (await listDailyReports(config)).filter((report) => report.date >= from && report.date <= to && hasDegradedBanner(report.markdown))
  const classified = await Promise.all(reports.map(async (report) => {
    const run = await getDailyRunMetadata(config, report.date)
    return { date: report.date, recoverable: Array.isArray(run.rawItems) && run.rawItems.length > 0 && Array.isArray(run.projects) && Array.isArray(run.tags) }
  }))
  return {
    from, to, modelEnabled: Boolean(config.llmApiKey),
    recoverable: classified.filter((item) => item.recoverable).map((item) => item.date),
    unavailable: classified.filter((item) => !item.recoverable).map((item) => item.date),
  }
}

function withIds(date: string, items: WorkItem[]): WorkItem[] {
  return items.map((item) => ({
    ...item,
    id: createHash('sha256').update(JSON.stringify({ date, project: item.project, requirement: item.requirement, sourceIds: [...(item.sourceIds ?? [])].sort() })).digest('hex').slice(0, 20),
  }))
}

async function recoverOne(config: AgentConfig, date: string): Promise<RecoveryResult> {
  const markdown = await readFile(join(config.reportDir, `${date}.md`), 'utf8')
  if (!hasDegradedBanner(markdown)) return { date, status: 'skipped', reason: '日报已不再是规则兜底' }
  const previous = await getDailyRunMetadata(config, date)
  if (!Array.isArray(previous.rawItems) || !previous.rawItems.length || !Array.isArray(previous.projects) || !Array.isArray(previous.tags)) {
    return { date, status: 'skipped', reason: '缺少可重放的原始记录' }
  }
  const codeItems = previous.rawItems.filter((item) => item.source !== 'manual')
  const manualItems = previous.rawItems.filter((item) => item.source === 'manual')
  // 直接调用模型汇总：失败时保留原兜底报告，不再写入一次规则兜底。
  const summary = await summarizeWorkItems(codeItems, previous.tags, config, previous.projects)
  if (codeItems.length && !summary.items.length) throw new Error('模型未返回可用的代码工作摘要，原兜底日报已保留')
  const items = withIds(date, [...summary.items, ...manualItems])
  const projectCategories = previous.projectCategories ?? Object.fromEntries(previous.projects.map((project) => [project.name, project.category]))
  const generatedMarkdown = renderDailyMarkdown({ date, tags: summary.reportTags, items, projectCategories })
  const saved = await saveGeneratedDailyReport(config, date, generatedMarkdown)
  const run: ReportRunMetadata = {
    ...previous,
    date,
    reportMarkdownSha256: createHash('sha256').update(generatedMarkdown).digest('hex'),
    projectCategories,
    reportTags: summary.reportTags,
    summaryTokenUsage: summary.tokenUsage,
    rawItems: previous.rawItems,
    items,
  }
  await saveDailyRunEvidence(config, date, saved, run)
  if (!saved.protected) {
    try {
      await refreshMonthlyProjectStats(config, date)
    } catch (error) {
      console.warn(`[daily-code-agent] refresh stats after recovery ${date} failed:`, error)
    }
  }
  return { date, status: saved.protected ? 'candidate' : 'recovered' }
}

export async function recoverFallbackReports(config: AgentConfig, from: string, to: string, onResult?: (result: RecoveryResult) => void): Promise<{ preview: RecoveryPreview; results: RecoveryResult[] }> {
  const preview = await previewFallbackRecovery(config, from, to)
  if (!preview.modelEnabled) throw new Error('未配置汇总模型，无法恢复规则兜底日报')
  const results: RecoveryResult[] = []
  for (const date of preview.recoverable) {
    try {
      const result = await recoverOne(config, date)
      results.push(result)
      onResult?.(result)
    } catch (error) {
      const result: RecoveryResult = { date, status: 'failed', reason: error instanceof Error ? error.message : '恢复失败' }
      results.push(result)
      onResult?.(result)
    }
  }
  return { preview, results }
}
