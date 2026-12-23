import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentConfig } from './config'
import type { KnowledgeRecord } from './kbAudit'
import { readKnowledgeRegistry, type KnowledgeRegistryScope } from './knowledgeRegistry'
import { withProcessFileLock } from './processFileLock'

const execFileAsync = promisify(execFile)
const collections = ['notes', 'decisions', 'apis', 'todos', 'bugs']
export interface KnowledgeLegacyMetadataStorage {
  key: string
  string_value: string | null
  int_value: number | null
  float_value: number | null
  bool_value: number | null
}
export interface KnowledgeLegacyRecord extends KnowledgeRecord {
  metadataStorage?: KnowledgeLegacyMetadataStorage[]
}
export interface KnowledgeLegacyDependencies {
  readLegacy?: () => Promise<KnowledgeLegacyRecord[]>
  dbPath?: string
}
export interface KnowledgeLegacyEvidence { path: string; sha256: string; claim?: string }
export interface KnowledgeLegacyReview {
  collection: string
  id: string
  sourceContentHash: string
  scope: KnowledgeRegistryScope
  project: string
  reason: string
  evidence: KnowledgeLegacyEvidence[]
  quality: 'complete'
  kind: 'historical_reference'
  verification: 'source_recorded'
  revision: number
  registryRevision: number
  reviewedAt: string
}
export interface KnowledgeLegacyReviews { version: 1; revision: number; reviews: KnowledgeLegacyReview[] }
export interface ReviewLegacyKnowledgeInput {
  collection: string
  id: string
  sourceContentHash: string
  scope: KnowledgeRegistryScope
  project: string
  reason: string
  evidence: KnowledgeLegacyEvidence[]
  quality: 'complete'
  expectedRevision: number
}
const root = (config: AgentConfig) => join(config.dataDir, 'knowledge-runtime')
const reviewPath = (config: AgentConfig) => join(root(config), 'legacy-reviews.json')
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const hashPattern = /^[a-f0-9]{64}$/

/** v1=UTF-8 JSON.stringify([collection,id,完整document,递归按键排序metadata,按key排序原始storage列或null])。 */
export function hashLegacyKnowledgeRecord(record: KnowledgeLegacyRecord): string {
  validateRecord(record)
  const storage = record.metadataStorage ? [...record.metadataStorage].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .map((cell) => [cell.key, cell.string_value, cell.int_value, cell.float_value, cell.bool_value]) : null
  return sha(JSON.stringify([record.collection, record.id, record.document, canonical(record.metadata), storage]))
}
function canonical(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))) return value
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]))
  }
  throw new Error('旧知识metadata含不支持的类型，不能计算完整来源指纹。')
}

/** 单次只读SELECT取得完整正文与原始metadata列，不调用会创建空库的旧reader。 */
export async function readLegacyKnowledgeRecords(_config: AgentConfig, deps: KnowledgeLegacyDependencies = {}): Promise<KnowledgeLegacyRecord[]> {
  if (deps.readLegacy) {
    const records = await deps.readLegacy()
    for (const record of records) validateRecord(record)
    return records
  }
  const dbPath = deps.dbPath ?? join(homedir(), '.hupu-kb', 'chroma_db', 'chroma.sqlite3')
  if (!isAbsolute(dbPath) || /[\0\r\n]/.test(dbPath)) throw new Error('旧知识SQLite路径必须为绝对路径。')
  const query = `select c.name as collection,e.embedding_id as id,coalesce(doc.string_value,'') as document,
    coalesce((select json_group_array(json_object('key',key,'string_value',string_value,'int_value',int_value,
      'float_value',float_value,'bool_value',bool_value)) from
      (select key,string_value,int_value,float_value,bool_value from embedding_metadata
       where id=e.id and key!='chroma:document' order by key)), '[]') as storage
    from collections c join segments s on s.collection=c.id and s.scope='METADATA'
    join embeddings e on e.segment_id=s.id
    left join embedding_metadata doc on doc.id=e.id and doc.key='chroma:document'
    where c.name in (${collections.map((value) => `'${value}'`).join(',')}) order by c.name,e.embedding_id`
  const { stdout } = await execFileAsync('/usr/bin/sqlite3', ['-readonly', '-json', dbPath, query], {
    timeout: 2000, maxBuffer: 20 * 1024 * 1024,
  })
  const rows = stdout.trim() ? JSON.parse(stdout) as Array<{ collection: string; id: string; document: string; storage: string }> : []
  if (!Array.isArray(rows)) throw new Error('旧知识SQLite返回结构无效。')
  const records = rows.map((row) => {
    const metadataStorage = JSON.parse(row.storage) as KnowledgeLegacyMetadataStorage[]
    validateStorage(metadataStorage)
    const metadata = Object.fromEntries(metadataStorage.map((cell) => [cell.key, cell.string_value ?? cell.int_value ?? cell.float_value ??
      (cell.bool_value === null ? null : cell.bool_value !== 0)]))
    const record: KnowledgeLegacyRecord = { collection: row.collection, id: row.id, document: row.document, metadata, metadataStorage }
    validateRecord(record)
    return record
  })
  const seen = new Set<string>()
  for (const record of records) {
    const key = JSON.stringify([record.collection, record.id])
    if (seen.has(key)) throw new Error('旧知识来源标识重复，拒绝选择任一副本。')
    seen.add(key)
  }
  return records
}

