import { readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { addDays, format } from 'date-fns'
import { isNewCodexTokenEvent, type CodexTokenEventState } from './codexTokenEvent'
import type { CodingTokenUsage, CodingToolTokenSource, TokenUsage } from './types'

const execFileAsync = promisify(execFile)

export interface CodingTokenUsageOptions {
  timezone?: string
  codexRoot?: string
  claudeRoot?: string
  cursorDbPath?: string
  opencodeDbPath?: string
  summaryTokenUsage?: TokenUsage
}

interface JsonRecord {
  type?: string
  timestamp?: string
  payload?: {
    type?: string
    info?: {
      last_token_usage?: CodexUsage
      total_token_usage?: { total_tokens?: number }
    }
  }
  message?: {
    usage?: ClaudeUsage
  }
  usage?: ClaudeUsage
}

interface CodexUsage {
  input_tokens?: number
  cached_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
  total_tokens?: number
}

interface ClaudeUsage {
  input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  output_tokens?: number
}

export async function collectCodingToolTokenUsage(
  date: string,
  options: CodingTokenUsageOptions = {},
): Promise<CodingTokenUsage> {
  const timezone = options.timezone ?? 'Asia/Shanghai'
  const window = getLocalDayWindow(date, timezone)
  const codexRoot = options.codexRoot ?? join(homedir(), '.codex')
  const claudeRoot = options.claudeRoot ?? join(homedir(), '.claude')
  const cursorDbPath =
    options.cursorDbPath ?? join(homedir(), 'Library/Application Support/Cursor/User/globalStorage/state.vscdb')
  const opencodeDbPath = options.opencodeDbPath ?? join(homedir(), '.local/share/opencode/opencode.db')
  const tools = [
    await collectCodexUsage(codexRoot, window),
    await collectClaudeUsage(claudeRoot, window),
    collectCursorUsage(cursorDbPath),
    await collectOpencodeUsage(opencodeDbPath, window),
  ]

  const usage = sumTools(tools)
  return {
    source: 'coding_tools',
    date,
    timezone,
    generatedAt: new Date().toISOString(),
    tools,
    ...usage,
    ...(options.summaryTokenUsage ? { summaryTokenUsage: options.summaryTokenUsage } : {}),
  }
}

function getLocalDayWindow(date: string, timezone: string): { start: Date; end: Date } {
  const offset = timezone === 'Asia/Shanghai' ? '+08:00' : ''
  const start = new Date(offset ? `${date}T00:00:00${offset}` : `${date}T00:00:00`)
  return { start, end: addDays(start, 1) }
}

async function collectCodexUsage(root: string, window: { start: Date; end: Date }): Promise<CodingToolTokenSource> {
  const source = createSource('codex', existsSync(root) ? 'exact' : 'unavailable')
  if (!existsSync(root)) {
    source.note = '未找到 ~/.codex'
    return source
  }

  const sessionRoot = join(root, 'sessions')
  for (const file of await listFiles(sessionRoot, (path) => path.endsWith('.jsonl'))) {
    const tokenEventState: CodexTokenEventState = {}
    await readJsonl(file, (record) => {
      if (record.type !== 'event_msg' || record.payload?.type !== 'token_count') {
        return
      }
      if (!isNewCodexTokenEvent(record.payload.info, tokenEventState) || !isInWindow(record.timestamp, window)) {
        return
      }
      const usage = record.payload.info?.last_token_usage
      if (!usage) {
        return
      }
      source.events += 1
      source.inputTokens += usage.input_tokens ?? 0
      source.cacheReadTokens += usage.cached_input_tokens ?? 0
      source.outputTokens += usage.output_tokens ?? 0
      source.reasoningOutputTokens += usage.reasoning_output_tokens ?? 0
      source.reportedTotalTokens += usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
      source.allTokens += usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
    })
  }
  return source
}

async function collectClaudeUsage(root: string, window: { start: Date; end: Date }): Promise<CodingToolTokenSource> {
  const source = createSource('claude-code', existsSync(root) ? 'exact' : 'unavailable')
  if (!existsSync(root)) {
    source.note = '未找到 ~/.claude'
    return source
  }

  for (const file of await listFiles(join(root, 'projects'), (path) => path.endsWith('.jsonl'))) {
    await readJsonl(file, (record) => {
      const usage = record.message?.usage ?? record.usage
      if (record.type !== 'assistant' || !usage || !isInWindow(record.timestamp, window)) {
        return
      }
      source.events += 1
      source.inputTokens += usage.input_tokens ?? 0
      source.cacheReadTokens += usage.cache_read_input_tokens ?? 0
      source.cacheCreationTokens += usage.cache_creation_input_tokens ?? 0
      source.outputTokens += usage.output_tokens ?? 0
      source.reportedTotalTokens += (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
      source.allTokens +=
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.output_tokens ?? 0)
    })
  }
  return source
}

function collectCursorUsage(cursorDbPath: string): CodingToolTokenSource {
  const source = createSource('cursor', 'unavailable')
  source.note = existsSync(cursorDbPath)
    ? 'Cursor 本地 aiCodeTracking 只提供建议/采纳行数，未发现 token 字段'
    : '未找到 Cursor 全局状态库'
  return source
}

async function collectOpencodeUsage(
  dbPath: string,
  window: { start: Date; end: Date },
): Promise<CodingToolTokenSource> {
  const source = createSource('opencode', existsSync(dbPath) ? 'exact' : 'unavailable')
  if (!existsSync(dbPath)) {
    source.note = '未找到 opencode.db'
    return source
  }
  const startMs = window.start.getTime()
  const endMs = window.end.getTime()
  const sql = `SELECT tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM session WHERE time_created >= ${startMs} AND time_created < ${endMs}`
  try {
    const result = await execFileAsync('sqlite3', [dbPath, '-json', sql], { maxBuffer: 1024 * 1024 * 8 })
    const rows = JSON.parse(result.stdout || '[]') as Array<{
      tokens_input?: number
      tokens_output?: number
      tokens_reasoning?: number
      tokens_cache_read?: number
      tokens_cache_write?: number
    }>
    for (const row of rows) {
      source.events += 1
      source.inputTokens += row.tokens_input ?? 0
      source.outputTokens += row.tokens_output ?? 0
      source.reasoningOutputTokens += row.tokens_reasoning ?? 0
      source.cacheReadTokens += row.tokens_cache_read ?? 0
      source.cacheCreationTokens += row.tokens_cache_write ?? 0
      source.reportedTotalTokens += (row.tokens_input ?? 0) + (row.tokens_output ?? 0)
      source.allTokens +=
        (row.tokens_input ?? 0) +
        (row.tokens_cache_read ?? 0) +
        (row.tokens_cache_write ?? 0) +
        (row.tokens_output ?? 0) +
        (row.tokens_reasoning ?? 0)
    }
  } catch {
    source.status = 'unavailable'
    source.note = 'sqlite3 查询 opencode.db 失败'
  }
  return source
}

function createSource(tool: CodingToolTokenSource['tool'], status: CodingToolTokenSource['status']): CodingToolTokenSource {
  return {
    tool,
    status,
    events: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    reportedTotalTokens: 0,
    allTokens: 0,
  }
}

function sumTools(
  tools: CodingToolTokenSource[],
): Omit<CodingTokenUsage, 'source' | 'date' | 'timezone' | 'generatedAt' | 'tools' | 'summaryTokenUsage'> {
  return tools.reduce(
    (acc, tool) => ({
      inputTokens: acc.inputTokens + tool.inputTokens,
      cacheReadTokens: acc.cacheReadTokens + tool.cacheReadTokens,
      cacheCreationTokens: acc.cacheCreationTokens + tool.cacheCreationTokens,
      outputTokens: acc.outputTokens + tool.outputTokens,
      reasoningOutputTokens: acc.reasoningOutputTokens + tool.reasoningOutputTokens,
      reportedTotalTokens: acc.reportedTotalTokens + tool.reportedTotalTokens,
      allTokens: acc.allTokens + tool.allTokens,
    }),
    {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      reportedTotalTokens: 0,
      allTokens: 0,
    },
  )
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

async function readJsonl(file: string, onRecord: (record: JsonRecord) => void): Promise<void> {
  const stream = createReadStream(file, { encoding: 'utf8' })
  const rl = createInterface({
    input: stream,
    crlfDelay: Infinity,
  })
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) {
        continue
      }
      try {
        onRecord(JSON.parse(line) as JsonRecord)
      } catch {
        // Ignore partial or non-JSON log lines.
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }
}

function isInWindow(timestamp: string | undefined, window: { start: Date; end: Date }): boolean {
  if (!timestamp) {
    return false
  }
  const value = new Date(timestamp)
  return value >= window.start && value < window.end
}

export function getTodayInTimezone(timezone = 'Asia/Shanghai'): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const year = parts.find((part) => part.type === 'year')?.value
  const month = parts.find((part) => part.type === 'month')?.value
  const day = parts.find((part) => part.type === 'day')?.value
  return year && month && day ? `${year}-${month}-${day}` : format(new Date(), 'yyyy-MM-dd')
}
