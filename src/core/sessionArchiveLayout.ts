import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import { CODEX_QA_PARSER_VERSION } from './codexQaParser'
import type { ArchiveOutputSummary, ArchiveRetentionResult } from './sessionArchive'
import type { QaTool } from './types'

export const noteKeys = ['notePath', 'indexPath', 'factPath', 'solutionPath', 'supersedeCandidatePath'] as const
export type NoteKey = typeof noteKeys[number]
export type OutputKey = NoteKey | 'candidatePath' | 'factAuditPath' | 'facts' | 'solutions' | 'supersedeData'
export type FileDigest = { path: string; sha256: string }
export interface SourceReference {
  tool: QaTool
  sessionId: string
  recordId: string
  sourcePath: string
  sourceLine?: number
  endedAt: string
  project: string
  excluded: boolean
}

export interface ArchiveManifest extends Partial<Record<NoteKey | 'candidatePath' | 'factAuditPath', string>> {
  date: string
  version?: number
  parserVersion?: number
  status?: string
  archiveLayout?: string
  historicalCompaction?: boolean
  manifestOnly?: boolean
  emptyNotes?: NoteKey[]
  files?: FileDigest[]
  retainedFiles?: FileDigest[]
  sessionCount: number
  includedSessionCount?: number
  excludedSessionCount?: number
  sourceReferences?: SourceReference[]
  outcomes?: { id: string; status: string }[]
  completedAt?: string
  summaryCount?: number
  candidateCount: number
  outputSummary?: ArchiveOutputSummary
  retention?: ArchiveRetentionResult
}

