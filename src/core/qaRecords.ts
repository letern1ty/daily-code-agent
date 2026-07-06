import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { addDays, format, subDays } from 'date-fns'
import { DEFAULT_QA_RECORDS_RETENTION_DAYS, type AgentConfig } from './config'
import type { QaRecord, QaRecordsResult, QaRecordsSummary, QaTokenUsage, QaTool } from './types'

const execFileAsync = promisify(execFile)

export type { QaRecord, QaRecordsResult, QaRecordsSummary, QaTokenUsage, QaTool, QaUsefulness } from './types'

export interface RefreshQaRecordsOptions {
  codexRoot?: string
  claudeRoot?: string
  opencodeDbPath?: string
}

interface JsonRecord {
  type?: string
  timestamp?: string
  sessionId?: string
  cwd?: string
  payload?: {
    type?: string
    role?: string
    content?: unknown
    text?: string
    message?: string
    cwd?: string
    success?: boolean
    changes?: Record<string, unknown>
    info?: {
      last_token_usage?: {
        input_tokens?: number
        cached_input_tokens?: number
        output_tokens?: number
        reasoning_output_tokens?: number
        total_tokens?: number
      }
    }
  }
  message?: {
    content?: unknown
    usage?: {
      input_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
      output_tokens?: number
    }
  }
  usage?: JsonRecord['message'] extends { usage?: infer Usage } ? Usage : never
}

const emptyTokenUsage = (): QaTokenUsage => ({
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  reportedTotalTokens: 0,
  allTokens: 0,
})

export async function refreshQaRecords(
  config: AgentConfig,
  date: string,
  options: RefreshQaRecordsOptions = {},
): Promise<QaRecordsResult> {
  const window = getLocalDayWindow(date, config.timezone)
  const codexRoot = options.codexRoot ?? join(homedir(), '.codex')
  const claudeRoot = options.claudeRoot ?? join(homedir(), '.claude')
  const opencodeDbPath = options.opencodeDbPath ?? join(homedir(), '.local/share/opencode/opencode.db')
  const [existing, codexRecords, claudeRecords, opencodeRecords] = await Promise.all([
    readQaRecordFile(config, date),
    collectCodexQaRecords(codexRoot, date, window),
    collectClaudeQaRecords(claudeRoot, date, window),
    collectOpencodeQaRecords(opencodeDbPath, date, window),
  ])
  const merged = mergeRecords([...existing.records, ...codexRecords, ...claudeRecords, ...opencodeRecords])
  await writeQaRecordFile(config, date, merged)
  return buildQaRecordsResult(date, merged)
}

export async function getQaRecords(config: AgentConfig, date: string): Promise<QaRecordsResult> {
  return buildQaRecordsResult(date, (await readQaRecordFile(config, date)).records)
}

/**
 * 清理超过保留期的 qa-records 缓存文件，返回删除的文件名。
 * 历史文件仅在生成对应日期日报时被 refreshQaRecords 当缓存读写，日报和统计都不会回读，超期即可安全删除；
 * 只处理 qa-records 目录下 `YYYY-MM-DD.json` 命名的文件——.data/runs 被统计表依赖，绝不能在这里清理。
 */
export async function pruneQaRecords(config: AgentConfig, date: string): Promise<string[]> {
  const retentionDays = config.qaRecordsRetentionDays ?? DEFAULT_QA_RECORDS_RETENTION_DAYS
  const dir = join(config.dataDir, 'qa-records')
  if (!existsSync(dir)) {
    return []
  }
  const cutoff = format(subDays(new Date(`${date}T00:00:00`), retentionDays), 'yyyy-MM-dd')
  const removed: string[] = []
  for (const entry of await readdir(dir)) {
    const matched = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(entry)
    if (!matched || matched[1] >= cutoff) {
      continue
    }
    await unlink(join(dir, entry))
    removed.push(entry)
  }
  return removed.sort()
}

