import type { ReportTag, WorkItem, XlsxCategoryTag } from './types'

export function inferReportTags(items: WorkItem[], tags: XlsxCategoryTag[], limit = 6): ReportTag[] {
  const text = normalizeMatchText(items.map((item) => `${item.project} ${item.module ?? ''} ${item.text}`).join('\n'))
  const matches: ReportTag[] = []

  for (const tag of tags) {
    const labelHit = tag.label && text.includes(normalizeMatchText(tag.label))
    const detailHit = tag.detail
      ?.split(/[；\n]/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 4)
      .some((part) => text.includes(normalizeMatchText(part)) || overlapScore(part, text) >= 1)

    const aliasHit = matchesAlias(tag, text)

    if (labelHit || detailHit || aliasHit) {
      matches.push({
        id: tag.id,
        label: tag.label,
        group: tag.group,
        reason: '匹配日报内容',
        confidence: labelHit ? 'high' : 'medium',
      })
    }
  }

  return matches.slice(0, limit)
}

function matchesAlias(tag: XlsxCategoryTag, text: string): boolean {
  const label = normalizeMatchText(tag.label)
  const aliases: Array<[string, string[]]> = [
    ['社区bbs', ['bbs', 'postdetail', '主帖', '回帖', '内容标注']],
    ['aideeptalk', ['deeptalk', '深聊']],
    ['评分', ['score', '评分']],
    ['篮球', ['basketball', 'nba', '篮球']],
    ['足球', ['football', '世界杯', '足球']],
    ['电竞', ['kpl', '电竞', '英雄联盟', '无畏契约']],
  ]

  return aliases.some(([tagKeyword, words]) => label.includes(tagKeyword) && words.some((word) => text.includes(normalizeMatchText(word))))
}

function overlapScore(source: string, target: string): number {
  return normalizeMatchText(source)
    .split(/[/&、，,（）()【】\s]+/)
    .filter((word) => word.length >= 2)
    .filter((word) => target.includes(word)).length
}

function normalizeMatchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[的了与和及相关]/g, '')
    .replace(/\s+/g, '')
}