/** 无侧表视为空表；损坏、重复或未知状态均报错，不以空表覆盖。 */
export async function readKnowledgeLegacyReviews(config: AgentConfig): Promise<KnowledgeLegacyReviews> {
  validateDataDir(config)
  let raw: string
  try { raw = await readFile(reviewPath(config), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, revision: 0, reviews: [] }
    throw error
  }
  try {
    const table = JSON.parse(raw) as KnowledgeLegacyReviews
    validateTable(table)
    return table
  } catch (error) { throw new Error('旧知识补证侧表损坏，拒绝按空表继续。', { cause: error }) }
}

/** 消费时再次绑定当前完整来源及项目映射；范围补证不代表事实验收。覆盖层优先由context统一处理。 */
export function getCurrentLegacyReview(record: KnowledgeLegacyRecord, table: KnowledgeLegacyReviews,
  registry: Record<string, KnowledgeRegistryScope>): KnowledgeLegacyReview | undefined {
  validateTable(table)
  const review = table.reviews.find((item) => item.collection === record.collection && item.id === record.id)
  if (!review || registry[review.project] !== review.scope) return undefined
  try {
    if (hashLegacyKnowledgeRecord(record) !== review.sourceContentHash) return undefined
    validateEligibility(record, review.scope, registry)
  } catch { return undefined }
  return review
}

/** 仅管理员补证入口：重读来源和本机完整证据文件，CAS原子保存侧层；不改Chroma或用户修订表。 */
export async function reviewLegacyKnowledgeRecord(config: AgentConfig, input: ReviewLegacyKnowledgeInput,
  deps: KnowledgeLegacyDependencies = {}): Promise<KnowledgeLegacyReviews> {
  validateDataDir(config)
  validateReviewFields(input)
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error('补证侧表版本必须为安全非负整数。')
  return withProcessFileLock(join(root(config), 'legacy-reviews.flock'), async () => {
    const table = await readKnowledgeLegacyReviews(config)
    if (table.revision !== input.expectedRevision) throw new Error('补证侧表版本冲突，请重新读取并核验。')
    if (table.revision === Number.MAX_SAFE_INTEGER) throw new Error('补证侧表版本已达安全上限，拒绝递增。')
    const registry = await readKnowledgeRegistry(config)
    if (!registry?.enabled) throw new Error('独立知识注册表缺失或停用，不能补证。')
    if (!Number.isSafeInteger(registry.revision)) throw new Error('注册表版本超出安全整数范围。')
    const scopes = Object.fromEntries(registry.projects.map((project) => [project.project, project.scope]))
    if (scopes[input.project] !== input.scope) throw new Error('补证项目未知或不属于当前登记域。')
    const records = await readLegacyKnowledgeRecords(config, deps)
    const matches = records.filter((record) => record.collection === input.collection && record.id === input.id)
    if (matches.length !== 1) throw new Error('未能唯一定位真实旧知识来源。')
    const record = matches[0]
    if (hashLegacyKnowledgeRecord(record) !== input.sourceContentHash) throw new Error('完整来源指纹已变化，请重新核验。')
    validateEligibility(record, input.scope, scopes)
    await assertNotForgotten(config, record)
    for (const evidence of input.evidence) await verifyEvidence(evidence)
    // 核验文件期间来源可能变化；提交前再读，消费者之后仍逐次核对完整hash。
    const latest = (await readLegacyKnowledgeRecords(config, deps)).filter((item) => item.collection === input.collection && item.id === input.id)
    if (latest.length !== 1 || hashLegacyKnowledgeRecord(latest[0]) !== input.sourceContentHash) throw new Error('补证期间完整来源变化，没有保存。')
    await assertNotForgotten(config, record)
    const currentRegistry = await readKnowledgeRegistry(config)
    if (!currentRegistry?.enabled || currentRegistry.revision !== registry.revision ||
      !currentRegistry.projects.some((project) => project.project === input.project && project.scope === input.scope)) throw new Error('补证期间注册范围变化，没有保存。')
    const review: KnowledgeLegacyReview = { collection: input.collection, id: input.id, sourceContentHash: input.sourceContentHash,
      scope: input.scope, project: input.project, reason: input.reason, evidence: input.evidence.map((entry) => ({ ...entry })),
      quality: 'complete', kind: 'historical_reference', verification: 'source_recorded', revision: table.revision + 1,
      registryRevision: registry.revision, reviewedAt: new Date().toISOString() }
    const next: KnowledgeLegacyReviews = { version: 1, revision: table.revision + 1,
      reviews: [...table.reviews.filter((item) => item.collection !== input.collection || item.id !== input.id), review] }
    validateTable(next)
    await saveTable(config, next)
    return next
  })
}

