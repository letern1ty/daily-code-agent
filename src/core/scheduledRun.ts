import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import { writeAtomicText } from './archiveStorage'
import { withProcessFileLock } from './processFileLock'
import { runDailySessionArchive, runWeeklyKnowledgeReview } from './sessionArchive'
import { runKnowledgePilot } from './knowledgePilot'
import { hasKnowledgeRuntimeConfiguration } from './knowledgeRegistry'
import { runDailyReport } from './report'
import { runWeeklyReport } from './weeklyReport'
import { refreshAgentDiscoveries } from './agentDiscovery'

export type ScheduledTaskStage = 'archive' | 'pilot' | 'report' | 'weekly' | 'discover' | 'review'
export interface ScheduledTaskOutcome {
  stage: ScheduledTaskStage
  date: string
  status: 'succeeded' | 'failed' | 'skipped'
  reason?: string
}
interface ScheduledTaskReceipt extends ScheduledTaskOutcome {
  version: 1
  attempts: number
  finishedAt: string
}
export interface ScheduledRunDependencies {
  archive: (config: AgentConfig, date: string) => Promise<unknown>
  pilot: (config: AgentConfig, date: string) => Promise<unknown>
  report: (config: AgentConfig, date: string) => Promise<unknown>
  weekly: (config: AgentConfig, date: string) => Promise<unknown>
  discover: (config: AgentConfig, date: string) => Promise<unknown>
  review: (config: AgentConfig, date: string) => Promise<unknown>
}

const defaults: ScheduledRunDependencies = {
  archive: runDailySessionArchive,
  pilot: runKnowledgePilot,
  report: runDailyReport,
  weekly: runWeeklyReport,
  discover: (config) => refreshAgentDiscoveries(config),
  review: runWeeklyKnowledgeReview,
}

/** 每次唤醒检查最近七个已到期日；成功阶段跳过，失败阶段在下次唤醒重试。 */
export async function runScheduledTasks(
  config: AgentConfig,
  now = new Date(),
  dependencies: Partial<ScheduledRunDependencies> = {},
): Promise<{ failedCount: number; outcomes: ScheduledTaskOutcome[] }> {
  return withProcessFileLock(join(config.dataDir, 'scheduled', 'run.lock'), async () => {
    const local = localClock(now, config.timezone)
    const latestDue = local.time >= checkedTime(config.reportTime) ? local.date : shiftDay(local.date, -1)
    const startedOn = await readStartedOn(config)
    const dates = Array.from({ length: 7 }, (_, index) => shiftDay(latestDue, index - 6))
      .filter((date) => !startedOn || date >= startedOn)
    const tasks = { ...defaults, ...dependencies }
    const outcomes: ScheduledTaskOutcome[] = []
    const pilotConfigured = await hasKnowledgeRuntimeConfiguration(config)
    for (const date of dates) {
      let reportChanged = false
      // 最近两个已到期日持续重采，补齐夜间后续消息；模型生成阶段保持成功幂等。
      for (const stage of ['archive', 'pilot', 'report', 'weekly'] as const) {
        const refresh = ((stage === 'archive' || stage === 'pilot') && date >= shiftDay(latestDue, -1)) || (stage === 'weekly' && reportChanged)
        const outcome = await executeTask(config, stage, date, tasks[stage], refresh, pilotConfigured)
        outcomes.push(outcome)
        if (stage === 'report' && outcome.status === 'succeeded') reportChanged = true
      }
    }
    // 发现源只有当前快照，历史补偿不重复请求同一个网络来源。
    if (dates.length) outcomes.push(await executeTask(config, 'discover', latestDue, tasks.discover, false, pilotConfigured))
    // 周复盘也以最近已到期的周日为身份，因此周一恢复仍能补上周日。
    const reviewTime = checkedTime(config.weeklyReviewTime ?? '22:20')
    let reviewDate = local.date
    while (new Date(`${reviewDate}T12:00:00Z`).getUTCDay() !== 0) reviewDate = shiftDay(reviewDate, -1)
    if (reviewDate === local.date && local.time < reviewTime) reviewDate = shiftDay(reviewDate, -7)
    if (!startedOn || reviewDate >= startedOn) {
      outcomes.push(await executeTask(config, 'review', reviewDate, tasks.review, false, pilotConfigured))
    }
    return { failedCount: outcomes.filter((item) => item.status === 'failed').length, outcomes }
  })
}

