import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AgentConfig } from './core/config'
import { getKnowledgeContext, applyKnowledgeFeedback } from './core/knowledgeContext'
import { readKnowledgeRegistry } from './core/knowledgeRegistry'

export interface WorkerOptions {
  dataDir: string
  dbPath: string
  vaultPath: string
  timezone: string
}
interface WorkerRequest {
  id: string
  operation: 'context' | 'feedback' | 'health'
  arguments: Record<string, unknown>
}
export interface WorkerResponse {
  id: string | null
  ok: boolean
  result?: Record<string, unknown>
  error?: { code: string; message: string; retryable: boolean }
}
class RequestError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}
const MAX_INPUT_BYTES = 65_536
const MAX_OUTPUT_BYTES = 1_048_576

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function exactKeys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new RequestError('INVALID_REQUEST', '请求含不支持的字段。')
}
function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new RequestError('INVALID_REQUEST', label + '必须是长度受限的非空文本。')
  }
  return value
}
function optionalText(value: unknown, label: string, max?: number) {
  return value === undefined ? undefined : text(value, label, max)
}
function parseRequest(value: unknown): WorkerRequest {
  if (!object(value)) throw new RequestError('INVALID_REQUEST', '请求必须是JSON对象。')
  exactKeys(value, ['id', 'operation', 'arguments'])
  if (typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value.id) ||
      !['context', 'feedback', 'health'].includes(String(value.operation)) || !object(value.arguments)) {
    throw new RequestError('INVALID_REQUEST', '请求身份、操作或参数无效。')
  }
  return value as unknown as WorkerRequest
}
export function createWorkerConfig(options: WorkerOptions): AgentConfig {
  for (const [label, value] of [['dataDir', options.dataDir], ['dbPath', options.dbPath], ['vaultPath', options.vaultPath]]) {
    if (typeof value !== 'string' || !isAbsolute(value) || resolve(value) === '/' || /[\r\n\0]/.test(value)) {
      throw new RequestError('INVALID_CONFIG', label + '必须显式指定具体绝对路径。')
    }
  }
  try { new Intl.DateTimeFormat('en-US', { timeZone: options.timezone }).format() } catch {
    throw new RequestError('INVALID_CONFIG', '必须使用有效时区。')
  }
  // 仅构造核心所需配置；不调用getConfig，不读取.env，也不回退用户目录。
  return {
    dataDir: resolve(options.dataDir), timezone: options.timezone,
    obsidianVault: resolve(options.vaultPath),
    scanRoot: join(options.dataDir, 'scan-disabled'), reportDir: join(options.dataDir, 'reports-disabled'),
    reportTime: '00:00', llmProvider: 'disabled', llmBaseUrl: '', llmModel: 'disabled', llmTimeoutMs: 1,
    aliasesPath: join(options.dataDir, 'aliases-disabled.json'), authorEmails: [],
    profileDir: join(options.dataDir, 'profiles-disabled'), tagDir: join(options.dataDir, 'tags-disabled'),
    excludedProjects: [],
  }
}
async function requireRegistry(config: AgentConfig) {
  try {
    const registry = await readKnowledgeRegistry(config)
    if (!registry || !registry.enabled) throw new Error('unavailable')
    return registry
  } catch {
    throw new RequestError('REGISTRY_UNAVAILABLE', '独立注册表缺失、停用或不可读取；没有回退旧配置。')
  }
}
function safeError(error: unknown): NonNullable<WorkerResponse['error']> {
  if (error instanceof RequestError) return { code: error.code, message: error.message, retryable: error.code === 'REGISTRY_UNAVAILABLE' }
  if (error instanceof Error && error.message.includes('版本冲突')) {
    return { code: 'VERSION_CONFLICT', message: '当前知识版本已变化，请重新读取后处理反馈。', retryable: false }
  }
  if (error instanceof Error && error.message.includes('项目不属于')) {
    return { code: 'OUT_OF_SCOPE', message: '项目不属于已登记的当前范围。', retryable: false }
  }
  return { code: 'SOURCE_ERROR', message: '知识来源或派生状态不可用；本次操作未被确认为完成。', retryable: true }
}
export async function handleKnowledgeRequest(value: unknown, options: WorkerOptions): Promise<WorkerResponse> {
  let id: string | null = null
  try {
    const request = parseRequest(value)
    id = request.id
    const config = createWorkerConfig(options)
    const args = request.arguments
    const registry = await requireRegistry(config)
    let result: Record<string, unknown>
    if (request.operation === 'health') {
      exactKeys(args, [])
      result = {
        status: 'ready', coverage: 'pilot-registry', retrieval: 'lexical',
        registry: { revision: registry.revision, rollout: registry.rollout, enabled: registry.enabled,
          projectCount: registry.projects.length },
      }
    } else {
      const allowed = request.operation === 'context'
        ? ['scope', 'query', 'project', 'limit']
        : ['scope', 'utterance', 'query', 'project', 'targetId', 'expectedRevision']
      exactKeys(args, allowed)
      if (args.scope !== 'work' && args.scope !== 'personal') throw new RequestError('INVALID_REQUEST', 'scope必须为work或personal。')
      const scope = args.scope
      const project = optionalText(args.project, '项目', 300)
      if (request.operation === 'context') {
        const query = text(args.query, '检索主题')
        const limit = args.limit === undefined ? 5 : args.limit
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) {
          throw new RequestError('INVALID_REQUEST', 'limit必须为1到20的整数。')
        }
        result = { ...await getKnowledgeContext(config, { scope, query, project, limit }, { dbPath: options.dbPath }), retrieval: 'lexical' }
      } else {
        const utterance = text(args.utterance, '当前用户原话', 16_000)
        const query = optionalText(args.query, '目标主题')
        const targetId = optionalText(args.targetId, '目标身份', 600)
        const expectedRevision = optionalText(args.expectedRevision, '目标版本', 300)
        result = await applyKnowledgeFeedback(config, { scope, utterance, query, project, targetId, expectedRevision }, { dbPath: options.dbPath })
      }
    }
    return { id, ok: true, result }
  } catch (error) {
    return { id, ok: false, error: safeError(error) }
  }
}
function parseOptions(argv: string[]): WorkerOptions {
  const fields: Record<string, string> = {}
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]
    if (!['--data-dir', '--db-path', '--vault-path', '--timezone'].includes(key) || fields[key] !== undefined || !argv[i + 1]) {
      throw new RequestError('INVALID_CONFIG', 'worker必须使用显式且无重复的受支持启动参数。')
    }
    fields[key] = argv[i + 1]
  }
  const options = { dataDir: fields['--data-dir'], dbPath: fields['--db-path'], vaultPath: fields['--vault-path'], timezone: fields['--timezone'] ?? 'UTC' }
  createWorkerConfig(options)
  return options
}
async function readInput(): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_INPUT_BYTES) throw new RequestError('INPUT_LIMIT', 'worker输入超过大小上限。')
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown } catch {
    throw new RequestError('INVALID_REQUEST', 'worker输入必须是单个有效JSON对象。')
  }
}
async function main() {
  let response: WorkerResponse
  try {
    const options = parseOptions(process.argv.slice(2))
    response = await handleKnowledgeRequest(await readInput(), options)
  } catch (error) { response = { id: null, ok: false, error: safeError(error) } }
  let output = JSON.stringify(response)
  if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) {
    response = { id: response.id, ok: false, error: { code: 'OUTPUT_LIMIT', message: 'worker结果超过大小上限，未截断知识条件。', retryable: false } }
    output = JSON.stringify(response)
  }
  process.stdout.write(output + '\n')
  if (!response.ok) process.exitCode = 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
