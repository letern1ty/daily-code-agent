import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { endOfMonth, format, startOfMonth } from 'date-fns'
import type { AgentConfig } from './config'
import { loadProjectSystems } from './projectSystems'
import type { ProjectTokenStat, ReportRunMetadata, StatsCategory } from './types'
import { PERSONAL_HEADING_SUFFIX } from './renderMarkdown'

export interface ProjectStatsRange {
  from: string
  to: string
}

export interface ProjectStat {
  project: string
  category: StatsCategory
  /** 所属业务体系（来自 project-aliases.json），未配置时为 undefined。 */
  system?: string
  /** 该项目出现在日报中的日期（升序）。 */
  days: string[]
  /** 去重后的需求名（按首次出现顺序）。 */
  requirements: string[]
  /** 标记为今日重点的需求名（去重）。 */
  highRequirements: string[]
  /** 范围内由已采集会话归属到项目的 token。 */
  tokenUsage: ProjectTokenStat
}

export interface SystemStat {
  system: string
  /** 体系内成员项目当月的活跃日期并集大小。 */
  days: number
  projects: string[]
  category: StatsCategory
}

export interface ProjectStatsResult {
  from: string
  to: string
  /** 范围内有运行数据的日报天数。 */
  reportDays: number
  stats: ProjectStat[]
  /** 按体系聚合的投入（按天数降序），未配置体系的项目归入「未分组」。 */
  systemStats: SystemStat[]
  /** 公司/个人投入天数（各自成员项目活跃日期的并集）。 */
  categoryDays: Record<StatsCategory, number>
}

const RUN_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.json$/

/** QA 归属兜不到真实项目时的工具名桶；不是项目，不参与投入统计（老运行数据中残留较多）。 */
const TOOL_FALLBACK_PROJECTS = new Set(['claude-code', 'codex', 'opencode'])

const emptyProjectTokenUsage = (): ProjectTokenStat => ({ allTokens: 0, reportedTotalTokens: 0, events: 0, tools: {} })

/** 从 .data/runs/<date>.json 聚合日期范围内每个项目的活跃日期与需求；有事项或 token 即计入该日期。 */
export async function collectProjectStats(config: AgentConfig, range: ProjectStatsRange): Promise<ProjectStatsResult> {
  const runDir = join(config.dataDir, 'runs')
  const systems = await loadProjectSystems(config.aliasesPath)
  let files: string[]
  try {
    files = await readdir(runDir)
  } catch {
    return { ...range, reportDays: 0, stats: [], systemStats: [], categoryDays: { work: 0, personal: 0, unknown: 0 } }
  }

  const dates = files
    .map((file) => RUN_FILE_PATTERN.exec(file)?.[1])
    .filter((date): date is string => Boolean(date && date >= range.from && date <= range.to))
    .sort()

  const statsByProject = new Map<string, ProjectStat>()
  let reportDays = 0
  for (const date of dates) {
    let run: ReportRunMetadata
    try {
      run = JSON.parse(await readFile(join(runDir, `${date}.json`), 'utf8')) as ReportRunMetadata
    } catch {
      continue
    }
    const items = run.items ?? []
    const projectTokenUsage = Object.keys(run.projectTokenUsage ?? {}).length
      ? run.projectTokenUsage ?? {}
      : await readLegacyProjectTokenUsage(config, date, run)
    if (!items.length && !Object.keys(projectTokenUsage).length) {
      continue
    }
    reportDays += 1
    const categoryByName = new Map([
      ...(run.projects ?? []).map((project) => [project.name, project.category] as const),
      ...Object.entries(run.projectCategories ?? {}),
    ])
    for (const item of items) {
      for (const project of splitProjects(item.project)) {
        if (TOOL_FALLBACK_PROJECTS.has(project)) {
          continue
        }
        const stat = statsByProject.get(project) ?? {
          project,
          category: categoryByName.get(project) ?? 'unknown',
          system: systems[project],
          days: [],
          requirements: [],
          highRequirements: [],
          tokenUsage: emptyProjectTokenUsage(),
        }
        if (stat.days.at(-1) !== date) {
          stat.days.push(date)
        }
        const requirement = item.requirement?.trim()
        if (requirement && !stat.requirements.includes(requirement)) {
          stat.requirements.push(requirement)
        }
        if (requirement && item.importance === 'high' && !stat.highRequirements.includes(requirement)) {
          stat.highRequirements.push(requirement)
        }
        statsByProject.set(project, stat)
      }
    }
    // token 记录可能来自没有形成日报条目的会话，仍应进入项目月度统计；这类项目当天也算活跃。
    for (const [project, usage] of Object.entries(projectTokenUsage)) {
      if (TOOL_FALLBACK_PROJECTS.has(project)) {
        continue
      }
      const stat = statsByProject.get(project) ?? {
        project,
        category: categoryByName.get(project) ?? 'unknown',
        system: systems[project],
        days: [],
        requirements: [],
        highRequirements: [],
        tokenUsage: emptyProjectTokenUsage(),
      }
      if (stat.days.at(-1) !== date) {
        stat.days.push(date)
      }
      addProjectTokenUsage(stat.tokenUsage, usage)
      statsByProject.set(project, stat)
    }
  }

  const stats = Array.from(statsByProject.values()).sort(
    (a, b) => b.days.length - a.days.length || a.project.localeCompare(b.project),
  )
  return { ...range, reportDays, stats, systemStats: buildSystemStats(stats), categoryDays: buildCategoryDays(stats) }
}

