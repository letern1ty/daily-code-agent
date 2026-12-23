import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rename, writeFile, access, readFile, chmod } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { discoverProjects } from './discoverProjects'
import { expandHomePath, resolveScanRoot, type AgentConfig } from './config'

const execFileAsync = promisify(execFile)

export interface SetupValues {
  scanRoot: string
  reportDir: string
  reportTime: string
  weeklyReviewTime: string
  timezone: string
  llmProvider: string
  llmApiKey: string
  llmBaseUrl: string
  llmModel: string
  llmTimeoutMs: number
  authorEmails: string
  excludedProjects: string
  qaRecordsRetentionDays: number
  obsidianVault?: string
  projectAliasesPath?: string
  xlsxTagSource?: string
  githubToken?: string
  apiPort: number
}

export interface SetupInput {
  cwd?: string
  home?: string
  env?: NodeJS.ProcessEnv
  force?: boolean
  values: Partial<SetupValues>
}

export interface SetupResult {
  envPath: string
  backupPath?: string
  values: SetupValues
}

export function detectLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export async function detectGitEmail(cwd = process.cwd(), home = homedir()): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['config', '--global', 'user.email'], {
      cwd,
      env: { ...process.env, HOME: home },
      timeout: 2000,
    })
    const email = stdout.trim()
    return email && !/[\r\n]/.test(email) ? email : undefined
  } catch {
    return undefined
  }
}

