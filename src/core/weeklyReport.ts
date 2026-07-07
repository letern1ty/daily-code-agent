import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import OpenAI from 'openai'
import { addDays, format, startOfWeek } from 'date-fns'
import { LLM_RETRY_DELAYS_MS, retryWithBackoff, withTimeout } from './async'
import type { AgentConfig } from './config'
import { collectProjectStats } from './projectStats'
import type { ProjectStatsResult } from './projectStats'
import type { WeeklyReportRecord, WeeklyStatusItem, WeeklyWorkStatus } from './types'
import { getWeeklyStatusItems, parseWeeklyWorkItems, WEEKLY_WORK_STATUSES, writeWeeklyStatusItems } from './weeklyStatus'

export interface WeeklyRange {
  from: string
  to: string
}

export interface WeeklyReportResult {
  from: string
  to: string
  path: string
  markdown: string
  /** LLM 浓缩未生效、使用规则兜底拼装时为 true。 */
  degraded?: boolean
  degradedReason?: string
}

/** 包含指定日期的自然周（周一 ~ 周日）。 */
export function weekRangeContaining(date: string): WeeklyRange {
  const monday = startOfWeek(new Date(`${date}T12:00:00`), { weekStartsOn: 1 })
  return { from: format(monday, 'yyyy-MM-dd'), to: format(addDays(monday, 6), 'yyyy-MM-dd') }
}

/** 相对今天的上一个自然周；周一早上定时跑时恰好覆盖刚结束的工作周。 */
export function lastWeekRange(today: string): WeeklyRange {
  const thisMonday = startOfWeek(new Date(`${today}T12:00:00`), { weekStartsOn: 1 })
  return weekRangeContaining(format(addDays(thisMonday, -7), 'yyyy-MM-dd'))
}

const WEEKLY_SYSTEM_PROMPT = [
  '你是研发周报助手，把一周的每日日报浓缩成一份简洁周报。输出纯 Markdown 文本（不要 JSON、不要代码块围栏），严格使用以下结构：',
  '# 周报 <from> ~ <to>',
  '',
  '## 本周重点',
  '1. **<工作线名>**（<项目名>）：<跨天合并同一工作线，讲清从哪推进到哪、做成了什么，一到两句>',
  '',
  '## 其他进展',
  '- **<项目名>**：<一行一条>',
  '',
  '## 投入分布',
  '- 公司（<X> 天）：<体系A> a 天 ｜ <体系B> b 天',
  '- 个人（<Y> 天）：<体系C> c 天 ｜ <体系D> d 天',
  '',
  '规则：本周重点 3-5 条，优先选跨多天推进或标了 🔴 的工作线；同一工作线不同天的条目必须合并成一条叙述脉络；其他进展一行一条、不与重点重复；投入分布严格分公司/个人两行，体系归属与合计天数直接使用输入的 systemStats（category 字段）与 categoryDays，不得自行推算；只依据输入事实，不得虚构；语言精练，总长控制在 400 字以内。',
].join('\n')

export async function runWeeklyReport(config: AgentConfig, dateInWeek?: string): Promise<WeeklyReportResult> {
  const today = format(new Date(), 'yyyy-MM-dd')
  const range = dateInWeek ? weekRangeContaining(dateInWeek) : lastWeekRange(today)
  const stats = await collectProjectStats(config, range)
  const dailies = await readDailyReports(config, range)

  let markdown: string | undefined
  let degradedReason: string | undefined
  if (config.llmApiKey && dailies.length) {
    try {
      markdown = await summarizeWeekly(config, range, stats, dailies)
    } catch (error) {
      degradedReason = error instanceof Error ? error.message : String(error)
      console.warn('[daily-code-agent] weekly summarize fallback to rules:', degradedReason)
    }
  }
  // 空周（无日报可浓缩）走兜底属预期行为，不算降级；只有配置了 LLM 且有素材却失败才是降级
  const degraded = !markdown && Boolean(config.llmApiKey) && dailies.length > 0
  markdown ??= buildFallbackWeekly(range, stats, dailies)

  // 工作线快照 + 证据式预判落盘：sidecar 是结构化真源，markdown 仅作展示产物
  let statusItems = parseWeeklyWorkItems(markdown)
  if (config.llmApiKey && dailies.length && statusItems.length) {
    try {
      statusItems = await suggestWeeklyStatuses(config, statusItems, dailies)
    } catch (error) {
      console.warn(
        '[daily-code-agent] weekly status suggestion fallback to rules:',
        error instanceof Error ? error.message : error,
      )
    }
  }
  await writeWeeklyStatusItems(config, range, statusItems)

  const weeklyDir = join(config.reportDir, 'weekly')
  await mkdir(weeklyDir, { recursive: true })
  const path = join(weeklyDir, `${range.from}_${range.to}.md`)
  await writeFile(path, markdown, 'utf8')
  return { ...range, path, markdown, degraded: degraded || undefined, degradedReason }
}

