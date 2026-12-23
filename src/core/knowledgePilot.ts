import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { AgentConfig } from './config'
import { refreshQaRecords, type RefreshQaRecordsOptions } from './qaRecords'
import type { QaRecord } from './types'
import { withProcessFileLock } from './processFileLock'
import { readKnowledgeRegistry } from './knowledgeRegistry'

export type KnowledgePilotScope = 'work' | 'personal'
export interface KnowledgePilotConfig {
  version: 1
  pilotId: 'knowledge-20261023'
  enabled: boolean
  startedOn?: string
  baselineBackupManifest?: string
  sources: Array<{ scope: KnowledgePilotScope; project: string; sessionIds?: string[]; roots?: string[] }>
}
export interface KnowledgePilotItem {
  id: string
  recordId: string
  nativeSessionId: string
  turnId?: string
  scope: KnowledgePilotScope | 'unclassified'
  project: string
  proposedScope?: KnowledgePilotScope
  scopeReason?: string
  scopeReviewHash?: string
  sourceAsOf?: string
  sourceSnapshotVersion?: number
  sourceContentHash?: string
  date: string
  sourcePath: string
  sourceLine?: number
  parserVersion?: number
  userSummary: string
  assistantSummary: string
  taskState: 'completed' | 'in_progress' | 'interrupted'
  verification: 'source_recorded'
  revision: number
  disposition: 'recorded' | 'corrected' | 'forgotten'
  correction?: string
  updatedAt: string
}
export interface KnowledgePilotRun {
  id: string
  date: string
  startedAt: string
  finishedAt?: string
  status: 'in_progress' | 'completed' | 'failed'
  mode: 'live' | 'controlled'
  scanned: number
  accepted: number
  added: number
  updated: number
  excluded: number
  ambiguous: number
  pendingClassification?: number
  scopes?: Record<KnowledgePilotScope, number>
  /** 仅当日真实采集生成；后续核验只可匹配同一条目及正文哈希，不从旧回执补造。 */
  liveCaptures?: Array<{ id: string; reviewHash: string; capturedAt: string }>
  processId?: number
  elapsedMs: number
  viewDirectory: string
  error?: string
}
interface PilotState {
  version: 1
  items: KnowledgePilotItem[]
  runs: KnowledgePilotRun[]
  queries: Array<{ at: string; scope: KnowledgePilotScope; elapsedMs: number; count: number }>
  viewStatus: 'current' | 'pending' | 'failed'
  viewError?: string
}
type SourceRecord = QaRecord & {
  nativeSessionId?: string
  turnId?: string
  sourceKind?: 'user' | 'subagent'
  parentSessionId?: string
  taskState?: KnowledgePilotItem['taskState']
  userTextStatus?: 'captured' | 'missing'
  sourceLine?: number
  parserVersion?: number
  sourceContentHash?: string
}

const pilotRoot = (config: AgentConfig) => join(config.dataDir, 'knowledge-pilot')
const statePath = (config: AgentConfig) => join(pilotRoot(config), 'state.json')
const configPath = (config: AgentConfig) => join(pilotRoot(config), 'config.json')

/** 独立试运行配置，不修改全局记录、永久知识或真实调度。 */
export async function saveKnowledgePilotConfig(config: AgentConfig, value: KnowledgePilotConfig): Promise<void> {
  validateConfig(config, value)
  await withLock(config, async () => {
    if (await readKnowledgeRegistry(config)) throw new Error('已启用独立知识注册表，旧试点配置不再接受修改。')
    const state = await readState(config)
    // 已有来源不可被悄悄重新分域；调整试点时先使用新试点或显式迁移。
    if (state.items.length) {
      const current = await readPilotConfig(config)
      if (JSON.stringify(current.sources) !== JSON.stringify(value.sources)) {
        throw new Error('已有试运行记录，不能直接改写来源范围；请先审查迁移。')
      }
    }
    await atomicJson(configPath(config), value)
  })
}