async function executeTask(
  config: AgentConfig, stage: ScheduledTaskStage, date: string,
  operation: ScheduledRunDependencies[ScheduledTaskStage], refresh: boolean, pilotConfigured: boolean,
): Promise<ScheduledTaskOutcome> {
  const path = join(config.dataDir, 'scheduled', 'runs', `${stage}-${date}.json`)
  let previous: ScheduledTaskReceipt | undefined
  try {
    previous = await readJson<ScheduledTaskReceipt>(path)
    if (previous?.version === 1 && (previous.status === 'succeeded' || (previous.status === 'skipped' && previous.reason !== '知识试运行未配置')) && !refresh) {
      return { stage, date, status: 'skipped', reason: '已有成功回执' }
    }
    if (stage === 'pilot' && !pilotConfigured) {
      const skipped: ScheduledTaskOutcome = { stage, date, status: 'skipped', reason: '知识试运行未配置' }
      await saveReceipt(path, skipped, previous)
      return skipped
    }
    if ((stage === 'archive' || stage === 'review') && config.knowledgeArchiveEnabled === false) {
      const skipped: ScheduledTaskOutcome = { stage, date, status: 'skipped', reason: '知识归档未启用（未配置 Obsidian Vault）' }
      await saveReceipt(path, skipped, previous)
      return skipped
    }
    const result = await operation(config, date)
    const health = result as { degraded?: boolean; failureReason?: string; warnings?: string[]; skipped?: { reason?: string }; status?: string } | undefined
    if (health?.degraded || health?.warnings?.length || health?.status === 'failed') {
      throw new Error(health.failureReason || health.warnings?.join('；') || '阶段返回降级或失败结果，等待重试')
    }
    const outcome: ScheduledTaskOutcome = health?.skipped
      ? { stage, date, status: 'skipped', reason: health.skipped.reason ?? '任务明确跳过' }
      : { stage, date, status: 'succeeded' }
    await saveReceipt(path, outcome, previous)
    return outcome
  } catch (error) {
    const outcome: ScheduledTaskOutcome = { stage, date, status: 'failed', reason: message(error) }
    try { await saveReceipt(path, outcome, previous) } catch (receiptError) {
      outcome.reason += `；回执写入失败：${message(receiptError)}`
    }
    return outcome
  }
}

async function saveReceipt(path: string, outcome: ScheduledTaskOutcome, previous?: ScheduledTaskReceipt): Promise<void> {
  await writeAtomicText(path, JSON.stringify({ ...outcome, version: 1, attempts: (previous?.attempts ?? 0) + 1, finishedAt: new Date().toISOString() }, null, 2))
}
async function readStartedOn(config: AgentConfig): Promise<string | undefined> {
  const policy = await readJson<{ startedOn?: string }>(join(config.dataDir, 'agent-memory', 'policy.json'))
  if (policy?.startedOn && !validDate(policy.startedOn)) throw new Error('知识采集策略 startedOn 日期无效')
  return policy?.startedOn
}
async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function checkedTime(time: string): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(`调度时间无效：${time}`)
  return time
}
function validDate(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T12:00:00Z`)) && new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) === date
}
function shiftDay(date: string, offset: number): string {
  const value = new Date(`${date}T12:00:00Z`)
  value.setUTCDate(value.getUTCDate() + offset)
  return value.toISOString().slice(0, 10)
}
function localClock(now: Date, timezone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value
  return { date: `${value('year')}-${value('month')}-${value('day')}`, time: `${value('hour')}:${value('minute')}` }
}
