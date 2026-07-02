export type KbSeverity = 'high' | 'medium' | 'low'

export interface KnowledgeRecord {
  collection: string
  id: string
  document: string
  metadata: Record<string, unknown>
}

export interface MetadataIssue {
  severity: KbSeverity
  recordId: string
  collection: string
  missingRequired: string[]
  missingRecommended: string[]
}

export interface DuplicateCandidate {
  severity: KbSeverity
  recordIds: string[]
  reason: string
  suggestion: string
}

export interface ConflictCandidate {
  severity: KbSeverity
  recordIds: string[]
  topic: string
  reason: string
}

export interface StaleCandidate {
  severity: KbSeverity
  recordId: string
  collection: string
  reason: string
  suggestion: string
}

export interface WeakRecord {
  severity: KbSeverity
  recordId: string
  collection: string
  reason: string
  suggestion: string
}

export interface KbAuditReport {
  generatedAt: string
  records: KnowledgeRecord[]
  metadataIssues: MetadataIssue[]
  duplicateCandidates: DuplicateCandidate[]
  conflictCandidates: ConflictCandidate[]
  staleCandidates: StaleCandidate[]
  weakRecords: WeakRecord[]
}

const REQUIRED_METADATA = ['project', 'type', 'tags', 'date']
const RECOMMENDED_METADATA = ['sourceType', 'sourceRef', 'confidence', 'status']

export function findMetadataIssues(records: KnowledgeRecord[]): MetadataIssue[] {
  return records
    .map((record) => {
      const missingRequired = REQUIRED_METADATA.filter((key) => isMissing(record.metadata[key]))
      const missingRecommended = RECOMMENDED_METADATA.filter((key) => isMissing(record.metadata[key]))

      if (missingRequired.length === 0) {
        return undefined
      }

      const issue: MetadataIssue = {
        severity: missingRequired.length > 0 ? 'high' : 'low',
        recordId: record.id,
        collection: record.collection,
        missingRequired,
        missingRecommended,
      }
      return issue
    })
    .filter((issue): issue is MetadataIssue => Boolean(issue))
}

export function detectDuplicateCandidates(records: KnowledgeRecord[]): DuplicateCandidate[] {
  const candidates: DuplicateCandidate[] = []

  for (let i = 0; i < records.length; i += 1) {
    for (let j = i + 1; j < records.length; j += 1) {
      const left = records[i]
      const right = records[j]
      if (metadataText(left, 'project') !== metadataText(right, 'project')) {
        continue
      }
      if (metadataText(left, 'type') !== metadataText(right, 'type')) {
        continue
      }

      const tagOverlap = countOverlap(splitTags(metadataText(left, 'tags')), splitTags(metadataText(right, 'tags')))
      const tagScore = overlapScore(splitTags(metadataText(left, 'tags')), splitTags(metadataText(right, 'tags')))
      const keywordOverlap = countOverlap(extractKeywords(left.document), extractKeywords(right.document))
      const idOverlap = countOverlap(extractIdTokens(left.id), extractIdTokens(right.id))
      const isGenericProject = metadataText(left, 'project') === '通用'

      if (isGenericProject && (tagOverlap < 2 || tagScore < 0.75 || idOverlap < 3 || keywordOverlap < 3)) {
        continue
      }

      if (!isGenericProject && (tagOverlap < 2 || tagScore < 0.5 || keywordOverlap < 1)) {
        continue
      }

      candidates.push({
        severity: 'medium',
        recordIds: [left.id, right.id],
        reason: 'project/type 相同，tags 有重叠，正文关键词相似。',
        suggestion: '建议后续合并为一条更完整的记录，保留较新的日期和更清晰的来源。',
      })
    }
  }

  return candidates
}

export function detectConflictCandidates(records: KnowledgeRecord[]): ConflictCandidate[] {
  const candidates: ConflictCandidate[] = []

  for (let i = 0; i < records.length; i += 1) {
    for (let j = i + 1; j < records.length; j += 1) {
      const left = records[i]
      const right = records[j]
      const project = metadataText(left, 'project')
      const type = metadataText(left, 'type')
      if (!project || project !== metadataText(right, 'project') || type !== metadataText(right, 'type')) {
        continue
      }

      const tagOverlap = countOverlap(splitTags(metadataText(left, 'tags')), splitTags(metadataText(right, 'tags')))
      const leftMentionsDatabase = left.document.includes('数据库')
      const rightMentionsDatabase = right.document.includes('数据库')
      const leftMentionsGit = mentionsGit(left.document)
      const rightMentionsGit = mentionsGit(right.document)

      if (
        tagOverlap > 0 &&
        ((leftMentionsDatabase && rightMentionsGit) || (rightMentionsDatabase && leftMentionsGit))
      ) {
        candidates.push({
          severity: 'high',
          recordIds: [left.id, right.id],
          topic: `${project} / ${type}`,
          reason: '同主题记录同时出现“数据库”和“Git”方案，需要确认最新决策。',
        })
      }
    }
  }

  return candidates
}

