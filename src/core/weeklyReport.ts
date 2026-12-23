import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import OpenAI from 'openai'
import { addDays, format, startOfWeek } from 'date-fns'
import { LLM_RETRY_DELAYS_MS, retryWithBackoff, withTimeout } from './async'
import type { AgentConfig } from './config'
import { loadOkr } from './okr'
import { collectProjectStats } from './projectStats'
import type { ProjectStatsResult } from './projectStats'
import { hasDegradedBanner } from './renderMarkdown'
import { getWeeklyRevision, saveGeneratedWeekly } from './weeklyHistory'
import { getReportRevision } from './reportHistory'
import type { OkrData, WeeklyReportRecord } from './types'

export interface WeeklyRange {
  from: string
  to: string
}

export interface WeeklyReportResult {
  from: string
  to: string
  path: string
  markdown: string
  protected?: boolean
  /** 仅模型调用或响应异常时降级；无 key/无素材的正常规则产出不视为失败。 */
  degraded: boolean
  failureReason?: string
}

/** 包含指定日期的自然周（周一 ~ 周日）。 */
export function weekRangeContaining(date: string): WeeklyRange {
  const monday = startOfWeek(new Date(`${date}T12:00:00`), { weekStartsOn: 1 })
  return { from: format(monday, 'yyyy-MM-dd'), to: format(addDays(monday, 6), 'yyyy-MM-dd') }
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
  '## 项目活跃日期',
  '- 公司（<X> 天）：<体系A> a 天 ｜ <体系B> b 天',
  '- 个人（<Y> 天）：<体系C> c 天 ｜ <体系D> d 天',
  '',
  '规则：本周重点 3-5 条，优先选跨多天推进或标了 🔴 的工作线；同一工作线不同天的条目必须合并成一条叙述脉络；其他进展一行一条、不与重点重复；项目活跃日期使用输入的 systemStats（category 字段）与 categoryDays，未归类单列，不得自行推算或算作公司；同一天可属于多个项目或分类，不能相加当作工时；只依据输入事实，不得虚构；语言精练，总长控制在 400 字以内。',
  '若输入含 okr 字段：在「项目活跃日期」之后追加「## OKR 进展」小节，每条 KR 一行：`- **<KR编号>**：<本周与该 KR 直接相关的进展，一句话，引用具体工作线>`；与任何 KR 都无关的工作不要硬凑，某条 KR 本周无进展就写「本周无直接进展」；输入不含 okr 字段则不要输出该小节。',
].join('\n')

/**
 * 生成周报。默认覆盖"当前本周"（周一→今天的滚动累计），每日日报后刷新，周日 21:00 定格为完整版；
 * 传 dateInWeek 则生成该日期所在的那一周（用于补历史周）。
 */
export async function runWeeklyReport(config: AgentConfig, dateInWeek?: string, confirmedOnly = false): Promise<WeeklyReportResult> {
  const today = format(new Date(), 'yyyy-MM-dd')
  const range = weekRangeContaining(dateInWeek ?? today)
  const stats = await collectProjectStats(config, range)
  const dailies = await readDailyReports(config, range, confirmedOnly)
  const okr = await loadOkr(config)

  // 配了 key 且有素材时优先走 LLM；失败时回落到规则拼装，保证周报不因为模型波动断档。
  const summary = await summarizeWeeklySafely(config, range, stats, dailies, okr)

  const weeklyDir = join(config.reportDir, 'weekly')
  await mkdir(weeklyDir, { recursive: true })
  const path = join(weeklyDir, `${range.from}_${range.to}.md`)
  const saved = await saveGeneratedWeekly(config, range, summary.markdown)
  return { ...range, path, markdown: saved.markdown, protected: saved.protected, degraded: summary.degraded, failureReason: summary.failureReason }
}

async function summarizeWeeklySafely(
  config: AgentConfig,
  range: WeeklyRange,
  stats: ProjectStatsResult,
  dailies: Array<{ date: string; markdown: string }>,
  okr: OkrData | null = null,
): Promise<{ markdown: string; degraded: boolean; failureReason?: string }> {
  if (!config.llmApiKey || !dailies.length) {
    return { markdown: buildFallbackWeekly(range, stats, dailies), degraded: false }
  }
  try {
    return { markdown: await summarizeWeekly(config, range, stats, dailies, okr), degraded: false }
  } catch (error) {
    console.warn('[daily-code-agent] summarizeWeekly failed, using fallback weekly:', error instanceof Error ? error.message : error)
    return { markdown: buildFallbackWeekly(range, stats, dailies), degraded: true, failureReason: error instanceof Error ? error.message : String(error) }
  }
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
    // 统计是附属信息，失败退化为空值，不能把整条周报（正文已读出）吞掉
    let systemStats: WeeklyReportRecord['systemStats'] = []
    let categoryDays: WeeklyReportRecord['categoryDays'] = { work: 0, personal: 0, unknown: 0 }
    try {
      const stats = await collectProjectStats(config, range)
      systemStats = stats.systemStats.map(({ system, days, category }) => ({ system, days, category }))
      categoryDays = stats.categoryDays
    } catch (error) {
      console.warn('[daily-code-agent] weekly stats failed:', error instanceof Error ? error.message : error)
    }
    const revision = await getWeeklyRevision(config, range)
    records.push({
      ...range,
      markdown,
      degraded: hasDegradedBanner(markdown),
      systemStats,
      categoryDays,
      ...(revision ? { status: revision.status, version: revision.version, candidateMarkdown: revision.candidateMarkdown } : {}),
    })
  }
  return records.sort((a, b) => b.from.localeCompare(a.from))
}

async function readDailyReports(config: AgentConfig, range: WeeklyRange, confirmedOnly = false): Promise<Array<{ date: string; markdown: string }>> {
  const dailies: Array<{ date: string; markdown: string }> = []
  for (let date = range.from; date <= range.to; date = format(addDays(new Date(`${date}T12:00:00`), 1), 'yyyy-MM-dd')) {
    try {
      if (confirmedOnly && (await getReportRevision(config, date))?.status !== 'confirmed') continue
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
  okr: OkrData | null = null,
): Promise<string> {
  const client = new OpenAI({ apiKey: config.llmApiKey, baseURL: config.llmBaseUrl })
  const payload = {
    range,
    okr: okr ?? undefined,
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
  const distribution = `${distributionLine('work')}\n${distributionLine('personal')}${stats.categoryDays.unknown ? `\n- 未归类（${stats.categoryDays.unknown} 天）：待核实项目归属` : ''}`
  const highlights = dailies.flatMap(({ date, markdown }) =>
    markdown
      .split('\n')
      .filter((line) => line.startsWith('### '))
      .map((line) => `- ${date.slice(5)} ${line.replace(/^###\s*/, '')}`),
  )
  return [
    `# 周报 ${range.from} ~ ${range.to}`,
    '',
    '> ⚠️ 规则兜底（未配置 LLM 或本周暂无日报），以下为原始需求清单。',
    '',
    '## 各日需求',
    ...(highlights.length ? highlights : ['- 本周无日报数据']),
    '',
    '## 项目活跃日期',
    distribution,
    '> 活跃日期表示有日报事项或 coding 工具记录；同一天可计入多个项目或分类，不等于工时。',
    '',
  ].join('\n')
}
