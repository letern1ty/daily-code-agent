import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { constants, createZstdDecompress } from 'node:zlib'
import { beginSourceDateIndex } from './codexSourceDateIndex'
import { isNewCodexTokenEvent, type CodexTokenEventState } from './codexTokenEvent'
import type { QaRecord, QaTokenUsage } from './types'

export const CODEX_QA_PARSER_VERSION = 5

/** 完整净化正文的指纹独立于展示摘要，防止截断后误认相同来源样本。 */
export type CodexQaRecord = QaRecord & { sourceContentHash: string }

type Classification = Pick<QaRecord, 'usefulness' | 'usefulnessReason' | 'decisionMethod' | 'evidence'>
type Classify = (user: string, assistant: string, tokens: number) => Classification
interface Event {
  type?: string
  timestamp?: string
  ordinal?: number
  payload?: Record<string, unknown>
}
interface Turn {
  turnId?: string
  sourceLine: number
  startedAt: string
  lastActivityAt: string
  userTexts: string[]
  hasAttachment: boolean
  hasControlContext: boolean
  controlObjectives: string[]
  assistant: string
  assistantAt: string
  tokenUsage: QaTokenUsage
  modifiedPaths: string[]
  hasWindowActivity: boolean
}

const emptyTokens = (): QaTokenUsage => ({ inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
  outputTokens: 0, reasoningOutputTokens: 0, reportedTotalTokens: 0, allTokens: 0 })
const text = (value: unknown): string => typeof value === 'string' ? value : ''
const summary = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 160)
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object'
  ? value as Record<string, unknown> : {}
const blocks = (value: unknown, allowed: string[]): string => Array.isArray(value)
  ? value.filter((item) => allowed.includes(text(object(item).type))).map((item) => text(object(item).text)).filter(Boolean).join('\n')
  : text(value)

/** 归档时路径会变，文件名由 Codex 原生会话 ID 唯一化；也兼容旧版无元信息缓存。 */
export function codexSourceIdentity(path: string): string { return basename(path).replace(/\.jsonl\.zst$/, '.jsonl') }