export function classifyQaUsefulness(
  userText: string,
  assistantText: string,
  allTokens: number,
): Pick<QaRecord, 'usefulness' | 'usefulnessReason' | 'decisionMethod' | 'evidence'> {
  const combined = `${userText}\n${assistantText}`.trim()
  if (allTokens <= 0 || !combined) {
    return {
      usefulness: 'not_useful',
      usefulnessReason: '缺少可读内容或 token 为 0',
      decisionMethod: 'rules',
      evidence: [],
    }
  }
  if (!assistantText.trim()) {
    return {
      usefulness: 'not_useful',
      usefulnessReason: '缺少助手结论摘要',
      decisionMethod: 'rules',
      evidence: extractEvidence(userText),
    }
  }
  if (/^(好的|收到|ok|OK|嗯|是的|谢谢|thanks)[。！!.\s]*$/.test(combined) || combined.length < 8) {
    return {
      usefulness: 'not_useful',
      usefulnessReason: '纯确认或寒暄，没有可复用结论',
      decisionMethod: 'rules',
      evidence: [],
    }
  }

  const usefulPatterns = [
    /修复|定位|异常|报错|错误|bug/i,
    /接口|API|GET|POST|参数|返回|鉴权|token/i,
    /技术决策|方案|架构|权衡|实现/i,
    /测试|用例|回归|构建|部署|环境|依赖|配置/i,
    /日报|记录|知识库|任务|待办|风险|后续/i,
    /新增|完成|优化|接入|更新|改造|补充/i,
  ]
  const matched = usefulPatterns.find((pattern) => pattern.test(combined))
  if (matched) {
    return {
      usefulness: 'useful',
      usefulnessReason: '命中代码、接口、决策、测试或任务相关规则',
      decisionMethod: 'rules',
      evidence: extractEvidence(combined),
    }
  }

  return {
    usefulness: 'maybe',
    usefulnessReason: '规则无法确认价值，未配置 LLM 时保守标记',
    decisionMethod: 'rules',
    evidence: extractEvidence(combined),
  }
}

async function collectCodexQaRecords(
  codexRoot: string,
  date: string,
  window: { start: Date; end: Date },
): Promise<QaRecord[]> {
  const sessionRoot = join(codexRoot, 'sessions')
  if (!existsSync(sessionRoot)) {
    return []
  }
  const records: QaRecord[] = []
  for (const sourcePath of await listFiles(sessionRoot, (path) => path.endsWith('.jsonl'))) {
    const lines = await readJsonl(sourcePath)
    let latestAssistant = ''
    let latestAssistantAt = ''
    let latestTokenUsage = emptyTokenUsage()
    let latestTokenAt = ''
    let sessionCwd: string | undefined
    let modifiedPaths: string[] = []
    const sessionModifiedPaths: string[] = []
    const fileStartIndex = records.length
    const sessionId = sourcePath.replace(codexRoot, '').replace(/^\/+/, '')

    lines.forEach((line, index) => {
      if (line.record.type === 'session_meta' && line.record.payload?.cwd) {
        sessionCwd = line.record.payload.cwd
      }
      if (
        line.record.type === 'event_msg' &&
        line.record.payload?.type === 'patch_apply_end' &&
        line.record.payload.success !== false
      ) {
        const changed = Object.keys(line.record.payload.changes ?? {})
        modifiedPaths.push(...changed)
        sessionModifiedPaths.push(...changed)
      }
      const assistantText = extractCodexAssistantText(line.record)
      if (assistantText) {
        latestAssistant = assistantText
        latestAssistantAt = line.record.timestamp ?? latestAssistantAt
      }
      const tokenUsage = extractCodexTokenUsage(line.record)
      if (tokenUsage) {
        latestTokenUsage = tokenUsage
        latestTokenAt = line.record.timestamp ?? latestTokenAt
      }
      if (line.record.type === 'event_msg' && line.record.payload?.type === 'task_complete') {
        const endedAt = line.record.timestamp ?? latestTokenAt ?? latestAssistantAt
        if (!isInWindow(endedAt, window) || (!latestAssistant && latestTokenUsage.allTokens <= 0)) {
          return
        }
        const classification = classifyQaUsefulness('', latestAssistant, latestTokenUsage.allTokens)
        records.push({
          id: createRecordId('codex', sessionId, endedAt, `${sourcePath}:${index}`),
          date,
          tool: 'codex',
          sessionId,
          sourcePath,
          cwd: sessionCwd,
          modifiedPaths: dedupePaths(modifiedPaths),
          startedAt: latestAssistantAt || latestTokenAt || endedAt,
          endedAt,
          userSummary: 'Codex 本地日志未可靠还原用户问题',
          assistantSummary: summarizeText(latestAssistant || 'Codex 任务结束，但未读取到助手结论'),
          ...classification,
          tokenUsage: latestTokenUsage,
          includedInReport: classification.usefulness === 'useful',
        })
        latestAssistant = ''
        latestTokenUsage = emptyTokenUsage()
        modifiedPaths = []
      }
    })
    backfillSessionModifiedPaths(records, fileStartIndex, sessionModifiedPaths)
  }
  return records
}

