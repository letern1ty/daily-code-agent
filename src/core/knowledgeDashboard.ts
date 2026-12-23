import type { AgentConfig } from './config'
import { listEffectiveKnowledgeItems, type KnowledgeContextDependencies } from './knowledgeContext'
import { KNOWLEDGE_CATEGORIES, presentKnowledgeItem, type KnowledgeCategory, type KnowledgeDashboardItem } from './knowledgePresentation'
import { readKnowledgeRegistry, type KnowledgeRegistryScope } from './knowledgeRegistry'

export class KnowledgeDashboardError extends Error {
  readonly statusCode: 400 | 404 | 503
  constructor(statusCode: 400 | 404 | 503, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}
export interface KnowledgeDashboardInput {
  scope: KnowledgeRegistryScope
  project?: string
  topic?: string
  q?: string
  category?: string
  tag?: string
  offset?: number
  limit?: number
}

/** 对外仅给出两域范围，不泄露会话白名单、目录或登记理由。 */
export async function getKnowledgeDashboardStatus(config: AgentConfig) {
  const registry = await dashboardRegistry(config)
  return { status: 'ready' as const, rollout: 'pilot' as const, globalEnabled: false as const,
    projects: registry.projects.map(({ project, scope }) => ({ project, scope })) }
}

/** 目录只返回当前有效层的精确项目分组与全量计数，不返回正文或登记来源。 */
export async function getKnowledgeDashboardCatalog(config: AgentConfig, input: { scope: KnowledgeRegistryScope },
  deps: KnowledgeContextDependencies = {}) {
  validateInput(input)
  await validateProject(config, input)
  const result = await effectiveItems(config, input, deps)
  const groups = new Map<string, { count: number; categories: Map<KnowledgeCategory, number> }>()
  for (const item of result.items) {
    const group = groups.get(item.project) ?? { count: 0, categories: new Map<KnowledgeCategory, number>() }
    const category = presentKnowledgeItem(item).presentation.category
    group.count += 1
    group.categories.set(category, (group.categories.get(category) ?? 0) + 1)
    groups.set(item.project, group)
  }
  const topics = [...groups].map(([topic, group]) => ({ topic, count: group.count,
    categories: KNOWLEDGE_CATEGORIES.filter(value => group.categories.has(value)).map(value => ({ value, count: group.categories.get(value)! })) }))
    .sort((a, b) => a.topic.localeCompare(b.topic, 'zh-CN'))
  return { status: result.status, coverage: result.coverage, scope: input.scope, total: result.items.length,
    topics, layers: result.layers, notice: result.notice }
}

export async function listKnowledgeDashboardItems(config: AgentConfig, input: KnowledgeDashboardInput,
  deps: KnowledgeContextDependencies = {}) {
  validateInput(input)
  await validateProject(config, input)
  const result = await effectiveItems(config, input, deps)
  const query = input.q?.trim().toLocaleLowerCase() ?? ''
  // 搜索只消费覆盖层处理后的当前正文、目标及项目，旧正文不能参与召回。
  const matches = result.items.filter(item => !input.topic || item.project === input.topic).map(presentKnowledgeItem).filter(item => !query || searchableText(item).includes(query))
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.id.localeCompare(b.id))
  const facets = knowledgeFacets(matches)
  const filtered = matches.filter(item => (!input.category || item.presentation.category === input.category) &&
    (!input.tag || item.presentation.tags.includes(input.tag)))
  const offset = input.offset ?? 0
  const limit = input.limit ?? 20
  return { status: result.status, coverage: result.coverage, scope: input.scope,
    ...(input.project ? { project: input.project } : {}), ...(input.topic ? { topic: input.topic } : {}), total: filtered.length, facets,
    items: filtered.slice(offset, offset + limit), layers: result.layers, notice: result.notice, offset, limit }
}