const WEEKLY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.md$/

/** 列出已生成的周报（按周起始日期倒序），附带该周体系投入统计供展示页图表使用。 */
export async function listWeeklyReports(config: AgentConfig): Promise<WeeklyReportRecord[]> {
  const weeklyDir = join(config.reportDir, 'weekly')
  let files: string[]
  try {
    files = await readdir(weeklyDir)
  } catch {
    return []
  }
  const records: WeeklyReportRecord[] = []
  for (const file of files) {
    const match = WEEKLY_FILE_PATTERN.exec(file)
    if (!match) {
      continue
    }
    let markdown: string
    try {
      markdown = await readFile(join(weeklyDir, file), 'utf8')
    } catch {
      // 单个文件读取失败不影响列表
      continue
    }
    const range = { from: match[1], to: match[2] }
    // 统计与状态是附属信息，任何一项失败都退化为空值，不能把整条周报（正文已读出）吞掉
    let systemStats: WeeklyReportRecord['systemStats'] = []
    let categoryDays: WeeklyReportRecord['categoryDays'] = { work: 0, personal: 0 }
    try {
      const stats = await collectProjectStats(config, range)
      systemStats = stats.systemStats.map(({ system, days, category }) => ({ system, days, category }))
      categoryDays = stats.categoryDays
    } catch (error) {
      console.warn('[daily-code-agent] weekly stats failed:', error instanceof Error ? error.message : error)
    }
    let statusItems: WeeklyReportRecord['statusItems'] = []
    try {
      statusItems = await getWeeklyStatusItems(config, range, markdown)
    } catch (error) {
      console.warn('[daily-code-agent] weekly status failed:', error instanceof Error ? error.message : error)
    }
    records.push({
      ...range,
      markdown,
      degraded: markdown.includes('规则兜底'),
      systemStats,
      categoryDays,
      statusItems,
    })
  }
  return records.sort((a, b) => b.from.localeCompare(a.from))
}

async function readDailyReports(config: AgentConfig, range: WeeklyRange): Promise<Array<{ date: string; markdown: string }>> {
  const dailies: Array<{ date: string; markdown: string }> = []
  for (let date = range.from; date <= range.to; date = format(addDays(new Date(`${date}T12:00:00`), 1), 'yyyy-MM-dd')) {
    try {
      dailies.push({ date, markdown: await readFile(join(config.reportDir, `${date}.md`), 'utf8') })
    } catch {
      // 周末/缺失日无日报，跳过
    }
  }
  return dailies
}

async function summarizeWeekly(
  config: AgentConfig,
  range: WeeklyRange,
  stats: ProjectStatsResult,
  dailies: Array<{ date: string; markdown: string }>,
): Promise<string> {
  const client = new OpenAI({ apiKey: config.llmApiKey, baseURL: config.llmBaseUrl })
  const payload = {
    range,
    systemStats: stats.systemStats,
    categoryDays: stats.categoryDays,
    projectStats: stats.stats.map((stat) => ({
      project: stat.project,
      system: stat.system,
      days: stat.days.length,
      highRequirements: stat.highRequirements,
    })),
    dailyReports: dailies,
  }
  const response = await retryWithBackoff(
    () =>
      withTimeout(
      client.chat.completions.create({
        model: config.llmModel,
        temperature: 0.2,
        messages: [
          { role: 'system', content: WEEKLY_SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(payload) },
        ],
      }),
        config.llmTimeoutMs,
        `weekly summary timeout after ${config.llmTimeoutMs}ms`,
      ),
    LLM_RETRY_DELAYS_MS,
    '周报浓缩',
    )
  const content = normalizeWeeklyLlmContent(response.choices[0]?.message.content ?? '')
  if (!content.startsWith('# 周报')) {
    throw new Error('周报模型未返回预期格式')
  }
  return `${content}\n`
}

