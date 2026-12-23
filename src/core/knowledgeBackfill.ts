import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { AgentConfig } from './config'
import type { KnowledgeRegistry } from './knowledgeRegistry'
import { knowledgeDiscoveryDayWindow } from './knowledgeSessionDiscovery'

export interface KnowledgeBackfillCursor {
  version: 1
  timezone: string
  startedOn: string
  projectsFingerprint: string
  nextDate: string
  afterSessionId?: string
  sourceFingerprint?: string
  lastRunDate: string
  lastReceiptId: string
}
export const knowledgeBackfillPath = (config: AgentConfig) => join(config.dataDir, 'knowledge-runtime', 'background', 'backfill-cursor.json')
export function shiftKnowledgeCalendarDate(date: string, amount: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + amount * 86_400_000).toISOString().slice(0, 10)
}
export function knowledgeBackfillBinding(config: AgentConfig, registry: KnowledgeRegistry, today: string) {
  if (!registry.startedOn) throw new Error('离线补采需要明确授权起日。')
  knowledgeDiscoveryDayWindow(registry.startedOn, config.timezone)
  if (registry.startedOn > today) throw new Error('离线补采授权起日在当前日期之后。')
  const projects = registry.projects.map(project => ({ project: project.project, scope: project.scope,
    roots: project.roots.map(root => resolve(root)).sort() })).sort((a, b) => a.project < b.project ? -1 : a.project > b.project ? 1 : 0)
  return { timezone: config.timezone, startedOn: registry.startedOn,
    projectsFingerprint: createHash('sha256').update(JSON.stringify(projects)).digest('hex') }
}
/** 仅由后台进程总锁内读取和提交；坏checkpoint不能按空游标跳过。 */
export async function readKnowledgeBackfillCursor(config: AgentConfig, registry: KnowledgeRegistry, today: string) {
  const binding = knowledgeBackfillBinding(config, registry, today)
  let raw: string
  try { raw = await readFile(knowledgeBackfillPath(config), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { binding, cursor: undefined }; throw error }
  try {
    const cursor = JSON.parse(raw) as KnowledgeBackfillCursor
    if (!cursor || cursor.version !== 1 || cursor.timezone !== binding.timezone || cursor.startedOn !== binding.startedOn ||
      cursor.projectsFingerprint !== binding.projectsFingerprint || !/^[a-f0-9]{64}$/.test(cursor.projectsFingerprint) ||
      typeof cursor.nextDate !== 'string' || typeof cursor.lastRunDate !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(cursor.lastReceiptId) ||
      (cursor.afterSessionId !== undefined && (typeof cursor.afterSessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(cursor.afterSessionId))) ||
      (cursor.afterSessionId !== undefined ? typeof cursor.sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.sourceFingerprint) : cursor.sourceFingerprint !== undefined)) throw new Error('结构或绑定不匹配')
    knowledgeDiscoveryDayWindow(cursor.nextDate, config.timezone)
    knowledgeDiscoveryDayWindow(cursor.lastRunDate, config.timezone)
    if (cursor.nextDate < binding.startedOn || cursor.nextDate > today || cursor.lastRunDate > today ||
      cursor.lastRunDate < binding.startedOn || cursor.nextDate > cursor.lastRunDate ||
      (cursor.afterSessionId !== undefined && cursor.nextDate >= cursor.lastRunDate)) throw new Error('日期倒退或checkpoint越界')
    const receipt = JSON.parse(await readFile(join(config.dataDir, 'knowledge-runtime', 'background', 'runs', `${cursor.lastReceiptId}.json`), 'utf8')) as {
      id?: string; status?: string; apply?: boolean; date?: string
    }
    if (receipt.id !== cursor.lastReceiptId || receipt.status !== 'completed' || receipt.apply !== true || receipt.date !== cursor.lastRunDate) throw new Error('缺少对应成功回执')
    return { binding, cursor }
  } catch (error) { throw new Error('离线补采游标损坏、绑定变化或时间倒退，拒绝覆盖。', { cause: error }) }
}
/** 成功回执已落盘后才调用；rename是最后一次可能失败的提交动作。 */
export async function commitKnowledgeBackfillCursor(config: AgentConfig, cursor: KnowledgeBackfillCursor) {
  const path = knowledgeBackfillPath(config)
  const temporary = `${path}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try {
    await file.writeFile(`${JSON.stringify(cursor, null, 2)}\n`)
    await file.sync()
    await file.close()
    await rename(temporary, path)
  } catch (error) {
    await file.close().catch(() => undefined)
    await rm(temporary, { force: true })
    throw error
  }
}
