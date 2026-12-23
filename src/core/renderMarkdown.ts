import type { DailyReport, ProjectCategory, WorkItem } from './types'

const CODE_SOURCES = new Set<WorkItem['source']>(['commit', 'uncommitted_diff', 'snapshot_diff'])

/** 个人项目在日报标题里的后缀标记，前端 parseDailyReport 依赖它识别分类。 */
export const PERSONAL_HEADING_SUFFIX = '（个人）'

/**
 * 识别历史遗留的规则兜底横幅。必须锚定「> ⚠️ … 规则兜底」的引用行格式：
 * 正文里合法提到"规则兜底"四个字（如某条需求就在修这个 bug）不能算——
 * 否则 heal 会每天重跑这份报告、卡片会误挂「兜底」标记。
 */
export function hasDegradedBanner(markdown: string): boolean {
  return /^>\s*⚠️.*规则兜底/m.test(markdown)
}

// 顶层按项目分组（对应前端 App.tsx 里 parseDailyReport 一直期望的 `## project` -> `### 模块` 结构）；
// 今日重点用标题前缀标出来，而不是另起一层，这样同一个项目当天的事不会被拆到两个不相关的区块里。
// 公司项目排在个人项目前面，个人项目标题带「（个人）」后缀，两类内部仍保持重点优先的顺序。
export function renderDailyMarkdown(report: DailyReport): string {
  const projectGroups = groupByProject(report.items)
  const categoryOf = (project: string): ProjectCategory => report.projectCategories?.[project] ?? 'work'
  const projectOrder = orderProjects(projectGroups).sort(
    (a, b) => (categoryOf(a) === 'personal' ? 1 : 0) - (categoryOf(b) === 'personal' ? 1 : 0),
  )

  const sections = projectOrder.map((project) => {
    const requirementGroups = groupByRequirement(projectGroups[project])
    const body = orderRequirements(requirementGroups)
      .map(([requirement, items]) => renderRequirementSection(requirement, items))
      .join('\n\n')
    const heading = categoryOf(project) === 'personal' ? `${project}${PERSONAL_HEADING_SUFFIX}` : project
    return `## ${heading}\n\n${body}`
  })

  return [`# ${report.date}`, ...sections].join('\n\n') + '\n'
}

// 一个需求可能横跨多个项目（比如 fallbackSummarizeItems 把同需求的改动合并成 "iceberg、odyssey-reborn"），
// 这里按项目拆开，让每个项目下都能看到自己当天参与的这条需求。
function groupByProject(items: WorkItem[]): Record<string, WorkItem[]> {
  const groups: Record<string, WorkItem[]> = {}
  for (const item of items) {
    for (const project of splitProjects(item.project)) {
      groups[project] ??= []
      groups[project].push(item)
    }
  }
  return groups
}

function splitProjects(project: string): string[] {
  const parts = project
    .split('、')
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length ? parts : ['未分类']
}

// 有重点条目的项目排前面，其余按第一次出现的顺序，保持稳定。
function orderProjects(groups: Record<string, WorkItem[]>): string[] {
  const names = Object.keys(groups)
  const firstIndex = new Map(names.map((name, index) => [name, index]))
  return [...names].sort((a, b) => {
    const rank = (name: string) => (hasHighImportance(groups[name]) ? 0 : 1)
    const rankDiff = rank(a) - rank(b)
    return rankDiff !== 0 ? rankDiff : (firstIndex.get(a) ?? 0) - (firstIndex.get(b) ?? 0)
  })
}

function orderRequirements(entries: Array<[string, WorkItem[]]>): Array<[string, WorkItem[]]> {
  return [...entries].sort(([, a], [, b]) => {
    const rank = (items: WorkItem[]) => (hasHighImportance(items) ? 0 : 1)
    return rank(a) - rank(b)
  })
}

function hasHighImportance(items: WorkItem[]): boolean {
  return items.some((item) => item.importance === 'high')
}

function renderRequirementSection(requirement: string, items: WorkItem[]): string {
  const progress = uniqueProgress(items)
  const produced = uniqueProduced(items)
  const source = formatSource(items)
  const heading = hasHighImportance(items) ? `🔴 ${requirement}` : requirement
  const bullets = [`- 进度：${progress}`]
  if (produced) {
    bullets.push(`- 产出：${produced}`)
  }
  if (source) {
    bullets.push(`- 来源：${source}`)
  }
  return `### ${heading}\n${bullets.join('\n')}`
}

function groupByRequirement(items: WorkItem[]): Array<[string, WorkItem[]]> {
  const groups = new Map<string, WorkItem[]>()
  for (const item of items) {
    const requirement = item.requirement?.trim() || item.project
    const list = groups.get(requirement) ?? []
    list.push(item)
    groups.set(requirement, list)
  }
  return Array.from(groups.entries())
}

function uniqueProgress(items: WorkItem[]): string {
  const texts = items.map((item) => item.progress ?? item.text).filter(Boolean)
  return Array.from(new Set(texts)).join('；')
}

function uniqueProduced(items: WorkItem[]): string {
  const produced = items.flatMap((item) => (item.produced ? [item.produced] : []))
  if (!produced.length) {
    return ''
  }
  return Array.from(new Set(produced)).join('、')
}

// project 已经是外层 `## project` 标题了，这里不再重复，只保留 module + 类型标签。
function formatSource(items: WorkItem[]): string {
  const modules = Array.from(
    new Set(items.flatMap((item) => (item.module && item.module !== '项目' ? [item.module] : []))),
  )
  const typeLabel = formatTypeLabel(items)
  return modules.length ? `${modules.join('、')}${typeLabel}` : typeLabel
}

function formatTypeLabel(items: WorkItem[]): string {
  const hasCode = items.some((item) => CODE_SOURCES.has(item.source))
  const hasQa = items.some((item) => item.source === 'qa')
  const hasManual = items.some((item) => item.source === 'manual')
  const labels: string[] = []
  if (hasCode) {
    labels.push('代码改动')
  }
  if (hasQa) {
    labels.push('QA结论')
  }
  if (hasManual) {
    labels.push('人工录入')
  }
  return labels.length ? `（${labels.join('、')}）` : ''
}

export function isRequirementMarkdown(markdown: string): boolean {
  return /^-\s*进度[：:]/m.test(markdown)
}

export function stripProgressPrefix(text: string): string {
  return text.replace(/^进度[：:]\s*/, '').trim()
}

export function stripProducedPrefix(text: string): string {
  return text.replace(/^产出[：:]\s*/, '').trim()
}

export function stripSourcePrefix(text: string): string {
  return text.replace(/^来源[：:]\s*/, '').trim()
}