export async function runKnowledgePilot(
  config: AgentConfig,
  date = localDate(new Date(), config.timezone),
  options: { records?: QaRecord[]; refreshOptions?: RefreshQaRecordsOptions; decisions?: Record<string, { scope: KnowledgePilotScope; project: string; reason: string }> } = {},
): Promise<KnowledgePilotRun> {
  validateDate(date)
  const started = performance.now()
  const { pilot, run } = await withLock(config, async () => {
    const pilot = await readPilotConfig(config)
    if (!pilot.enabled) throw new Error('知识试运行尚未启用。')
    const state = await readState(config)
    const startedAt = new Date().toISOString()
    const run: KnowledgePilotRun = {
      id: randomUUID(), date, startedAt, status: 'in_progress',
      mode: options.records === undefined ? 'live' : 'controlled',
      scanned: 0, accepted: 0, added: 0, updated: 0, excluded: 0, ambiguous: 0,
      scopes: { work: 0, personal: 0 }, processId: process.pid,
      liveCaptures: options.records === undefined && date === localDate(new Date(startedAt), config.timezone) ? [] : undefined,
      elapsedMs: 0, viewDirectory: viewDirectory(config),
    }
    state.runs.push(run)
    await atomicJson(statePath(config), state)
    return { pilot, run }
  })
  try {
    // 采集不持有写锁，后台扫描期间检索与更正仍可使用当前状态。
    // 使用一次性独立缓存，不读取旧多源缓存，也不长期复制被忘记正文。
    const cache = join(pilotRoot(config), 'scratch', run.id)
    let records: SourceRecord[]
    try {
      if (options.records !== undefined) {
        records = options.records
      } else {
        if (options.refreshOptions?.claudeRoot || options.refreshOptions?.opencodeDbPath) {
          throw new Error('首批试运行仅允许 Codex 来源。')
        }
        const result = await refreshQaRecords({ ...config, dataDir: cache }, date, {
          ...options.refreshOptions,
          sourceIndexDirectory: join(config.dataDir, 'knowledge-runtime', 'codex-source-index'),
          claudeRoot: join(cache, 'disabled-claude'),
          opencodeDbPath: join(cache, 'disabled-opencode.db'),
        })
        records = result.records
      }
    } finally {
      await rm(cache, { recursive: true, force: true })
    }
    return await withLock(config, async () => {
      const currentConfig = await readPilotConfig(config)
      if (!currentConfig.enabled || JSON.stringify(currentConfig.sources) !== JSON.stringify(pilot.sources)) {
        throw new Error('采集期间配置已变化，拒绝按旧来源范围入库。')
      }
      const state = await readState(config)
      const pendingRun = state.runs.find((entry) => entry.id === run.id)
      if (!pendingRun || pendingRun.status !== 'in_progress') throw new Error('运行回执状态发生冲突。')
      run.scanned = records.length
      for (const record of records) {
        if (record.tool !== 'codex' || record.sourceKind !== 'user' || record.parentSessionId ||
          record.userTextStatus !== 'captured' || !record.nativeSessionId || !record.userSummary.trim()) {
          // 新解析器识别出旧机器上下文并非用户正文时，撤掉未核验派生项；不改用户更正。
          if (record.nativeSessionId) {
            const excludedId = itemId(record)
            state.items = state.items.filter((item) => item.id !== excludedId || Boolean(item.scopeReason) || item.disposition !== 'recorded')
          }
          run.excluded += 1
          continue
        }
        const matches = pilot.sources.filter((source) =>
          source.sessionIds?.includes(record.nativeSessionId!) ||
          source.roots?.some((root) => record.cwd && isWithin(root, record.cwd)))
        if (matches.length !== 1) {
          run.excluded += 1
          if (matches.length > 1) run.ambiguous += 1
          continue
        }
        if (!isAbsolute(record.sourcePath) || !record.id || record.date !== date) {
          throw new Error('试运行记录缺少绝对来源路径、稳定标识或日期不一致。')
        }
        const source = matches[0]
        const id = itemId(record)
        const previous = state.items.find((item) => item.id === id)
        // 用户修正和忘记是优先级最高的覆盖层，来源重采不能覆盖或复活。
        if (previous?.disposition === 'forgotten' || previous?.disposition === 'corrected') continue
        const sourceAsOf = record.endedAt
        const sourceSnapshotVersion = record.parserVersion ?? 0
        const sourceTime = Date.parse(sourceAsOf)
        if (!Number.isFinite(sourceTime)) throw new Error('来源快照时间无效')
        if (previous?.sourceAsOf && (sourceTime < Date.parse(previous.sourceAsOf) ||
          (sourceTime === Date.parse(previous.sourceAsOf) && sourceSnapshotVersion < (previous.sourceSnapshotVersion ?? 0)) ||
          (sourceTime === Date.parse(previous.sourceAsOf) && previous.taskState === 'completed' && record.taskState !== 'completed'))) continue
        const contentHash = reviewHash(record.userSummary, record.assistantSummary, record.sourceContentHash)
        if (run.liveCaptures && !run.liveCaptures.some((sample) => sample.id === id && sample.reviewHash === contentHash)) {
          run.liveCaptures.push({ id, reviewHash: contentHash, capturedAt: new Date().toISOString() })
        }
        const decision = options.decisions?.[record.id]
        if (decision) validateScopeDecision(pilot, decision)
        const reviewed = previous?.scopeReason && previous.scopeReviewHash === contentHash
        const scope = decision?.scope ?? (reviewed ? previous.scope : 'unclassified')
        const project = decision?.project ?? (reviewed ? previous.project : source.project)
        if (scope === 'unclassified') run.pendingClassification = (run.pendingClassification ?? 0) + 1
        else { run.accepted += 1; run.scopes![scope] += 1 }
        const next: KnowledgePilotItem = {
          id, recordId: record.id, nativeSessionId: record.nativeSessionId, turnId: record.turnId,
          scope, project, proposedScope: source.scope, scopeReason: decision?.reason ?? (reviewed ? previous.scopeReason : undefined),
          scopeReviewHash: decision || reviewed ? contentHash : undefined, sourceAsOf, sourceSnapshotVersion, sourceContentHash: record.sourceContentHash, date: record.date,
          sourcePath: record.sourcePath, sourceLine: record.sourceLine, parserVersion: record.parserVersion,
          userSummary: record.userSummary, assistantSummary: record.assistantSummary,
          taskState: record.taskState ?? 'in_progress', verification: 'source_recorded',
          revision: previous?.revision ?? 1, disposition: 'recorded',
          updatedAt: previous?.updatedAt ?? new Date().toISOString(),
        }
        if (!previous) {
          state.items.push(next)
          run.added += 1
        } else if (JSON.stringify(next) !== JSON.stringify(previous)) {
          next.revision += 1
          next.updatedAt = new Date().toISOString()
          state.items[state.items.indexOf(previous)] = next
          run.updated += 1
        }
      }
      state.runs[state.runs.indexOf(pendingRun)] = run
      await commitWithViews(config, state)
      run.status = 'completed'
      run.finishedAt = new Date().toISOString()
      run.elapsedMs = Math.round(performance.now() - started)
      await atomicJson(statePath(config), state)
      await atomicJson(join(pilotRoot(config), 'runs', `${run.id}.json`), run)
      return run
    })
  } catch (error) {
    run.status = 'failed'
    run.finishedAt = new Date().toISOString()
    run.elapsedMs = Math.round(performance.now() - started)
    run.error = error instanceof Error ? error.message : String(error)
    await withLock(config, async () => {
      const state = await readState(config)
      const index = state.runs.findIndex((entry) => entry.id === run.id)
      if (index < 0) throw new Error('失败运行回执丢失，需人工核验。')
      state.runs[index] = run
      await atomicJson(statePath(config), state)
      await atomicJson(join(pilotRoot(config), 'runs', `${run.id}.json`), run)
    })
    throw error
  }
}