async function collectClaudeQaRecords(
  claudeRoot: string,
  date: string,
  window: { start: Date; end: Date },
): Promise<QaRecord[]> {
  const projectRoot = join(claudeRoot, 'projects')
  if (!existsSync(projectRoot)) {
    return []
  }
  const records: QaRecord[] = []
  for (const sourcePath of await listFiles(projectRoot, (path) => path.endsWith('.jsonl'))) {
    const sessionIdFallback = relative(projectRoot, sourcePath)
    const fileStartIndex = records.length
    const sessionModifiedPaths: string[] = []
    let current:
      | {
          sessionId: string
          startedAt: string
          userText: string
          assistantTexts: string[]
          endedAt: string
          tokenUsage: QaTokenUsage
          sourceOffset: number
          cwd?: string
          modifiedPaths: string[]
        }
      | undefined

    function flush(): void {
      if (!current || !isInWindow(current.endedAt || current.startedAt, window)) {
        current = undefined
        return
      }
      const assistantSummary = summarizeText(current.assistantTexts.join(' '))
      const classification = classifyQaUsefulness(current.userText, assistantSummary, current.tokenUsage.allTokens)
      records.push({
        id: createRecordId('claude-code', current.sessionId, current.endedAt, `${sourcePath}:${current.sourceOffset}`),
        date,
        tool: 'claude-code',
        sessionId: current.sessionId,
        sourcePath,
        cwd: current.cwd,
        modifiedPaths: dedupePaths(current.modifiedPaths),
        startedAt: current.startedAt,
        endedAt: current.endedAt,
        userSummary: summarizeText(current.userText),
        assistantSummary,
        ...classification,
        tokenUsage: current.tokenUsage,
        includedInReport: classification.usefulness === 'useful',
      })
      current = undefined
    }

    const lines = await readJsonl(sourcePath)
    lines.forEach((line, index) => {
      const record = line.record
      if (record.type === 'user') {
        flush()
        current = {
          sessionId: record.sessionId ?? sessionIdFallback,
          startedAt: record.timestamp ?? '',
          userText: extractText(record.message?.content),
          assistantTexts: [],
          endedAt: record.timestamp ?? '',
          tokenUsage: emptyTokenUsage(),
          sourceOffset: index,
          cwd: record.cwd,
          modifiedPaths: [],
        }
        return
      }
      if (record.type === 'assistant' && current) {
        const text = extractText(record.message?.content)
        if (text) {
          current.assistantTexts.push(text)
        }
        const modified = extractClaudeModifiedPaths(record.message?.content)
        current.modifiedPaths.push(...modified)
        sessionModifiedPaths.push(...modified)
        current.endedAt = record.timestamp ?? current.endedAt
        current.cwd ??= record.cwd
        addTokenUsage(current.tokenUsage, extractClaudeTokenUsage(record))
      }
    })
    flush()
    backfillSessionModifiedPaths(records, fileStartIndex, sessionModifiedPaths)
  }
  return records
}

// 长会话里大量轮次是纯讨论（改动发生在其他轮次或通过 Bash 脚本落盘），逐轮看没有修改证据会
// 错误退回 cwd 归属；把整个会话的修改路径回填给无修改轮次，让归属仍然基于"这个会话实际改了什么"。
function backfillSessionModifiedPaths(records: QaRecord[], startIndex: number, sessionPaths: string[]): void {
  const paths = dedupePaths(sessionPaths)
  if (!paths.length) {
    return
  }
  for (let index = startIndex; index < records.length; index += 1) {
    if (!records[index].modifiedPaths?.length) {
      records[index].modifiedPaths = paths
    }
  }
}