/** 探测常见供应商环境变量，避免新用户必须手动复制 key。 */
export function detectLlmEnv(env: NodeJS.ProcessEnv): { apiKey: string; baseUrl: string; model: string } | undefined {
  if (env.OPENAI_API_KEY?.trim()) {
    return { apiKey: env.OPENAI_API_KEY.trim(), baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' }
  }
  if (env.DEEPSEEK_API_KEY?.trim()) {
    return { apiKey: env.DEEPSEEK_API_KEY.trim(), baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' }
  }
  if (env.LLM_API_KEY?.trim()) {
    return {
      apiKey: env.LLM_API_KEY.trim(),
      baseUrl: env.LLM_BASE_URL?.trim() || 'https://api.openai.com/v1',
      model: env.LLM_MODEL?.trim() || 'gpt-4.1-mini',
    }
  }
  return undefined
}

/** 生成新用户可用的默认配置：自动探测扫描根、git 邮箱和本机时区。 */
export async function buildSetupValues(
  input: Partial<SetupValues> = {},
  options: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<SetupValues> {
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const scanRoot = input.scanRoot?.trim() || resolveScanRoot(env.SCAN_ROOT, home)
  const authorEmails = input.authorEmails?.trim() || (await detectGitEmail(options.cwd, home)) || ''
  const defaultVault = join(home, 'Documents', 'Obsidian Vault')
  const detectedLlm = detectLlmEnv(env)
  return {
    scanRoot,
    reportDir: input.reportDir ?? './reports',
    reportTime: input.reportTime ?? '22:05',
    weeklyReviewTime: input.weeklyReviewTime ?? '22:20',
    timezone: input.timezone ?? env.TIMEZONE ?? detectLocalTimezone(),
    llmProvider: input.llmProvider ?? 'openai',
    llmApiKey: input.llmApiKey ?? detectedLlm?.apiKey ?? '',
    llmBaseUrl: input.llmBaseUrl ?? detectedLlm?.baseUrl ?? 'https://api.openai.com/v1',
    llmModel: input.llmModel ?? detectedLlm?.model ?? 'gpt-4.1-mini',
    llmTimeoutMs: input.llmTimeoutMs ?? 120_000,
    authorEmails,
    excludedProjects: input.excludedProjects ?? 'daily-code-agent',
    qaRecordsRetentionDays: input.qaRecordsRetentionDays ?? 90,
    ...((input.obsidianVault ?? (existsSync(defaultVault) ? defaultVault : undefined))
      ? { obsidianVault: input.obsidianVault ?? defaultVault }
      : {}),
    ...(input.projectAliasesPath ? { projectAliasesPath: input.projectAliasesPath } : {}),
    ...(input.xlsxTagSource ? { xlsxTagSource: input.xlsxTagSource } : {}),
    ...(input.githubToken ? { githubToken: input.githubToken } : {}),
    apiPort: input.apiPort ?? (Number(env.API_PORT) || 3921),
  }
}

export function renderEnvFile(values: SetupValues): string {
  const lines: string[] = [
    '# daily-code-agent 本地配置（由 `npm run agent -- setup` 生成）',
    '# 本文件被 .gitignore 忽略，包含密钥时请勿提交或分享。',
    `SCAN_ROOT=${values.scanRoot}`,
    `REPORT_DIR=${values.reportDir}`,
    `REPORT_TIME=${values.reportTime}`,
    `WEEKLY_REVIEW_TIME=${values.weeklyReviewTime}`,
    `TIMEZONE=${values.timezone}`,
    'LLM_PROVIDER=openai',
    `LLM_API_KEY=${values.llmApiKey}`,
    `LLM_BASE_URL=${values.llmBaseUrl}`,
    `LLM_MODEL=${values.llmModel}`,
    `LLM_TIMEOUT_MS=${values.llmTimeoutMs}`,
    `AUTHOR_EMAILS=${values.authorEmails}`,
    `EXCLUDED_PROJECTS=${values.excludedProjects}`,
    `QA_RECORDS_RETENTION_DAYS=${values.qaRecordsRetentionDays}`,
    `API_PORT=${values.apiPort}`,
    '',
    '# 以下为可选集成，不配置不影响日报/周报/Web 工作台。',
  ]
  if (values.obsidianVault) lines.push(`OBSIDIAN_VAULT=${values.obsidianVault}`)
  else lines.push('# OBSIDIAN_VAULT=~/Documents/Obsidian Vault')
  if (values.projectAliasesPath) lines.push(`PROJECT_ALIASES_PATH=${values.projectAliasesPath}`)
  else lines.push('# PROJECT_ALIASES_PATH=~/.config/daily-code-agent/project-aliases.json')
  if (values.xlsxTagSource) lines.push(`XLSX_TAG_SOURCE=${values.xlsxTagSource}`)
  else lines.push('# XLSX_TAG_SOURCE=/path/to/tags.xlsx')
  if (values.githubToken) lines.push(`GITHUB_TOKEN=${values.githubToken}`)
  else lines.push('# GITHUB_TOKEN=')
  if (!values.obsidianVault) lines.push('# KNOWLEDGE_ARCHIVE_ENABLED=false')
  return `${lines.join('\n')}\n`
}

export async function writeSetupEnv(input: SetupInput): Promise<SetupResult> {
  const cwd = input.cwd ?? process.cwd()
  const envPath = join(cwd, '.env')
  const values = await buildSetupValues(input.values, { cwd, home: input.home, env: input.env })
  assertSingleLineValues(values)
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(values.reportTime)) throw new Error('REPORT_TIME 需为 HH:mm 格式')
  if (!/^https?:\/\//.test(values.llmBaseUrl)) throw new Error('LLM_BASE_URL 需为 http(s) 地址')
  const content = renderEnvFile(values)
  if (existsSync(envPath) && !input.force) {
    throw new Error('.env 已存在；如需覆盖请加 --force（会先备份原文件）')
  }
  let backupPath: string | undefined
  if (existsSync(envPath)) {
    backupPath = `${envPath}.bak-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`
    await rename(envPath, backupPath)
  }
  await writeFile(envPath, content, { encoding: 'utf8', mode: 0o600 })
  return { envPath, ...(backupPath ? { backupPath } : {}), values }
}

/** 仅更新指定键，保留 .env 中其他手工配置与注释；文件不存在时创建。 */
export async function updateEnvFile(cwd: string, updates: Record<string, string>): Promise<string> {
  const envPath = join(cwd, '.env')
  for (const [key, value] of Object.entries(updates)) {
    if (/[\r\n]/.test(value)) throw new Error(`${key} 不能包含换行符`)
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`无效的环境变量名：${key}`)
  }
  const existing = await readFileSafe(envPath)
  const lines = existing ? existing.split(/\r?\n/) : [
    '# daily-code-agent 本地配置',
    '# 本文件被 .gitignore 忽略，包含密钥时请勿提交或分享。',
    '',
  ]
  for (const [key, value] of Object.entries(updates)) {
    const index = lines.findIndex((line) => new RegExp(`^\\s*${key}=`).test(line))
    const next = `${key}=${value}`
    if (index >= 0) lines[index] = next
    else lines.push(next)
  }
  const text = lines.join('\n').replace(/\n*$/, '\n')
  await writeFile(envPath, text, { encoding: 'utf8', mode: 0o600 })
  await chmod(envPath, 0o600)
  return envPath
}

async function readFileSafe(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch { return undefined }
}

function assertSingleLineValues(values: SetupValues): void {
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && /[\r\n]/.test(value)) {
      throw new Error(`${key} 不能包含换行符`)
    }
  }
}

export type DoctorStatus = 'pass' | 'warn' | 'fail'
export interface DoctorCheck {
  name: string
  status: DoctorStatus
  detail: string
}

export interface DoctorOptions {
  cwd?: string
}