export function detectStaleCandidates(records: KnowledgeRecord[], now = new Date()): StaleCandidate[] {
  return records
    .filter((record) => {
      const date = parseDate(metadataText(record, 'date'))
      if (!date) {
        return false
      }
      const ageDays = Math.floor((now.getTime() - date.getTime()) / 86_400_000)
      return ageDays >= 90
    })
    .map((record) => ({
      severity: 'medium',
      recordId: record.id,
      collection: record.collection,
      reason: '记录日期较早，建议结合当前项目状态确认是否仍然有效。',
      suggestion: '第一版只标记可能过时，不自动归档。',
    }))
}

export function detectWeakRecords(records: KnowledgeRecord[]): WeakRecord[] {
  return records
    .filter((record) => record.document.trim().length < 24)
    .map((record) => ({
      severity: 'low',
      recordId: record.id,
      collection: record.collection,
      reason: '正文太短，后续检索时可能无法独立理解。',
      suggestion: '建议补充背景、结论和适用项目。',
    }))
}

export function createKbAuditReport(records: KnowledgeRecord[], generatedAt = today()): KbAuditReport {
  return {
    generatedAt,
    records,
    metadataIssues: findMetadataIssues(records),
    duplicateCandidates: detectDuplicateCandidates(records),
    conflictCandidates: detectConflictCandidates(records),
    staleCandidates: detectStaleCandidates(records),
    weakRecords: detectWeakRecords(records),
  }
}

export function renderKbAuditMarkdown(report: KbAuditReport): string {
  const highCount = countSeverity(report, 'high')
  const mediumCount = countSeverity(report, 'medium')
  const lowCount = countSeverity(report, 'low')
  const totalProblems = highCount + mediumCount + lowCount
  const status = totalProblems === 0 ? '健康' : highCount > 0 ? '需要优先处理' : '有可改进项'

  return [
    '# 知识库体检报告',
    '',
    `生成时间：${report.generatedAt}`,
    '',
    '## 总览',
    '',
    `本次扫描 ${report.records.length} 条知识记录。`,
    `整体状态：${status}`,
    '',
    `- 高优先级问题：${highCount} 个`,
    `- 中优先级问题：${mediumCount} 个`,
    `- 低优先级问题：${lowCount} 个`,
    '',
    '注意：以下均为疑似问题。当前动作：只读报告，不自动修改 Chroma。',
    '',
    renderDuplicateSection(report.duplicateCandidates),
    renderConflictSection(report.conflictCandidates),
    renderStaleSection(report.staleCandidates),
    renderWeakSection(report.weakRecords),
    renderMetadataSection(report.metadataIssues),
    renderSuggestionSection(report),
  ].join('\n')
}

function renderDuplicateSection(candidates: DuplicateCandidate[]): string {
  if (candidates.length === 0) {
    return '## 重复记录\n\n未发现明显重复记录。\n'
  }

  return [
    '## 重复记录',
    '',
    ...candidates.flatMap((candidate) => [
      `### [${severityLabel(candidate.severity)}] ${candidate.recordIds.join('、')}`,
      '',
      `判断依据：${candidate.reason}`,
      `建议动作：${candidate.suggestion}`,
      '',
    ]),
  ].join('\n')
}

function renderConflictSection(candidates: ConflictCandidate[]): string {
  if (candidates.length === 0) {
    return '## 冲突记录\n\n未发现明显冲突记录。\n'
  }

  return [
    '## 冲突记录',
    '',
    ...candidates.flatMap((candidate) => [
      `### [${severityLabel(candidate.severity)}] ${candidate.topic}`,
      '',
      `涉及记录：${candidate.recordIds.join('、')}`,
      `判断依据：${candidate.reason}`,
      '建议动作：标记为需要确认，不自动选择哪条是对的。',
      '',
    ]),
  ].join('\n')
}

