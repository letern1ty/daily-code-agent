import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { format, startOfWeek, addDays, subDays } from 'date-fns'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import { discoverProjects } from './discoverProjects'
import { refreshQaRecords } from './qaRecords'
import { CODEX_QA_PARSER_VERSION } from './codexQaParser'
import { resolveQaProject } from './report'
import type { QaRecord } from './types'

import { withArchiveLock, writeAtomicText } from './archiveStorage'
import { archivePaths, noteKeys, readOptionalText, sha256, verifySessionArchiveManifest } from './sessionArchiveLayout'
import type { ArchiveManifest, NoteKey, OutputKey } from './sessionArchiveLayout'

export { verifySessionArchiveManifest } from './sessionArchiveLayout'

export const SESSION_ARCHIVE_VERSION = 3

export type MemoryType = 'note' | 'decision' | 'bug' | 'api' | 'todo'

export interface MemoryCandidate {
  id: string
  collection: `${MemoryType}s` | 'notes'
  type: MemoryType
  project: string
  domain: string
  tags: string
  text: string
  sourceSessionId: string
  sourceRecordId?: string
  date?: string
  lifecycle?: 'candidate'
}

type ArchiveSection = '已验证方案' | '已完成' | '风险与待办' | '其他有效结论'

export interface ArchiveEntry {
  project: string
  record: QaRecord
  section: ArchiveSection
}

export interface ArchiveArtifacts {
  summaryMarkdown: string
  indexMarkdown: string
  factsMarkdown: string
  solutionsMarkdown: string
  facts: ArchiveFact[]
  solutions: VerifiedSolution[]
  summaryCount: number
  pendingClassificationCount: number
}

export interface ArchiveFact {
  id: string
  project: string
  fact: string
  status: 'active' | 'blocked' | 'superseded'
  asOf: string
  sourceSessionId: string
  sourceTime: string
  modifiedPaths: string[]
  confidence: 'high' | 'medium'
  verification?: string
  nextAction?: string
  supersededBy?: string
  sourceRecordId?: string
  taskState?: QaRecord['taskState']
  verificationState?: 'unverified'
}

/** 已有明确验证证据、且未出现失败或待确认信号的可复用处理结论。 */
export interface VerifiedSolution {
  id: string
  project: string
  solution: string
  verifiedAt: string
  sourceSessionId: string
  modifiedPaths: string[]
  verification: string
  applicability: string
  reuseGuard: string
}

/** 跨日期可能描述同一事项的候选；只供人工确认，绝不直接变更事实状态。 */
export interface SupersedeCandidate {
  id: string
  project: string
  previousFactId: string
  currentFactId: string
  previousStatus: ArchiveFact['status']
  currentStatus: ArchiveFact['status']
  previousFact: string
  currentFact: string
  previousAsOf: string
  currentAsOf: string
  previousSourceSessionId: string
  currentSourceSessionId: string
  score: number
  confidence: 'high' | 'medium'
  reason: string
}

export interface SessionFactSearchResult {
  fact: ArchiveFact
  score: number
}

export interface ArchiveRetentionResult {
  removedFiles: string[]
  removedBytes: number
  retentionDays: number
}

export interface ArchiveOutputSummary {
  summaryCount: number
  activeFactCount: number
  blockedFactCount: number
  supersededFactCount: number
  solutionCount: number
  pendingClassificationCount: number
  candidateCount: number
  artifactBytes: number
}

export function classifyMemoryCandidate(record: QaRecord, project: string): MemoryCandidate | undefined {
  if (record.usefulness !== 'useful' || record.sourceKind === 'subagent' || (record.taskState && record.taskState !== 'completed')) return undefined
  if (!record.userSummary.trim() || /未可靠还原用户问题/.test(record.userSummary)) return undefined
  const text = `${record.userSummary} ${record.assistantSummary}`
  const type: MemoryType | undefined = /报错|错误|异常|bug|白屏|失败|回归/i.test(text)
    ? 'bug'
    : /接口|\bapi\b|\bget\b|\bpost\b|参数|返回值/i.test(text)
      ? 'api'
      : /待办|后续|阻塞|follow.?up|需要确认/i.test(text)
        ? 'todo'
        : /技术决策|决策：|架构权衡|方案权衡|明确改为|收敛到/i.test(text)
          ? 'decision'
          : undefined
  // 每日纪要保存所有会话；向量库只保存可检索、可独立理解的明确事实，避免把泛化进度汇报膨胀为永久记忆。
  if (!type) return undefined
  const collection = `${type}s` as `${MemoryType}s`
  const stable = createHash('sha1').update(`${record.tool}:${record.sessionId}:${record.id}`).digest('hex').slice(0, 12)
  return {
    id: `${slug(project)}-${type}-${record.date}-${stable}`,
    collection,
    type,
    project,
    domain: 'Agent工作流',
    tags: `${record.tool},Agent会话,${type},${project}`,
    text: `${record.date} ${record.tool} 会话沉淀。用户诉求：${redact(record.userSummary)}。结论：${redact(record.assistantSummary)}。证据：会话 ${record.sessionId}，结束于 ${record.endedAt}。`,
    sourceSessionId: record.sessionId,
    sourceRecordId: record.id,
    date: record.date,
    lifecycle: 'candidate',
  }
}

export interface SessionArchiveResult extends Partial<Record<NoteKey | 'factAuditPath' | 'candidatePath', string>> {
  manifestPath: string
  retention: ArchiveRetentionResult
  outputSummary: ArchiveOutputSummary
  sessionCount: number
  summaryCount: number
  candidateCount: number
  syncedCount: number
  skippedCount: number
  deferredCount: number
  promotionMode: 'candidate-only'
}

