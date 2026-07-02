import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { format } from 'date-fns'
import type { AgentConfig } from './config'
import { collectCodingToolTokenUsage, getTodayInTimezone } from './codingTokenUsage'
import { discoverProjects } from './discoverProjects'
import { collectGitWork } from './gitCollect'
import { createProjectProfiles } from './profiles'
import { getQaRecords, refreshQaRecords } from './qaRecords'
import { listDailyReports } from './reportHistory'
import { renderDailyMarkdown } from './renderMarkdown'
import { collectSnapshotWork } from './snapshotCollect'
import { isWeekend } from './schedule'
import { summarizeWorkItems } from './summarize'
import type { DailyTokenUsage, ProjectInfo, ReportTag, TokenUsage, WorkItem, XlsxCategoryTag } from './types'
import { extractXlsxTags } from './xlsxTags'

export interface AgentRunResult {
  date: string
  projects: ProjectInfo[]
  tags: XlsxCategoryTag[]
  reportTags: ReportTag[]
  tokenUsage: DailyTokenUsage
  summaryTokenUsage: TokenUsage
  items: WorkItem[]
  markdown: string
  reportPath: string
  skipped?: { reason: string }
}

export async function runDailyReport(config: AgentConfig, date = format(new Date(), 'yyyy-MM-dd')): Promise<AgentRunResult> {
  const today = getTodayInTimezone(config.timezone)
  if (date === today && isWeekend(date, config.timezone)) {
    const reportPath = join(config.reportDir, `${date}.md`)
    return {
      date,
      projects: [],
      tags: [],
      reportTags: [],
      tokenUsage: { source: 'estimated', promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      summaryTokenUsage: { source: 'estimated', promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      items: [],
      markdown: '',
      reportPath,
      skipped: { reason: '周末跳过日报生成' },
    }
  }

  const projects = (await discoverProjects(config.scanRoot)).filter(
    (project) => !config.excludedProjects.includes(project.name),
  )
  const tags = await loadOrExtractTags(config)
  const profiledProjects = await createProjectProfiles(projects, config.profileDir, tags)
  const rawItems = (
    await Promise.all(
      profiledProjects.map(async (project) => [
        ...(await collectGitWork(project, date, config)),
        ...(await collectSnapshotWork(project, config.dataDir, date)),
      ]),
    )
  ).flat()
  const qaRecords = await refreshQaRecords(config, date)
  const qaItems = qaRecords.records
    .filter((record) => record.includedInReport)
    .flatMap((record) => {
      const item = toQaWorkItem(record)
      return item ? [item] : []
    })
  const { items, reportTags, tokenUsage: summaryTokenUsage, degraded, degradedReason } = await summarizeWorkItems(
    [...rawItems, ...qaItems],
    tags,
    config,
    profiledProjects,
  )
  const tokenUsage = await collectCodingToolTokenUsage(date, {
    timezone: config.timezone,
    summaryTokenUsage,
  })
  await mkdir(config.reportDir, { recursive: true })
  await mkdir(join(config.dataDir, 'runs'), { recursive: true })
  const reportPath = join(config.reportDir, `${date}.md`)
  const existingMarkdown = await readExistingReport(reportPath)
  if (date !== format(new Date(), 'yyyy-MM-dd') && !items.length && hasReportItems(existingMarkdown)) {
    const existingRun = await readRunMetadata(config, date)
    return {
      date,
      projects: profiledProjects,
      tags,
      reportTags: existingRun.reportTags,
      tokenUsage: existingRun.tokenUsage ?? tokenUsage,
      summaryTokenUsage: existingRun.summaryTokenUsage ?? summaryTokenUsage,
      items,
      markdown: existingMarkdown,
      reportPath,
    }
  }

  const markdown = renderDailyMarkdown({ date, tags: reportTags, items, degraded, degradedReason })
  await writeFile(reportPath, markdown, 'utf8')
  await writeFile(
    join(config.dataDir, 'runs', `${date}.json`),
    JSON.stringify({ date, projects: profiledProjects, tags, reportTags, tokenUsage, summaryTokenUsage, rawItems, items }, null, 2),
    'utf8',
  )

  return { date, projects: profiledProjects, tags, reportTags, tokenUsage, summaryTokenUsage, items, markdown, reportPath }
}

async function readExistingReport(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

function hasReportItems(markdown: string): boolean {
  return /^[-*]\s+\S+/m.test(markdown)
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

export async function updateDailyCodingTokenUsage(
  config: AgentConfig,
  date = getTodayInTimezone(config.timezone),
): Promise<{ date: string; tokenUsage: DailyTokenUsage }> {
  await mkdir(join(config.dataDir, 'runs'), { recursive: true })
  const runPath = join(config.dataDir, 'runs', `${date}.json`)
  const existing = await readRunJson(runPath)
  const tokenUsage = await collectCodingToolTokenUsage(date, {
    timezone: config.timezone,
    summaryTokenUsage: existing.summaryTokenUsage,
  })
  await writeFile(runPath, JSON.stringify({ ...existing, date, tokenUsage }, null, 2), 'utf8')
  return { date, tokenUsage }
}

async function readRunJson(path: string): Promise<Record<string, unknown> & { summaryTokenUsage?: TokenUsage }> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> & { summaryTokenUsage?: TokenUsage }
  } catch {
    return {}
  }
}

export async function loadOrExtractTags(config: AgentConfig): Promise<XlsxCategoryTag[]> {
  const tagPath = join(config.tagDir, 'xlsx-categories.json')
  try {
    return JSON.parse(await readFile(tagPath, 'utf8')) as XlsxCategoryTag[]
  } catch {
    if (!config.xlsxTagSource) {
      return []
    }
    return extractAndSaveTags(config)
  }
}

export async function extractAndSaveTags(config: AgentConfig): Promise<XlsxCategoryTag[]> {
  if (!config.xlsxTagSource) {
    return []
  }
  const tags = await extractXlsxTags(config.xlsxTagSource)
  await mkdir(config.tagDir, { recursive: true })
  await writeFile(join(config.tagDir, 'xlsx-categories.json'), JSON.stringify(tags, null, 2), 'utf8')
  return tags
}

export async function readLatestReport(config: AgentConfig): Promise<string> {
  const date = format(new Date(), 'yyyy-MM-dd')
  try {
    return await readFile(join(config.reportDir, `${date}.md`), 'utf8')
  } catch {
    return ''
  }
}

export async function readLatestReportTags(config: AgentConfig): Promise<ReportTag[]> {
  const date = format(new Date(), 'yyyy-MM-dd')
  try {
    const run = JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')) as {
      reportTags?: ReportTag[]
    }
    return run.reportTags ?? []
  } catch {
    return []
  }
}

export { listDailyReports }

function toQaWorkItem(record: Awaited<ReturnType<typeof getQaRecords>>['records'][number]): WorkItem | null {
  const progress = sanitizeQaProgress(record.assistantSummary)
  if (!progress) {
    return null
  }
  return {
    project: record.tool,
    text: progress,
    source: 'qa',
    confidence: record.usefulness === 'useful' ? 'medium' : 'low',
    module: '问答记录',
    requirement: inferQaRequirement(progress),
    progress,
    evidence: record.evidence,
  }
}

const QA_CONVERSATIONAL_PREFIX =
  /^(我|你|咱|这|那|刚才|之前|现在|今天|收到|好的|嗯|是的|对[，,。]|谢谢|ok|行$|可以|请|帮|能不能|要不要|是不是|已按你的要求|我认真|我觉得|我认为|我看了|我看下|我这边|我刚才|你回的|你说的|你提的|你给的|也就是说|先跑)/

const QA_CONCLUSION_PATTERN =
  /(完成|修复|确定|决定|接入|优化|新增|改为|调整|验证|定位|补充|更新|抽取|合并|回退|实现|支持|限制|配置|声明|匹配|导入|落地|推进|补齐|提升|完善|去掉|移除|修正|对齐|拆分|清理)/

function sanitizeQaProgress(summary: string): string {
  const cleaned = summary
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\|[-\s|]+\|/g, ' ')
    .replace(/\|/g, ' ')
    .replace(/^[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  const sentences = cleaned
    .split(/[。；;！？!?\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
  const conclusions = sentences.filter(
    (sentence) => !QA_CONVERSATIONAL_PREFIX.test(sentence) && QA_CONCLUSION_PATTERN.test(sentence),
  )
  const picked = conclusions.length ? conclusions : sentences.filter((sentence) => !QA_CONVERSATIONAL_PREFIX.test(sentence))
  if (!picked.length) {
    return ''
  }
  return picked.join('，')
}

function inferQaRequirement(summary: string): string {
  if (/token|问答|记录|日报/.test(summary)) {
    return '问答记录补全'
  }
  if (/知识库|Chroma|记忆/.test(summary)) {
    return '知识库维护'
  }
  if (/接口|API|GET|POST/.test(summary)) {
    return '接口信息补充'
  }
  if (/测试|构建|lint|build/.test(summary)) {
    return '工程验证补充'
  }
  return '研发问答结论'
}
