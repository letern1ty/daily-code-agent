import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { AgentConfig } from './config'
import type { KnowledgeRecord } from './kbAudit'
import { getCurrentLegacyReview, readKnowledgeLegacyReviews, readLegacyKnowledgeRecords,
  type KnowledgeLegacyReviews, type KnowledgeLegacyReview } from './knowledgeLegacyReview'
import { getKnowledgePilotHandoff, reviseKnowledgePilotItem, type KnowledgePilotScope } from './knowledgePilot'
import { withProcessFileLock } from './processFileLock'
import { readKnowledgeRegistry } from './knowledgeRegistry'

type Scope = KnowledgePilotScope | 'shared'
export interface KnowledgeContextItem {
  id: string
  revision: string
  project: string
  scope: Scope
  text: string
  goal?: string
  date?: string
  presentationHints?: { title?: string; type?: string; tags?: string | string[] }
  verification: 'source_recorded' | 'legacy_active_unverified' | 'historical_reference' | 'user_corrected'
  scopeReview?: { revision: number; sourceContentHash: string; evidence: KnowledgeLegacyReview['evidence']; kind: 'historical_reference' }
  source: { kind: 'pilot' | 'chroma'; id: string; collection?: string; path?: string; line?: number }
}
interface Override {
  id: string
  scope: Scope
  project: string
  revision: number
  action: 'correct' | 'forget'
  text?: string
  updatedAt: string
}
interface Overlay { version: 1; overrides: Override[] }
export interface KnowledgeContextDependencies {
  readLegacy?: () => Promise<KnowledgeRecord[]>
  dbPath?: string
}
export interface KnowledgeContextInput {
  scope: KnowledgePilotScope
  query: string
  project?: string
  limit?: number
}
const overlayPath = (config: AgentConfig) => join(config.dataDir, 'knowledge-context', 'overrides.json')
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** 适配层独立于聊天；当前只消费已登记的两域试点及明确标记为shared的旧知识。 */
export async function getKnowledgeContext(config: AgentConfig, input: KnowledgeContextInput, deps: KnowledgeContextDependencies = {}) {
  validateInput(input)
  const started = performance.now()
  const result = await readEntries(config, input, deps)
  const terms = queryTerms(input.query)
  const items = result.items.map((item) => ({ item, score: score(item, terms) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id))
    .slice(0, input.limit ?? 5).map(({ item }) => item)
  return {
    status: result.layers.every((layer) => layer.status === 'available') ? 'ready' as const : 'degraded' as const,
    coverage: 'pilot-registry' as const, scope: input.scope, project: input.project,
    items, layers: result.layers, elapsedMs: Math.round(performance.now() - started),
    notice: '返回的是来源记录或旧库有效条目；助手自述与旧库active标记均不等于独立事实验收。historical_reference仅经范围补证，不能当作当前已验证事实。',
  }
}

/** 看板与上下文共用有效知识读取；不排名或截断，禁止回退到原始正文。 */
export async function listEffectiveKnowledgeItems(config: AgentConfig,
  input: { scope: KnowledgePilotScope; project?: string }, deps: KnowledgeContextDependencies = {}) {
  const result = await readEntries(config, input, deps, true)
  return {
    ...result,
    status: result.layers.every(layer => layer.status === 'available') ? 'ready' as const : 'degraded' as const,
    coverage: 'pilot-registry' as const,
    notice: '仅展示已登记试点范围的当前有效知识；历史参考仅经范围补证，不能当作当前已验证事实。来源不可用时不回退原始资料。',
  }
}

export interface KnowledgeFeedbackInput {
  scope: KnowledgePilotScope
  utterance: string
  query?: string
  project?: string
  targetId?: string
  expectedRevision?: string
}

/** 自然语言授权与定位分开：有唯一目标才写入，多个匹配时不猜目标。 */
export async function applyKnowledgeFeedback(config: AgentConfig, input: KnowledgeFeedbackInput, deps: KnowledgeContextDependencies = {}) {
  validateScope(input.scope)
  const intent = parseFeedback(input.utterance)
  if (!intent) return { status: 'not_actionable' as const, reason: '未识别到明确的知识更正或撤出请求；没有写入。' }
  if (intent.action === 'correct' && !intent.text) return { status: 'needs_clarification' as const,
    reason: '已识别更正意图，需要补充正确内容；保持当前记录。', candidates: [] }
  if (!input.targetId && !input.query?.trim()) {
    return { status: 'needs_clarification' as const, reason: '需要从当前任务定位所指知识；可由助手提供相关主题，无需用户填写ID。', candidates: [] }
  }
  const entries = await readEntries(config, input, deps)
  const requiredLayer = input.targetId?.startsWith('pilot:') ? 'pilot' : input.targetId?.startsWith('chroma:') ? 'chroma' : undefined
  const unavailable = entries.layers.filter((layer) => layer.status !== 'available' && (!input.targetId || !requiredLayer || layer.name === requiredLayer))
  // 来源缺失会改变候选集合，不能从残余结果推断“唯一目标”。显式ID只依赖其所属层。
  if (unavailable.length) return { status: 'source_unavailable' as const, retryable: true,
    reason: '目标定位所需知识来源暂不可用；保持原知识，恢复来源后重试。', unavailableSources: unavailable.map((layer) => layer.name) }
  let candidates = input.targetId ? entries.items.filter((item) => item.id === input.targetId) :
    entries.items.filter((item) => score(item, queryTerms(input.query!)) > 0)
  if (candidates.length !== 1) {
    // 不把低相关候选正文带进澄清，尤其是共享检索中的其他议题。
    candidates = candidates.slice(0, 5)
    return { status: 'needs_clarification' as const, reason: '未能唯一定位目标；保持原知识，需补充所指主题。',
      candidates: candidates.map((item) => ({ id: item.id, project: item.project, goal: item.goal, date: item.date })) }
  }
  const target = candidates[0]
  const expected = input.expectedRevision ?? target.revision
  if (expected !== target.revision) throw new Error('版本冲突：请重新读取目标知识后处理反馈。')
  if (target.source.kind === 'pilot') {
    const result = await reviseKnowledgePilotItem(config, { id: target.source.id,
      expectedRevision: Number(expected.replace(/^pilot:/, '')), action: intent.action, text: intent.text })
    return { status: 'applied' as const, id: target.id, scope: target.scope, action: intent.action, revision: `pilot:${result.revision}`,
      boundary: '更新试点派生知识与视图；原始聊天及备份保持独立。' }
  }
  return withOverlayLock(config, async () => {
    // 重新读取权威来源与覆盖层，拒绝查询后发生的并发版本变化。
    const overlay = await readOverlay(config)
    const registry = await readRegistry(config)
    const reviews = await readKnowledgeLegacyReviews(config)
    const records = await readLegacy(config, deps)
    const record = records.find((entry) => legacyId(entry) === target.id)
    const current = record && legacyItem(record, input.scope, input.project, registry, overlay, reviews)
    if (!current || current.revision !== expected) throw new Error('版本冲突：旧知识已变化或退出当前范围。')
    const previous = overlay.overrides.find((entry) => entry.id === target.id)
    const next: Override = { id: target.id, scope: current.scope, project: current.project,
      revision: (previous?.revision ?? 0) + 1, action: intent.action,
      ...(intent.text ? { text: intent.text } : {}), updatedAt: new Date().toISOString() }
    overlay.overrides = overlay.overrides.filter((entry) => entry.id !== target.id)
    overlay.overrides.push(next)
    await saveOverlay(config, overlay)
    return { status: 'applied' as const, id: target.id, scope: target.scope, action: intent.action,
      revision: `${current.revision.split(':')[0]}:${next.revision}`,
      boundary: '用户修订或撤出覆盖当前适配层检索；原Chroma、旧MCP入口、原始聊天及备份需在全局推广时统一接入该约束。' }
  })
}

function parseFeedback(value: string): { action: 'correct' | 'forget'; text?: string } | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (/^(?:这条|那条|该条)(?:知识|记录|结论)?不对[。！!\s]*$/.test(text)) return { action: 'correct' }
  const corrected = /^(?:请)?(?:把)?(?:这条|那条|该条)(?:知识|记录|结论)?(?:不对[，,]\s*(?:应该是|应为)|(?:更正|修改|改|纠正)(?:为|成))[:：]?\s*([\s\S]+)$/.exec(text)
  if (corrected?.[1].trim()) return { action: 'correct', text: corrected[1].trim() }
  if (/^(?:请)?(?:忘记|撤出|删除)(?:这条|那条|该条)(?:知识|记录|结论)?[。！!\s]*$/.test(text) ||
    /^(?:请)?(?:这条|那条|该条)(?:知识|记录|结论)?(?:不要|别)(?:再)?(?:用于知识库|记入知识库|保存(?:到知识库)?|记住)[。！!\s]*$/.test(text)) return { action: 'forget' }
  return undefined
}