/** 只读或轻量检查当前环境是否足以运行；LLM key 缺失仅告警，因为规则摘要仍可工作。 */
export async function runDoctor(config: AgentConfig, options: DoctorOptions = {}): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const cwd = options.cwd ?? process.cwd()
  const checks: DoctorCheck[] = []

  const nodeMajor = Number(process.versions.node.split('.')[0])
  const nodeMinor = Number(process.versions.node.split('.')[1] ?? 0)
  const nodeOk = nodeMajor > 20 || (nodeMajor === 20 && nodeMinor >= 19)
  checks.push({
    name: 'Node.js 版本',
    status: nodeOk ? 'pass' : 'fail',
    detail: `${process.versions.node}${nodeOk ? '' : '（需要 Node 20.19+ 或 22+）'}`,
  })

  checks.push({
    name: '.env 配置',
    status: existsSync(join(cwd, '.env')) ? 'pass' : 'warn',
    detail: existsSync(join(cwd, '.env')) ? join(cwd, '.env') : '未找到 .env，可运行 `npm run agent -- setup` 生成；当前使用环境变量与默认值',
  })

  const roots = config.scanRoot.split(',').map((item) => expandHomePath(item)).filter(Boolean)
  const unreadable: string[] = []
  for (const root of roots) {
    try { await access(root, fsConstants.R_OK) } catch { unreadable.push(root) }
  }
  const projects = await discoverProjects(config.scanRoot)
  if (roots.length === 0 || unreadable.length === roots.length) {
    checks.push({ name: '扫描根目录', status: 'fail', detail: `没有可读取的扫描根：${roots.join(', ') || '(空)'}` })
  } else if (projects.length === 0) {
    checks.push({ name: '扫描根目录', status: 'warn', detail: `可读取（${roots.join(', ')}），但未发现项目目录` })
  } else if (unreadable.length > 0) {
    checks.push({ name: '扫描根目录', status: 'warn', detail: `发现 ${projects.length} 个项目；忽略不可读取目录：${unreadable.join(', ')}` })
  } else {
    checks.push({ name: '扫描根目录', status: 'pass', detail: `${projects.length} 个项目，来自 ${roots.join(', ')}` })
  }

  try {
    await mkdir(config.dataDir, { recursive: true })
    await access(config.dataDir, fsConstants.W_OK)
    checks.push({ name: '数据目录', status: 'pass', detail: config.dataDir })
  } catch (error) {
    checks.push({ name: '数据目录', status: 'fail', detail: `不可写：${config.dataDir}（${error instanceof Error ? error.message : String(error)}）` })
  }

  const gitEmail = config.authorEmails.length === 0 ? await detectGitEmail(cwd) : undefined
  checks.push({
    name: '提交作者过滤',
    status: config.authorEmails.length > 0 || gitEmail ? 'pass' : 'warn',
    detail: config.authorEmails.length > 0
      ? config.authorEmails.join(', ')
      : gitEmail ? `未配置 AUTHOR_EMAILS；检测到 git 邮箱 ${gitEmail}，可写入 .env 以只统计本人提交` : '未配置 AUTHOR_EMAILS，将统计仓库内全部作者提交',
  })

  if (config.llmApiKey) {
    const urlOk = /^https?:\/\//.test(config.llmBaseUrl)
    checks.push({
      name: 'LLM',
      status: urlOk ? 'pass' : 'fail',
      detail: urlOk ? `已配置 ${config.llmModel} @ ${config.llmBaseUrl}` : `LLM_BASE_URL 无效：${config.llmBaseUrl}`,
    })
  } else {
    checks.push({ name: 'LLM', status: 'warn', detail: '未配置 LLM_API_KEY，将使用规则摘要生成日报（仍可运行）' })
  }

  checks.push({
    name: 'Obsidian 知识归档（可选）',
    status: config.knowledgeArchiveEnabled === false ? 'warn' : existsSync(config.obsidianVault ?? '') ? 'pass' : 'warn',
    detail: config.knowledgeArchiveEnabled === false
      ? '未启用；需要时配置 OBSIDIAN_VAULT 并设置 KNOWLEDGE_ARCHIVE_ENABLED=true'
      : existsSync(config.obsidianVault ?? '') ? config.obsidianVault! : `vault 目录不存在：${config.obsidianVault ?? '(未配置)'}`,
  })

  checks.push({
    name: '项目别名/体系映射（可选）',
    status: existsSync(config.aliasesPath) ? 'pass' : 'warn',
    detail: existsSync(config.aliasesPath) ? config.aliasesPath : `未找到 ${config.aliasesPath}，将不显示业务体系标签`,
  })

  checks.push({
    name: 'Chroma 知识库（可选）',
    status: existsSync(join(homedir(), '.hupu-kb', 'chroma_db', 'chroma.sqlite3')) ? 'pass' : 'warn',
    detail: existsSync(join(homedir(), '.hupu-kb', 'chroma_db', 'chroma.sqlite3'))
      ? join(homedir(), '.hupu-kb', 'chroma_db', 'chroma.sqlite3')
      : '未检测到 ~/.hupu-kb/chroma_db/chroma.sqlite3，知识库页面显示为空',
  })

  checks.push({
    name: 'API 端口',
    status: Number.isInteger(config.apiPort ?? 3921) && (config.apiPort ?? 3921) > 0 && (config.apiPort ?? 3921) < 65536 ? 'pass' : 'fail',
    detail: String(config.apiPort ?? 3921),
  })

  return { ok: checks.every((check) => check.status !== 'fail'), checks }
}

export function formatDoctorReport(checks: DoctorCheck[]): string {
  const icon: Record<DoctorStatus, string> = { pass: '✓', warn: '!', fail: '✗' }
  return checks.map((check) => `${icon[check.status]} ${check.name}: ${check.detail}`).join('\n')
}