async function collectOpencodeQaRecords(
  dbPath: string,
  date: string,
  window: { start: Date; end: Date },
): Promise<QaRecord[]> {
  if (!existsSync(dbPath)) {
    return []
  }
  const startMs = window.start.getTime()
  const endMs = window.end.getTime()
  const sessionSql = `SELECT id, title, time_created, time_updated, directory, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM session WHERE time_created >= ${startMs} AND time_created < ${endMs}`
  let sessionRows: Array<{
    id: string
    title: string
    time_created: number
    time_updated: number
    directory: string
    tokens_input: number
    tokens_output: number
    tokens_reasoning: number
    tokens_cache_read: number
    tokens_cache_write: number
  }>
  try {
    const sessionResult = await execFileAsync('sqlite3', [dbPath, '-json', sessionSql], { maxBuffer: 1024 * 1024 * 8 })
    sessionRows = JSON.parse(sessionResult.stdout || '[]')
  } catch {
    return []
  }
  if (!sessionRows.length) {
    return []
  }

  const partSql = `SELECT p.session_id AS sid, json_extract(m.data, '$.role') AS role, json_extract(p.data, '$.text') AS text FROM part p JOIN message m ON p.message_id = m.id WHERE json_extract(p.data, '$.type') = 'text' AND p.session_id IN (SELECT id FROM session WHERE time_created >= ${startMs} AND time_created < ${endMs}) ORDER BY p.time_created`
  const partsBySession = new Map<string, { user: string[]; assistant: string[] }>()
  try {
    const partResult = await execFileAsync('sqlite3', [dbPath, '-json', partSql], { maxBuffer: 1024 * 1024 * 8 })
    const partRows = JSON.parse(partResult.stdout || '[]') as Array<{ sid: string; role: string; text: string }>
    for (const part of partRows) {
      const entry = partsBySession.get(part.sid) ?? { user: [], assistant: [] }
      if (part.role === 'user' && part.text) {
        entry.user.push(part.text)
      }
      if (part.role === 'assistant' && part.text) {
        entry.assistant.push(part.text)
      }
      partsBySession.set(part.sid, entry)
    }
  } catch {
    // part 查询失败时仍保留 session 级记录
  }

  const modifiedSql = `SELECT p.session_id AS sid, json_extract(p.data, '$.state.input.filePath') AS path FROM part p WHERE json_extract(p.data, '$.type') = 'tool' AND json_extract(p.data, '$.tool') IN ('edit', 'write', 'patch') AND p.session_id IN (SELECT id FROM session WHERE time_created >= ${startMs} AND time_created < ${endMs})`
  const modifiedBySession = new Map<string, string[]>()
  try {
    const modifiedResult = await execFileAsync('sqlite3', [dbPath, '-json', modifiedSql], { maxBuffer: 1024 * 1024 * 8 })
    const modifiedRows = JSON.parse(modifiedResult.stdout || '[]') as Array<{ sid: string; path: string | null }>
    for (const row of modifiedRows) {
      if (!row.path) {
        continue
      }
      const paths = modifiedBySession.get(row.sid) ?? []
      paths.push(row.path)
      modifiedBySession.set(row.sid, paths)
    }
  } catch {
    // 修改路径查询失败时仍保留 session 级记录（归属退回 cwd 兜底）
  }

  const records: QaRecord[] = []
  for (const session of sessionRows) {
    const entry = partsBySession.get(session.id) ?? { user: [], assistant: [] }
    const userText = entry.user.join(' ')
    const assistantText = entry.assistant.join(' ')
    if (!assistantText && !userText) {
      continue
    }
    const assistantSummary = summarizeText(assistantText || session.title || 'opencode 会话')
    const tokenUsage: QaTokenUsage = {
      inputTokens: session.tokens_input ?? 0,
      cacheReadTokens: session.tokens_cache_read ?? 0,
      cacheCreationTokens: session.tokens_cache_write ?? 0,
      outputTokens: session.tokens_output ?? 0,
      reasoningOutputTokens: session.tokens_reasoning ?? 0,
      reportedTotalTokens: (session.tokens_input ?? 0) + (session.tokens_output ?? 0),
      allTokens:
        (session.tokens_input ?? 0) +
        (session.tokens_cache_read ?? 0) +
        (session.tokens_cache_write ?? 0) +
        (session.tokens_output ?? 0) +
        (session.tokens_reasoning ?? 0),
    }
    const endedAt = new Date(session.time_updated ?? session.time_created).toISOString()
    const classification = classifyQaUsefulness(userText, assistantSummary, tokenUsage.allTokens)
    records.push({
      id: createRecordId('opencode', session.id, endedAt, session.id),
      date,
      tool: 'opencode',
      sessionId: session.id,
      sourcePath: dbPath,
      cwd: session.directory || undefined,
      modifiedPaths: dedupePaths(modifiedBySession.get(session.id) ?? []),
      startedAt: new Date(session.time_created).toISOString(),
      endedAt,
      userSummary: summarizeText(userText || session.title || 'opencode 会话'),
      assistantSummary,
      ...classification,
      tokenUsage,
      includedInReport: classification.usefulness === 'useful',
    })
  }
  return records
}