async function readEntries(config: AgentConfig, input: { scope: KnowledgePilotScope; project?: string }, deps: KnowledgeContextDependencies,
  requireIndependentRegistry = false) {
  validateScope(input.scope)
  const registry = await readRegistry(config, requireIndependentRegistry)
  if (input.project && registry[input.project] !== input.scope) throw new Error('项目不属于已登记的当前范围。')
  const [pilot, legacy] = await Promise.allSettled([
    getKnowledgePilotHandoff(config, input), readLegacy(config, deps),
  ])
  const overlay = await withOverlayLock(config, () => readOverlay(config))
  const reviews = await readKnowledgeLegacyReviews(config)
  const items: KnowledgeContextItem[] = []
  if (pilot.status === 'fulfilled') {
    for (const item of pilot.value.items) {
      if (registry[item.project] !== input.scope) continue
      items.push({ id: `pilot:${item.id}`, revision: `pilot:${item.revision}`, project: item.project,
        scope: item.scope as KnowledgePilotScope, text: item.disposition === 'corrected' ? item.correction! : item.assistantSummary,
        ...(item.disposition !== 'corrected' ? { goal: item.userSummary } : {}), date: item.date,
        verification: item.disposition === 'corrected' ? 'user_corrected' : 'source_recorded',
        source: { kind: 'pilot', id: item.id, path: item.sourcePath, line: item.sourceLine } })
    }
  }
  if (legacy.status === 'fulfilled') for (const record of legacy.value) {
    const item = legacyItem(record, input.scope, input.project, registry, overlay, reviews)
    if (item) items.push(item)
  }
  return { items, layers: [
    { name: 'pilot', status: pilot.status === 'fulfilled' ? 'available' : 'unavailable' },
    { name: 'chroma', status: legacy.status === 'fulfilled' ? 'available' : 'unavailable' },
  ] }
}

