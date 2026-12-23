import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { AgentConfig } from './config'
import { withProcessFileLock } from './processFileLock'

export type KnowledgeRegistryScope = 'work' | 'personal'
export interface KnowledgeRegistryProject {
  project: string
  scope: KnowledgeRegistryScope
  roots: string[]
  reason: string
}
export interface KnowledgeRegistrySource {
  sessionId: string
  project: string
  reason: string
  registeredAt: string
  proof?: { sourcePath: string; turnId: string; sourceContentHash: string }
}
export interface KnowledgeRegistry {
  version: 1
  revision: number
  enabled: boolean
  rollout: 'pilot'
  startedOn?: string
  projects: KnowledgeRegistryProject[]
  sources: KnowledgeRegistrySource[]
}
export interface RegisterReviewedKnowledgeSourceInput {
  project: string
  sessionId: string
  reason: string
  sourcePath: string
  turnId: string
  sourceContentHash: string
  expectedRevision: number
}

const runtimeRoot = (config: AgentConfig) => join(config.dataDir, 'knowledge-runtime')
const registryPath = (config: AgentConfig) => join(runtimeRoot(config), 'registry.json')

/** 仅显式迁入已有两域；独立注册表创建后不再依赖原会话或旧试点配置。 */
export async function initializeKnowledgeRegistry(config: AgentConfig): Promise<KnowledgeRegistry> {
  return withRegistryLock(config, async () => {
    const current = await readKnowledgeRegistry(config)
    if (current) return current
    const legacyPath = join(config.dataDir, 'knowledge-pilot', 'config.json')
    await mkdir(dirname(legacyPath), { recursive: true, mode: 0o700 })
    // 与旧配置的写锁共用，迁入期间不能悄悄更换来源范围。
    return withProcessFileLock(join(dirname(legacyPath), 'write.flock'), async () => {
      const raw = await readOptional(legacyPath)
      if (raw === undefined) throw new Error('旧试点配置不存在，无法显式迁入知识注册表。')
      const legacy = JSON.parse(raw) as {
        version?: number; pilotId?: string; enabled?: boolean; startedOn?: string
        sources?: Array<{ scope: KnowledgeRegistryScope; project: string; roots?: string[]; sessionIds?: string[] }>
      }
      if (legacy.version !== 1 || legacy.pilotId !== 'knowledge-20261023' || typeof legacy.enabled !== 'boolean' ||
        !Array.isArray(legacy.sources) || !legacy.sources.length) throw new Error('旧试点配置无效，不能迁入。')
      const projects = new Map<string, KnowledgeRegistryProject>()
      const sources = new Map<string, KnowledgeRegistrySource>()
      const registeredAt = new Date().toISOString()
      for (const entry of legacy.sources) {
        validateScope(entry.scope)
        validateText(entry.project, '项目')
        for (const list of [entry.roots, entry.sessionIds]) {
          if (list !== undefined && (!Array.isArray(list) || list.some((value) => typeof value !== 'string' || !value.trim()))) {
            throw new Error('旧试点来源白名单无效。')
          }
        }
        if (!entry.roots?.length && !entry.sessionIds?.length) throw new Error('旧试点来源白名单不能为空。')
        if (entry.scope === 'personal' && entry.roots?.length) throw new Error('个人主题不能从目录扩展来源。')
        const previous = projects.get(entry.project)
        if (previous && previous.scope !== entry.scope) throw new Error('同一项目不能跨域迁入。')
        const project = previous ?? { project: entry.project, scope: entry.scope, roots: [], reason: '从已选择的试运行项目范围显式迁入' }
        for (const root of entry.roots ?? []) {
          validateRoot(root)
          const normalized = resolve(root)
          if (!project.roots.includes(normalized)) project.roots.push(normalized)
        }
        projects.set(project.project, project)
        for (const sessionId of entry.sessionIds ?? []) {
          validateIdentity(sessionId, '会话标识')
          const existing = sources.get(sessionId)
          if (existing && existing.project !== entry.project) throw new Error('同一会话不能跨项目迁入。')
          sources.set(sessionId, { sessionId, project: entry.project, reason: '从已授权的试运行会话白名单显式迁入', registeredAt })
        }
      }
      const registry: KnowledgeRegistry = {
        version: 1, revision: 1, enabled: legacy.enabled, rollout: 'pilot', startedOn: legacy.startedOn,
        projects: [...projects.values()], sources: [...sources.values()],
      }
      validateRegistry(registry)
      await atomicRegistry(config, registry)
      return registry
    })
  })
}

/** 缺失时供旧入口兼容回退；损坏必须报错，禁止以空表覆盖。 */
export async function readKnowledgeRegistry(config: AgentConfig): Promise<KnowledgeRegistry | undefined> {
  validateDataDir(config)
  const raw = await readOptional(registryPath(config))
  if (raw === undefined) return undefined
  try {
    const value = JSON.parse(raw) as KnowledgeRegistry
    validateRegistry(value)
    return value
  } catch (error) {
    throw new Error('独立知识注册表损坏，拒绝按空配置继续。', { cause: error })
  }
}

/** 调度和CLI共用探测；已初始化的注册表优先，损坏时明确失败。 */
export async function hasKnowledgeRuntimeConfiguration(config: AgentConfig): Promise<boolean> {
  const registry = await readKnowledgeRegistry(config)
  if (registry) return registry.enabled
  return (await readOptional(join(config.dataDir, 'knowledge-pilot', 'config.json'))) !== undefined
}

