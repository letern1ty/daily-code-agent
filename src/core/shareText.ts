import type { ProjectCategory, ReportRunMetadata } from './types'

interface ShareItem { project: string; requirement: string; progress: string; headingCategory?: ProjectCategory }

/** 生效正文是内容真源；运行记录只用于拒绝跨归属、无来源的自动分享。 */
export function buildVerifiedShareDraft(
  date: string,
  markdown: string,
  run: ReportRunMetadata | null,
  categoryByName: Map<string, ProjectCategory>,
  scope: 'work' | 'personal',
): { text: string; omitted: string[] } {
  const lines = [`${date} ${scope === 'work' ? '工作汇报' : '个人复盘'}`]
  const grouped = new Map<string, string[]>()
  const omitted: string[] = []
  const categoryOf = (project: string): ProjectCategory | undefined =>
    run?.projectCategories?.[project]
      ?? run?.projects?.find((entry) => entry.name === project)?.category
      ?? categoryByName.get(project)

  for (const item of parseShareItems(markdown)) {
    if (item.headingCategory && item.headingCategory !== categoryOf(item.project)) {
      if (scope === item.headingCategory || scope === categoryOf(item.project)) omitted.push(`${date} · ${item.project} · ${item.requirement}（分类冲突）`)
      continue
    }
    if (categoryOf(item.project) !== scope) continue
    if (!item.progress) {
      omitted.push(`${date} · ${item.project} · ${item.requirement}（未识别进度）`)
      continue
    }
    const related = (run?.items ?? []).filter((source) =>
      cleanHeading(source.requirement ?? '') === item.requirement && source.project.split('、').map((name) => name.trim()).includes(item.project),
    )
    if (!related.length || related.some((source) =>
      source.project.split('、').some((name) => categoryOf(name.trim()) !== scope),
    )) {
      omitted.push(`${date} · ${item.project} · ${item.requirement}`)
      continue
    }
    const requirement = redactShareLine(item.requirement)
    const progress = redactShareLine(item.progress)
    if (!progress) continue
    const entries = grouped.get(item.project) ?? []
    const line = `- ${requirement}${progress !== requirement ? `：${progress}` : ''}`
    if (!entries.includes(line)) entries.push(line)
    grouped.set(item.project, entries)
  }
  for (const [project, entries] of grouped) lines.push('', project, ...entries)
  if (lines.length === 1) lines.push('', '暂无可从当前正文与来源同时核验的对应类别事项。')
  return { text: lines.join('\n'), omitted }
}

export function buildVerifiedShareText(
  date: string, markdown: string, run: ReportRunMetadata | null,
  categoryByName: Map<string, ProjectCategory>, scope: 'work' | 'personal',
): string {
  return buildVerifiedShareDraft(date, markdown, run, categoryByName, scope).text
}

function parseShareItems(markdown: string): ShareItem[] {
  const items: ShareItem[] = []
  let section = ''
  let requirement = ''
  let progress = ''
  let sourceProject = ''
  let hasSubheading = false
  let headingCategory: ProjectCategory | undefined
  const flush = () => {
    if (requirement && (progress || hasSubheading)) {
      const project = hasSubheading ? section : sourceProject
      if (project) items.push({ project, requirement, progress, headingCategory })
    }
    progress = ''
    sourceProject = ''
  }
  for (const line of [...markdown.split('\n'), '## END']) {
    if (line.startsWith('## ')) {
      flush()
      const heading = cleanHeading(line.slice(3))
      headingCategory = heading.endsWith('（个人）') ? 'personal' : undefined
      section = heading.replace(/（个人）$/, '')
      requirement = section
      hasSubheading = false
    } else if (line.startsWith('### ')) {
      flush()
      requirement = cleanHeading(line.slice(4))
      hasSubheading = true
    } else {
      const body = line.replace(/^[-*]\s*/, '').trim()
      if (/^进度[：:]/.test(body)) progress = body.replace(/^进度[：:]\s*/, '').trim()
      if (/^(来源|涉及)[：:]/.test(body) && !hasSubheading) {
        sourceProject = body.replace(/^(来源|涉及)[：:]\s*/, '').split('/')[0].trim()
      }
    }
  }
  return items
}

function cleanHeading(value: string): string {
  return value.replace(/^🔴\s*/, '').trim()
}

function redactShareLine(value: string): string {
  return value
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s，。；;）)]+/g, '[本地路径]')
    .replace(/(?:来源|证据|文件路径)\s*[:：].*$/g, '')
    .replace(/\b(?:token|tokens)\s*[:：]?\s*[\d,.]+\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}