function legacyId(record: KnowledgeRecord) { return `chroma:${encodeURIComponent(record.collection)}:${encodeURIComponent(record.id)}` }
function legacyItem(record: KnowledgeRecord, scope: KnowledgePilotScope, projectFilter: string | undefined,
  registry: Record<string, KnowledgePilotScope>, overlay: Overlay, reviews: KnowledgeLegacyReviews): KnowledgeContextItem | undefined {
  const id = legacyId(record)
  const override = overlay.overrides.find((entry) => entry.id === id)
  // 撤出先于范围补证；补证无权恢复或改域搬运被修订内容。
  if (override?.action === 'forget') return undefined
  const m = record.metadata
  const review = getCurrentLegacyReview(record, reviews, registry)
  if (!review && reviews.reviews.some(entry => entry.collection === record.collection && entry.id === record.id)) return undefined
  if ((!review && m.status !== 'active') || !record.document.trim() ||
    ['invalidAt', 'invalidatedAt', 'supersededBy', 'supersededAt', 'archivedAt', 'withdrawnAt', 'forgottenAt', 'deletedAt', 'withdrawn', 'forgotten', 'deleted']
      .some(key => Boolean(m[key]))) return undefined
  if (m.expiresAt) {
    const expiry = Date.parse(String(m.expiresAt))
    if (!Number.isFinite(expiry) || expiry <= Date.now()) return undefined
  }
  const project = review?.project ?? String(m.project ?? '')
  // 项目标签只限定候选范围，不能证明正文归属；旧记录也必须有明确scope。
  const actualScope: Scope | undefined = review?.scope ?? (project === '通用' && m.scope === 'shared' ? 'shared' :
    registry[project] && m.scope === registry[project] ? registry[project] : undefined)
  if (!actualScope || (actualScope !== scope && actualScope !== 'shared') || (projectFilter && project !== projectFilter)) return undefined
  if ((m.scope === 'work' || m.scope === 'personal') && m.scope !== actualScope) return undefined
  // 旧记录被重新归属时，不将旧域的更正内容搬到新域，也不回退到被更正的旧正文。
  if (override && (override.project !== project || override.scope !== actualScope)) return undefined
  const sourceVersion = review ? hash({ record, reviewRevision: review.revision, reviewHash: review.sourceContentHash }) : hash(record)
  return { id, revision: `${sourceVersion}:${override?.revision ?? 0}`, project, scope: actualScope,
    text: override?.text ?? record.document, date: typeof m.date === 'string' ? m.date : undefined,
    verification: override ? 'user_corrected' : review ? 'historical_reference' : 'legacy_active_unverified',
    ...(!override ? { presentationHints: legacyPresentationHints(m) } : {}),
    ...(review ? { scopeReview: { revision: review.revision, sourceContentHash: review.sourceContentHash,
      evidence: review.evidence, kind: 'historical_reference' as const } } : {}),
    source: { kind: 'chroma', id: record.id, collection: record.collection } }
}