function renderStaleSection(candidates: StaleCandidate[]): string {
  if (candidates.length === 0) {
    return '## 可能过时\n\n未发现明显过时记录。\n'
  }

  return [
    '## 可能过时',
    '',
    ...candidates.flatMap((candidate) => [
      `### [${severityLabel(candidate.severity)}] ${candidate.recordId}`,
      '',
      `判断依据：${candidate.reason}`,
      `建议动作：${candidate.suggestion}`,
      '',
    ]),
  ].join('\n')
}

function renderWeakSection(records: WeakRecord[]): string {
  if (records.length === 0) {
    return '## 弱记录\n\n未发现明显弱记录。\n'
  }

  return [
    '## 弱记录',
    '',
    ...records.flatMap((record) => [
      `### [${severityLabel(record.severity)}] ${record.recordId}`,
      '',
      `判断依据：${record.reason}`,
      `建议动作：${record.suggestion}`,
      '',
    ]),
  ].join('\n')
}

function renderMetadataSection(issues: MetadataIssue[]): string {
  if (issues.length === 0) {
    return '## 来源不完整\n\n未发现元数据缺口。\n'
  }

  return [
    '## 来源不完整',
    '',
    ...issues.flatMap((issue) => [
      `### [${severityLabel(issue.severity)}] ${issue.recordId}`,
      '',
      `所在 collection：${issue.collection}`,
      `缺少必填字段：${issue.missingRequired.length > 0 ? issue.missingRequired.join('、') : '无'}`,
      `缺少建议字段：${issue.missingRecommended.length > 0 ? issue.missingRecommended.join('、') : '无'}`,
      '建议动作：补齐来源与分类信息，提升后续检索可信度。',
      '',
    ]),
  ].join('\n')
}

function renderSuggestionSection(report: KbAuditReport): string {
  const suggestions = [
    report.conflictCandidates.length > 0 ? '优先确认冲突记录，避免后续回答引用相互打架的结论。' : undefined,
    report.duplicateCandidates.length > 0 ? '重复记录先只做人工可见提示，后续再加入 dry-run 合并。' : undefined,
    report.metadataIssues.length > 0 ? '补齐缺失的 project/type/tags/date，并逐步增加 sourceRef/sourceType。' : undefined,
    report.staleCandidates.length > 0 ? '可能过时记录需要结合代码现状复核，再决定是否降级。' : undefined,
  ].filter(Boolean)

  return ['## 建议处理', '', ...(suggestions.length > 0 ? suggestions.map((item) => `- ${item}`) : ['暂无需要处理的问题。']), ''].join(
    '\n',
  )
}

function countSeverity(report: KbAuditReport, severity: KbSeverity): number {
  return [
    ...report.metadataIssues,
    ...report.duplicateCandidates,
    ...report.conflictCandidates,
    ...report.staleCandidates,
    ...report.weakRecords,
  ].filter((item) => item.severity === severity).length
}

function severityLabel(severity: KbSeverity): string {
  return severity === 'high' ? '高' : severity === 'medium' ? '中' : '低'
}

function metadataText(record: KnowledgeRecord, key: string): string {
  const value = record.metadata[key]
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
}

function splitTags(tags: string): string[] {
  return tags
    .split(/[,，]/)
    .map((tag) => tag.trim())
    .filter(Boolean)
}

function extractKeywords(text: string): string[] {
  return Array.from(new Set(text.match(/[\p{Script=Han}A-Za-z0-9_-]{2,}/gu) ?? []))
}

function countOverlap(left: string[], right: string[]): number {
  const rightSet = new Set(right.map((item) => item.toLowerCase()))
  return left.filter((item) => rightSet.has(item.toLowerCase())).length
}

function overlapScore(left: string[], right: string[]): number {
  const unique = new Set([...left.map((item) => item.toLowerCase()), ...right.map((item) => item.toLowerCase())])
  if (unique.size === 0) {
    return 0
  }
  return countOverlap(left, right) / unique.size
}

function extractIdTokens(id: string): string[] {
  const ignored = new Set(['2026', '06', '11', '10', '09', '08', '07', 'html', 'doc', 'md'])
  return id
    .split(/[-_:]/)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 1 && !ignored.has(token))
}

function mentionsGit(text: string): boolean {
  return text.toLowerCase().includes('git')
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || String(value).trim() === ''
}

function parseDate(value: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return undefined
  }
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}