const STATUS_SYSTEM_PROMPT = [
  '你是研发周报的完成状态评估助手。输入是一周的工作线清单和每日日报原文，请对每条工作线判断完成状态并给出证据。',
  '输出纯 JSON：{"items":[{"id":"","status":"done|doing|undone","reason":"","evidence":["MM-DD 日报：原文摘录"]}]}。',
  '判定规则：明确交付/上线/收口/评审通过且无未尽事项 → done；被 block/止步/明确顺延/留有待办 → undone；有推进但未见收口信号 → doing。宁可保守判 doing，不要把有尾巴的工作判成 done。',
  'reason 是 20-60 字的分析，说明判断依据和建议用户核对的点。evidence 是 1-3 条带日期的日报原文摘录（每条不超过 40 字），必须来自输入日报，不得虚构。',
  '对每个输入 id 都必须输出一条；证据不足时 status 用 doing 并在 reason 里说明。',
].join('\n')

/** 让 LLM 基于全周日报证据对每条工作线给出状态预判；失败时调用方保留关键词规则预判。 */
async function suggestWeeklyStatuses(
  config: AgentConfig,
  items: Array<Omit<WeeklyStatusItem, 'status'>>,
  dailies: Array<{ date: string; markdown: string }>,
): Promise<Array<Omit<WeeklyStatusItem, 'status'>>> {
  const client = new OpenAI({ apiKey: config.llmApiKey, baseURL: config.llmBaseUrl })
  const payload = {
    items: items.map(({ id, title, project, section }) => ({ id, title, project, section })),
    dailyReports: dailies,
  }
  const response = await retryWithBackoff(
    () =>
      withTimeout(
      client.chat.completions.create({
        model: config.llmModel,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: STATUS_SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(payload) },
        ],
      }),
        config.llmTimeoutMs,
        `weekly status suggestion timeout after ${config.llmTimeoutMs}ms`,
      ),
    LLM_RETRY_DELAYS_MS,
    '周报状态评估',
    )
  const content = response.choices[0]?.message.content
  if (!content) {
    // 抛出让调用方 warn 并保留关键词预判，而不是静默无增强
    throw new Error('状态评估模型未返回内容')
  }
  const parsed = JSON.parse(content) as {
    items?: Array<{ id?: string; status?: string; reason?: string; evidence?: unknown }>
  }
  const byId = new Map((parsed.items ?? []).flatMap((item) => (item.id ? [[item.id, item] as const] : [])))
  return items.map((item) => {
    const suggestion = byId.get(item.id)
    if (!suggestion || !WEEKLY_WORK_STATUSES.includes(suggestion.status as WeeklyWorkStatus)) {
      return item
    }
    const evidence = Array.isArray(suggestion.evidence)
      ? suggestion.evidence.filter((entry): entry is string => typeof entry === 'string' && Boolean(entry)).slice(0, 3)
      : undefined
    return {
      ...item,
      aiGuess: suggestion.status as WeeklyWorkStatus,
      aiReason: suggestion.reason?.trim() || item.aiReason,
      evidence: evidence?.length ? evidence : undefined,
    }
  })
}

/** 剥掉模型偶发包裹的 ``` 代码围栏，避免高质量内容被误判为格式错误而降级丢弃。 */
export function normalizeWeeklyLlmContent(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n?```$/.exec(trimmed)
  return (fenced ? fenced[1] : trimmed).trim()
}

/** LLM 不可用时的兜底：体系分布 + 各日重点标题清单，保证周一早上总有产出。 */
function buildFallbackWeekly(
  range: WeeklyRange,
  stats: ProjectStatsResult,
  dailies: Array<{ date: string; markdown: string }>,
): string {
  const distributionLine = (category: 'work' | 'personal'): string => {
    const parts = stats.systemStats
      .filter((stat) => stat.category === category)
      .map((stat) => `${stat.system} ${stat.days} 天`)
      .join(' ｜ ')
    return `- ${category === 'work' ? '公司' : '个人'}（${stats.categoryDays[category]} 天）：${parts || '无'}`
  }
  const distribution = `${distributionLine('work')}\n${distributionLine('personal')}`
  const highlights = dailies.flatMap(({ date, markdown }) =>
    markdown
      .split('\n')
      .filter((line) => line.startsWith('### '))
      .map((line) => `- ${date.slice(5)} ${line.replace(/^###\s*/, '')}`),
  )
  return [
    `# 周报 ${range.from} ~ ${range.to}`,
    '',
    '> ⚠️ 本次为规则兜底（LLM 浓缩未生效），以下为原始需求清单。',
    '',
    '## 各日需求',
    ...(highlights.length ? highlights : ['- 本周无日报数据']),
    '',
    '## 投入分布',
    distribution,
    '',
  ].join('\n')
}