/**
 * 内部登记边界：调用方必须先重读本机日志，核验原生会话、轮次、完整正文哈希及人类来源。
 * 本函数只验证字段与并发版本、保存调用方的核验凭据，不把字段自述当成已读取原文。
 * 普通 CLI 不得直接暴露此 API；应经经过上述核验的发现/审查入口调用。
 */
export async function registerReviewedKnowledgeSource(config: AgentConfig, input: RegisterReviewedKnowledgeSourceInput): Promise<KnowledgeRegistry> {
  validateText(input.project, '项目')
  validateText(input.reason, '核验理由')
  validateIdentity(input.sessionId, '会话标识')
  validateIdentity(input.turnId, '轮次标识')
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) throw new Error('注册表版本必须为正整数。')
  if (typeof input.sourcePath !== 'string' || !isAbsolute(input.sourcePath) || !/\.jsonl(?:\.zst)?$/.test(input.sourcePath) || input.sourcePath.includes('\0') ||
    typeof input.sourceContentHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.sourceContentHash)) throw new Error('来源核验凭据格式无效。')
  return withRegistryLock(config, async () => {
    const registry = await readKnowledgeRegistry(config)
    if (!registry) throw new Error('独立知识注册表尚未初始化。')
    if (!registry.projects.some((project) => project.project === input.project)) throw new Error('只能追加既有项目的来源，不能新增项目或扩大推广阶段。')
    const existing = registry.sources.find((source) => source.sessionId === input.sessionId)
    if (existing) {
      if (existing.project !== input.project) throw new Error('会话已登记到其他项目，不能跨项目或跨域覆盖。')
      // 已登记的同一来源不再次写入；重试旧 revision 也不会重复追加或改变核验凭据。
      return registry
    }
    if (registry.revision !== input.expectedRevision) throw new Error('注册表版本冲突：请重新读取并核验候选。')
    registry.sources.push({
      sessionId: input.sessionId, project: input.project, reason: input.reason.trim(), registeredAt: new Date().toISOString(),
      proof: { sourcePath: resolve(input.sourcePath), turnId: input.turnId, sourceContentHash: input.sourceContentHash },
    })
    registry.revision += 1
    validateRegistry(registry)
    await atomicRegistry(config, registry)
    return registry
  })
}

function validateRegistry(value: KnowledgeRegistry) {
  if (!value || value.version !== 1 || !Number.isInteger(value.revision) || value.revision < 1 ||
    typeof value.enabled !== 'boolean' || value.rollout !== 'pilot' || !Array.isArray(value.projects) ||
    value.projects.length !== 2 || !Array.isArray(value.sources)) throw new Error('注册表结构或推广阶段无效。')
  if (value.startedOn !== undefined) validateDate(value.startedOn)
  const projectNames = new Set<string>()
  const scopes = new Set<KnowledgeRegistryScope>()
  for (const project of value.projects) {
    validateText(project.project, '项目')
    validateText(project.reason, '项目范围理由')
    validateScope(project.scope)
    if (projectNames.has(project.project) || scopes.has(project.scope) || !Array.isArray(project.roots)) throw new Error('仅允许既有工作项目与个人主题各一个。')
    projectNames.add(project.project)
    scopes.add(project.scope)
    if (project.scope === 'personal' && project.roots.length) throw new Error('个人主题不能按目录扩展。')
    for (const root of project.roots) validateRoot(root)
    if (new Set(project.roots.map((root) => resolve(root))).size !== project.roots.length) throw new Error('项目根目录重复。')
  }
  const sessions = new Set<string>()
  for (const source of value.sources) {
    validateIdentity(source.sessionId, '会话标识')
    validateText(source.reason, '来源理由')
    if (!projectNames.has(source.project) || sessions.has(source.sessionId) || typeof source.registeredAt !== 'string' || !Number.isFinite(Date.parse(source.registeredAt))) throw new Error('登记来源无效或重复。')
    sessions.add(source.sessionId)
    if (source.proof && (typeof source.proof.sourcePath !== 'string' || !isAbsolute(source.proof.sourcePath) || !/\.jsonl(?:\.zst)?$/.test(source.proof.sourcePath) ||
      source.proof.sourcePath.includes('\0') || typeof source.proof.sourceContentHash !== 'string' || !/^[a-f0-9]{64}$/.test(source.proof.sourceContentHash))) throw new Error('来源凭据无效。')
    if (source.proof) validateIdentity(source.proof.turnId, '轮次标识')
  }
}
function validateDataDir(config: AgentConfig) { if (!isAbsolute(config.dataDir)) throw new Error('知识运行数据目录必须为绝对路径。') }
function validateText(value: string, label: string) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\r\n\0]/.test(value)) throw new Error(`${label}必须为非空单行文本。`)
}
function validateIdentity(value: string, label: string) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value)) throw new Error(`${label}无效。`) }
function validateScope(value: unknown): asserts value is KnowledgeRegistryScope { if (value !== 'work' && value !== 'personal') throw new Error('知识范围无效。') }
function validateRoot(path: string) { if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) === sep || path.includes('\0')) throw new Error('项目必须使用具体绝对根目录。') }
function validateDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) ||
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) throw new Error('观察起点日期无效。')
}
async function readOptional(path: string) {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
async function withRegistryLock<T>(config: AgentConfig, operation: () => Promise<T>): Promise<T> {
  validateDataDir(config)
  await mkdir(runtimeRoot(config), { recursive: true, mode: 0o700 })
  return withProcessFileLock(join(runtimeRoot(config), 'registry.flock'), operation)
}
async function atomicRegistry(config: AgentConfig, registry: KnowledgeRegistry) {
  const path = registryPath(config)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(registry, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(temporary, path)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(temporary, { force: true })
    throw error
  }
}