/** Claude Code 会写文件的工具；只有这些 tool_use 的 file_path 才算"实际修改"，Read/Bash 等不算。 */
const CLAUDE_WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

function extractClaudeModifiedPaths(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return []
  }
  const paths: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      continue
    }
    const record = block as { type?: string; name?: string; input?: { file_path?: string; notebook_path?: string } }
    if (record.type !== 'tool_use' || !record.name || !CLAUDE_WRITE_TOOLS.has(record.name)) {
      continue
    }
    const path = record.input?.file_path ?? record.input?.notebook_path
    if (typeof path === 'string' && path) {
      paths.push(path)
    }
  }
  return paths
}

const MAX_MODIFIED_PATHS = 50

function dedupePaths(paths: string[]): string[] {
  return Array.from(new Set(paths.filter(Boolean))).slice(0, MAX_MODIFIED_PATHS)
}

function extractCodexAssistantText(record: JsonRecord): string {
  if (record.type === 'response_item' && record.payload?.type === 'message' && record.payload.role === 'assistant') {
    return extractText(record.payload.content)
  }
  if (record.type === 'event_msg' && record.payload?.type === 'agent_message') {
    return extractText(record.payload.message ?? record.payload.text ?? record.payload.content)
  }
  return ''
}

function extractCodexTokenUsage(record: JsonRecord): QaTokenUsage | undefined {
  if (record.type !== 'event_msg' || record.payload?.type !== 'token_count') {
    return undefined
  }
  const usage = record.payload.info?.last_token_usage
  if (!usage) {
    return undefined
  }
  return {
    inputTokens: usage.input_tokens ?? 0,
    cacheReadTokens: usage.cached_input_tokens ?? 0,
    cacheCreationTokens: 0,
    outputTokens: usage.output_tokens ?? 0,
    reasoningOutputTokens: usage.reasoning_output_tokens ?? 0,
    reportedTotalTokens: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
    allTokens:
      usage.total_tokens ??
      (usage.input_tokens ?? 0) + (usage.cached_input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.reasoning_output_tokens ?? 0),
  }
}

function extractClaudeTokenUsage(record: JsonRecord): QaTokenUsage {
  const usage = record.message?.usage ?? record.usage
  if (!usage) {
    return emptyTokenUsage()
  }
  const inputTokens = usage.input_tokens ?? 0
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0
  const cacheCreationTokens = usage.cache_creation_input_tokens ?? 0
  const outputTokens = usage.output_tokens ?? 0
  return {
    inputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    reportedTotalTokens: inputTokens + outputTokens,
    allTokens: inputTokens + cacheReadTokens + cacheCreationTokens + outputTokens,
  }
}

function addTokenUsage(target: QaTokenUsage, source: QaTokenUsage): void {
  target.inputTokens += source.inputTokens
  target.cacheReadTokens += source.cacheReadTokens
  target.cacheCreationTokens += source.cacheCreationTokens
  target.outputTokens += source.outputTokens
  target.reasoningOutputTokens += source.reasoningOutputTokens
  target.reportedTotalTokens += source.reportedTotalTokens
  target.allTokens += source.allTokens
}

function buildQaRecordsResult(date: string, records: QaRecord[]): QaRecordsResult {
  const sorted = records.sort((left, right) => right.endedAt.localeCompare(left.endedAt))
  return {
    date,
    records: sorted,
    summary: buildQaSummary(date, sorted),
  }
}

