import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { AgentConfig } from './config'
import { discoverProjects } from './discoverProjects'
import { getQaRecords } from './qaRecords'
import { collectProjectTokenUsage, resolveQaProject } from './report'
import { captureReportBackup } from './reportBackup'
import { refreshMonthlyProjectStats } from './projectStats'
import type { QaRecord, ReportRunMetadata } from './types'

type CwdRules = Record<string, { project: string; createdAt: string }>

export async function getProjectAttribution(config: AgentConfig, date: string) {
  assertDate(date)
  const [qa, explicitOverrides, cwdRules, projects] = await Promise.all([
    getQaRecords(config, date), readOverrides(config, date), readCwdRules(config), discoverProjects(config.scanRoot),
  ])
  const roots = config.scanRoot.split(',').map((root) => root.trim()).filter(Boolean)
  const effectiveOverrides = mergeCwdRules(qa.records, explicitOverrides, cwdRules, new Set(projects.map((project) => project.name)))
  return {
    date,
    projects: projects.map((project) => ({ name: project.name, category: project.category })),
    cwdRules,
    records: qa.records.map((record) => ({
      id: record.id, tool: record.tool, cwd: record.cwd, tokens: record.tokenUsage.allTokens,
      inferredProject: resolveQaProject(record, projects, roots) ?? '未归类',
      project: effectiveOverrides[record.id] ?? resolveQaProject(record, projects, roots) ?? '未归类',
      overridden: Boolean(explicitOverrides[record.id]),
      ruleApplied: !explicitOverrides[record.id] && Boolean(effectiveOverrides[record.id]),
    })),
  }
}

export async function setProjectAttribution(config: AgentConfig, date: string, recordId: string, projectName: string | null, rememberCwd = false) {
  const view = await getProjectAttribution(config, date)
  const target = view.records.find((record) => record.id === recordId)
  if (!target) throw new Error('会话记录不存在或已过保留期')
  if (projectName && !view.projects.some((project) => project.name === projectName)) throw new Error('目标项目不在扫描目录中')
  const cwd = rememberCwd ? normalizeCwd(target.cwd) : null
  if (rememberCwd && !cwd) throw new Error('该会话没有可复用的绝对工作目录')
  const overrides = await readOverrides(config, date)
  if (projectName) overrides[recordId] = projectName
  else delete overrides[recordId]
  await captureReportBackup(config, 'daily', date)
  const dir = join(config.dataDir, 'project-attribution')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${date}.json`)
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, JSON.stringify(overrides, null, 2), 'utf8')
  await rename(tempPath, path)
  if (cwd) {
    const rules = await readCwdRules(config)
    if (projectName) rules[cwd] = { project: projectName, createdAt: new Date().toISOString() }
    else delete rules[cwd]
    await writeAtomic(join(dir, 'cwd-rules.json'), rules)
  }

  const runPath = join(config.dataDir, 'runs', `${date}.json`)
  let statsRefreshed = false
  try {
    const run = JSON.parse(await readFile(runPath, 'utf8')) as ReportRunMetadata
    const qa = await getQaRecords(config, date)
    const projects = await discoverProjects(config.scanRoot)
    const effectiveOverrides = await readEffectiveOverrides(config, date, qa.records, new Set(projects.map((project) => project.name)))
    run.projectTokenUsage = collectProjectTokenUsage(qa.records, projects, config.scanRoot.split(',').map((root) => root.trim()).filter(Boolean), effectiveOverrides)
    run.projectCategories = { ...run.projectCategories, ...Object.fromEntries(projects.map((project) => [project.name, project.category])) }
    const runTemp = `${runPath}.${randomUUID()}.tmp`
    await writeFile(runTemp, JSON.stringify(run, null, 2), 'utf8')
    await rename(runTemp, runPath)
    await refreshMonthlyProjectStats(config, date)
    statsRefreshed = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return { ...(await getProjectAttribution(config, date)), statsRefreshed }
}

/** 仅对规则创建后结束、没有文件改动证据、工作目录完全匹配的会话套用规则；单条人工更正优先。 */
export async function readEffectiveOverrides(config: AgentConfig, date: string, records: QaRecord[], validProjects: Set<string>): Promise<Record<string, string>> {
  const [explicit, rules] = await Promise.all([readOverrides(config, date), readCwdRules(config)])
  return mergeCwdRules(records, explicit, rules, validProjects)
}

export function mergeCwdRules(records: QaRecord[], explicit: Record<string, string>, rules: CwdRules, validProjects: Set<string>): Record<string, string> {
  const effective = { ...explicit }
  for (const record of records) {
    if (effective[record.id] || record.modifiedPaths?.length) continue
    const cwd = normalizeCwd(record.cwd)
    const rule = cwd ? rules[cwd] : undefined
    if (rule && record.endedAt && Date.parse(record.endedAt) > Date.parse(rule.createdAt) && validProjects.has(rule.project)) effective[record.id] = rule.project
  }
  return effective
}

async function readCwdRules(config: AgentConfig): Promise<CwdRules> {
  try {
    const data: unknown = JSON.parse(await readFile(join(config.dataDir, 'project-attribution', 'cwd-rules.json'), 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    return Object.fromEntries(Object.entries(data).filter(([cwd, rule]) => {
      if (!normalizeCwd(cwd) || !rule || typeof rule !== 'object' || Array.isArray(rule)) return false
      const entry = rule as Record<string, unknown>
      return typeof entry.project === 'string' && typeof entry.createdAt === 'string' && !Number.isNaN(Date.parse(entry.createdAt))
    })) as CwdRules
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

function normalizeCwd(cwd?: string): string | null {
  return cwd && isAbsolute(cwd) ? resolve(cwd) : null
}

async function writeAtomic(path: string, data: CwdRules): Promise<void> {
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8')
  await rename(tempPath, path)
}

export async function readOverrides(config: AgentConfig, date: string): Promise<Record<string, string>> {
  assertDate(date)
  try {
    const data = JSON.parse(await readFile(join(config.dataDir, 'project-attribution', `${date}.json`), 'utf8')) as Record<string, string>
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期不合法')
}