function validateEligibility(record: KnowledgeLegacyRecord, scope: KnowledgeRegistryScope, registry: Record<string, KnowledgeRegistryScope>) {
  const m = record.metadata
  if (m.status !== undefined && m.status !== null && m.status !== '' && m.status !== 'active') throw new Error('显式非active旧知识不能通过补证复活。')
  if (['invalidAt', 'invalidatedAt', 'supersededBy', 'supersededAt', 'archivedAt', 'withdrawnAt', 'forgottenAt', 'deletedAt', 'withdrawn', 'forgotten', 'deleted']
    .some((key) => Boolean(m[key]))) throw new Error('失效、归档、替代或撤出旧知识不能补证启用。')
  if (m.expiresAt !== undefined && m.expiresAt !== null && m.expiresAt !== '') {
    const expiry = Date.parse(String(m.expiresAt))
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error('过期或时效不明旧知识不能补证启用。')
  }
  if (m.scope !== undefined && m.scope !== null && m.scope !== '' && m.scope !== scope) throw new Error('显式原始scope与补证域冲突。')
  if (typeof m.project === 'string' && registry[m.project] && registry[m.project] !== scope) throw new Error('原始项目属于另一登记域，不能跨域补证。')
  if (!record.document.trim() || /Codex 本地日志未可靠还原用户问题|用户(?:问题|诉求)[^\n]{0,12}(?:无法还原|未可靠还原|缺失)|\[(?:truncated|截断|省略|内容过长)[^\]]*\]|<truncated>|(?:正文|内容|输出)(?:已|被)?截断|(?:\.\.\.|…)\s*$/i.test(record.document)) {
    throw new Error('旧知识含占位、空正文或截断标记，必须回源重建，不能声明complete。')
  }
}
function validateReviewFields(value: ReviewLegacyKnowledgeInput | KnowledgeLegacyReview) {
  if (!collections.includes(value.collection) || typeof value.id !== 'string' || !value.id.trim() || /[\r\n\0]/.test(value.id) ||
    typeof value.sourceContentHash !== 'string' || !hashPattern.test(value.sourceContentHash) || !['work', 'personal'].includes(value.scope) ||
    typeof value.project !== 'string' || !value.project.trim() || /[\r\n\0]/.test(value.project) || value.quality !== 'complete') throw new Error('旧知识补证身份、范围或质量字段无效。')
  if (typeof value.reason !== 'string' || value.reason.trim().length < 12 || /^[\s\S]*(?:project\s*[=:：]\s*通用|仅(?:凭|按|依据)项目标签)[。\s]*$/i.test(value.reason)) throw new Error('补证须提供完整正文和独立证据的范围理由，项目标签不能单独作依据。')
  if (!Array.isArray(value.evidence) || !value.evidence.length) throw new Error('至少需要一个已核验的本机完整证据文件。')
  const seen = new Set<string>()
  for (const proof of value.evidence) {
    if (!proof || typeof proof.path !== 'string' || !isAbsolute(proof.path) || /[\0\r\n]/.test(proof.path) || seen.has(proof.path) ||
      typeof proof.sha256 !== 'string' || !hashPattern.test(proof.sha256) ||
      (proof.claim !== undefined && (typeof proof.claim !== 'string' || !proof.claim.trim()))) throw new Error('本机补证文件凭据无效。')
    seen.add(proof.path)
  }
}
function validateRecord(record: KnowledgeLegacyRecord) {
  if (!record || !collections.includes(record.collection) || typeof record.id !== 'string' || !record.id.trim() ||
    typeof record.document !== 'string' || !record.metadata || typeof record.metadata !== 'object' || Array.isArray(record.metadata)) throw new Error('旧知识来源结构无效。')
  canonical(record.metadata)
  if (record.metadataStorage !== undefined) validateStorage(record.metadataStorage)
}
function validateStorage(value: KnowledgeLegacyMetadataStorage[]) {
  if (!Array.isArray(value)) throw new Error('旧知识原始metadata存储列无效。')
  const seen = new Set<string>()
  for (const cell of value) {
    if (!cell || typeof cell.key !== 'string' || !cell.key || seen.has(cell.key) ||
      (cell.string_value !== null && typeof cell.string_value !== 'string') ||
      (cell.int_value !== null && !Number.isSafeInteger(cell.int_value)) ||
      (cell.float_value !== null && (typeof cell.float_value !== 'number' || !Number.isFinite(cell.float_value))) ||
      (cell.bool_value !== null && cell.bool_value !== 0 && cell.bool_value !== 1)) throw new Error('旧知识原始metadata列损坏、类型不能精确保留或重复。')
    seen.add(cell.key)
  }
}
function validateTable(table: KnowledgeLegacyReviews) {
  if (!table || table.version !== 1 || !Number.isSafeInteger(table.revision) || table.revision < 0 || !Array.isArray(table.reviews)) throw new Error('旧知识补证侧表结构无效。')
  const seen = new Set<string>()
  for (const review of table.reviews) {
    validateReviewFields(review)
    const key = JSON.stringify([review.collection, review.id])
    if (seen.has(key) || review.kind !== 'historical_reference' || review.verification !== 'source_recorded' ||
      !Number.isSafeInteger(review.revision) || review.revision < 1 || review.revision > table.revision ||
      !Number.isSafeInteger(review.registryRevision) || review.registryRevision < 1 || !Number.isFinite(Date.parse(review.reviewedAt))) throw new Error('旧知识补证条目损坏。')
    seen.add(key)
  }
}
function validateDataDir(config: AgentConfig) { if (!isAbsolute(config.dataDir) || /[\0\r\n]/.test(config.dataDir)) throw new Error('补证数据目录须为显式绝对路径。') }
async function verifyEvidence(proof: KnowledgeLegacyEvidence) {
  const before = await stat(proof.path)
  if (!before.isFile()) throw new Error('补证依据必须是本机普通文件。')
  const bytes = await readFile(proof.path)
  const after = await stat(proof.path)
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || sha(bytes) !== proof.sha256) throw new Error('补证文件完整hash不匹配或读取期间变化。')
  if (proof.claim && !bytes.toString('utf8').includes(proof.claim)) throw new Error('补证摘录不在已核验的完整文件中。')
}
async function assertNotForgotten(config: AgentConfig, record: KnowledgeLegacyRecord) {
  // 只读取既有撤出表；坏表必须失败，不制造第二套撤出状态。
  return withProcessFileLock(join(config.dataDir, 'knowledge-context', 'write.flock'), async () => {
    let raw: string
    try { raw = await readFile(join(config.dataDir, 'knowledge-context', 'overrides.json'), 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const overlay = JSON.parse(raw) as { version: number; overrides: Array<{ id: string; action: string; revision: number; scope: string; project: string; text?: string }> }
    if (!overlay || overlay.version !== 1 || !Array.isArray(overlay.overrides)) throw new Error('知识修订覆盖层损坏，拒绝补证。')
    const seen = new Set<string>()
    for (const item of overlay.overrides) {
      if (!item?.id?.startsWith('chroma:') || seen.has(item.id) || !['correct', 'forget'].includes(item.action) || !['work', 'personal', 'shared'].includes(item.scope) ||
        !item.project || !Number.isSafeInteger(item.revision) || item.revision < 1 || (item.action === 'correct' && !item.text?.trim()) ||
        (item.action === 'forget' && item.text !== undefined)) throw new Error('知识修订覆盖层损坏，拒绝补证。')
      seen.add(item.id)
    }
    const id = `chroma:${encodeURIComponent(record.collection)}:${encodeURIComponent(record.id)}`
    if (overlay.overrides.some((item) => item.id === id && item.action === 'forget')) throw new Error('该旧知识已被用户撤出，不能通过范围补证复活。')
  })
}
async function saveTable(config: AgentConfig, table: KnowledgeLegacyReviews) {
  const path = reviewPath(config)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(table, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(temporary, path)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(temporary, { force: true })
    throw error
  }
}