export async function searchKnowledgePilot(
  config: AgentConfig,
  input: { query: string; scope: KnowledgePilotScope; limit?: number },
) {
  validateScope(input.scope)
  if (!input.query?.trim()) throw new Error('检索内容不能为空。')
  const limit = input.limit ?? 10
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('检索条数必须在 1 到 100 之间。')
  const started = performance.now()
  return withLock(config, async () => {
    await readPilotConfig(config)
    const state = await readState(config)
    const terms = queryTerms(input.query)
    // 必须先分域过滤，再匹配、排序；更正只查当前文本。
    const items = state.items.filter((item) => item.scope === input.scope && item.disposition !== 'forgotten')
      .map((item) => ({ item, score: matchScore(item, terms) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt))
      .slice(0, limit).map(({ item }) => item)
    const metric = { at: new Date().toISOString(), scope: input.scope, elapsedMs: 0, count: items.length }
    state.queries.push(metric)
    await atomicJson(statePath(config), state)
    // 纳入主体持久化的耗时，单独写回指标；返回值包含指标写回本身。
    metric.elapsedMs = Math.round(performance.now() - started)
    await atomicJson(statePath(config), state)
    const elapsedMs = Math.round(performance.now() - started)
    return { scope: input.scope, query: input.query, items, elapsedMs }
  })
}

export async function reviseKnowledgePilotItem(
  config: AgentConfig,
  input: { id: string; expectedRevision: number; text?: string; action: 'correct' | 'forget' },
): Promise<KnowledgePilotItem> {
  if (!input.id || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new Error('必须提供条目标识与当前正整数版本。')
  }
  if (input.action !== 'correct' && input.action !== 'forget') throw new Error('不支持的修订操作。')
  if (input.action === 'correct' && !input.text?.trim()) throw new Error('更正内容不能为空。')
  return withLock(config, async () => {
    await readPilotConfig(config)
    const state = await readState(config)
    const item = state.items.find((entry) => entry.id === input.id)
    if (!item) throw new Error('找不到试运行条目。')
    if (item.revision !== input.expectedRevision) throw new Error('版本冲突：请重新读取当前条目后再修订。')
    if (item.disposition === 'forgotten') throw new Error('条目已忘记，不能恢复或再次修改。')
    item.revision += 1
    item.updatedAt = new Date().toISOString()
    item.disposition = input.action === 'forget' ? 'forgotten' : 'corrected'
    // 不保留旧正文或修订历史，原始日志仍属于独立证据层。
    item.userSummary = ''
    item.assistantSummary = ''
    if (input.action === 'forget') delete item.correction
    else item.correction = input.text!.trim()
    await commitWithViews(config, state)
    return item
  })
}

export async function getKnowledgePilotHandoff(
  config: AgentConfig,
  input: { scope: KnowledgePilotScope; project?: string },
) {
  validateScope(input.scope)
  return withLock(config, async () => {
    await readPilotConfig(config)
    const state = await readState(config)
    const items = visibleItems(state, input.scope).filter((item) => !input.project || item.project === input.project)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const markdown = renderHandoff(input.scope, items)
    return { scope: input.scope, project: input.project, items, markdown }
  })
}

export async function getKnowledgePilotStatus(config: AgentConfig) {
  return withLock(config, async () => {
    const pilot = await readPilotConfig(config)
    const state = await readState(config)
    const reviewedItems = new Map<string, { scope: KnowledgePilotScope; hash: string }>()
    for (const item of state.items) {
      if ((item.scope !== 'work' && item.scope !== 'personal') || item.disposition !== 'recorded' || !item.scopeReason) continue
      const hash = reviewHash(item.userSummary, item.assistantSummary, item.sourceContentHash)
      if (item.scopeReviewHash === hash) reviewedItems.set(item.id, { scope: item.scope, hash })
    }
    const observedSamples: Array<{ date: string; scope: KnowledgePilotScope }> = []
    for (const run of state.runs) {
      if (run.mode !== 'live' || run.status !== 'completed' || !Array.isArray(run.liveCaptures) ||
        run.date !== localDate(new Date(run.startedAt), config.timezone) || (pilot.startedOn && run.date < pilot.startedOn)) continue
      for (const capture of run.liveCaptures) {
        const reviewed = reviewedItems.get(capture.id)
        if (reviewed && capture.reviewHash === reviewed.hash && capture.capturedAt &&
          run.date === localDate(new Date(capture.capturedAt), config.timezone)) observedSamples.push({ date: run.date, scope: reviewed.scope })
      }
    }
    // 观察日期属于真实捕获日；次日分类无需伪造当天 accepted 或把历史补跑算成新观察。
    const observedDays = [...new Set(observedSamples.map((sample) => sample.date))].sort()
    const scopeObservedDays = Object.fromEntries((['work', 'personal'] as const).map((scope) => [scope,
      [...new Set(observedSamples.filter((sample) => sample.scope === scope).map((sample) => sample.date))].sort(),
    ])) as Record<KnowledgePilotScope, string[]>
    return {
      pilotId: pilot.pilotId, enabled: pilot.enabled,
      counts: {
        work: visibleItems(state, 'work').length, personal: visibleItems(state, 'personal').length,
        forgotten: state.items.filter((item) => item.disposition === 'forgotten').length,
        pendingClassification: state.items.filter((item) => item.scope === 'unclassified' && item.disposition !== 'forgotten').length,
      },
      observedDays, scopeObservedDays,
      observationReady: observedDays.length >= 7 && scopeObservedDays.work.length >= 7 && scopeObservedDays.personal.length >= 7,
      readyForExpansion: false,
      expansionReason: '观察天数只代表样本门槛；后续扩展还需核验两域覆盖、失败恢复与真实查询延迟。',
      runs: state.runs, lastRun: state.runs.at(-1),
      viewStatus: state.viewStatus, viewDirectory: viewDirectory(config),
      queries: state.queries,
    }
  })
}

export async function getKnowledgePilotPending(config: AgentConfig): Promise<KnowledgePilotItem[]> {
  return withLock(config, async () => {
    await readPilotConfig(config)
    return (await readState(config)).items.filter((item) => item.scope === 'unclassified' && item.disposition !== 'forgotten')
  })
}

export async function classifyKnowledgePilotItem(config: AgentConfig, input: {
  id: string; expectedRevision: number; scope: KnowledgePilotScope; project: string; reason: string
}): Promise<KnowledgePilotItem> {
  return withLock(config, async () => {
    const pilot = await readPilotConfig(config)
    validateScopeDecision(pilot, input)
    const state = await readState(config)
    const item = state.items.find((entry) => entry.id === input.id)
    if (!item || item.disposition === 'forgotten') throw new Error('条目不存在或已撤出')
    if (item.revision !== input.expectedRevision) throw new Error('版本冲突：请重新核验当前轮次')
    item.scope = input.scope
    item.project = input.project
    item.scopeReason = input.reason.trim()
    item.scopeReviewHash = reviewHash(item.userSummary, item.assistantSummary, item.sourceContentHash)
    item.revision += 1
    item.updatedAt = new Date().toISOString()
    await commitWithViews(config, state)
    return item
  })
}
function reviewHash(user: string, assistant: string, sourceContentHash?: string): string {
  if (sourceContentHash !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(sourceContentHash)) throw new Error('来源正文哈希无效')
    return sourceContentHash
  }
  return createHash('sha256').update(JSON.stringify([user, assistant])).digest('hex')
}
function validateScopeDecision(pilot: KnowledgePilotConfig, input: { scope: KnowledgePilotScope; project: string; reason: string }) {
  validateScope(input.scope)
  if (!input.reason?.trim() || !pilot.sources.some((source) => source.scope === input.scope && source.project === input.project)) {
    throw new Error('轮次归属必须有核验理由且属于已登记主题；含混内容保持私有待分类')
  }
}

