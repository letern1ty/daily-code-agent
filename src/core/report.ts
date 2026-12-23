import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { format, subDays } from 'date-fns'
import type { AgentConfig } from './config'
import { collectCodingToolTokenUsage, getTodayInTimezone } from './codingTokenUsage'
import { discoverProjects } from './discoverProjects'
import { collectGitWork } from './gitCollect'
import { createProjectProfiles } from './profiles'
import { refreshMonthlyProjectStats } from './projectStats'
import { pruneQaRecords, refreshQaRecords } from './qaRecords'
import { getDailyRunMetadata, listDailyReports, saveDailyRunEvidence, saveGeneratedDailyReport } from './reportHistory'
import { hasDegradedBanner, renderDailyMarkdown } from './renderMarkdown'
import { listManualWork, manualWorkItems } from './manualWork'
import { saveDailyRunHealth } from './runHealth'
import { readEffectiveOverrides } from './projectAttribution'
import { loadItemStages } from './itemStages'
import { collectSnapshotWork } from './snapshotCollect'
import { isWeekend } from './schedule'
import { summarizeWorkItems } from './summarize'
import type {
  DailyTokenUsage,
  ProjectCategory,
  ProjectInfo,
  ProjectTokenStat,
  ProjectTokenUsage,
  QaRecord,
  ReportTag,
  TokenUsage,
  WorkItem,
  XlsxCategoryTag,
} from './types'
import { extractXlsxTags } from './xlsxTags'

export interface AgentRunResult {
  date: string
  projects: ProjectInfo[]
  tags: XlsxCategoryTag[]
  reportTags: ReportTag[]
  tokenUsage: DailyTokenUsage
  summaryTokenUsage: TokenUsage
  projectTokenUsage: ProjectTokenUsage
  items: WorkItem[]
  markdown: string
  reportPath: string
  skipped?: { reason: string }
  protected?: boolean
  degraded?: boolean
  warnings?: string[]
}

export async function runDailyReport(config: AgentConfig, date = format(new Date(), 'yyyy-MM-dd')): Promise<AgentRunResult> {
  const startedAt = new Date().toISOString()
  try {
    const result = await executeDailyReport(config, date)
    const partialReasons = [
      ...(result.degraded ? ['模型汇总失败，已使用规则摘要'] : []),
      ...(result.warnings ?? []),
    ]
    try {
      await saveDailyRunHealth(config, {
        date, startedAt, finishedAt: new Date().toISOString(),
        status: result.skipped ? 'skipped' : partialReasons.length ? 'partial' : 'completed', itemCount: result.items.length,
        protected: result.protected, reason: result.skipped?.reason ?? (partialReasons.join('；') || undefined),
      })
    } catch (healthError) {
      console.warn('[daily-code-agent] saveDailyRunHealth failed:', healthError)
    }
    return result
  } catch (error) {
    try {
      await saveDailyRunHealth(config, {
        date, startedAt, finishedAt: new Date().toISOString(), status: 'failed', itemCount: 0,
        reason: error instanceof Error ? error.message : '未知错误',
      })
    } catch (healthError) {
      console.warn('[daily-code-agent] saveDailyRunHealth failed:', healthError)
    }
    throw error
  }
}

