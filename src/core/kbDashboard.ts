import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { firstScanRoot, resolveScanRoot } from './config'
import { createKbAuditReport, type KbAuditReport } from './kbAudit'
import { readChromaRecords } from './chromaSqlite'
import { readWeeklyAudits } from './kbHealth'
import type {
  KbAliasSummary,
  KbCollectionSummary,
  KbDashboardData,
  KbMarkdownMemorySummary,
  KbOperationEntry,
  KbProjectSummary,
  KbRecordSummary,
  KbTypeSummary,
  KnowledgeRecord,
} from './types'

export type {
  KbAliasSummary,
  KbCollectionSummary,
  KbDashboardData,
  KbMarkdownMemorySummary,
  KbOperationEntry,
  KbProjectSummary,
  KbRecordSummary,
  KbTypeSummary,
} from './types'

export const KB_COLLECTIONS = ['notes', 'decisions', 'bugs', 'apis', 'todos'] as const

export interface KbDashboardOptions {
  dbPath?: string
  hupuKbRoot?: string
  codeRoot?: string
  now?: Date
}

interface ProjectAliasFile {
  updatedAt?: string
  rules?: {
    defaultProject?: string
  }
  aliases?: Array<{
    project?: string
  }>
}

export async function createKbDashboardData(options: KbDashboardOptions = {}): Promise<KbDashboardData> {
  const hupuKbRoot = options.hupuKbRoot ?? join(homedir(), '.hupu-kb')
  const dbPath = options.dbPath ?? join(hupuKbRoot, 'chroma_db/chroma.sqlite3')
  const codeRoot = options.codeRoot ?? firstScanRoot(resolveScanRoot(process.env.SCAN_ROOT))
  const now = options.now ?? new Date()

  const records = await readRecordsIfAvailable(dbPath)
  const audit = createKbAuditReport(records, formatDate(now))
  const [operations, aliasSummary, markdownMemories, memoryFileSet, weeklyAudits] = await Promise.all([
    readOperations(join(hupuKbRoot, 'operations.jsonl')),
    readAliasSummary(join(hupuKbRoot, 'project-aliases.json')),
    readMarkdownMemories(hupuKbRoot, codeRoot),
    readProjectMemoryFileSet(join(hupuKbRoot, 'projects')),
    readWeeklyAudits(join(hupuKbRoot, 'reports/audits')),
  ])

  return {
    generatedAt: now.toISOString(),
    dbPath,
    hupuKbRoot,
    totalRecords: records.length,
    collections: summarizeCollections(records),
    types: summarizeTypes(records),
    projects: summarizeProjects(records, memoryFileSet),
    records: summarizeRecords(records, 160),
    recentRecords: getRecentRecords(records, 8),
    operations: operations.slice(0, 12),
    aliasSummary,
    markdownMemories,
    health: summarizeAudit(audit),
    healthDetails: summarizeAuditDetails(audit),
    weeklyAudits,
  }
}

export async function findKbRecord(
  recordId: string,
  options: Pick<KbDashboardOptions, 'dbPath' | 'hupuKbRoot'> = {},
): Promise<KbRecordSummary | null> {
  const hupuKbRoot = options.hupuKbRoot ?? join(homedir(), '.hupu-kb')
  const dbPath = options.dbPath ?? join(hupuKbRoot, 'chroma_db/chroma.sqlite3')
  const records = await readRecordsIfAvailable(dbPath)
  return records.find((record) => record.id === recordId) ?? null
}

export async function searchKbRecords(
  query: string,
  options: KbDashboardOptions & { collection?: string; project?: string; offset?: number; limit?: number } = {},
): Promise<{ total: number; records: KbRecordSummary[] }> {
  const hupuKbRoot = options.hupuKbRoot ?? join(homedir(), '.hupu-kb')
  const dbPath = options.dbPath ?? join(hupuKbRoot, 'chroma_db/chroma.sqlite3')
  const records = await readRecordsIfAvailable(dbPath)
  return filterKbRecords(records, query, options)
}

export function filterKbRecords(
  records: KnowledgeRecord[], query: string,
  options: { collection?: string; project?: string; offset?: number; limit?: number } = {},
): { total: number; records: KbRecordSummary[] } {
  const needle = query.trim().toLocaleLowerCase()
  const filtered = records.filter((record) => {
    if (options.collection && record.collection !== options.collection) return false
    if (options.project && metadataText(record, 'project') !== options.project) return false
    if (!needle) return true
    return [record.id, record.document, record.collection, ...Object.values(record.metadata).map(String)]
      .some((value) => value.toLocaleLowerCase().includes(needle))
  }).sort((left, right) => metadataText(right, 'date').localeCompare(metadataText(left, 'date')) || right.id.localeCompare(left.id))
  const offset = Math.max(0, options.offset ?? 0)
  const limit = Math.min(100, Math.max(1, options.limit ?? 20))
  return {
    total: filtered.length,
    records: filtered.slice(offset, offset + limit).map((record) => ({
      collection: record.collection, id: record.id, document: record.document, metadata: record.metadata,
    })),
  }
}

async function readRecordsIfAvailable(dbPath: string): Promise<KnowledgeRecord[]> {
  // 知识库是可选集成：Chroma 数据库不存在时返回空集合，页面展示为空而不是 500。
  if (!existsSync(dbPath)) return []
  return readChromaRecords({ dbPath, collections: [...KB_COLLECTIONS] })
}

export function summarizeCollections(records: KnowledgeRecord[]): KbCollectionSummary[] {
  return KB_COLLECTIONS.map((collection) => ({
    collection,
    count: records.filter((record) => record.collection === collection).length,
  }))
}