export async function runDailySessionArchive(config: AgentConfig, date = localArchiveDate(config)): Promise<SessionArchiveResult> {
  if (!config.obsidianVault) throw new Error('未配置 OBSIDIAN_VAULT，知识归档功能已停用。')
  return withArchiveLock(config.dataDir, date, async () => {
    const manifestPath = join(config.dataDir, 'agent-memory', 'runs', `${date}.json`)
    const previousText = await readOptionalText(manifestPath)
    const previous: ArchiveManifest | undefined = previousText ? JSON.parse(previousText) : undefined
    // A migrated date is a sealed historical snapshot. Replaying live parsers here
    // would discard later human corrections or revive retired control messages.
    if (previous?.historicalCompaction) {
      if (!await verifySessionArchiveManifest(config, date, previous, true)) throw new Error(`历史归档 ${date} 的保留件校验失败，请按原回执核对`)
      return resultFromManifest(config, previous)
    }
    try {
      const [qa, projects] = await Promise.all([refreshQaRecords(config, date), discoverProjects(config.scanRoot)])
      const roots = config.scanRoot.split(',').map((root) => root.trim()).filter(Boolean)
      const entries: ArchiveEntry[] = []
      const rawCandidates: MemoryCandidate[] = []
      for (const record of qa.records) {
        if (record.sourceKind === 'subagent') continue
        const project = resolveQaProject(record, projects, roots) ?? '未归类'
        let section = classifyArchiveSection(record.assistantSummary)
        if (record.tool === 'codex' && section === '已验证方案') section = '已完成'
        if (record.taskState && record.taskState !== 'completed') section = '风险与待办'
        entries.push({ project, record, section })
        const candidate = classifyMemoryCandidate(record, project)
        if (candidate && !isPendingClassificationProject(project)) rawCandidates.push(candidate)
      }
      const candidates = selectMemoryCandidates(rawCandidates)
      const artifacts = buildArchiveArtifacts(date, entries, candidates.length)
      const supersedeCandidates = await loadSupersedeCandidates(config.dataDir, date, artifacts.facts)
      const manifestOnly = !artifacts.summaryCount && !artifacts.facts.length && !artifacts.solutions.length &&
        !supersedeCandidates.length && !candidates.length
      if (manifestOnly && previous?.status === 'complete' && !previous.manifestOnly &&
          (previous.summaryCount || previous.candidateCount || previous.outputSummary?.pendingClassificationCount ||
           previous.outputSummary?.activeFactCount || previous.outputSummary?.blockedFactCount ||
           previous.outputSummary?.supersededFactCount || previous.outputSummary?.solutionCount || previous.outputSummary?.candidateCount)) {
        throw new Error(`来源空结果与已归档内容冲突，已保留成功回执：${date}`)
      }
      const counts: Record<NoteKey, number> = {
        notePath: artifacts.summaryCount, indexPath: manifestOnly ? 0 : entries.length, factPath: artifacts.facts.length,
        solutionPath: artifacts.solutions.length, supersedeCandidatePath: supersedeCandidates.length,
      }
      const emptyNotes = noteKeys.filter(key => counts[key] === 0)
      const output = new Map<OutputKey, string>()
      const markdown: Record<NoteKey, string> = {
        notePath: artifacts.summaryMarkdown, indexPath: artifacts.indexMarkdown, factPath: artifacts.factsMarkdown,
        solutionPath: artifacts.solutionsMarkdown, supersedeCandidatePath: renderSupersedeCandidates(date, supersedeCandidates),
      }
      for (const key of noteKeys) if (counts[key]) output.set(key, markdown[key])
      if (!manifestOnly) {
        const json = (value: object) => JSON.stringify({ date, ...value }, null, 2)
        output.set('factAuditPath', json({ facts: artifacts.facts }))
        output.set('facts', json({ facts: artifacts.facts.filter(f => f.status === 'active' || f.status === 'blocked') }))
        output.set('solutions', json({ solutions: artifacts.solutions }))
        output.set('supersedeData', json({ candidates: supersedeCandidates }))
        output.set('candidatePath', json({ version: 2, mode: 'candidate-only', candidates }))
      }
      const paths = archivePaths(config, date)
      const artifactBytes = [...output.values()].reduce((size, text) => size + Buffer.byteLength(text), 0)
      const sourceReferences = manifestOnly ? qa.records.map(record => ({
        tool: record.tool, sessionId: record.sessionId, recordId: record.id, sourcePath: record.sourcePath,
        endedAt: record.endedAt, project: resolveQaProject(record, projects, roots) ?? '未归类', excluded: record.sourceKind === 'subagent',
        ...(record.sourceLine !== undefined ? { sourceLine: record.sourceLine } : {}),
      })) : undefined
      if (manifestOnly && previous?.manifestOnly && previous.sessionCount && !sourceReferences?.length) {
        throw new Error(`来源缺失与已记录的会话指针冲突，已保留成功回执：${date}`)
      }
      const manifest = {
        date, version: SESSION_ARCHIVE_VERSION, parserVersion: CODEX_QA_PARSER_VERSION, status: 'complete',
        promotionMode: 'candidate-only', completedAt: new Date().toISOString(), archiveLayout: 'compact-v1',
        emptyNotes, manifestOnly, sessionCount: qa.records.length, includedSessionCount: entries.length,
        excludedSessionCount: qa.records.length - entries.length, ...(sourceReferences ? { sourceReferences } : {}),
        summaryCount: artifacts.summaryCount, candidateCount: candidates.length,
        outcomes: candidates.map(candidate => ({ id: candidate.id, status: 'deferred', reason: '待核验候选，未提交永久库' })),
        ...Object.fromEntries([...noteKeys, 'candidatePath', 'factAuditPath'].filter(key => output.has(key as OutputKey))
          .map(key => [key, paths[key as OutputKey]])),
        files: [...output].map(([key, content]) => ({ path: paths[key], sha256: sha256(content) })),
        retention: { removedFiles: [], removedBytes: 0, retentionDays: config.archiveTransientRetentionDays ?? 30 },
        outputSummary: buildArchiveOutputSummary(artifacts, supersedeCandidates.length, artifactBytes),
      }
      // Read every existing target before changing any. An empty result may never
      // silently unlink previous evidence (including a hand-edited Markdown file).
      const changeSet: Array<{ path: string; content: string; before?: string }> = []
      for (const key of Object.keys(paths) as OutputKey[]) {
        const path = paths[key]
        const before = await readOptionalText(path)
        const content = output.get(key)
        if (before === content) continue
        if (content === undefined) throw new Error(`归档已有文件与当天空结果冲突，已保留：${path}`)
        const recorded = previous?.files?.find(f => f.path === path)
        if (before !== undefined) {
          if (!recorded) throw new Error(`既有文件未经回执登记，与归档输出冲突，已保留：${path}`)
          if (sha256(before) !== recorded.sha256 && (path.endsWith('.md') || sha256(content) !== recorded.sha256)) {
            throw new Error(`归档文件经过修改，与回执冲突，已保留原文件：${path}`)
          }
        }
        changeSet.push({ path, content, before })
      }
      const written: typeof changeSet = []
      try {
        for (const item of changeSet) {
          if (await readOptionalText(item.path) !== item.before) throw new Error(`归档文件在写入前被修改：${item.path}`)
          await writeAtomicText(item.path, item.content)
          written.push(item)
        }
        if (!await verifySessionArchiveManifest(config, date, manifest, true)) throw new Error(`归档产物复验失败：${date}`)
        if (written.length || JSON.stringify({ ...manifest, completedAt: previous?.completedAt }) !== JSON.stringify(previous)) {
          await writeRunManifest(config, date, manifest)
        }
      } catch (error) {
        for (const item of written.reverse()) {
          if (await readOptionalText(item.path) !== item.content) continue
          if (item.before === undefined) await rm(item.path)
          else await writeAtomicText(item.path, item.before)
        }
        throw error
      }
      return resultFromManifest(config, manifest)
    } catch (error) {
      if (!previous || previous.status === 'failed') await writeRunManifest(config, date, {
        version: SESSION_ARCHIVE_VERSION, status: 'failed', promotionMode: 'candidate-only',
        failedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  })
}

function resultFromManifest(config: AgentConfig, m: ArchiveManifest): SessionArchiveResult {
  const result: SessionArchiveResult = {
    manifestPath: join(config.dataDir, 'agent-memory', 'runs', `${m.date}.json`),
    sessionCount: m.sessionCount, summaryCount: m.summaryCount ?? 0, candidateCount: m.candidateCount,
    syncedCount: 0, skippedCount: 0, deferredCount: m.historicalCompaction ? 0 : m.candidateCount, promotionMode: 'candidate-only',
    retention: m.retention ?? { removedFiles: [], removedBytes: 0, retentionDays: config.archiveTransientRetentionDays ?? 30 },
    outputSummary: m.outputSummary ?? {
      summaryCount: m.summaryCount ?? 0, activeFactCount: 0, blockedFactCount: 0, supersededFactCount: 0,
      solutionCount: 0, pendingClassificationCount: 0, candidateCount: 0, artifactBytes: 0,
    },
  }
  for (const key of [...noteKeys, 'factAuditPath', 'candidatePath'] as const) if (m[key]) result[key] = m[key]
  return result
}

function localArchiveDate(config: AgentConfig): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

export async function isSessionArchiveComplete(config: AgentConfig, date: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await readFile(join(config.dataDir, 'agent-memory', 'runs', `${date}.json`), 'utf8'))
    return await verifySessionArchiveManifest(config, date, manifest, true)
  } catch { return false }
}

/** 补齐近期缺失的会话归档；与日报自愈并行使用，避免只补日报而漏掉事实与会话索引。 */
export async function healMissingSessionArchives(
  config: AgentConfig,
  days = 7,
): Promise<Array<{ date: string; archived: boolean }>> {
  const today = localArchiveDate(config)
  const results: Array<{ date: string; archived: boolean }> = []
  let startedOn = ''
  try {
    const policy = JSON.parse(await readFile(join(config.dataDir, 'agent-memory', 'policy.json'), 'utf8')) as { startedOn?: string }
    startedOn = policy.startedOn ?? ''
  } catch { /* 未设置切换日期时继续按完整性检查补偿。 */ }
  for (let offset = 1; offset <= Math.min(31, Math.max(1, days)); offset += 1) {
    const date = format(subDays(new Date(`${today}T12:00:00`), offset), 'yyyy-MM-dd')
    if (startedOn && date < startedOn) continue
    if (await isSessionArchiveComplete(config, date)) continue
    try {
      await runDailySessionArchive(config, date)
      results.push({ date, archived: true })
    } catch (error) {
      console.warn(`[daily-code-agent] archive heal ${date} failed:`, error instanceof Error ? error.message : error)
      results.push({ date, archived: false })
    }
  }
  return results
}

/** 清理可再生成的原始/审计层，避免每日归档无限膨胀；最终事实和已验证方案不在清理范围。 */
export async function pruneTransientArchiveArtifacts(config: AgentConfig, date: string): Promise<ArchiveRetentionResult> {
  const retentionDays = config.archiveTransientRetentionDays ?? 30
  const cutoff = format(subDays(new Date(`${date}T00:00:00`), retentionDays), 'yyyy-MM-dd')
  const vault = config.obsidianVault ?? join(homedir(), 'Documents/Obsidian Vault')
  const targets = [
    { dir: join(config.dataDir, 'agent-memory', 'facts'), matches: (file: string) => /^(\d{4}-\d{2}-\d{2})\.audit\.json$/.exec(file)?.[1] },
    { dir: join(config.dataDir, 'agent-memory', 'supersede-candidates'), matches: (file: string) => /^(\d{4}-\d{2}-\d{2})\.json$/.exec(file)?.[1] },
    { dir: join(vault, '30 经验沉淀', '会话纪要'), matches: (file: string) => /^(\d{4}-\d{2}-\d{2})-全项目-Agent会话索引\.md$/.exec(file)?.[1] },
  ]
  const removedFiles: string[] = []
  let removedBytes = 0
  for (const target of targets) {
    let files: string[]
    try {
      files = await readdir(target.dir)
    } catch {
      continue
    }
    await Promise.all(files.map(async (file) => {
      const fileDate = target.matches(file)
      if (!fileDate || fileDate >= cutoff) return
      const path = join(target.dir, file)
      try {
        const fileStat = await stat(path)
        await rm(path)
        removedFiles.push(path)
        removedBytes += fileStat.size
      } catch {
        // 清理失败不能影响当日主产物；下次归档会再次尝试。
      }
    }))
  }
  return { removedFiles: removedFiles.sort(), removedBytes, retentionDays }
}

function buildArchiveOutputSummary(artifacts: ArchiveArtifacts, candidateCount: number, artifactBytes: number): ArchiveOutputSummary {
  return {
    summaryCount: artifacts.summaryCount,
    activeFactCount: artifacts.facts.filter((fact) => fact.status === 'active').length,
    blockedFactCount: artifacts.facts.filter((fact) => fact.status === 'blocked').length,
    supersededFactCount: artifacts.facts.filter((fact) => fact.status === 'superseded').length,
    solutionCount: artifacts.solutions.length,
    pendingClassificationCount: artifacts.pendingClassificationCount,
    candidateCount,
    artifactBytes,
  }
}

export async function runWeeklyKnowledgeReview(config: AgentConfig, dateInWeek = format(new Date(), 'yyyy-MM-dd')): Promise<{ path: string }> {
  if (!config.obsidianVault) throw new Error('未配置 OBSIDIAN_VAULT，知识复盘功能已停用。')
  const monday = startOfWeek(new Date(`${dateInWeek}T12:00:00`), { weekStartsOn: 1 })
  const dates = Array.from({ length: 7 }, (_, index) => format(addDays(monday, index), 'yyyy-MM-dd'))
  const runDir = join(config.dataDir, 'agent-memory', 'runs')
  const runs = await Promise.all(dates.map(async (date) => {
    try { return JSON.parse(await readFile(join(runDir, `${date}.json`), 'utf8')) as { sessionCount?: number; candidateCount?: number; outcomes?: string[] } } catch { return {} }
  }))
  const sessions = runs.reduce((sum, run) => sum + (run.sessionCount ?? 0), 0)
  const candidates = runs.reduce((sum, run) => sum + (run.candidateCount ?? 0), 0)
  const synced = runs.reduce((sum, run) => sum + (run.outcomes ?? []).filter((item) => item === 'synced').length, 0)
  const vault = config.obsidianVault ?? join(homedir(), 'Documents/Obsidian Vault')
  const path = join(vault, '00 索引', '周度复盘', `${format(monday, 'yyyy-MM-dd')}-知识库周度复盘.md`)
  await mkdir(join(vault, '00 索引', '周度复盘'), { recursive: true })
  await writeAtomicText(path, `---\ntype: note\nproject: 通用\ndomain: 知识库基建\nstatus: active\ndate: ${format(new Date(), 'yyyy-MM-dd')}\ntags: [知识库, 周度复盘, Agent会话]\nsource: manual\n---\n\n# 知识库周度复盘 ${format(monday, 'yyyy-MM-dd')} ~ ${dates[6]}\n\n## 本周会话归档\n\n- 会话记录：${sessions}\n- 原子记忆候选：${candidates}\n- 已同步 hupu-kb：${synced}\n\n## 必做复盘\n\n- [ ] 抽查至少 10 条项目归属，确认修改文件优先于 cwd。\n- [ ] 检查无来源会话 ID、未归类项目和低置信候选。\n- [ ] 合并重复记忆；已完成待办改为 resolved 或 archived。\n- [ ] 将跨项目重复两次以上的经验列为知识条目或 Skill 候选。\n`, 'utf8')
  return { path }
}

/** 每项目每类型最多保留三条最新、文本不同的高信号候选；完整会话仍全部保留在日报。 */
export function selectMemoryCandidates(candidates: MemoryCandidate[]): MemoryCandidate[] {
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  return candidates.filter((candidate) => {
    const fingerprint = createHash('sha1').update(candidate.text.replace(/\s+/g, ' ').trim()).digest('hex')
    if (seen.has(fingerprint)) return false
    seen.add(fingerprint)
    const key = `${candidate.project}:${candidate.type}`
    const count = counts.get(key) ?? 0
    if (count >= 3) return false
    counts.set(key, count + 1)
    return true
  })
}

export function buildArchiveArtifacts(date: string, entries: ArchiveEntry[], candidateCount: number): ArchiveArtifacts {
  const indexGroups = groupArchiveEntries(entries)
  const readableRaw = entries.filter((entry) => isReadableArchiveEntry(entry.record))
  const readable = dedupeArchiveEntries(readableRaw)
  const mainEntries = readable.filter((entry) => !isPendingClassificationProject(entry.project))
  const pendingEntries = readable.filter((entry) => isPendingClassificationProject(entry.project))
  const facts = buildArchiveFacts(date, readableRaw.filter((entry) => !isPendingClassificationProject(entry.project)))
  const solutions = buildVerifiedSolutions(date, mainEntries)
  const summaryGroups = groupArchiveEntries(mainEntries)
  const summarySections = Array.from(summaryGroups.entries())
    .sort(([left], [right]) => left.localeCompare(right, 'zh-CN'))
    .map(([project, projectEntries]) => renderProjectSummary(project, projectEntries))

  if (pendingEntries.length) {
    summarySections.push(renderPendingClassification(pendingEntries))
  }

  const indexSections = Array.from(indexGroups.entries())
    .sort(([left], [right]) => left.localeCompare(right, 'zh-CN'))
    .map(([project, projectEntries]) => {
      const bullets = projectEntries.map((entry) => renderIndexEntry(entry.record))
      return `## ${project}\n\n${bullets.length ? bullets.join('\n') : '- 当日无会话记录。'}`
    })

  return {
    summaryMarkdown: [
      '---',
      'type: note',
      'project: 通用',
      'domain: Agent工作流',
      'status: active',
      `date: ${date}`,
      'tags: [Agent会话, 每日纪要, AI可读, Codex, Claude-Code, OpenCode]',
      'source: generated',
      '---',
      '',
      `# ${date} 全项目 Agent 沟通纪要`,
      '',
      `- 原始会话记录：${entries.length}`,
      `- 可读最终结论：${readable.length}`,
      `- 待人工归属：${pendingEntries.length}`,
      `- 原子记忆候选：${candidateCount}`,
      ...(entries.length ? ['- 原始逐条会话见同日期《全项目-Agent会话索引》。'] : []),
      '- 本纪要与事实卡仅表示来源记录；助手自述尚未独立核验，候选未写入永久知识库。',
      ...(solutions.length ? ['- 可复用且已验证的处理方案见同日期《全项目-Agent已验证解决方案》；跨项目或跨环境复用前仍需复验。'] : []),
      '',
      summarySections.join('\n\n') || '当日无可读会话结论。',
      '',
    ].join('\n'),
    indexMarkdown: [
      '---',
      'type: note',
      'project: 通用',
      'domain: Agent工作流',
      'status: active',
      `date: ${date}`,
      'tags: [Agent会话, 原始索引, Codex, Claude-Code, OpenCode]',
      'source: generated',
      '---',
      '',
      `# ${date} 全项目 Agent 会话索引`,
      '',
      '- 本文件保留全部原始会话摘要，仅用于审计和下钻；请不要作为默认 AI 检索语料。',
      '',
      indexSections.join('\n\n') || '当日无会话记录。',
      '',
    ].join('\n'),
    factsMarkdown: renderFactsMarkdown(date, facts),
    solutionsMarkdown: renderVerifiedSolutionsMarkdown(date, solutions),
    facts,
    solutions,
    summaryCount: readable.length,
    pendingClassificationCount: pendingEntries.length,
  }
}

async function loadSupersedeCandidates(dataDir: string, date: string, currentFacts: ArchiveFact[]): Promise<SupersedeCandidate[]> {
  const factsDir = join(dataDir, 'agent-memory', 'facts')
  let files: string[]
  try {
    files = await readdir(factsDir)
  } catch {
    return []
  }
  const historicalFacts = (await Promise.all(files
    .filter((file) => /^\d{4}-\d{2}-\d{2}\.audit\.json$/.test(file) && !file.startsWith(`${date}.`))
    .map(async (file) => {
      try {
        const payload = JSON.parse(await readFile(join(factsDir, file), 'utf8')) as { facts?: ArchiveFact[] }
        return payload.facts ?? []
      } catch {
        return []
      }
    }))).flat()
  return buildSupersedeCandidates(date, currentFacts, historicalFacts)
}

function renderSupersedeCandidates(date: string, candidates: SupersedeCandidate[]): string {
  return [
    '---',
    'type: note',
    'project: 通用',
    'domain: Agent工作流',
    'status: review_required',
    `date: ${date}`,
    'tags: [Agent会话, 事实替代候选, 人工确认]',
    'source: generated',
    '---',
    '',
    `# ${date} 全项目 Agent 事实替代候选`,
    '',
    '- 本文件只提供人工确认候选，不会自动修改任何事实的 `active`、`blocked` 或 `superseded` 状态。',
    '- 仅在同项目、共享修改路径且文本相似度达到阈值时生成候选；同一来源会话只能提高置信度，不能单独成立。',
    `- 候选数：${candidates.length}。`,
    '',
    ...(candidates.length ? candidates.map((candidate) => [
      `## ${candidate.id}`,
      '',
      `- project: ${candidate.project}`,
      `- previousFactId: ${candidate.previousFactId}`,
      `- currentFactId: ${candidate.currentFactId}`,
      `- previousStatus: ${candidate.previousStatus}`,
      `- currentStatus: ${candidate.currentStatus}`,
      `- previousAsOf: ${candidate.previousAsOf}`,
      `- currentAsOf: ${candidate.currentAsOf}`,
      `- previousSourceSessionId: \`${candidate.previousSourceSessionId}\``,
      `- currentSourceSessionId: \`${candidate.currentSourceSessionId}\``,
      `- previousFact: ${candidate.previousFact}`,
      `- currentFact: ${candidate.currentFact}`,
      `- confidence: ${candidate.confidence}`,
      `- score: ${candidate.score.toFixed(2)}`,
      `- reason: ${candidate.reason}`,
      '- action: 人工核对来源会话与修改路径；确认是同一事实的新状态后，才在治理流程中标记旧事实为 superseded。',
      '',
    ].join('\n')) : ['当日没有达到候选阈值的跨日期事实。']),
  ].join('\n')

}

export function buildSupersedeCandidates(date: string, currentFacts: ArchiveFact[], historicalFacts: ArchiveFact[]): SupersedeCandidate[] {
  const candidates: SupersedeCandidate[] = []
  for (const current of currentFacts.filter((fact) => fact.status === 'active' || fact.status === 'blocked')) {
    const matched = historicalFacts
      .filter((previous) => previous.project === current.project && (previous.status === 'active' || previous.status === 'blocked'))
      .filter((previous) => previous.asOf < current.asOf && previous.id !== current.id)
      .map((previous) => createSupersedeCandidate(date, previous, current))
      .filter((candidate): candidate is SupersedeCandidate => Boolean(candidate))
      .sort((left, right) => right.score - left.score)
    if (matched[0]) candidates.push(matched[0])
  }
  return candidates.sort((left, right) => right.score - left.score)
}

/** 默认读取 facts/YYYY-MM-DD.json；审计文件和 superseded 事实不参与检索。 */
export async function searchSessionFacts(dataDir: string, query: string, project?: string, limit = 3): Promise<SessionFactSearchResult[]> {
  const factsDir = join(dataDir, 'agent-memory', 'facts')
  let files: string[]
  try {
    files = await readdir(factsDir)
  } catch {
    return []
  }
  const facts = (await Promise.all(files
    .filter((file) => /^\d{4}-\d{2}-\d{2}\.json$/.test(file))
    .map(async (file) => {
      try {
        const payload = JSON.parse(await readFile(join(factsDir, file), 'utf8')) as { facts?: ArchiveFact[] }
        return payload.facts ?? []
      } catch {
        return []
      }
    }))).flat()
  return rankSessionFacts(query, facts, project, limit)
}

export function rankSessionFacts(query: string, facts: ArchiveFact[], project?: string, limit = 3): SessionFactSearchResult[] {
  const latestBySession = new Map<string, ArchiveFact>()
  for (const fact of facts
    .filter((fact) => (fact.status === 'active' || fact.status === 'blocked') && (!project || fact.project === project))
  ) {
    const key = fact.sourceRecordId ? `${fact.project}:${fact.sourceRecordId}` : fact.id
    const previous = latestBySession.get(key)
    if (!previous || fact.asOf > previous.asOf) latestBySession.set(key, fact)
  }
  return Array.from(latestBySession.values())
    .map((fact) => ({ fact, score: factSimilarity(query, fact.fact) }))
    .filter((result) => result.score > 0)
    .sort((left, right) => right.score - left.score || right.fact.asOf.localeCompare(left.fact.asOf))
    .slice(0, Math.max(1, limit))
}

function createSupersedeCandidate(date: string, previous: ArchiveFact, current: ArchiveFact): SupersedeCandidate | undefined {
  if (normalizeArchiveText(previous.fact) === normalizeArchiveText(current.fact)) return undefined
  if (previous.status === current.status && factSimilarity(previous.fact, current.fact) < 0.72) return undefined
  const sameSession = Boolean(previous.sourceSessionId) && previous.sourceSessionId === current.sourceSessionId
  const sharedPaths = previous.modifiedPaths.filter((path) => current.modifiedPaths.includes(path))
  const similarity = factSimilarity(previous.fact, current.fact)
  const sameSessionWithEvidence = sameSession && sharedPaths.length > 0 && similarity >= 0.35
  if (!sameSessionWithEvidence && !(sharedPaths.length > 0 && similarity >= 0.72)) return undefined
  const score = sameSessionWithEvidence
    ? Math.min(1, 0.86 + sharedPaths.length * 0.04 + similarity * 0.12)
    : Math.min(0.99, 0.72 + sharedPaths.length * 0.04 + similarity * 0.12)
  const reason = sameSessionWithEvidence
    ? `同项目、来源会话相同${sharedPaths.length ? `，共享修改路径 ${sharedPaths.slice(0, 3).join('、')}` : `，文本相似度 ${similarity.toFixed(2)}`}。`
    : `同项目、共享修改路径 ${sharedPaths.slice(0, 3).join('、')}，文本相似度 ${similarity.toFixed(2)}。`
  const stable = createHash('sha1').update(`${date}:${previous.id}:${current.id}`).digest('hex').slice(0, 12)
  return {
    id: `agent-supersede-candidate-${date}-${stable}`,
    project: current.project,
    previousFactId: previous.id,
    currentFactId: current.id,
    previousStatus: previous.status,
    currentStatus: current.status,
    previousFact: previous.fact,
    currentFact: current.fact,
    previousAsOf: previous.asOf,
    currentAsOf: current.asOf,
    previousSourceSessionId: previous.sourceSessionId,
    currentSourceSessionId: current.sourceSessionId,
    score,
    confidence: sameSessionWithEvidence ? 'high' : 'medium',
    reason,
  }
}

function factSimilarity(left: string, right: string): number {
  const leftTerms = factTerms(left)
  const rightTerms = factTerms(right)
  if (!leftTerms.size || !rightTerms.size) return 0
  const overlap = [...leftTerms].filter((term) => rightTerms.has(term)).length
  return overlap / new Set([...leftTerms, ...rightTerms]).size
}

function factTerms(value: string): Set<string> {
  const compact = value.toLowerCase().replace(/[^\u4e00-\u9fff\w]+/g, '')
  const terms = new Set<string>()
  for (let index = 0; index < compact.length - 1; index += 1) terms.add(compact.slice(index, index + 2))
  return terms
}

function groupArchiveEntries(entries: ArchiveEntry[]): Map<string, ArchiveEntry[]> {
  const groups = new Map<string, ArchiveEntry[]>()
  for (const entry of entries) {
    const projectEntries = groups.get(entry.project) ?? []
    projectEntries.push(entry)
    groups.set(entry.project, projectEntries)
  }
  return groups
}

function isReadableArchiveEntry(record: QaRecord): boolean {
  if (record.sourceKind === 'subagent' || !record.includedInReport || record.usefulness !== 'useful') {
    return false
  }
  const text = record.assistantSummary.trim()
  return Boolean(text) && !/^(new session\b|你好！有什么想一起处理|codex 任务结束，但未读取到助手结论)/i.test(text)
}

function dedupeArchiveEntries(entries: ArchiveEntry[]): ArchiveEntry[] {
  const selected = new Map<string, ArchiveEntry>()
  for (const entry of entries) {
    const key = archiveDedupKey(entry)
    const previous = selected.get(key)
    selected.set(key, previous ? selectPreferredArchiveEntry(previous, entry) : entry)
  }
  return Array.from(selected.values()).sort((left, right) => right.record.endedAt.localeCompare(left.record.endedAt))
}

function selectPreferredArchiveEntry(current: ArchiveEntry, candidate: ArchiveEntry): ArchiveEntry {
  return candidate.record.endedAt > current.record.endedAt ? candidate : current
}

function buildArchiveFacts(date: string, entries: ArchiveEntry[]): ArchiveFact[] {
  const groups = new Map<string, ArchiveEntry[]>()
  for (const entry of entries) {
    const key = archiveDedupKey(entry)
    const group = groups.get(key) ?? []
    group.push(entry)
    groups.set(key, group)
  }
  const facts: ArchiveFact[] = []
  for (const group of groups.values()) {
    const ordered = [...group].sort((left, right) => right.record.endedAt.localeCompare(left.record.endedAt))
    const latest = group.reduce((selected, entry) => selectPreferredArchiveEntry(selected, entry))
    const latestId = factId(date, latest)
    for (const entry of ordered) {
      const isLatest = entry === latest
      const verification = extractVerification(entry.record.assistantSummary)
      facts.push({
        id: factId(date, entry),
        project: entry.project,
        fact: redact(entry.record.assistantSummary),
        status: isLatest ? (entry.section === '风险与待办' ? 'blocked' : 'active') : 'superseded',
        asOf: entry.record.endedAt,
        sourceSessionId: entry.record.sessionId,
        sourceTime: entry.record.endedAt,
        modifiedPaths: entry.record.modifiedPaths?.slice(0, 10) ?? [],
        confidence: 'medium',
        sourceRecordId: entry.record.id,
        taskState: entry.record.taskState,
        verificationState: 'unverified',
        verification: verification || undefined,
        nextAction: entry.section === '风险与待办' ? '查看来源会话并继续处理。' : undefined,
        supersededBy: isLatest ? undefined : latestId,
      })
    }
  }
  return facts.sort((left, right) => right.asOf.localeCompare(left.asOf))
}

function buildVerifiedSolutions(date: string, entries: ArchiveEntry[]): VerifiedSolution[] {
  const seen = new Set<string>()
  return entries
    .filter((entry) => entry.record.tool !== 'codex' && entry.section === '已验证方案' && isReusableSolution(entry.record.assistantSummary))
    .filter((entry) => {
      const key = `${entry.project}:${normalizeArchiveText(entry.record.assistantSummary)}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .map((entry) => ({
      id: solutionId(date, entry),
      project: entry.project,
      solution: redact(entry.record.assistantSummary),
      verifiedAt: entry.record.endedAt,
      sourceSessionId: entry.record.sessionId,
      modifiedPaths: entry.record.modifiedPaths?.slice(0, 10) ?? [],
      verification: extractVerification(entry.record.assistantSummary),
      applicability: '仅适用于来源项目、来源会话描述的问题和记录的修改路径。',
      reuseGuard: '跨项目、跨环境或依赖版本变化后，必须重新验证；不可把本条视为通用结论。',
    }))
}

function archiveDedupKey(entry: ArchiveEntry): string {
  return `${entry.project}:${entry.record.tool}:${entry.record.id}`
}

function factId(date: string, entry: ArchiveEntry): string {
  const stable = createHash('sha1').update(`${entry.project}:${entry.record.tool}:${entry.record.sessionId}:${entry.record.id}`).digest('hex').slice(0, 12)
  return `agent-fact-${date}-${stable}`
}

function solutionId(date: string, entry: ArchiveEntry): string {
  const stable = createHash('sha1').update(`solution:${entry.project}:${entry.record.tool}:${entry.record.sessionId}:${entry.record.id}`).digest('hex').slice(0, 12)
  return `agent-solution-${date}-${stable}`
}

function extractVerification(text: string): string {
  const matches = text.match(/(?:构建通过|测试通过|回归通过|验证通过|已验证|实测(?:通过|正常)?|健康检查.*正常|已确认.*(?:正常|可用))/gi)
  return matches ? Array.from(new Set(matches)).join('；') : ''
}

function renderFactsMarkdown(date: string, facts: ArchiveFact[]): string {
  const activeFacts = facts.filter((fact) => fact.status === 'active' || fact.status === 'blocked')
  return [
    '---',
    'type: note',
    'project: 通用',
    'domain: Agent工作流',
    'status: active',
    `date: ${date}`,
    'tags: [Agent会话, AI事实卡片, 可检索]',
    'source: generated',
    '---',
    '',
    `# ${date} 全项目 Agent 事实卡片`,
    '',
    '- AI 默认只读取 `active` 和 `blocked` 事实；`superseded` 仅用于审计，不作为默认检索结果。',
    `- 当前有效事实：${activeFacts.length}；历史替代事实：${facts.length - activeFacts.length}。`,
    '',
    ...activeFacts.map((fact) => [
      `## ${fact.id}`,
      '',
      `- project: ${fact.project}`,
      `- status: ${fact.status}`,
      `- fact: ${fact.fact}`,
      `- asOf: ${fact.asOf}`,
      `- sourceSessionId: \`${fact.sourceSessionId}\``,
      `- confidence: ${fact.confidence}`,
      fact.verification ? `- verification: ${fact.verification}` : undefined,
      fact.modifiedPaths.length ? `- modifiedPaths: ${fact.modifiedPaths.join('、')}` : undefined,
      fact.nextAction ? `- nextAction: ${fact.nextAction}` : undefined,
      fact.supersededBy ? `- supersededBy: ${fact.supersededBy}` : undefined,
      '',
    ].filter(Boolean).join('\n')),
  ].join('\n')
}

function renderVerifiedSolutionsMarkdown(date: string, solutions: VerifiedSolution[]): string {
  return [
    '---',
    'type: note',
    'project: 通用',
    'domain: Agent工作流',
    'status: active',
    `date: ${date}`,
    'tags: [Agent会话, 已验证解决方案, 可复用, AI可读]',
    'source: generated',
    '---',
    '',
    `# ${date} 全项目 Agent 已验证解决方案`,
    '',
    '- 收录条件：存在构建、测试、回归或实测等验证证据；同时不存在失败、阻塞、风险或待确认信号。',
    '- 使用规则：优先参考同项目、相同问题和相近修改路径的方案；跨环境复用必须重新验证。',
    `- 当日可复用方案：${solutions.length}。`,
    '',
    ...(solutions.length ? solutions.map((solution) => [
      `## ${solution.id}`,
      '',
      `- project: ${solution.project}`,
      `- solution: ${solution.solution}`,
      `- verifiedAt: ${solution.verifiedAt}`,
      `- sourceSessionId: \`${solution.sourceSessionId}\``,
      `- verification: ${solution.verification}`,
      solution.modifiedPaths.length ? `- modifiedPaths: ${solution.modifiedPaths.join('、')}` : undefined,
      `- applicability: ${solution.applicability}`,
      `- reuseGuard: ${solution.reuseGuard}`,
      '',
    ].filter(Boolean).join('\n')) : ['当日没有满足收录条件的可复用方案。']),
  ].join('\n')
}

function normalizeArchiveText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase()
}

function isPendingClassificationProject(project: string): boolean {
  return project === '未归类' || /^tmp[._-]/i.test(project)
}

function classifyArchiveSection(text: string): ArchiveSection {
  if (/阻塞|失败|无法|不能|尚未|未能|待确认|需要.*(?:确认|处理|继续)|风险/i.test(text)) {
    return '风险与待办'
  }
  if (/构建通过|测试通过|回归通过|验证通过|已验证|实测|健康检查.*正常|已确认.*(?:正常|可用)/i.test(text)) {
    return '已验证方案'
  }
  if (/已完成|完成了|已修复|修复完成|构建通过|测试通过|已部署|已提交|已推送|成功/i.test(text)) {
    return '已完成'
  }
  return '其他有效结论'
}

function isReusableSolution(text: string): boolean {
  return /修复|改为|增加|移除|回退|配置|调整|接入|替换|升级|降级|补充|处理方案/i.test(text)
    && Boolean(extractVerification(text))
    && !/阻塞|失败|无法|不能|尚未|未能|待确认|需要.*(?:确认|处理|继续)|风险/i.test(text)
}

function renderProjectSummary(project: string, entries: ArchiveEntry[]): string {
  const sections: ArchiveSection[] = ['已验证方案', '已完成', '风险与待办', '其他有效结论']
  const body = sections.flatMap((section) => {
    const sectionEntries = entries.filter((entry) => entry.section === section)
    if (!sectionEntries.length) return []
    return [`### ${section}`, ...sectionEntries.map((entry) => renderSummaryEntry(entry.record)), '']
  }).join('\n').trim()
  return `## ${project}\n\n${body}`
}

function renderPendingClassification(entries: ArchiveEntry[]): string {
  return [
    '## 待人工归属',
    '',
    '- 以下记录没有可靠项目归属，已从正式项目摘要隔离；请根据来源会话或修改路径补充归属。',
    ...entries.map((entry) => renderSummaryEntry(entry.record, entry.project)),
  ].join('\n')
}

function renderSummaryEntry(record: QaRecord, projectHint?: string): string {
  const evidence = [`${record.tool}`, `会话 \`${record.sessionId}\``, record.endedAt]
  if (record.modifiedPaths?.length) {
    evidence.push(`修改 ${record.modifiedPaths.slice(0, 3).join('、')}${record.modifiedPaths.length > 3 ? ' 等' : ''}`)
  }
  return `- ${redact(record.assistantSummary)}${projectHint ? `（原分组：${projectHint}）` : ''}\n  - 证据：${evidence.join('；')}`
}

function renderIndexEntry(record: QaRecord): string {
  const usefulness = record.includedInReport ? '有效' : `已过滤：${record.usefulnessReason}`
  return `- **${record.tool}**：${redact(record.assistantSummary)}\n  - 状态：${usefulness}；会话：\`${record.sessionId}\`；时间：${record.endedAt}`
}

async function writeRunManifest(config: AgentConfig, date: string, payload: object): Promise<void> {
  const dir = join(config.dataDir, 'agent-memory', 'runs')
  await mkdir(dir, { recursive: true })
  await writeAtomicText(join(dir, `${date}.json`), JSON.stringify({ date, ...payload }, null, 2), 'utf8')
}

function slug(value: string): string { return value.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unclassified' }

function redact(value: string): string {
  return value
    .replace(/\b(?:OPENAI|ANTHROPIC|GITHUB|TOKENHUB|LLM)_[A-Z0-9_]*?(?:KEY|TOKEN|SECRET)[A-Z0-9_]*\b/gi, '[已脱敏环境变量]')
    .replace(/\b(sk|pk|rk|AKIA)[-_a-zA-Z0-9]{16,}\b/g, '[已脱敏密钥]')
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[已脱敏令牌]')
    .replace(/(authorization|cookie|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[已脱敏]')
}
