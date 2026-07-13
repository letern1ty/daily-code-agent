import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { format, subDays } from 'date-fns'
import type { AgentConfig } from './config'
import { collectCodingToolTokenUsage, getTodayInTimezone } from './codingTokenUsage'
import { discoverProjects } from './discoverProjects'
import { collectGitWork } from './gitCollect'
import { createProjectProfiles } from './profiles'
import { refreshMonthlyProjectStats } from './projectStats'
import { getQaRecords, pruneQaRecords, refreshQaRecords } from './qaRecords'
import { listDailyReports } from './reportHistory'
import { renderDailyMarkdown } from './renderMarkdown'
import { collectSnapshotWork } from './snapshotCollect'
import { isWeekend } from './schedule'
import { summarizeWorkItems } from './summarize'
import type { DailyTokenUsage, ProjectCategory, ProjectInfo, ReportTag, TokenUsage, WorkItem, XlsxCategoryTag } from './types'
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

  // allProjects 是未过滤全集：excludedProjects 只是不采集它们的 git 改动，
  // QA 归属与公司/个人分类仍需要认识它们（否则 daily-code-agent 会丢「（个人）」标记）。
  const allProjects = await discoverProjects(config.scanRoot)
  const projects = allProjects.filter((project) => !config.excludedProjects.includes(project.name))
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
  const scanRoots = config.scanRoot
    .split(',')
    .map((root) => root.trim())
    .filter(Boolean)
  const qaRecords = await refreshQaRecords(config, date)
  const qaItems = qaRecords.records
    .filter((record) => record.includedInReport)
    .flatMap((record) => {
      const item = toQaWorkItem(record, allProjects, scanRoots)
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

  // 分类映射基于未过滤全集 + 知识库虚拟项目，被排除采集的项目（daily-code-agent）也能正确标「（个人）」。
  const projectCategories: Record<string, ProjectCategory> = {
    ...Object.fromEntries(allProjects.map((project) => [project.name, project.category])),
    [KB_PROJECT_NAME]: 'personal',
  }
  // 降级保护：本次是规则兜底、而磁盘上已有一份非降级的同日报告时，保留旧报告不覆盖
  // （典型场景：夜间网络故障导致 LLM 全部超时，不能拿占位标题盖掉白天生成的好数据）
  if (shouldPreserveExisting(existingMarkdown, degraded)) {
    console.warn('[daily-code-agent] 本次汇总降级，保留已有非降级日报不覆盖:', reportPath)
    await writeFile(
      join(config.dataDir, 'runs', `${date}.json`),
      JSON.stringify(
        { date, projects: profiledProjects, projectCategories, tags, reportTags, tokenUsage, summaryTokenUsage, rawItems, items, degradedSkipped: true },
        null,
        2,
      ),
      'utf8',
    )
    return { date, projects: profiledProjects, tags, reportTags, tokenUsage, summaryTokenUsage, items, markdown: existingMarkdown, reportPath }
  }

  const markdown = renderDailyMarkdown({ date, tags: reportTags, items, degraded, degradedReason, projectCategories })
  await writeFile(reportPath, markdown, 'utf8')
  await writeFile(
    join(config.dataDir, 'runs', `${date}.json`),
    JSON.stringify(
      { date, projects: profiledProjects, projectCategories, tags, reportTags, tokenUsage, summaryTokenUsage, rawItems, items },
      null,
      2,
    ),
    'utf8',
  )
  // 日报落盘后顺带刷新当月项目投入统计，统计失败不影响日报本身。
  try {
    await refreshMonthlyProjectStats(config, date)
  } catch (error) {
    console.warn('[daily-code-agent] refreshMonthlyProjectStats failed:', error instanceof Error ? error.message : error)
  }
  // 日报成功后清理超过保留期的 qa-records 缓存，清理失败同样不影响日报本身。
  try {
    await pruneQaRecords(config, date)
  } catch (error) {
    console.warn('[daily-code-agent] pruneQaRecords failed:', error instanceof Error ? error.message : error)
  }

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

/** 本次降级且已有非降级、非空的同日报告 → 保留旧报告。 */
export function shouldPreserveExisting(existingMarkdown: string, degraded: boolean | undefined): boolean {
  return Boolean(degraded) && hasReportItems(existingMarkdown) && !existingMarkdown.includes('规则兜底')
}

/** 重生成最近 N 天里被规则兜底的日报（夜间网络/限流故障后的自愈入口，每日定时任务先跑）。 */
export async function healDegradedReports(
  config: AgentConfig,
  days = 7,
): Promise<Array<{ date: string; healed: boolean }>> {
  const today = getTodayInTimezone(config.timezone)
  const results: Array<{ date: string; healed: boolean }> = []
  for (let offset = 1; offset <= days; offset += 1) {
    const date = format(subDays(new Date(`${today}T12:00:00`), offset), 'yyyy-MM-dd')
    let markdown: string
    try {
      markdown = await readFile(join(config.reportDir, `${date}.md`), 'utf8')
    } catch {
      continue
    }
    if (!markdown.includes('规则兜底')) {
      continue
    }
    const result = await runDailyReport(config, date)
    results.push({ date, healed: !result.markdown.includes('规则兜底') })
  }
  return results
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

function toQaWorkItem(
  record: Awaited<ReturnType<typeof getQaRecords>>['records'][number],
  projects: ProjectInfo[],
  scanRoots: string[],
): WorkItem | null {
  const progress = sanitizeQaProgress(record.assistantSummary)
  if (!progress) {
    return null
  }
  return {
    project: resolveQaProject(record, projects, scanRoots) ?? record.tool,
    text: progress,
    source: 'qa',
    confidence: record.usefulness === 'useful' ? 'medium' : 'low',
    module: '问答记录',
    requirement: inferQaRequirement(progress),
    progress,
    evidence: record.evidence,
  }
}

// 会话可能开在扫描根目录本身（~/code）或项目无关目录（~ / ~/.claude 等），这类 cwd 不能当项目名。
const QA_PROJECT_BASENAME_BLOCKLIST = new Set(['code', 'personal', 'litianyu', 'documents', 'desktop', 'downloads'])

/**
 * 问答条目的项目归属，按证据强度取信：
 * 1. 会话实际修改过的文件路径 → 按项目多数投票（改了哪个项目的代码就算哪个项目的工作）；
 * 2. 改了文件但没有一个落在已知项目里（如知识库、Obsidian）→ 不能赖给 cwd 所在项目，返回 undefined 由调用方兜底工具名；
 * 3. 完全没改文件的纯讨论会话 → 用 cwd 归属兜底。
 */
export function resolveQaProject(
  record: { cwd?: string; modifiedPaths?: string[] },
  projects: ProjectInfo[],
  scanRoots: string[] = [],
): string | undefined {
  const modifiedPaths = record.modifiedPaths ?? []
  if (modifiedPaths.length) {
    return dominantProjectFromPaths(modifiedPaths, projects, scanRoots, record.cwd)
  }
  return resolveProjectFromCwd(record.cwd, projects)
}

function dominantProjectFromPaths(
  paths: string[],
  projects: ProjectInfo[],
  scanRoots: string[],
  cwd: string | undefined,
): string | undefined {
  const votes = new Map<string, number>()
  for (const rawPath of paths) {
    const path = rawPath.startsWith('/') ? rawPath : cwd ? join(cwd, rawPath) : undefined
    if (!path) {
      continue
    }
    const project = projectFromPath(path, projects, scanRoots)
    if (project) {
      votes.set(project, (votes.get(project) ?? 0) + 1)
    }
  }
  let winner: string | undefined
  let best = 0
  for (const [project, count] of votes) {
    if (count > best) {
      winner = project
      best = count
    }
  }
  return winner
}

/** 个人知识库虚拟项目：~/.hupu-kb 与 Obsidian vault 的改动不属于代码项目，统一归到这个名字（个人）。 */
export const KB_PROJECT_NAME = 'hupu-kb'
const KB_ROOT = join(homedir(), '.hupu-kb')
const OBSIDIAN_ROOT = join(homedir(), 'Documents/Obsidian Vault')
/** Codex Desktop 的临时会话工作区根目录，其子目录名（如 zhe-g/new-chat）不是项目。 */
const CODEX_WORKSPACE_ROOT = join(homedir(), 'Documents/Codex')

/** 项目归属优先级：已发现项目路径前缀 → 扫描根一级子目录名 → ~/.hupu-kb 归 hupu-kb → Obsidian 文件按「项目名-」前缀归属（vault 命名约定），匹配不上算知识库维护。 */
function projectFromPath(path: string, projects: ProjectInfo[], scanRoots: string[]): string | undefined {
  const matched = projects.find((project) => path === project.path || path.startsWith(`${project.path}/`))
  if (matched) {
    return matched.name
  }
  for (const root of scanRoots) {
    const normalizedRoot = root.replace(/\/+$/, '')
    if (path.startsWith(`${normalizedRoot}/`)) {
      const name = path.slice(normalizedRoot.length + 1).split('/')[0]
      // 带点的段大概率是扫描根下的散落文件（如 project-directory.md），不是项目目录；
      // 真项目目录即使带点（go-stock.gitee）也已被 discoverProjects 收录、走上面的前缀匹配。
      if (name && !name.includes('.')) {
        return name
      }
    }
  }
  if (path === KB_ROOT || path.startsWith(`${KB_ROOT}/`)) {
    return KB_PROJECT_NAME
  }
  if (path.startsWith(`${OBSIDIAN_ROOT}/`)) {
    return obsidianProjectFromFilename(path, projects) ?? KB_PROJECT_NAME
  }
  return undefined
}

/** vault 约定：跨项目文档以「项目名-」开头（如 colorbox-ai-hub-写码Agent方案.md）；按已知项目名最长优先匹配。 */
function obsidianProjectFromFilename(path: string, projects: ProjectInfo[]): string | undefined {
  const filename = path.split('/').pop() ?? ''
  const candidates = projects
    .filter((project) => filename.startsWith(`${project.name}-`))
    .sort((a, b) => b.name.length - a.name.length)
  return candidates[0]?.name
}

function resolveProjectFromCwd(cwd: string | undefined, projects: ProjectInfo[]): string | undefined {
  if (!cwd) {
    return undefined
  }
  const normalized = cwd.replace(/\/+$/, '')
  const matched = projects.find((project) => normalized === project.path || normalized.startsWith(`${project.path}/`))
  if (matched) {
    return matched.name
  }
  // 会话直接开在知识库目录里（~/.hupu-kb / Obsidian vault）也算知识库工作
  if (normalized === KB_ROOT || normalized.startsWith(`${KB_ROOT}/`) || normalized === OBSIDIAN_ROOT || normalized.startsWith(`${OBSIDIAN_ROOT}/`)) {
    return KB_PROJECT_NAME
  }
  // 隐藏目录内部的会话（如 ~/.claude/skills）不是项目工作区，basename 不可信
  if (normalized.includes('/.')) {
    return undefined
  }
  // Codex Desktop 临时工作区（~/Documents/Codex/<日期>/<会话名>）不是项目
  if (normalized === CODEX_WORKSPACE_ROOT || normalized.startsWith(`${CODEX_WORKSPACE_ROOT}/`)) {
    return undefined
  }
  const base = normalized.split('/').filter(Boolean).pop()
  if (!base || QA_PROJECT_BASENAME_BLOCKLIST.has(base.toLowerCase())) {
    return undefined
  }
  return base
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
