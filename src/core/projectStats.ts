import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { endOfMonth, format, startOfMonth } from 'date-fns'
import type { AgentConfig } from './config'
import { loadProjectSystems } from './projectSystems'
import type { ProjectCategory, ReportRunMetadata } from './types'
import { PERSONAL_HEADING_SUFFIX } from './renderMarkdown'

export interface ProjectStatsRange {
  from: string
  to: string
}

export interface ProjectStat {
  project: string
  category: ProjectCategory
  /** 所属业务体系（来自 project-aliases.json），未配置时为 undefined。 */
  system?: string
  /** 该项目出现在日报中的日期（升序）。 */
  days: string[]
  /** 去重后的需求名（按首次出现顺序）。 */
  requirements: string[]
  /** 标记为今日重点的需求名（去重）。 */
  highRequirements: string[]
}

export interface SystemStat {
  system: string
  /** 体系内成员项目当月的活跃日期并集大小。 */
  days: number
  projects: string[]
  /** 成员项目全部为个人项目时为 personal，否则 work。 */
  category: ProjectCategory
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
  categoryDays: Record<ProjectCategory, number>
}

const RUN_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.json$/

/** QA 归属兜不到真实项目时的工具名桶；不是项目，不参与投入统计（老运行数据中残留较多）。 */
const TOOL_FALLBACK_PROJECTS = new Set(['claude-code', 'codex', 'opencode'])

/** 从 .data/runs/<date>.json 聚合日期范围内每个项目的投入天数与需求，天数=项目出现在当天日报 items 中即计 1 天。 */
export async function collectProjectStats(config: AgentConfig, range: ProjectStatsRange): Promise<ProjectStatsResult> {
  const runDir = join(config.dataDir, 'runs')
  const systems = await loadProjectSystems(config.aliasesPath)
  let files: string[]
  try {
    files = await readdir(runDir)
  } catch {
    return { ...range, reportDays: 0, stats: [], systemStats: [], categoryDays: { work: 0, personal: 0 } }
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
    if (!items.length) {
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
          category: categoryByName.get(project) ?? 'work',
          system: systems[project],
          days: [],
          requirements: [],
          highRequirements: [],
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
  }

  const stats = Array.from(statsByProject.values()).sort(
    (a, b) => b.days.length - a.days.length || a.project.localeCompare(b.project),
  )
  return { ...range, reportDays, stats, systemStats: buildSystemStats(stats), categoryDays: buildCategoryDays(stats) }
}

function buildSystemStats(stats: ProjectStat[]): SystemStat[] {
  const groups = new Map<string, { days: Set<string>; projects: string[]; allPersonal: boolean }>()
  for (const stat of stats) {
    const system = stat.system ?? '未分组'
    const group = groups.get(system) ?? { days: new Set<string>(), projects: [], allPersonal: true }
    for (const day of stat.days) {
      group.days.add(day)
    }
    group.projects.push(stat.project)
    group.allPersonal &&= stat.category === 'personal'
    groups.set(system, group)
  }
  return Array.from(groups.entries())
    .map(([system, group]) => ({
      system,
      days: group.days.size,
      projects: group.projects,
      category: (group.allPersonal ? 'personal' : 'work') as ProjectCategory,
    }))
    .sort((a, b) => b.days - a.days || a.system.localeCompare(b.system))
}

function buildCategoryDays(stats: ProjectStat[]): Record<ProjectCategory, number> {
  const days: Record<ProjectCategory, Set<string>> = { work: new Set(), personal: new Set() }
  for (const stat of stats) {
    for (const day of stat.days) {
      days[stat.category].add(day)
    }
  }
  return { work: days.work.size, personal: days.personal.size }
}

export function renderProjectStatsMarkdown(result: ProjectStatsResult): string {
  const heading = `# 项目投入统计（${result.from} ~ ${result.to}）`
  if (!result.stats.length) {
    return `${heading}\n\n> 该时间段内没有日报运行数据。\n`
  }
  const overview = `> 共 ${result.reportDays} 个工作日有日报，覆盖 ${result.stats.length} 个项目；公司项目投入 ${result.categoryDays.work} 天、个人项目投入 ${result.categoryDays.personal} 天（各取活跃日期并集）。天数按「项目当天出现在日报中」计，同一天做多个项目会分别计入。`
  const rows = result.stats.map((stat) => {
    const name = stat.category === 'personal' ? `${stat.project}${PERSONAL_HEADING_SUFFIX}` : stat.project
    const days = stat.days.map((day) => day.slice(5)).join('、')
    const highlight = stat.highRequirements.length ? stat.highRequirements.join('、') : '-'
    return `| ${name} | ${stat.system ?? '-'} | ${stat.days.length} | ${stat.requirements.length} | ${highlight} | ${days} |`
  })
  const systemRows = result.systemStats.map(
    (stat) =>
      `| ${stat.category === 'personal' ? `${stat.system}${PERSONAL_HEADING_SUFFIX}` : stat.system} | ${stat.days} | ${stat.projects.join('、')} |`,
  )
  return [
    heading,
    '',
    overview,
    '',
    '| 项目 | 体系 | 投入天数 | 需求数 | 重点需求 | 活跃日期 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## 按体系',
    '',
    `> 公司 ${result.categoryDays.work} 天 ｜ 个人 ${result.categoryDays.personal} 天`,
    '',
    '| 体系 | 投入天数 | 项目 |',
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