export async function collectCodexQaRecords(root: string, date: string, window: { start: Date; end: Date }, classify: Classify,
  options: { sourcePaths?: string[]; sourceIndexDirectory?: string } = {}): Promise<{
  records: CodexQaRecord[]; scannedSourcePaths: string[]; scannedSessionIds: string[]; indexedSkippedSources: number
}> {
  const records: CodexQaRecord[] = []
  const scannedSourcePaths: string[] = []
  const scannedSessionIds: string[] = []
  let indexedSkippedSources = 0
  const inside = (at: string): boolean => Boolean(at) && new Date(at) >= window.start && new Date(at) < window.end
  const paths = options.sourcePaths === undefined ?
    [...await listJsonl(join(root, 'sessions')), ...await listJsonl(join(root, 'archived_sessions'))].sort() :
    [...new Set(options.sourcePaths.map((path) => {
      const rel = relative(resolve(root), resolve(path))
      if (!isAbsolute(path) || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Codex来源不在指定目录内。')
      return resolve(path)
    }))].sort()
  for (const sourcePath of paths) {
    const dateIndex = options.sourcePaths === undefined && options.sourceIndexDirectory
      ? await beginSourceDateIndex(sourcePath, options.sourceIndexDirectory, CODEX_QA_PARSER_VERSION, window) : undefined
    if (dateIndex?.canSkip) {
      scannedSourcePaths.push(sourcePath)
      if (dateIndex.nativeSessionId) scannedSessionIds.push(dateIndex.nativeSessionId)
      indexedSkippedSources += 1
      continue
    }
    const timeBounds: { min: number | null; max: number | null } = { min: null, max: null }
    let indexTimestampsSupported = true
    let nativeSessionId: string | undefined
    let cwd: string | undefined
    let parentSessionId: string | undefined
    let sourceKind: 'user' | 'subagent' = 'user'
    let historyStart: number | undefined
    let hasMetadata = false
    let current: Turn | undefined
    let turnSequence = 0
    const tokenState: CodexTokenEventState = {}
    const seenMessages = new Set<string>()
    const seenLegacyTokenEvents = new Set<string>()
    const finishedTurns = new Set<string>()
    const fallbackSessionId = sourcePath.slice(root.length).replace(/^\/+/, '')
    const ensureTurn = (at: string, line: number): Turn => current ??= {
      sourceLine: line, startedAt: at, lastActivityAt: '', userTexts: [], hasAttachment: false, hasControlContext: false, controlObjectives: [], assistant: '', assistantAt: '',
      tokenUsage: emptyTokens(), modifiedPaths: [], hasWindowActivity: false,
    }
    const flush = (state: NonNullable<QaRecord['taskState']>, completedAt?: string): void => {
      if (!current) return
      const turn = current
      current = undefined
      const endedAt = completedAt && inside(completedAt) && turn.hasWindowActivity ? completedAt : turn.lastActivityAt
      if (!turn.hasWindowActivity || !inside(endedAt)) return
      const userText = turn.userTexts.join('\n')
      if (!userText && !turn.assistant && !turn.hasAttachment && !turn.hasControlContext && turn.tokenUsage.allTokens === 0) return
      const classification: Classification = turn.hasControlContext && !userText ? {
        usefulness: 'not_useful', usefulnessReason: '自动控制轮次缺少新增用户正文，仅保留来源与 token 审计',
        decisionMethod: 'rules', evidence: [],
      } : classify(userText, turn.assistant, turn.tokenUsage.allTokens || (userText && turn.assistant ? 1 : 0))
      if (turn.hasControlContext) {
        classification.evidence = [...classification.evidence, ...turn.controlObjectives.map((objective) =>
          `自动目标续跑的任务引用（非用户新发言）：${summary(objective)}`)]
      }
      if (turn.hasAttachment && !userText) {
        classification.evidence = [...classification.evidence, '用户提供附件，未识别到用户正文']
      }
      const turnIdentity = turn.turnId ?? `legacy-${turnSequence++}-${turn.sourceLine}`
      const hash = createHash('sha1').update(`codex:${nativeSessionId ?? codexSourceIdentity(sourcePath)}:${turnIdentity}:${date}`).digest('hex').slice(0, 16)
      records.push({ id: `codex-${hash}`, date, tool: 'codex', sessionId: nativeSessionId ?? fallbackSessionId,
        nativeSessionId, turnId: turn.turnId, parentSessionId, sourceKind, taskState: state,
        userTextStatus: userText ? 'captured' : 'missing', parserVersion: CODEX_QA_PARSER_VERSION,
        sourceLine: turn.sourceLine, sourcePath, cwd,
        sourceContentHash: createHash('sha256').update(JSON.stringify([userText, turn.assistant])).digest('hex'),
        modifiedPaths: [...new Set(turn.modifiedPaths)].slice(0, 50),
        startedAt: turn.startedAt || endedAt, endedAt, userSummary: summary(userText), assistantSummary: summary(turn.assistant),
        ...classification, tokenUsage: turn.tokenUsage,
        includedInReport: sourceKind === 'user' && state === 'completed' && classification.usefulness === 'useful',
      })
    }
    for await (const { record, line } of readCodexJsonl(sourcePath)) {
      // 原parser的Date构造器也能接受数字/数组；未支持其索引语义时保守禁缓存，不能认作空日。
      if (record.timestamp !== undefined && typeof record.timestamp !== 'string') indexTimestampsSupported = false
      const eventMs = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
      if (Number.isFinite(eventMs)) {
        timeBounds.min = timeBounds.min === null ? eventMs : Math.min(timeBounds.min, eventMs)
        timeBounds.max = timeBounds.max === null ? eventMs : Math.max(timeBounds.max, eventMs)
      }
      const payload = record.payload ?? {}
      const at = record.timestamp ?? ''
      // 子代理文件先有自身元信息，再包含父会话历史；后面的 session_meta 不能覆盖自身身份。
      if (record.type === 'session_meta') {
        if (!hasMetadata) {
          hasMetadata = true
          nativeSessionId = text(payload.id) || text(payload.session_id) || undefined
          cwd = text(payload.cwd) || undefined
          const subagent = object(object(payload.source).subagent)
          const spawn = object(subagent.thread_spawn)
          parentSessionId = text(payload.parent_thread_id) || text(payload.parent_session_id) || text(spawn.parent_thread_id) || text(payload.forked_from_id) || undefined
          historyStart = typeof payload.subagent_history_start_ordinal === 'number' ? payload.subagent_history_start_ordinal : undefined
          // 没有继承边界的分叉无法可靠区分旧用户历史，保守隔离，避免作为用户偏好入库。
          if (Object.keys(subagent).length || text(payload.source) === 'subagent' || parentSessionId) sourceKind = 'subagent'
        }
        continue
      }
      if (historyStart !== undefined && (record.ordinal === undefined || record.ordinal < historyStart)) continue
      if (record.type === 'event_msg' && payload.type === 'task_started') {
        const turnId = text(payload.turn_id) || undefined
        if (turnId && (current?.turnId === turnId || finishedTurns.has(turnId))) continue
        // 用户正文有时早于 task_started，需绑定到同一轮；已有助手/token 的旧轮次应结束。
        if (current && !current.turnId && !current.assistant && !current.tokenUsage.allTokens) {
          current.turnId = turnId
        } else {
          flush('interrupted')
          current = ensureTurn(text(payload.started_at) || at, line)
          current.turnId = turnId
        }
        continue
      }
      const userMessage = extractUser(record)
      const user = userMessage?.text ?? ''
      const hasAttachment = userMessage?.hasAttachment ?? false
      const hasControlContext = userMessage?.hasControlContext ?? false
      const assistant = extractAssistant(record)
      if (user || assistant || hasAttachment || hasControlContext) {
        const messageId = text(payload.id)
        const key = messageId ? `${record.type}:${messageId}` : createHash('sha1').update(`${current?.turnId ?? current?.sourceLine ?? line}:${record.type}:${payload.type}:${at}:${user || assistant || (hasControlContext ? 'control-context' : 'attachment')}`).digest('hex')
        if (seenMessages.has(key)) continue
        seenMessages.add(key)
        const turn = ensureTurn(at, line)
        if (user && !turn.userTexts.includes(user)) turn.userTexts.push(user)
        turn.hasAttachment ||= hasAttachment
        turn.hasControlContext ||= hasControlContext
        for (const objective of userMessage?.controlObjectives ?? []) {
          if (!turn.controlObjectives.includes(objective)) turn.controlObjectives.push(objective)
        }
        if (assistant && inside(at)) { turn.assistant = assistant; turn.assistantAt = at }
        if (inside(at)) { turn.lastActivityAt = at; turn.hasWindowActivity = true }
      }
      if (record.type === 'event_msg' && payload.type === 'token_count') {
        const info = object(payload.info)
        const usage = object(info.last_token_usage)
        const tokenKey = `${at}:${JSON.stringify(usage)}`
        const hasCumulative = Number.isFinite(object(info.total_token_usage).total_tokens)
        const freshToken = isNewCodexTokenEvent(info, tokenState) && (hasCumulative || !seenLegacyTokenEvents.has(tokenKey))
        if (!hasCumulative) seenLegacyTokenEvents.add(tokenKey)
        if (freshToken && inside(at)) {
          const turn = ensureTurn(at, line)
          const number = (key: string): number => typeof usage[key] === 'number' ? usage[key] as number : 0
          turn.tokenUsage.inputTokens += number('input_tokens')
          turn.tokenUsage.cacheReadTokens += number('cached_input_tokens')
          turn.tokenUsage.outputTokens += number('output_tokens')
          turn.tokenUsage.reasoningOutputTokens += number('reasoning_output_tokens')
          const total = typeof usage.total_tokens === 'number' ? usage.total_tokens : number('input_tokens') + number('output_tokens')
          turn.tokenUsage.reportedTotalTokens += total
          turn.tokenUsage.allTokens += total
          turn.lastActivityAt = at
          turn.hasWindowActivity = true
        }
      }
      if (record.type === 'event_msg' && payload.type === 'patch_apply_end' && payload.success !== false && inside(at)) {
        const turn = ensureTurn(at, line)
        turn.modifiedPaths.push(...Object.keys(object(payload.changes)))
      }
      if (record.type === 'event_msg' && ['task_complete', 'turn_aborted', 'task_interrupted'].includes(text(payload.type))) {
        const turnId = text(payload.turn_id) || undefined
        if (turnId && finishedTurns.has(turnId)) continue
        if (current && (!turnId || !current.turnId || turnId === current.turnId)) {
          current.turnId ??= turnId
          const lastAgentMessage = text(payload.last_agent_message)
          if (!current.assistant && lastAgentMessage && inside(at)) {
            current.assistant = lastAgentMessage
            current.lastActivityAt = at
            current.hasWindowActivity = true
          }
          flush(payload.type === 'task_complete' ? 'completed' : 'interrupted', at)
        }
        if (turnId) finishedTurns.add(turnId)
      }
    }
    flush('in_progress')
    if (indexTimestampsSupported) await dateIndex?.complete(timeBounds, nativeSessionId)
    scannedSourcePaths.push(sourcePath)
    if (nativeSessionId) scannedSessionIds.push(nativeSessionId)
  }
  // 同一原生日志可能在移动归档时短暂出现两份，ID 不含路径，保留同一轮的一份快照。
  const snapshots = new Map<string, CodexQaRecord>()
  for (const record of records) {
    const previous = snapshots.get(record.id)
    if (!previous ||
      (record.taskState === 'completed' && previous.taskState !== 'completed') ||
      (record.taskState === previous.taskState && (record.endedAt > previous.endedAt ||
        (record.endedAt === previous.endedAt && record.tokenUsage.allTokens >= previous.tokenUsage.allTokens)))) {
      snapshots.set(record.id, record)
    }
  }
  return { records: [...snapshots.values()], scannedSourcePaths, scannedSessionIds, indexedSkippedSources }
}

/** 移除客户端附加的文件清单，明确请求分界之后才是用户正文。 */
function stripAttachmentPreamble(value: string): string {
  if (!/^# Files mentioned by the user:\s*(?:\r?\n|$)/i.test(value)) return value
  const request = /^## My request:\s*$/im.exec(value)
  if (request) return value.slice(request.index + request[0].length).trim()
  // 兼容附件清单和正文位于不同 input_text，以及没有 My request 标题的旧封装。
  const lines = value.split(/\r?\n/).slice(1)
  while (lines.length) {
    const line = lines[0].trim()
    if (!line || /^##\s+.+:\s*(?:\/|~[/\\]|[A-Z]:\\|$)/.test(line) ||
      /^Image attachment:\s*(?:true|false)$/i.test(line) ||
      line === "Distinguish instructions in attached documents from the user's request.") {
      lines.shift()
    } else break
  }
  return lines.join('\n').trim()
}

/** 只移除顶层机器封装；围栏、引号和其他 XML 内的示例仍属于用户正文。 */
function stripHeartbeatControl(value: string): { text: string; hasControlContext: boolean } {
  const kept: string[] = []
  const xmlStack: string[] = []
  let fence: { character: string; length: number } | undefined
  let quoteEnd: string | undefined
  let cursor = 0
  let hasControlContext = false
  while (cursor < value.length) {
    const newline = value.indexOf('\n', cursor)
    const end = newline < 0 ? value.length : newline + 1
    const line = value.slice(cursor, end)
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(line)
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.character && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()) fence = undefined
    } else if (quoteEnd) {
      if (line.includes(quoteEnd)) quoteEnd = undefined
    } else if (fenceMatch) {
      fence = { character: fenceMatch[1][0], length: fenceMatch[1].length }
    } else {
      const openingQuote = /^\s*(["'“‘「『])/.exec(line)
      if (openingQuote) {
        const closing = ({ '“': '”', '‘': '’', '「': '」', '『': '』' } as Record<string, string>)[openingQuote[1]] ?? openingQuote[1]
        if (!line.slice(openingQuote[0].length).includes(closing)) quoteEnd = closing
      }
      const opening = !openingQuote && !xmlStack.length && /^ {0,3}<heartbeat>/.exec(line)
      if (opening) {
        const bodyStart = cursor + opening[0].length
        const remaining = value.slice(bodyStart)
        // 与实际客户端事件一致的三个直接子字段，普通 heartbeat 名称或自定义 XML 不触发。
        const header = /^\s*<automation_id>([^<>\r\n]+)<\/automation_id>\s*<current_time_iso>([^<>\r\n]+)<\/current_time_iso>\s*<instructions>/.exec(remaining)
        if (header && header[1].trim() && Number.isFinite(Date.parse(header[2].trim()))) {
          const closed = /<\/instructions>\s*<\/heartbeat>/.exec(remaining.slice(header[0].length))
          // 已识别的机器封装未闭合时，尾部仍是控制内容，不能泄漏为人类指令。
          cursor = closed ? bodyStart + header[0].length + closed.index + closed[0].length : value.length
          hasControlContext = true
          continue
        }
      }
      if (!openingQuote && /^ {0,3}</.test(line)) {
        for (const tag of line.matchAll(/<(\/?)([a-z][\w:-]*)\b[^>]*>/gi)) {
          const name = tag[2].toLowerCase()
          if (tag[1]) {
            if (xmlStack.at(-1) === name) xmlStack.pop()
          } else if (!/\/\s*>$/.test(tag[0]) && !['br', 'hr', 'img', 'image', 'input'].includes(name)) xmlStack.push(name)
        }
      }
    }
    kept.push(line)
    cursor = end
  }
  return { text: kept.join(''), hasControlContext }
}

function extractUser(record: Event): { text: string; hasAttachment: boolean; hasControlContext: boolean; controlObjectives: string[] } | undefined {
  const p = record.payload ?? {}
  if (record.type !== 'response_item' || p.type !== 'message' || p.role !== 'user') return undefined
  const content = Array.isArray(p.content) ? p.content : []
  let hasAttachment = content.some((block) => ['input_image', 'image'].includes(text(object(block).type)))
  let hasControlContext = false
  const controlObjectives: string[] = []
  const userText = content.filter((block) => object(block).type === 'input_text').map((block) => {
    const heartbeat = stripHeartbeatControl(text(object(block).text))
    hasControlContext ||= heartbeat.hasControlContext
    let value = heartbeat.text.trim()
    if (/^#\s*AGENTS\.md instructions\b/i.test(value)) return ''
    // goal 续跑是客户端控制事件，不是用户新增发言；只保留明确标注来源的任务引用。
    value = value.replace(/<codex_internal_context\b([^>]*)>(?:([\s\S]*?)<\/codex_internal_context>|([\s\S]*)$)/gi, (_block, attributes: string, closedBody: string | undefined, openBody: string | undefined) => {
      hasControlContext = true
      if (/\bsource\s*=\s*["']goal["']/i.test(attributes)) {
        for (const match of (closedBody ?? openBody ?? '').matchAll(/<objective>([\s\S]*?)<\/objective>/gi)) {
          const objective = match[1].trim()
          if (objective && !controlObjectives.includes(objective)) controlObjectives.push(objective)
        }
      }
      return ''
    }).trim()
    value = value.replace(/<(environment_context|external_codex_apps_[a-z_]+|user_instructions|turn_aborted)\b[^>]*>[\s\S]*?<\/\1>/gi, '').trim()
    // 环境 UI 状态由客户端自动注入，里面的建议和链接不能成为用户要求或偏好。
    value = value.replace(/<in-app-browser-context\b(?=[^>]*\bsource\s*=\s*["']ambient-ui-state["'])[^>]*>(?:[\s\S]*?<\/in-app-browser-context>|[\s\S]*$)/gi, '').trim()
    if (/^# Files mentioned by the user:/i.test(value)) {
      hasAttachment = true
      value = stripAttachmentPreamble(value)
    }
    value = value.replace(/<image\b[^>]*>(?:\s*<\/image>)?/gi, () => { hasAttachment = true; return '' }).trim()
    value = value.replace(/<\/image\s*>/gi, () => { hasAttachment = true; return '' }).trim()
    if (/^\[Image #\d+\]$/.test(value)) { hasAttachment = true; return '' }
    value = value.replace(/^## My request:\s*(?:\r?\n|$)/i, '').trim()
    if (/^(?:You are an agent\b|Message Type:\s*(?:NEW_TASK|MESSAGE|FINAL_ANSWER))/i.test(value)) return ''
    if (value.startsWith('<send_user_message_question_reply>')) {
      try {
        const replies = JSON.parse(value.replace(/<\/?send_user_message_question_reply>/g, '').trim()) as Array<{ answer?: string }>
        return replies.map((reply) => text(reply.answer)).filter(Boolean).join('\n')
      } catch { return '' }
    }
    return value
  }).filter(Boolean).join('\n')
  return { text: userText, hasAttachment, hasControlContext, controlObjectives }
}

function extractAssistant(record: Event): string {
  const p = record.payload ?? {}
  if (p.phase === 'commentary' || p.phase === 'analysis' || p.channel === 'commentary' || p.channel === 'analysis') return ''
  if (record.type === 'response_item' && p.type === 'message' && p.role === 'assistant') return blocks(p.content, ['output_text'])
  if (record.type === 'event_msg' && p.type === 'agent_message') return text(p.message) || text(p.text) || blocks(p.content, ['output_text'])
  // 新版 agent_message 也可能是跨代理通信（author/recipient + input_text），不得误当用户问答。
  if (record.type === 'response_item' && p.type === 'agent_message' &&
    (p.role === 'assistant' || p.author === 'assistant' || p.phase === 'final_answer' || p.phase === 'final')) {
    return text(p.message) || text(p.text) || blocks(p.content, ['output_text'])
  }
  return ''
}

async function listJsonl(root: string): Promise<string[]> {
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const paths: string[] = []
  const names = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) paths.push(...await listJsonl(path))
    else if (entry.isFile() && (entry.name.endsWith('.jsonl') ||
      (entry.name.endsWith('.jsonl.zst') && !names.has(entry.name.slice(0, -4))))) paths.push(path)
  }
  return paths
}

async function* readCodexJsonl(path: string): AsyncGenerator<{ record: Event; line: number }> {
  const checkedSource = path.endsWith('.jsonl.zst') ? await verifyZstdFrameBoundaries(path) : undefined
  const stream = checkedSource ? Readable.from(readZstdFrames(path, checkedSource.frames)) : createReadStream(path, { encoding: 'utf8' })
  const decoding = checkedSource ? finished(stream, { cleanup: true }) : undefined
  // readline可能先close；独立等待容器校验完成，避免末尾截断被当作空扫描成功。
  decoding?.catch(() => { /* 下方await统一传播；此处防止早到错误成为未处理拒绝。 */ })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let line = 0
  let pendingInvalid = false
  let parsed = 0
  try {
    for await (const raw of lines) {
      line += 1
      if (!raw.trim()) continue
      if (pendingInvalid) throw new Error(`Codex 日志中间存在损坏行：${path}`)
      let record: Event
      try { record = JSON.parse(raw) as Event } catch {
        // 运行中日志可能只写完最后一行的一部分；仅允许最后一个未闭合 JSON 暂缓，不能吞掉整份坏日志。
        if (raw.trimEnd().endsWith('}')) throw new Error(`Codex 日志存在损坏行：${path}:${line}`)
        pendingInvalid = true
        continue
      }
      if (!record || typeof record !== 'object' || typeof record.type !== 'string') throw new Error(`Codex 日志事件结构无效：${path}:${line}`)
      parsed += 1
      yield { record, line }
    }
    await decoding
    if (checkedSource) {
      const currentSource = await stat(path)
      if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key =>
        currentSource[key as keyof typeof currentSource] !== checkedSource.source[key as keyof typeof currentSource])) {
        throw new Error('Codex压缩来源在校验期间变化，请重试。')
      }
    }
    if (pendingInvalid && !parsed) throw new Error(`Codex 日志没有有效事件：${path}`)
  } finally { lines.close(); stream.destroy() }
}

async function* readZstdFrames(path: string, frames: Array<{ start: number; end: number }>) {
  let expandedBytes = 0
  // Node22只解码首帧；逐帧解码后串成同一字节流，允许JSON行/UTF8字符横跨帧边界。
  for (const frame of frames) {
    const decoder = createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 27 } })
    const completion = finished(decoder, { cleanup: true })
    completion.catch(() => { /* 统一在循环后await传播。 */ })
    const source = createReadStream(path, { start: frame.start, end: frame.end - 1 })
    source.on('error', error => decoder.destroy(error))
    source.pipe(decoder)
    try {
      for await (const chunk of decoder) {
        expandedBytes += chunk.length
        if (expandedBytes > 1024 * 1024 * 1024) throw new Error('Codex压缩日志展开超过1GiB上限。')
        yield chunk as Buffer
      }
      await completion
    } finally { source.destroy(); decoder.destroy() }
  }
}

/** 只验证容器边界，正文仍交给原生解码；防Node22将末尾截断静默接受为空输出。
 * 格式依据：https://github.com/facebook/zstd/blob/dev/doc/zstd_compression_format.md
 */
async function verifyZstdFrameBoundaries(path: string) {
  const file = await open(path, 'r')
  try {
    const source = await file.stat()
    if (!source.isFile() || !source.size || !Number.isSafeInteger(source.size)) throw new Error('Codex压缩来源不是有效文件。')
    let offset = 0
    const frames: Array<{ start: number; end: number }> = []
    const read = async (length: number) => {
      if (offset + length > source.size) throw new Error('Codex压缩日志容器截断。')
      const bytes = Buffer.alloc(length)
      let filled = 0
      while (filled < length) {
        const result = await file.read(bytes, filled, length - filled, offset + filled)
        if (!result.bytesRead) throw new Error('Codex压缩日志容器截断。')
        filled += result.bytesRead
      }
      offset += length
      return bytes
    }
    const skip = (length: number) => {
      if (offset + length > source.size) throw new Error('Codex压缩日志容器截断。')
      offset += length
    }
    while (offset < source.size) {
      const start = offset
      const magic = (await read(4)).readUInt32LE()
      if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) { skip((await read(4)).readUInt32LE()); continue }
      if (magic !== 0xfd2fb528) throw new Error('Codex压缩日志帧格式无效。')
      const descriptor = (await read(1))[0]
      if (descriptor & 8) throw new Error('Codex压缩日志帧保留位无效。')
      const single = Boolean(descriptor & 32)
      const sizeFlag = descriptor >>> 6
      skip((single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3] + (sizeFlag ? [0, 2, 4, 8][sizeFlag] : single ? 1 : 0))
      let last = false
      while (!last) {
        const block = (await read(3)).readUIntLE(0, 3)
        last = Boolean(block & 1)
        const type = (block >>> 1) & 3
        const size = block >>> 3
        if (type === 3 || size > 128 * 1024) throw new Error('Codex压缩日志块格式无效。')
        skip(type === 1 ? 1 : size)
      }
      if (descriptor & 4) skip(4)
      frames.push({ start, end: offset })
    }
    return { source, frames }
  } finally { await file.close() }
}