function buildQaSummary(date: string, records: QaRecord[]): QaRecordsSummary {
  const tokenUsage = emptyTokenUsage()
  const tools = new Map<QaTool, { tool: QaTool; records: number; usefulRecords: number; tokenUsage: QaTokenUsage }>()
  for (const record of records) {
    addTokenUsage(tokenUsage, record.tokenUsage)
    const tool = tools.get(record.tool) ?? {
      tool: record.tool,
      records: 0,
      usefulRecords: 0,
      tokenUsage: emptyTokenUsage(),
    }
    tool.records += 1
    if (record.usefulness === 'useful') {
      tool.usefulRecords += 1
    }
    addTokenUsage(tool.tokenUsage, record.tokenUsage)
    tools.set(record.tool, tool)
  }
  return {
    date,
    totalRecords: records.length,
    usefulRecords: records.filter((record) => record.usefulness === 'useful').length,
    maybeRecords: records.filter((record) => record.usefulness === 'maybe').length,
    notUsefulRecords: records.filter((record) => record.usefulness === 'not_useful').length,
    tokenUsage,
    tools: Array.from(tools.values()),
    recentUsefulRecords: records.filter((record) => record.usefulness === 'useful').slice(0, 5),
  }
}

function mergeRecords(records: QaRecord[]): QaRecord[] {
  return Array.from(new Map(records.map((record) => [record.id, record])).values())
}

async function readQaRecordFile(config: AgentConfig, date: string): Promise<{ records: QaRecord[] }> {
  try {
    const payload = JSON.parse(await readFile(getQaRecordPath(config, date), 'utf8')) as { records?: QaRecord[] }
    return { records: payload.records ?? [] }
  } catch {
    return { records: [] }
  }
}

async function writeQaRecordFile(config: AgentConfig, date: string, records: QaRecord[]): Promise<void> {
  const path = getQaRecordPath(config, date)
  await mkdir(join(config.dataDir, 'qa-records'), { recursive: true })
  await writeFile(path, JSON.stringify({ date, records }, null, 2), 'utf8')
}

function getQaRecordPath(config: AgentConfig, date: string): string {
  return join(config.dataDir, 'qa-records', `${date}.json`)
}

async function listFiles(root: string, predicate: (path: string) => boolean): Promise<string[]> {
  if (!existsSync(root)) {
    return []
  }
  const result: string[] = []
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true })
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(current, entry.name)
        if (entry.isDirectory()) {
          await walk(path)
        } else if (predicate(path)) {
          result.push(path)
        }
      }),
    )
  }
  await walk(root)
  return result
}

async function readJsonl(path: string): Promise<Array<{ record: JsonRecord; raw: string }>> {
  const content = await readFile(path, 'utf8')
  return content
    .split('\n')
    .filter((line) => line.trim())
    .flatMap((raw) => {
      try {
        return [{ record: JSON.parse(raw) as JsonRecord, raw }]
      } catch {
        return []
      }
    })
}

function extractText(value: unknown): string {
  if (!value) {
    return ''
  }
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => extractText(item)).filter(Boolean).join(' ')
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return extractText(record.text ?? record.content ?? record.message)
  }
  return ''
}

function summarizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160)
}

function extractEvidence(text: string): string[] {
  return text
    .split(/[。！？!?\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 3)
}

function createRecordId(tool: QaTool, sessionId: string, endedAt: string, seed: string): string {
  const hash = createHash('sha1').update(`${tool}:${sessionId}:${endedAt}:${seed}`).digest('hex').slice(0, 12)
  return `${tool}-${hash}`
}

function getLocalDayWindow(date: string, timezone: string): { start: Date; end: Date } {
  const offset = timezone === 'Asia/Shanghai' ? '+08:00' : ''
  const start = new Date(offset ? `${date}T00:00:00${offset}` : `${date}T00:00:00`)
  return { start, end: addDays(start, 1) }
}

function isInWindow(timestamp: string | undefined, window: { start: Date; end: Date }): boolean {
  if (!timestamp) {
    return false
  }
  const value = new Date(timestamp)
  return value >= window.start && value < window.end
}