function itemId(record: SourceRecord): string {
  // turnId 是会话内稳定身份，不随跨日快照或 endedAt 变化。
  const identity = record.turnId ? `${record.nativeSessionId}:${record.turnId}` : `${record.nativeSessionId}:${record.id}`
  return `pilot-${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`
}
function matchScore(item: KnowledgePilotItem, terms: string[]): number {
  const text = [item.project, item.disposition === 'corrected' ? item.correction : `${item.userSummary} ${item.assistantSummary}`]
    .join(' ').toLocaleLowerCase()
  return terms.reduce((score, term) => score + (text.includes(term) ? 1 : 0), 0)
}
function queryTerms(query: string): string[] {
  const normalized = query.toLocaleLowerCase().trim()
  const stopwords = new Set(['我', '的', '是', '在', '了', '上次', '之前', '怎么', '如何', '帮', '帮我', '这个', '那个',
    '一下', '吗', '呢', '请', '以及', '和', '与', '就', '有', '没有', '哪些', '什么', '是否', '它'])
  const words = [...new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(normalized)]
    .filter((segment) => segment.isWordLike && !stopwords.has(segment.segment)).map((segment) => segment.segment)
  return [...new Set([normalized, ...words])]
}
function visibleItems(state: PilotState, scope: KnowledgePilotScope) {
  return state.items.filter((item) => item.scope === scope && item.disposition !== 'forgotten')
}
function viewDirectory(config: AgentConfig) {
  if (!config.obsidianVault || !isAbsolute(config.obsidianVault)) throw new Error('试运行需要绝对路径的 Obsidian Vault。')
  return join(config.obsidianVault, '_system', 'pilots', 'knowledge-20261023')
}
function renderHandoff(scope: KnowledgePilotScope, items: KnowledgePilotItem[]) {
  const lines = [
    '---', 'source: generated', `scope: ${scope}`, 'pilot: knowledge-20261023', '---', '',
    `# ${scope === 'work' ? '工作项目' : '个人主题'}试运行交接`, '',
    '这些是来源记录，未晋升永久事实。助手自述未独立核验；任务完成信号不代表成果已验收。',
    '恢复执行前：副作用未知先核验，确认已有文件、提交、外部写入和执行回执，再安排下一步。', '',
  ]
  if (!items.length) lines.push('暂无符合明确来源范围的记录。')
  for (const item of items) {
    const text = item.disposition === 'corrected' ? item.correction! : item.assistantSummary
    lines.push(`## ${escapeMd(item.project)} · ${item.date}`, '',
      `- 标识：${item.id}；版本：${item.revision}；状态：${item.taskState}；校验：${item.verification}`,
      `- 目标：${escapeMd(item.disposition === 'corrected' ? '采用用户更正后的当前记录' : item.userSummary)}`,
      `- 现有摘要：${escapeMd(text || '暂无助手正文')}`,
      '- 下一步：核对原文与执行回执后确认剩余任务；不从助手摘要推定操作已成功。',
      `- 原文：[查看来源](${item.sourcePath.split('/').map((part) => encodeURIComponent(part).replace(/[()]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)).join('/')}${item.sourceLine ? `#L${item.sourceLine}` : ''})`, '')
  }
  return lines.join('\n')
}
function escapeMd(text: string) { return text.replace(/[\r\n]+/g, ' ').replace(/([\\`*_<>[\]])/g, '\\$1') }

async function commitWithViews(config: AgentConfig, state: PilotState) {
  state.viewStatus = 'pending'
  delete state.viewError
  await atomicJson(statePath(config), state)
  try {
    const directory = viewDirectory(config)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    for (const scope of ['work', 'personal'] as const) {
      const path = join(directory, `${scope}.md`)
      const current = await readOptional(path)
      if (current !== undefined && !current.startsWith('---\nsource: generated\n')) {
        throw new Error(`试运行视图已存在手工内容，拒绝覆盖：${path}`)
      }
      await atomicWrite(path, renderHandoff(scope, visibleItems(state, scope)))
    }
    state.viewStatus = 'current'
    await atomicJson(statePath(config), state)
  } catch (error) {
    state.viewStatus = 'failed'
    state.viewError = error instanceof Error ? error.message : String(error)
    await atomicJson(statePath(config), state)
    throw error
  }
}
async function readPilotConfig(config: AgentConfig): Promise<KnowledgePilotConfig> {
  const registry = await readKnowledgeRegistry(config)
  if (registry) {
    // 项目范围与来源登记独立于旧聊天；个人来源列表清空后仍可读取、纠错已有主题记录。
    return {
      version: 1, pilotId: 'knowledge-20261023', enabled: registry.enabled, startedOn: registry.startedOn,
      sources: registry.projects.map((project) => ({ scope: project.scope, project: project.project,
        roots: project.roots.length ? project.roots : undefined,
        sessionIds: registry.sources.filter((source) => source.project === project.project).map((source) => source.sessionId),
      })),
    }
  }
  const raw = await readOptional(configPath(config))
  if (raw === undefined) throw new Error(`试运行配置不存在：${configPath(config)}`)
  const value = JSON.parse(raw) as KnowledgePilotConfig
  validateConfig(config, value)
  return value
}
function validateConfig(config: AgentConfig, value: KnowledgePilotConfig) {
  viewDirectory(config)
  if (!isAbsolute(config.dataDir) || !value || value.version !== 1 || value.pilotId !== 'knowledge-20261023' ||
    typeof value.enabled !== 'boolean' || !Array.isArray(value.sources) || !value.sources.length) {
    throw new Error('试运行配置无效。')
  }
  if (value.startedOn) validateDate(value.startedOn)
  for (const source of value.sources) {
    validateScope(source.scope)
    if (!source.project?.trim() || /[\r\n]/.test(source.project)) throw new Error('来源必须指定有效项目或主题。')
    for (const list of [source.sessionIds, source.roots]) {
      if (list !== undefined && (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string' || !entry.trim()))) {
        throw new Error('来源白名单必须是非空字符串列表。')
      }
    }
    if (!source.sessionIds?.length && !source.roots?.length) throw new Error('每个来源必须明确 sessionIds 或 roots。')
    if (source.roots?.some((root) => !isAbsolute(root) || resolve(root) === sep)) throw new Error('来源根目录必须是具体绝对路径。')
    if (source.scope === 'personal' && (!source.sessionIds?.length || source.roots?.length)) {
      throw new Error('个人主题必须使用明确会话白名单，不能按目录推广整场会话。')
    }
  }
}
function validateScope(scope: unknown): asserts scope is KnowledgePilotScope {
  if (scope !== 'work' && scope !== 'personal') throw new Error('必须明确指定工作或个人范围。')
}
function validateDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) ||
    new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new Error('日期必须为有效的 YYYY-MM-DD。')
}
function localDate(date: Date, timezone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}
function isWithin(root: string, path: string) {
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
async function readState(config: AgentConfig): Promise<PilotState> {
  const raw = await readOptional(statePath(config))
  if (raw === undefined) return { version: 1, items: [], runs: [], queries: [], viewStatus: 'pending' }
  const state = JSON.parse(raw) as PilotState
  if (state.version !== 1 || !Array.isArray(state.items) || !Array.isArray(state.runs) || !Array.isArray(state.queries)) {
    throw new Error('试运行状态损坏，请从备份核验；不能用空状态覆盖。')
  }
  let recovered = false
  for (const item of state.items) {
    if (item.scope !== 'unclassified' && !item.scopeReason) { item.proposedScope = item.scope; item.scope = 'unclassified'; recovered = true }
  }
  for (const run of state.runs) {
    if (run.status === 'in_progress' && run.processId && !processAlive(run.processId)) {
      run.status = 'failed'
      run.finishedAt = new Date().toISOString()
      run.error = '上次采集进程已退出，未获得完成回执；需重新运行核验。'
      await atomicJson(join(pilotRoot(config), 'runs', `${run.id}.json`), run)
      recovered = true
    }
  }
  if (recovered) await atomicJson(statePath(config), state)
  return state
}
async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
async function atomicJson(path: string, value: unknown) { await atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`) }
async function atomicWrite(path: string, text: string) {
  await mkdir(resolve(path, '..'), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(temporary, path)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(temporary, { force: true })
    throw error
  }
}
async function withLock<T>(config: AgentConfig, operation: () => Promise<T>): Promise<T> {
  await mkdir(pilotRoot(config), { recursive: true, mode: 0o700 })
  return withProcessFileLock(join(pilotRoot(config), 'write.flock'), operation)
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    // EPERM 或其他错误不能证明进程退出。
    return true
  }
}