/** 为没有新字段的历史 run 从保留的 QA 缓存回填 token；只用于统计，不恢复问答事项。 */
export async function readLegacyProjectTokenUsage(
  config: AgentConfig,
  date: string,
  run: ReportRunMetadata,
): Promise<Record<string, ProjectTokenStat>> {
  try {
    const payload = JSON.parse(await readFile(join(config.dataDir, 'qa-records', `${date}.json`), 'utf8')) as {
      records?: Array<{
        tool?: string
        cwd?: string
        modifiedPaths?: string[]
        tokenUsage?: ProjectTokenStat
      }>
    }
    const result: Record<string, ProjectTokenStat> = {}
    for (const record of payload.records ?? []) {
      const project = attributeLegacyRecord(record, run.projects ?? [], config.scanRoot.split(',').map((root) => root.trim()))
      const usage = record.tokenUsage
      if (!usage) continue
      const target = result[project] ?? { allTokens: 0, reportedTotalTokens: 0, events: 0, tools: {} }
      target.allTokens += usage.allTokens ?? 0
      target.reportedTotalTokens += usage.reportedTotalTokens ?? 0
      target.events += usage.events ?? 1
      if (record.tool) target.tools[record.tool] = (target.tools[record.tool] ?? 0) + (usage.allTokens ?? 0)
      result[project] = target
    }
    return result
  } catch {
    return {}
  }
}

function attributeLegacyRecord(
  record: { cwd?: string; modifiedPaths?: string[] },
  projects: NonNullable<ReportRunMetadata['projects']>,
  scanRoots: string[],
): string {
  const candidates = (record.modifiedPaths ?? [])
    .map((path) => (isAbsolute(path) ? path : record.cwd ? resolve(record.cwd, path) : path))
    .map((path) => projects.find((project) => path === project.path || path.startsWith(`${project.path}/`))?.name)
    .filter((name): name is string => Boolean(name))
  if (candidates.length) {
    const counts = new Map<string, number>()
    for (const name of candidates) counts.set(name, (counts.get(name) ?? 0) + 1)
    return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? '未归类'
  }
  const cwd = record.cwd?.replace(/\/+$/, '')
  const cwdProject = projects.find((project) => cwd && (cwd === project.path || cwd.startsWith(`${project.path}/`)))?.name
  if (cwdProject) return cwdProject
  for (const root of scanRoots.filter(Boolean)) {
    if (cwd?.startsWith(`${root.replace(/\/+$/, '')}/`)) return cwd.slice(root.length + 1).split('/')[0] || '未归类'
  }
  return '未归类'
}

function addProjectTokenUsage(target: ProjectTokenStat, source: ProjectTokenStat): void {
  target.allTokens += source.allTokens ?? 0
  target.reportedTotalTokens += source.reportedTotalTokens ?? 0
  target.events += source.events ?? 0
  for (const [tool, value] of Object.entries(source.tools ?? {})) {
    target.tools[tool] = (target.tools[tool] ?? 0) + value
  }
}

function buildSystemStats(stats: ProjectStat[]): SystemStat[] {
  const groups = new Map<string, { system: string; category: StatsCategory; days: Set<string>; projects: string[] }>()
  for (const stat of stats) {
    const system = stat.category === 'unknown' ? '未归类' : stat.system ?? '未分组'
    const key = `${stat.category}:${system}`
    const group = groups.get(key) ?? { system, category: stat.category, days: new Set<string>(), projects: [] }
    for (const day of stat.days) {
      group.days.add(day)
    }
    group.projects.push(stat.project)
    groups.set(key, group)
  }
  return Array.from(groups.values())
    .map((group) => ({
      system: group.system,
      days: group.days.size,
      projects: group.projects,
      category: group.category,
    }))
    .sort((a, b) => b.days - a.days || a.system.localeCompare(b.system))
}