export async function getKnowledgeDashboardItem(config: AgentConfig,
  input: Pick<KnowledgeDashboardInput, 'scope' | 'project' | 'topic'> & { id: string }, deps: KnowledgeContextDependencies = {}) {
  validateInput(input)
  validateKnowledgeDashboardId(input.id)
  await validateProject(config, input)
  const result = await effectiveItems(config, input, deps)
  const record = result.items.find(item => item.id === input.id && (!input.topic || item.project === input.topic))
  if (!record) {
    const layer = input.id.startsWith('pilot:') ? 'pilot' : 'chroma'
    if (result.layers.some(entry => entry.name === layer && entry.status !== 'available')) {
      throw new KnowledgeDashboardError(503, '目标知识来源暂不可用，请稍后重试。')
    }
    throw new KnowledgeDashboardError(404, '当前范围内没有这条有效知识。')
  }
  return { status: result.status, ...(input.topic ? { topic: input.topic } : {}), record: presentKnowledgeItem(record), layers: result.layers, notice: result.notice }
}

export function validateKnowledgeDashboardId(id: string) {
  if (typeof id !== 'string' || id.length > 4096 || /[\r\n\0]/.test(id)) invalid()
  if (id.startsWith('pilot:') && id.length > 6) return
  const parts = id.split(':')
  if (parts.length !== 3 || parts[0] !== 'chroma' || !parts[1] || !parts[2]) invalid()
  try {
    for (const value of parts.slice(1)) {
      const decoded = decodeURIComponent(value)
      if (!decoded.trim() || /[\r\n\0]/.test(decoded) || encodeURIComponent(decoded) !== value) invalid()
    }
  } catch { invalid() }
}
function validateInput(input: KnowledgeDashboardInput) {
  if (input.scope !== 'work' && input.scope !== 'personal') invalid()
  if (input.project !== undefined && (typeof input.project !== 'string' || !input.project.trim() ||
    input.project !== input.project.trim() || input.project.length > 200 || /[\r\n\0]/.test(input.project))) invalid()
  if (input.topic !== undefined && (typeof input.topic !== 'string' || !input.topic.trim() || input.topic !== input.topic.trim() ||
    input.topic.length > 200 || hasControlCharacters(input.topic))) invalid()
  if (input.q !== undefined && (typeof input.q !== 'string' || input.q.length > 200 || /\0/.test(input.q))) invalid()
  if (input.category !== undefined && (typeof input.category !== 'string' || !KNOWLEDGE_CATEGORIES.includes(input.category as KnowledgeCategory))) invalid()
  if (input.tag !== undefined && (typeof input.tag !== 'string' || !input.tag.trim() || input.tag !== input.tag.trim() ||
    [...input.tag].length > 60 || /[\r\n\0]/.test(input.tag))) invalid()
  if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0)) invalid()
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)) invalid()
}
function hasControlCharacters(value: string) {
  return [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}
function invalid(): never { throw new KnowledgeDashboardError(400, '知识查询参数不合法。') }
async function dashboardRegistry(config: AgentConfig) {
  try {
    const registry = await readKnowledgeRegistry(config)
    if (!registry?.enabled) throw new Error('disabled')
    return registry
  } catch { throw new KnowledgeDashboardError(503, '知识试点注册表暂不可用。') }
}
async function validateProject(config: AgentConfig, input: Pick<KnowledgeDashboardInput, 'scope' | 'project'>) {
  const registry = await dashboardRegistry(config)
  if (input.project && !registry.projects.some(project => project.project === input.project && project.scope === input.scope)) invalid()
}
async function effectiveItems(config: AgentConfig, input: Pick<KnowledgeDashboardInput, 'scope' | 'project'>,
  deps: KnowledgeContextDependencies) {
  try { return await listEffectiveKnowledgeItems(config, input, deps) }
  catch { throw new KnowledgeDashboardError(503, '当前有效知识暂不可用，请稍后重试。') }
}
function searchableText(item: KnowledgeDashboardItem) {
  return `${item.text} ${item.goal ?? ''} ${item.project} ${item.presentation.title} ${item.presentation.summary} ${item.presentation.tags.join(' ')}`.toLocaleLowerCase()
}
function knowledgeFacets(items: KnowledgeDashboardItem[]) {
  const categories = new Map<string, number>()
  const tags = new Map<string, number>()
  for (const item of items) {
    categories.set(item.presentation.category, (categories.get(item.presentation.category) ?? 0) + 1)
    for (const tag of item.presentation.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1)
  }
  return { categories: KNOWLEDGE_CATEGORIES.filter(value => categories.has(value)).map(value => ({ value, count: categories.get(value)! })),
    tags: [...tags].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'zh-CN')) }
}