async function executeDailyReport(config: AgentConfig, date: string): Promise<AgentRunResult> {
  const today = getTodayInTimezone(config.timezone)
  const manualEntries = await listManualWork(config, date)
  const manualItems = manualWorkItems(manualEntries)
  const previousManualItems = date === today && isWeekend(date, config.timezone) && !manualItems.length
    ? (await getDailyRunMetadata(config, date)).rawItems?.some((item) => item.source === 'manual')
    : false
  if (date === today && isWeekend(date, config.timezone) && !manualItems.length && !previousManualItems) {
    const reportPath = join(config.reportDir, `${date}.md`)
    return {
      date,
      projects: [],
      tags: [],
      reportTags: [],
      tokenUsage: { source: 'estimated', promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      summaryTokenUsage: { source: 'estimated', promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      projectTokenUsage: {},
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
  ).flat().map((item) => ({
    ...item,
    sourceId: createHash('sha256').update(JSON.stringify({ date, project: item.project, source: item.source, text: item.text, files: item.files, evidence: item.evidence })).digest('hex').slice(0, 20),
  }))
  const scanRoots = config.scanRoot
    .split(',')
    .map((root) => root.trim())
    .filter(Boolean)
  // QA 记录不再作为日报事项来源；仅复用本地会话解析结果做项目 token 归属，避免把对话内容混进日报。
  const tokenRecords = await refreshQaRecords(config, date)
  const attributionOverrides = await readEffectiveOverrides(config, date, tokenRecords.records, new Set(allProjects.map((project) => project.name)))
  const allItems = rawItems
  const projectTokenUsage = collectProjectTokenUsage(tokenRecords.records, allProjects, scanRoots, attributionOverrides)
  const summaryResult = await summarizeDailyItems(config, allItems, tags, profiledProjects)
  const { items: summarizedItems, reportTags, tokenUsage: summaryTokenUsage, degraded } = summaryResult
  const itemStages = await loadItemStages(config, date)
  const items = [...summarizedItems, ...manualItems].map((item) => {
    const id = createHash('sha256').update(JSON.stringify({ date, project: item.project, requirement: item.requirement, sourceIds: [...(item.sourceIds ?? [])].sort() })).digest('hex').slice(0, 20)
    return { ...item, id, ...(itemStages[id] ? { deliveryStage: itemStages[id] } : {}) }
  })
  const tokenUsage = await collectCodingToolTokenUsage(date, {
    timezone: config.timezone,
    summaryTokenUsage,
  })
  await mkdir(config.reportDir, { recursive: true })
  await mkdir(join(config.dataDir, 'runs'), { recursive: true })
  const reportPath = join(config.reportDir, `${date}.md`)
  const existingMarkdown = await readExistingReport(reportPath)
  const previousRunItems = date !== format(new Date(), 'yyyy-MM-dd') && !items.length ? (await getDailyRunMetadata(config, date)).rawItems ?? [] : []
  if (date !== format(new Date(), 'yyyy-MM-dd') && !items.length && hasReportItems(existingMarkdown) && !previousRunItems.some((item) => item.source === 'manual')) {
    const existingRun = await readRunMetadata(config, date)
    return {
      date,
      projects: profiledProjects,
      tags,
      reportTags: existingRun.reportTags,
      tokenUsage: existingRun.tokenUsage ?? tokenUsage,
      summaryTokenUsage: existingRun.summaryTokenUsage ?? summaryTokenUsage,
      projectTokenUsage: existingRun.projectTokenUsage ?? projectTokenUsage,
      items,
      markdown: existingMarkdown,
      reportPath,
    }
  }

  // 分类映射基于未过滤全集 + 知识库虚拟项目，被排除采集的项目（daily-code-agent）也能正确标「（个人）」。
  const projectCategories: Record<string, ProjectCategory> = {
    ...Object.fromEntries(manualEntries.map((entry) => [entry.project, entry.category])),
    ...Object.fromEntries(allProjects.map((project) => [project.name, project.category])),
    [KB_PROJECT_NAME]: 'personal',
  }
  const markdown = renderDailyMarkdown({ date, tags: reportTags, items, projectCategories })
  const finalMarkdown = degraded ? `${buildDegradedBanner()}\n\n${markdown}` : markdown
  const saved = await saveGeneratedDailyReport(config, date, finalMarkdown)
  const warnings: string[] = []
  const runData = {
        date,
        reportMarkdownSha256: createHash('sha256').update(finalMarkdown).digest('hex'),
        projects: profiledProjects,
        projectCategories,
        tags,
        reportTags,
        tokenUsage,
        summaryTokenUsage,
        projectTokenUsage,
        rawItems: [...rawItems, ...manualItems],
        items,
      }
  await saveDailyRunEvidence(config, date, saved, runData)
  // 日报落盘后顺带刷新当月项目投入统计，统计失败不影响日报本身。
  try {
    await refreshMonthlyProjectStats(config, date)
  } catch (error) {
    console.warn('[daily-code-agent] refreshMonthlyProjectStats failed:', error instanceof Error ? error.message : error)
    warnings.push('月度项目统计刷新失败，可稍后重试统计刷新')
  }
  // QA 不再展示或写入日报，但其短期缓存仍用于项目 token 归属，按保留期清理。
  try {
    await pruneQaRecords(config, date)
  } catch (error) {
    console.warn('[daily-code-agent] pruneQaRecords failed:', error instanceof Error ? error.message : error)
  }
  return {
    date,
    projects: profiledProjects,
    tags,
    reportTags,
    tokenUsage,
    summaryTokenUsage,
    projectTokenUsage,
    items,
    markdown: saved.markdown,
    reportPath,
    protected: saved.protected,
    degraded,
    warnings,
  }
}

async function summarizeDailyItems(
  config: AgentConfig,
  items: WorkItem[],
  tags: XlsxCategoryTag[],
  projects: ProjectInfo[],
): Promise<{
  items: WorkItem[]
  reportTags: ReportTag[]
  tokenUsage: TokenUsage
  degraded: boolean
}> {
  try {
    const result = await summarizeWorkItems(items, tags, config, projects)
    return { ...result, degraded: false }
  } catch (error) {
    console.warn('[daily-code-agent] summarizeWorkItems failed, using fallback summary:', error instanceof Error ? error.message : error)
    const fallbackConfig: AgentConfig = { ...config, llmApiKey: undefined }
    const result = await summarizeWorkItems(items, tags, fallbackConfig, projects)
    return { ...result, degraded: true }
  }
}

function buildDegradedBanner(): string {
  return '> ⚠️ 本次为规则兜底（LLM 汇总未生效），进度可能为原始采集文本。'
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

/**
 * 自愈入口（午间/晚间定时任务先跑）：补生成最近 N 天里缺失的工作日日报（LLM 失败当天不写盘的产物），
 * 以及历史遗留的规则兜底报告。单日失败不阻塞其余日期。
 */
export async function healDegradedReports(
  config: AgentConfig,
  days = 7,
): Promise<Array<{ date: string; healed: boolean; reason: 'missing' | 'degraded' }>> {
  const today = getTodayInTimezone(config.timezone)
  const results: Array<{ date: string; healed: boolean; reason: 'missing' | 'degraded' }> = []
  for (let offset = 1; offset <= days; offset += 1) {
    const date = format(subDays(new Date(`${today}T12:00:00`), offset), 'yyyy-MM-dd')
    if (isWeekend(date, config.timezone)) {
      continue
    }
    let reason: 'missing' | 'degraded'
    try {
      const markdown = await readFile(join(config.reportDir, `${date}.md`), 'utf8')
      if (!hasDegradedBanner(markdown)) {
        continue
      }
      reason = 'degraded'
    } catch {
      reason = 'missing'
    }
    try {
      const result = await runDailyReport(config, date)
      results.push({ date, healed: !hasDegradedBanner(result.markdown), reason })
    } catch (error) {
      console.warn(`[daily-code-agent] heal ${date} failed:`, error instanceof Error ? error.message : error)
      results.push({ date, healed: false, reason })
    }
  }
  return results
}

async function readRunMetadata(
  config: AgentConfig,
  date: string,
): Promise<{
  reportTags: ReportTag[]
  tokenUsage?: DailyTokenUsage
  summaryTokenUsage?: TokenUsage
  projectTokenUsage?: ProjectTokenUsage
}> {
  try {
    const run = JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')) as {
      reportTags?: ReportTag[]
      tokenUsage?: DailyTokenUsage
      summaryTokenUsage?: TokenUsage
      projectTokenUsage?: ProjectTokenUsage
    }
    return {
      reportTags: run.reportTags ?? [],
      tokenUsage: run.tokenUsage,
      summaryTokenUsage: run.summaryTokenUsage,
      projectTokenUsage: run.projectTokenUsage,
    }
  } catch {
    return { reportTags: [] }
  }
}

/** 将会话 token 按“实际修改路径优先、cwd 兜底”的项目归属聚合。 */
export function collectProjectTokenUsage(
  records: QaRecord[],
  projects: ProjectInfo[],
  scanRoots: string[] = [],
  overrides: Record<string, string> = {},
): ProjectTokenUsage {
  const result: ProjectTokenUsage = {}
  for (const record of records) {
    const project = overrides[record.id] ?? resolveQaProject(record, projects, scanRoots) ?? '未归类'
    const target: ProjectTokenStat =
      result[project] ?? { allTokens: 0, reportedTotalTokens: 0, events: 0, tools: {} }
    target.allTokens += record.tokenUsage.allTokens
    target.reportedTotalTokens += record.tokenUsage.reportedTotalTokens
    target.events += 1
    target.tools[record.tool] = (target.tools[record.tool] ?? 0) + record.tokenUsage.allTokens
    result[project] = target
  }
  return result
}

export async function updateDailyCodingTokenUsage(
  config: AgentConfig,
  date = getTodayInTimezone(config.timezone),
): Promise<{ date: string; tokenUsage: DailyTokenUsage; projectTokenUsage: ProjectTokenUsage }> {
  await mkdir(join(config.dataDir, 'runs'), { recursive: true })
  const runPath = join(config.dataDir, 'runs', `${date}.json`)
  const existing = await readRunJson(runPath)
  const tokenUsage = await collectCodingToolTokenUsage(date, {
    timezone: config.timezone,
    summaryTokenUsage: existing.summaryTokenUsage,
  })
  const allProjects = await discoverProjects(config.scanRoot)
  const scanRoots = config.scanRoot.split(',').map((root) => root.trim()).filter(Boolean)
  const tokenRecords = await refreshQaRecords(config, date)
  const attributionOverrides = await readEffectiveOverrides(config, date, tokenRecords.records, new Set(allProjects.map((project) => project.name)))
  const projectTokenUsage = collectProjectTokenUsage(tokenRecords.records, allProjects, scanRoots, attributionOverrides)
  await writeFile(runPath, JSON.stringify({ ...existing, date, tokenUsage, projectTokenUsage }, null, 2), 'utf8')
  await refreshMonthlyProjectStats(config, date)
  return { date, tokenUsage, projectTokenUsage }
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