function buildCategoryDays(stats: ProjectStat[]): Record<StatsCategory, number> {
  const days: Record<StatsCategory, Set<string>> = { work: new Set(), personal: new Set(), unknown: new Set() }
  for (const stat of stats) {
    for (const day of stat.days) {
      days[stat.category].add(day)
    }
  }
  return { work: days.work.size, personal: days.personal.size, unknown: days.unknown.size }
}

export function renderProjectStatsMarkdown(result: ProjectStatsResult): string {
  const heading = `# 项目活跃统计（${result.from} ~ ${result.to}）`
  if (!result.stats.length) {
    return `${heading}\n\n> 该时间段内没有日报运行数据。\n`
  }
  const tokenTotal = result.stats.reduce((sum, stat) => sum + stat.tokenUsage.allTokens, 0)
  const realProjectCount = result.stats.filter((stat) => stat.category !== 'unknown').length
  const overview = `> 共 ${result.reportDays} 个日期有运行数据，覆盖 ${realProjectCount} 个已归类项目；本期已采集会话的项目归属 token 合计 ${tokenTotal}（含未归类，不等于 coding 工具总用量），公司项目活跃 ${result.categoryDays.work} 天、个人项目活跃 ${result.categoryDays.personal} 天、未归类会话活跃 ${result.categoryDays.unknown} 天（各取日期并集）。活跃天数表示项目当天有日报事项或 token 记录，不等于工时；同一天做多个项目会分别计入。`
  const rows = result.stats.map((stat) => {
    const name = stat.category === 'personal' ? `${stat.project}${PERSONAL_HEADING_SUFFIX}` : stat.category === 'unknown' ? `${stat.project}（待归类）` : stat.project
    const days = stat.days.map((day) => day.slice(5)).join('、')
    const highlight = stat.highRequirements.length ? stat.highRequirements.join('、') : '-'
    return `| ${name} | ${stat.system ?? '-'} | ${stat.days.length} | ${stat.tokenUsage.allTokens} | ${stat.requirements.length} | ${highlight} | ${days} |`
  })
  const systemRows = result.systemStats.map(
    (stat) =>
      `| ${stat.category === 'personal' ? `${stat.system}${PERSONAL_HEADING_SUFFIX}` : stat.category === 'unknown' ? `${stat.system}（待归类）` : stat.system} | ${stat.days} | ${stat.projects.join('、')} |`,
  )
  return [
    heading,
    '',
    overview,
    '',
    '| 项目 | 体系 | 项目活跃天数 | 会话归属 token | 需求数 | 重点需求 | 活跃日期 |',
    '| --- | --- | --- | ---: | --- | --- | --- |',
    ...rows,
    '',
    '## 按体系',
    '',
    `> 公司 ${result.categoryDays.work} 天 ｜ 个人 ${result.categoryDays.personal} 天 ｜ 未归类 ${result.categoryDays.unknown} 天`,
    '',
    '| 体系 | 项目活跃天数 | 项目 |',
    '| --- | --- | --- |',
    ...systemRows,
    '',
  ].join('\n')
}

/** 生成并落盘统计表，返回写入路径。label 缺省用 `<from>_<to>`。 */
export async function writeProjectStats(
  config: AgentConfig,
  range: ProjectStatsRange,
  label = `${range.from}_${range.to}`,
): Promise<{ path: string; markdown: string; result: ProjectStatsResult }> {
  const result = await collectProjectStats(config, range)
  const markdown = renderProjectStatsMarkdown(result)
  const statsDir = join(config.reportDir, 'stats')
  await mkdir(statsDir, { recursive: true })
  const path = join(statsDir, `${label}.md`)
  await writeFile(path, markdown, 'utf8')
  return { path, markdown, result }
}

export function monthRange(month: string): ProjectStatsRange {
  const start = startOfMonth(new Date(`${month}-01T00:00:00`))
  return { from: format(start, 'yyyy-MM-dd'), to: format(endOfMonth(start), 'yyyy-MM-dd') }
}

/** 每日日报生成后调用：刷新该日期所在月份的统计表（reports/stats/<yyyy-MM>.md）。 */
export async function refreshMonthlyProjectStats(config: AgentConfig, date: string): Promise<string> {
  const month = date.slice(0, 7)
  const { path } = await writeProjectStats(config, monthRange(month), month)
  return path
}

function splitProjects(project: string): string[] {
  const parts = project
    .split('、')
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length ? parts : ['未分类']
}