// All allowed targets are derived from the requested day, including two machine
// collections that were not both checksummed in the earliest receipt format.
export function archivePaths(config: AgentConfig, date: string): Record<OutputKey, string> {
  const vault = join(config.obsidianVault ?? join(homedir(), 'Documents/Obsidian Vault'), '30 经验沉淀')
  const data = join(config.dataDir, 'agent-memory')
  const note = (folder: string, kind: string) => join(vault, folder, `${date}-全项目-Agent${kind}.md`)
  return {
    notePath: note('会话纪要', '沟通纪要'), indexPath: note('会话纪要', '会话索引'),
    factPath: note('会话事实', '事实卡片'), solutionPath: note('已验证解决方案', '已验证解决方案'),
    supersedeCandidatePath: note('事实替代候选', '事实替代候选'),
    candidatePath: join(data, 'candidates', `${date}.json`), factAuditPath: join(data, 'facts', `${date}.audit.json`),
    facts: join(data, 'facts', `${date}.json`), solutions: join(data, 'solutions', `${date}.json`),
    supersedeData: join(data, 'supersede-candidates', `${date}.json`),
  }
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readOptionalText(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validSourceReferences(m: ArchiveManifest): boolean {
  const refs = m.sourceReferences
  if (!Array.isArray(refs) || refs.length !== m.sessionCount) return false
  const ids = new Set<string>()
  for (const ref of refs) {
    if (!['codex', 'claude-code', 'opencode'].includes(ref.tool) || typeof ref.excluded !== 'boolean' ||
        (ref.sourceLine !== undefined && !count(ref.sourceLine)) ||
        ![ref.sessionId, ref.recordId, ref.sourcePath, ref.endedAt, ref.project].every(s => typeof s === 'string' && s.trim())) return false
    const key = JSON.stringify([ref.tool, ref.sessionId, ref.recordId])
    if (ids.has(key)) return false
    ids.add(key)
  }
  return refs.filter(ref => ref.excluded).length === m.excludedSessionCount
}

/** Verify the exact expected identities, not just a file count or internally supplied hash list. */
export async function verifySessionArchiveManifest(config: AgentConfig, date: string, m: ArchiveManifest, checkOmittedPaths = false): Promise<boolean> {
  try {
    if (m.date !== date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !count(m.sessionCount) || !count(m.candidateCount)) return false
    const paths = archivePaths(config, date)
    const compact = m.archiveLayout === 'compact-v1'
    const legacy = m.version === undefined && m.historicalCompaction === true && compact
    if (!legacy && (m.status !== 'complete' || m.parserVersion !== CODEX_QA_PARSER_VERSION || ![2, 3].includes(m.version!))) return false
    if (m.archiveLayout !== undefined && !compact || m.version === 3 && !compact) return false
    const omitted = compact ? m.emptyNotes : []
    if (!Array.isArray(omitted) || new Set(omitted).size !== omitted.length || omitted.some(k => !noteKeys.includes(k))) return false
    const summary = m.outputSummary
    if (compact && summary) {
      const counts: Record<NoteKey, number | undefined> = {
        notePath: m.summaryCount, indexPath: m.version === 3 && m.manifestOnly ? 0 : m.includedSessionCount ?? m.sessionCount,
        factPath: summary.activeFactCount + summary.blockedFactCount + summary.supersededFactCount,
        solutionPath: summary.solutionCount, supersedeCandidatePath: summary.candidateCount,
      }
      if (omitted.some(k => counts[k] !== 0)) return false
      if (m.version === 3 && (noteKeys.some(k => !count(counts[k]) || (counts[k] === 0) !== omitted.includes(k)) ||
          !count(m.includedSessionCount) || !count(m.excludedSessionCount) || m.includedSessionCount + m.excludedSessionCount !== m.sessionCount ||
          m.summaryCount! > m.includedSessionCount || !count(summary.artifactBytes) ||
          summary.summaryCount !== m.summaryCount || !count(summary.pendingClassificationCount) ||
          summary.pendingClassificationCount > m.summaryCount! ||
          ![summary.activeFactCount, summary.blockedFactCount, summary.supersededFactCount].every(count))) return false
    } else if (m.version === 3) return false
    if (m.version === 3) {
      const noResults = m.candidateCount === 0 && noteKeys.filter(k => k !== 'indexPath').every(k => omitted.includes(k))
      if (m.manifestOnly !== noResults || !Array.isArray(m.outcomes) || m.outcomes.length !== m.candidateCount) return false
      if (noResults && (!validSourceReferences(m) || !omitted.includes('indexPath'))) return false
    } else if (m.manifestOnly) return false
    const files = legacy ? m.retainedFiles : m.files
    if (!Array.isArray(files)) return false
    const expected = new Set<string>()
    for (const key of noteKeys) {
      if (omitted.includes(key)) {
        if (m[key] !== undefined) return false
      } else if (!legacy || m[key] !== undefined) {
        if (m[key] !== paths[key]) return false
        expected.add(paths[key])
      }
    }
    for (const key of ['factAuditPath', 'candidatePath'] as const) {
      if (m.manifestOnly) { if (m[key] !== undefined) return false }
      else if (!legacy || m[key] !== undefined) {
        if (m[key] !== paths[key]) return false
        expected.add(paths[key])
      }
    }
    if (!legacy && !m.manifestOnly) {
      expected.add(paths.facts)
      expected.add(paths.solutions)
      if (m.version === 3) expected.add(paths.supersedeData)
    }
    const seen = new Set<string>()
    let verifiedBytes = 0
    const legacyMachinePaths = [paths.facts, paths.solutions, paths.supersedeData]
    for (const file of files) {
      if (seen.has(file.path) || !(expected.has(file.path) || legacy && legacyMachinePaths.includes(file.path)) || !/^[0-9a-f]{64}$/.test(file.sha256)) return false
      const bytes = await readFile(file.path)
      if (sha256(bytes) !== file.sha256) return false
      verifiedBytes += bytes.length
      seen.add(file.path)
    }
    if (m.version === 3 && verifiedBytes !== summary!.artifactBytes) return false
    if (checkOmittedPaths && compact) {
      const absent: OutputKey[] = m.manifestOnly ? Object.keys(paths) as OutputKey[] : omitted
      for (const key of absent) if (await readOptionalText(paths[key]) !== undefined) return false
    }
    return [...expected].every(path => seen.has(path))
  } catch { return false }
}
