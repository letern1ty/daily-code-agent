import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import dotenv from 'dotenv'
import { DEFAULT_ARCHIVE_TRANSIENT_RETENTION_DAYS, DEFAULT_QA_RECORDS_RETENTION_DAYS } from './configDefaults'

export { DEFAULT_ARCHIVE_TRANSIENT_RETENTION_DAYS, DEFAULT_QA_RECORDS_RETENTION_DAYS } from './configDefaults'

dotenv.config({ quiet: true })

/** 未显式配置 SCAN_ROOT 时按顺序探测这些常见项目根目录（兼容大小写习惯）。 */
export const DEFAULT_SCAN_ROOT_CANDIDATES = [
  'code', 'Code', 'personal', 'Personal', 'projects', 'Projects',
  'workspace', 'Workspace', 'dev', 'Dev', 'developer', 'Developer',
  'src', 'Src', 'repos', 'Repos', 'work', 'Work',
] as const

export interface AgentConfig {
  scanRoot: string
  reportDir: string
  reportTime: string
  weeklyReviewTime?: string
  timezone: string
  llmProvider: string
  llmApiKey?: string
  llmBaseUrl: string
  llmModel: string
  /** 单次汇总 LLM 调用超时（毫秒）；推理模型（glm-4.6 等）需要调大，默认 90s。 */
  llmTimeoutMs: number
  /** 项目别名/体系映射表路径；可选，缺失时自动退化为无体系标签。 */
  aliasesPath: string
  githubToken?: string
  authorEmails: string[]
  xlsxTagSource?: string
  dataDir: string
  profileDir: string
  tagDir: string
  excludedProjects: string[]
  /** qa-records 缓存保留天数，超期文件在日报成功后清理，缺省 90。 */
  qaRecordsRetentionDays?: number
  /** 原始索引、审计事实和替代候选保留天数，超期后清理，缺省 30。 */
  archiveTransientRetentionDays?: number
  /** Obsidian 知识库路径（可选集成）；未配置或目录不存在时不启用知识归档。 */
  obsidianVault?: string
  /** 是否在定时任务中执行 Obsidian 知识归档；显式设为 false 可关闭。 */
  knowledgeArchiveEnabled?: boolean
  hupuKbPython?: string
  hupuKbAgentPath?: string
  /** 本地 API 端口（默认 3921），可通过 API_PORT 修改。 */
  apiPort?: number
}

/** 将 `~` / `~/path` 展开为当前用户 HOME 下的绝对路径。 */
export function expandHomePath(value: string, home = homedir()): string {
  const trimmed = value.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(home, trimmed.slice(2))
  return trimmed
}

/** 解析 SCAN_ROOT；未配置时自动探测已存在的常见项目根，避免新用户扫到不存在的目录。 */
export function resolveScanRoot(
  value: string | undefined,
  home = homedir(),
  pathExists: (path: string) => boolean = existsSync,
): string {
  const configured = splitList(value).map((item) => expandHomePath(item, home))
  if (configured.length > 0) return configured.join(',')
  const detected: string[] = []
  const seen = new Set<string>()
  for (const name of DEFAULT_SCAN_ROOT_CANDIDATES) {
    const path = join(home, name)
    if (!pathExists(path)) continue
    let key = path
    try { const info = statSync(path); key = `${info.dev}:${info.ino}` } catch { /* 保持原路径用于比较 */ }
    if (seen.has(key)) continue
    seen.add(key)
    detected.push(path)
  }
  return (detected.length > 0 ? detected : [join(home, 'code'), join(home, 'personal')]).join(',')
}

/** 第一个扫描根目录，供需要单一路径的旧版知识看板等模块使用。 */
export function firstScanRoot(scanRoot: string): string {
  return splitList(scanRoot)[0] ?? join(homedir(), 'code')
}

export function getConfig(env: NodeJS.ProcessEnv = process.env, home = homedir(), cwd = process.cwd()): AgentConfig {
  const dataDir = resolve(cwd, '.data')
  const kbRoot = join(home, '.hupu-kb')
  const legacyAliasesPath = join(kbRoot, 'project-aliases.json')
  const configuredVault = env.OBSIDIAN_VAULT ? expandHomePath(env.OBSIDIAN_VAULT, home) : undefined
  const detectedVault = join(home, 'Documents', 'Obsidian Vault')
  const obsidianVault = configuredVault ?? (existsSync(detectedVault) ? detectedVault : undefined)
  const hupuKbPython = env.HUPU_KB_PYTHON
    ? expandHomePath(env.HUPU_KB_PYTHON, home)
    : existsSync(join(kbRoot, '.venv/bin/python')) ? join(kbRoot, '.venv/bin/python') : undefined
  const hupuKbAgentPath = env.HUPU_KB_AGENT_PATH
    ? expandHomePath(env.HUPU_KB_AGENT_PATH, home)
    : existsSync(join(kbRoot, 'kb_agent.py')) ? join(kbRoot, 'kb_agent.py') : undefined
  const archiveToggle = parseOptionalBoolean(env.KNOWLEDGE_ARCHIVE_ENABLED)

  return {
    scanRoot: resolveScanRoot(env.SCAN_ROOT, home),
    reportDir: resolve(cwd, env.REPORT_DIR ?? './reports'),
    reportTime: env.REPORT_TIME ?? '22:05',
    weeklyReviewTime: env.WEEKLY_REVIEW_TIME ?? '22:20',
    timezone: env.TIMEZONE ?? detectLocalTimezone(),
    llmProvider: env.LLM_PROVIDER ?? 'openai',
    llmApiKey: env.LLM_API_KEY || undefined,
    llmBaseUrl: env.LLM_BASE_URL ?? 'https://api.openai.com/v1',
    llmModel: env.LLM_MODEL ?? 'gpt-4.1-mini',
    llmTimeoutMs: Number(env.LLM_TIMEOUT_MS) || 90_000,
    aliasesPath: env.PROJECT_ALIASES_PATH
      ? expandHomePath(env.PROJECT_ALIASES_PATH, home)
      : existsSync(legacyAliasesPath) ? legacyAliasesPath : join(dataDir, 'project-aliases.json'),
    githubToken: env.GITHUB_TOKEN || undefined,
    authorEmails: splitList(env.AUTHOR_EMAILS ?? env.AUTHOR_EMAIL),
    xlsxTagSource: env.XLSX_TAG_SOURCE ? expandHomePath(env.XLSX_TAG_SOURCE, home) : undefined,
    dataDir,
    profileDir: resolve(cwd, 'profiles'),
    tagDir: resolve(cwd, 'tags'),
    excludedProjects: splitList(env.EXCLUDED_PROJECTS ?? 'daily-code-agent'),
    qaRecordsRetentionDays: Number(env.QA_RECORDS_RETENTION_DAYS) || DEFAULT_QA_RECORDS_RETENTION_DAYS,
    archiveTransientRetentionDays: Number(env.ARCHIVE_TRANSIENT_RETENTION_DAYS) || DEFAULT_ARCHIVE_TRANSIENT_RETENTION_DAYS,
    obsidianVault,
    knowledgeArchiveEnabled: archiveToggle ?? Boolean(obsidianVault),
    hupuKbPython,
    hupuKbAgentPath,
    apiPort: Number(env.API_PORT) || 3921,
  }
}

function splitList(value?: string): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseOptionalBoolean(value?: string): boolean | undefined {
  if (value === undefined || value.trim() === '') return undefined
  if (/^(1|true|yes|on)$/i.test(value.trim())) return true
  if (/^(0|false|no|off)$/i.test(value.trim())) return false
  return undefined
}

function detectLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}