export function summarizeTypes(records: KnowledgeRecord[]): KbTypeSummary[] {
  const map = new Map<string, number>()
  for (const record of records) {
    const type = metadataText(record, 'type') || '未标注'
    map.set(type, (map.get(type) ?? 0) + 1)
  }
  return Array.from(map.entries())
    .map(([type, count]) => ({ type, count }))
    .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type))
}

export function summarizeProjects(records: KnowledgeRecord[], memoryFileSet = new Set<string>()): KbProjectSummary[] {
  const map = new Map<string, KbProjectSummary>()

  for (const record of records) {
    const project = metadataText(record, 'project') || '未归类'
    const current = map.get(project) ?? {
      project,
      total: 0,
      byCollection: {},
      latestDate: undefined,
      hasMemoryFile: memoryFileSet.has(project),
      memoryPath: memoryFileSet.has(project) ? join(homedir(), `.hupu-kb/projects/${project}.md`) : undefined,
    }

    current.total += 1
    current.byCollection[record.collection] = (current.byCollection[record.collection] ?? 0) + 1
    const date = metadataText(record, 'date')
    if (date && (!current.latestDate || date > current.latestDate)) {
      current.latestDate = date
    }
    map.set(project, current)
  }

  return Array.from(map.values()).sort((left, right) => right.total - left.total || left.project.localeCompare(right.project))
}

export function summarizeAudit(report: KbAuditReport): KbDashboardData['health'] {
  return {
    metadataIssues: report.metadataIssues.length,
    duplicateCandidates: report.duplicateCandidates.length,
    conflictCandidates: report.conflictCandidates.length,
    staleCandidates: report.staleCandidates.length,
    weakRecords: report.weakRecords.length,
  }
}

export function summarizeAuditDetails(report: KbAuditReport): KbDashboardData['healthDetails'] {
  return {
    metadataIssues: report.metadataIssues.slice(0, 8),
    duplicateCandidates: report.duplicateCandidates.slice(0, 8),
    conflictCandidates: report.conflictCandidates.slice(0, 8),
    staleCandidates: report.staleCandidates.slice(0, 8),
    weakRecords: report.weakRecords.slice(0, 8),
  }
}

function summarizeRecords(records: KnowledgeRecord[], limit: number): KbRecordSummary[] {
  return getRecentRecords(records, limit)
}

export async function readOperations(path: string): Promise<KbOperationEntry[]> {
  if (!existsSync(path)) {
    return []
  }
  const content = await readFile(path, 'utf8')
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map(parseOperationLine)
    .filter((entry): entry is KbOperationEntry => Boolean(entry))
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp))
}

function parseOperationLine(line: string): KbOperationEntry | null {
  try {
    return JSON.parse(line) as KbOperationEntry
  } catch {
    return null
  }
}

async function readAliasSummary(path: string): Promise<KbAliasSummary> {
  if (!existsSync(path)) {
    return { aliasCount: 0, projects: [] }
  }
  const parsed = JSON.parse(await readFile(path, 'utf8')) as ProjectAliasFile
  const projects = Array.from(new Set((parsed.aliases ?? []).map((alias) => alias.project).filter(isString))).sort()
  return {
    updatedAt: parsed.updatedAt,
    defaultProject: parsed.rules?.defaultProject,
    aliasCount: parsed.aliases?.length ?? 0,
    projects,
  }
}

async function readMarkdownMemories(hupuKbRoot: string, codeRoot: string): Promise<KbMarkdownMemorySummary[]> {
  const entries = [
    { label: '全局记忆', path: join(hupuKbRoot, 'MEMORY.md') },
    { label: '用户偏好', path: join(hupuKbRoot, 'USER.md') },
    { label: '项目索引', path: join(hupuKbRoot, 'projects/INDEX.md') },
    { label: '项目目录', path: join(codeRoot, 'project-directory.md') },
    { label: 'Dashboard 文档', path: join(codeRoot, 'kb-dashboard.md') },
    { label: 'Alias 表', path: join(hupuKbRoot, 'project-aliases.md') },
  ]

  return Promise.all(
    entries.map(async (entry) => {
      if (!existsSync(entry.path)) {
        return { ...entry, exists: false }
      }
      const fileStat = await stat(entry.path)
      return { ...entry, exists: true, updatedAt: fileStat.mtime.toISOString() }
    }),
  )
}

async function readProjectMemoryFileSet(projectsDir: string): Promise<Set<string>> {
  if (!existsSync(projectsDir)) {
    return new Set()
  }
  const files = await readdir(projectsDir)
  return new Set(files.filter((file) => file.endsWith('.md')).map((file) => file.replace(/\.md$/, '')))
}

function getRecentRecords(records: KnowledgeRecord[], limit: number): KbDashboardData['recentRecords'] {
  return [...records]
    .sort((left, right) => {
      const leftDate = metadataText(left, 'date')
      const rightDate = metadataText(right, 'date')
      return rightDate.localeCompare(leftDate) || right.id.localeCompare(left.id)
    })
    .slice(0, limit)
    .map((record) => ({
      collection: record.collection,
      id: record.id,
      document: record.document.slice(0, 160),
      metadata: record.metadata,
    }))
}

function metadataText(record: KnowledgeRecord, key: string): string {
  const value = record.metadata[key]
  return typeof value === 'string' ? value : ''
}

function formatDate(value: Date): string {
  return value.toISOString().slice(0, 10)
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function resolveKbPath(path: string): string {
  return resolve(path)
}
