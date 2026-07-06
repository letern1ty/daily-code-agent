import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import type { WeeklyStatusItem, WeeklyWorkStatus } from './types'

interface WeeklyRangeLike {
  from: string
  to: string
}

// 阻断类优先于完成类：一条工作线里"完成评审但被 block"应预判为未完成
const UNDONE_PATTERN = /(阻断|止步|block|待办|未完成|延期|暂停|搁置|回退)/i
const DONE_PATTERN = /(完成|上线|收口|交付|落地|通过|定稿|闭环|已提交|修复)/

export const WEEKLY_WORK_STATUSES: WeeklyWorkStatus[] = ['done', 'doing', 'undone']

/** 从周报 markdown 解析工作线条目（本周重点 + 其他进展），id 取小节+标题哈希，重生成周报后同名条目状态可保留。 */
export function parseWeeklyWorkItems(markdown: string): Array<Omit<WeeklyStatusItem, 'status'>> {
  const items: Array<Omit<WeeklyStatusItem, 'status'>> = []
  // 同小节同名标题按出现次序区分，避免哈希碰撞导致状态互相覆盖
  const titleCounts = new Map<string, number>()
  let section: WeeklyStatusItem['section'] | null = null
  for (const raw of markdown.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('## ')) {
      section = line.includes('本周重点') ? 'highlight' : line.includes('其他进展') ? 'other' : null
      continue
    }
    if (!section) {
      continue
    }
    const bullet = /^(?:\d+\.|-)\s+(.+)$/.exec(line)
    if (!bullet) {
      continue
    }
    const text = bullet[1].trim()
    const titled = /^\*\*(.+?)\*\*(?:（(.+?)）)?/.exec(text)
    const title = titled?.[1]?.trim() ?? stripInlineMarkdown(text).slice(0, 24)
    const project = titled?.[2]?.trim()
    const { aiGuess, aiReason } = guessWorkStatus(text)
    const titleKey = `${section}:${title}`
    const occurrence = titleCounts.get(titleKey) ?? 0
    titleCounts.set(titleKey, occurrence + 1)
    items.push({
      id: createHash('sha1').update(`${titleKey}#${occurrence}`).digest('hex').slice(0, 12),
      title,
      project,
      section,
      aiGuess,
      aiReason,
    })
  }
  return items
}

export function guessWorkStatus(text: string): { aiGuess: WeeklyWorkStatus; aiReason: string } {
  const blocked = UNDONE_PATTERN.exec(text)
  if (blocked) {
    return { aiGuess: 'undone', aiReason: `检测到「${blocked[0]}」，疑似受阻或未收口——建议确认是否顺延到下周` }
  }
  const done = DONE_PATTERN.exec(text)
  if (done) {
    return { aiGuess: 'done', aiReason: `检测到「${done[0]}」，疑似已收口——建议确认是否含未验收尾巴` }
  }
  return { aiGuess: 'doing', aiReason: '未见完成或受阻信号，默认进行中——建议确认实际进度' }
}

interface WeeklyStatusFile {
  from?: string
  to?: string
  /** 生成周报时落盘的工作线快照（结构化真源，含 LLM 证据式预判）；缺失时回退解析 markdown。 */
  items?: Array<Omit<WeeklyStatusItem, 'status'>>
  statuses?: Record<string, WeeklyWorkStatus>
}

/** 读取工作线清单（优先 sidecar 快照，兼容无快照的旧周报）并合并用户确认状态。 */
export async function getWeeklyStatusItems(
  config: AgentConfig,
  range: WeeklyRangeLike,
  markdown: string,
): Promise<WeeklyStatusItem[]> {
  const payload = await readStatusFile(config, range)
  // 快照存在即为真源（空数组表示该周确无工作线，不能回退解析 markdown 复活旧条目）
  const items = payload.items ?? parseWeeklyWorkItems(markdown)
  const saved = payload.statuses ?? {}
  return items.map((item) => ({ ...item, status: saved[item.id] }))
}

/** 周报生成时落盘工作线快照（保留已确认状态，标题未变的条目确认不丢失）。 */
export async function writeWeeklyStatusItems(
  config: AgentConfig,
  range: WeeklyRangeLike,
  items: Array<Omit<WeeklyStatusItem, 'status'>>,
): Promise<void> {
  await enqueueStatusWrite(config, range, (payload) => ({ ...payload, items }))
}

/** 保存单条工作线的用户确认状态（串行化写入，避免连点时读改写互相覆盖）。 */
export async function saveWeeklyStatus(
  config: AgentConfig,
  range: WeeklyRangeLike,
  id: string,
  status: WeeklyWorkStatus,
): Promise<void> {
  await enqueueStatusWrite(config, range, (payload) => ({
    ...payload,
    statuses: { ...payload.statuses, [id]: status },
  }))
}

// 同一进程内的状态文件写入串行执行；跨进程并发（CLI 与 server 同时写）概率极低，可接受
let statusWriteQueue: Promise<unknown> = Promise.resolve()

async function enqueueStatusWrite(
  config: AgentConfig,
  range: WeeklyRangeLike,
  update: (payload: WeeklyStatusFile) => WeeklyStatusFile,
): Promise<void> {
  const task = statusWriteQueue.then(async () => {
    const payload = update(await readStatusFile(config, range))
    await mkdir(join(config.dataDir, 'weekly-status'), { recursive: true })
    await writeFile(statusFilePath(config, range), JSON.stringify({ ...payload, ...range }, null, 2), 'utf8')
  })
  statusWriteQueue = task.catch(() => undefined)
  await task
}

async function readStatusFile(config: AgentConfig, range: WeeklyRangeLike): Promise<WeeklyStatusFile> {
  try {
    return JSON.parse(await readFile(statusFilePath(config, range), 'utf8')) as WeeklyStatusFile
  } catch {
    return {}
  }
}

function statusFilePath(config: AgentConfig, range: WeeklyRangeLike): string {
  return join(config.dataDir, 'weekly-status', `${range.from}_${range.to}.json`)
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim()
}