/** 只转交阅读组织线索；覆盖层更正后不继承旧标题、类型或标签。 */
function legacyPresentationHints(metadata: Record<string, unknown>): KnowledgeContextItem['presentationHints'] {
  return {
    ...(typeof metadata.title === 'string' ? { title: metadata.title } : {}),
    ...(typeof metadata.type === 'string' ? { type: metadata.type } : {}),
    ...(typeof metadata.tags === 'string' ? { tags: metadata.tags } : Array.isArray(metadata.tags) ?
      { tags: metadata.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
  }
}

async function readLegacy(_config: AgentConfig, deps: KnowledgeContextDependencies): Promise<KnowledgeRecord[]> {
  if (deps.readLegacy) return deps.readLegacy()
  return readLegacyKnowledgeRecords(_config, deps)
}

async function readRegistry(config: AgentConfig, requireIndependentRegistry = false): Promise<Record<string, KnowledgePilotScope>> {
  const runtime = await readKnowledgeRegistry(config)
  if (runtime) {
    if (!runtime.enabled) throw new Error('独立知识注册表已停用。')
    return Object.fromEntries(runtime.projects.map((project) => [project.project, project.scope]))
  }
  if (requireIndependentRegistry) throw new Error('独立知识注册表尚未初始化。')
  const value = JSON.parse(await readFile(join(config.dataDir, 'knowledge-pilot', 'config.json'), 'utf8')) as {
    version: unknown; enabled: unknown; sources: Array<{ scope: KnowledgePilotScope; project: string }>
  }
  if (value.version !== 1 || value.enabled !== true || !Array.isArray(value.sources)) throw new Error('已登记试点范围不可用。')
  const registry: Record<string, KnowledgePilotScope> = Object.create(null)
  for (const source of value.sources) {
    validateScope(source.scope)
    if (!source.project?.trim() || (registry[source.project] && registry[source.project] !== source.scope)) throw new Error('登记项目归属冲突。')
    registry[source.project] = source.scope
  }
  return registry
}

function validateScope(scope: string) {
  if (scope !== 'work' && scope !== 'personal') throw new Error('必须由当前任务明确工作或个人范围。')
}
function validateInput(input: KnowledgeContextInput) {
  validateScope(input.scope)
  if (!input.query?.trim()) throw new Error('检索内容不能为空。')
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 20)) throw new Error('上下文条数须为1到20。')
}
function queryTerms(value: string): string[] {
  const stopwords = new Set(['我', '的', '是', '了', '在', '怎么', '如何', '之前', '上次', '这条', '那个', '一下', '请', '帮我', '记录', '知识'])
  return [...new Set([...new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(value.toLowerCase())]
    .filter((entry) => entry.isWordLike && !stopwords.has(entry.segment)).map((entry) => entry.segment))]
}
function score(item: KnowledgeContextItem, terms: string[]) {
  const text = `${item.goal ?? ''} ${item.text}`.toLowerCase()
  return terms.reduce((sum, term) => sum + (text.includes(term) ? term.length : 0), 0)
}
async function withOverlayLock<T>(config: AgentConfig, action: () => Promise<T>) {
  return withProcessFileLock(join(config.dataDir, 'knowledge-context', 'write.flock'), action)
}
async function readOverlay(config: AgentConfig): Promise<Overlay> {
  let raw: string
  try { raw = await readFile(overlayPath(config), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, overrides: [] }
    throw error
  }
  const value = JSON.parse(raw) as Overlay
  if (value.version !== 1 || !Array.isArray(value.overrides)) throw new Error('知识修订覆盖层损坏。')
  const seen = new Set<string>()
  for (const item of value.overrides) {
    if (!item.id?.startsWith('chroma:') || seen.has(item.id) || !Number.isInteger(item.revision) || item.revision < 1 ||
      !['work', 'personal', 'shared'].includes(item.scope) || !item.project || !['correct', 'forget'].includes(item.action) ||
      (item.action === 'correct' && !item.text?.trim()) || (item.action === 'forget' && item.text !== undefined)) throw new Error('知识修订覆盖层结构损坏。')
    seen.add(item.id)
  }
  return value
}
async function saveOverlay(config: AgentConfig, value: Overlay) {
  const path = overlayPath(config)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}
