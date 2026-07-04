import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import dotenv from 'dotenv'

dotenv.config()

export interface AgentConfig {
  scanRoot: string
  reportDir: string
  reportTime: string
  timezone: string
  llmProvider: string
  llmApiKey?: string
  llmBaseUrl: string
  llmModel: string
  /** 单次汇总 LLM 调用超时（毫秒）；推理模型（glm-4.6 等）需要调大，默认 90s。 */
  llmTimeoutMs: number
  /** 项目别名/体系映射表路径（真源在 hupu-kb），提供 project → system 分组。 */
  aliasesPath: string
  githubToken?: string
  authorEmails: string[]
  xlsxTagSource?: string
  dataDir: string
  profileDir: string
  tagDir: string
  excludedProjects: string[]
}

export function getConfig(): AgentConfig {
  const cwd = process.cwd()
  return {
    scanRoot: process.env.SCAN_ROOT ?? '/Users/litianyu/code,/Users/litianyu/personal',
    reportDir: resolve(cwd, process.env.REPORT_DIR ?? './reports'),
    reportTime: process.env.REPORT_TIME ?? '21:00',
    timezone: process.env.TIMEZONE ?? 'Asia/Shanghai',
    llmProvider: process.env.LLM_PROVIDER ?? 'openai',
    llmApiKey: process.env.LLM_API_KEY,
    llmBaseUrl: process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1',
    llmModel: process.env.LLM_MODEL ?? 'gpt-4.1-mini',
    llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS) || 90_000,
    aliasesPath: process.env.PROJECT_ALIASES_PATH ?? join(homedir(), '.hupu-kb/project-aliases.json'),
    githubToken: process.env.GITHUB_TOKEN,
    authorEmails: splitList(process.env.AUTHOR_EMAILS ?? process.env.AUTHOR_EMAIL),
    xlsxTagSource: process.env.XLSX_TAG_SOURCE,
    dataDir: resolve(cwd, '.data'),
    profileDir: resolve(cwd, 'profiles'),
    tagDir: resolve(cwd, 'tags'),
    excludedProjects: splitList(process.env.EXCLUDED_PROJECTS ?? 'daily-code-agent'),
  }
}

function splitList(value?: string): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}
