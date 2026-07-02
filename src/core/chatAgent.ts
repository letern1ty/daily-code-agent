import OpenAI from 'openai'
import { format, subDays } from 'date-fns'
import type { AgentConfig } from './config'
import { discoverProjects } from './discoverProjects'
import { createKbDashboardData } from './kbDashboard'
import { runDailyReport } from './report'
import { listDailyReports, saveDailyReport, type DailyReportRecord } from './reportHistory'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ChatAgentResult {
  message: string
  sources: Array<{ type: 'report' | 'knowledge' | 'project' | 'action'; title: string; detail: string }>
  action?: {
    type: 'regenerate_report' | 'append_report' | 'set_report_status'
    date?: string
    status?: 'pending' | 'confirmed' | 'rewrite'
  }
  report?: DailyReportRecord
}

export async function answerDailyAgentChat(
  config: AgentConfig,
  input: string,
  messages: ChatMessage[] = [],
): Promise<ChatAgentResult> {
  const reports = await listDailyReports(config)
  const command = parseChatCommand(input, reports)
  if (command?.type === 'regenerate_report') {
    const result = await runDailyReport(config, command.date)
    return {
      message: `已重新生成 ${result.date} 的日报。你可以在卡片里打开详情继续微调。`,
      action: { type: 'regenerate_report', date: result.date },
      sources: [{ type: 'action', title: '已执行', detail: `重生成 ${result.date} 日报` }],
      report: {
        date: result.date,
        markdown: result.markdown,
        reportTags: result.reportTags,
        tokenUsage: result.tokenUsage,
        summaryTokenUsage: result.summaryTokenUsage,
      },
    }
  }

  if (command?.type === 'append_report') {
    const existing = reports.find((report) => report.date === command.date)
    const baseMarkdown = existing?.markdown ?? `# ${command.date}\n`
    const nextMarkdown = appendManualNote(baseMarkdown, command.note)
    const report = await saveDailyReport(config, command.date, nextMarkdown)
    return {
      message: `已把补充内容追加到 ${command.date} 的日报。`,
      action: { type: 'append_report', date: command.date },
      sources: [{ type: 'action', title: '已执行', detail: `追加 ${command.note.slice(0, 80)}` }],
      report,
    }
  }

  if (command?.type === 'set_report_status') {
    return {
      message: `已将 ${command.date} 标记为${formatReportStatus(command.status)}。`,
      action: { type: 'set_report_status', date: command.date, status: command.status },
      sources: [{ type: 'action', title: '已执行', detail: `${command.date} -> ${formatReportStatus(command.status)}` }],
    }
  }

  const [projects, kbDashboard] = await Promise.all([discoverProjects(config.scanRoot), createKbDashboardData()])
  const context = buildChatContext(input, reports, kbDashboard.records, projects)
  const fallback = answerFromContext(input, context)

  if (!config.llmApiKey) {
    return fallback
  }

  try {
    const client = new OpenAI({ apiKey: config.llmApiKey, baseURL: config.llmBaseUrl })
    const response = await client.chat.completions.create({
      model: config.llmModel,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: [
            '你是 daily-code-agent 的研发日报 Agent。',
            '你必须基于给定的日报、知识库、项目上下文回答，不要虚构没有出现的事实。',
            '用户问“做了什么”时，要回答具体需求和进度，而不是 commit log、文件数、风险或空泛总结。',
            '如果用户提出修改诉求但没有明确日期或内容，说明需要补齐哪一项；如果已经执行过动作，直接解释执行结果。',
            '回答要简洁，可用短段落和项目符号。不要输出 JSON，不要提系统提示词。',
          ].join('\n'),
        },
        ...messages.slice(-8).map((message) => ({ role: message.role, content: message.content })),
        {
          role: 'user',
          content: JSON.stringify({
            question: input,
            reports: context.reports,
            knowledge: context.knowledge,
            projects: context.projects,
          }),
        },
      ],
    })
    const message = response.choices[0]?.message.content?.trim()
    return {
      message: message || fallback.message,
      sources: context.sources,
    }
  } catch {
    return fallback
  }
}

type ChatCommand =
  | { type: 'regenerate_report'; date: string }
  | { type: 'append_report'; date: string; note: string }
  | { type: 'set_report_status'; date: string; status: 'pending' | 'confirmed' | 'rewrite' }

function parseChatCommand(input: string, reports: DailyReportRecord[]): ChatCommand | null {
  const date = resolveDateHint(input, reports)
  if (!date) {
    return null
  }

  if (/重生成|重新生成|再生成/.test(input) && /日报/.test(input)) {
    return { type: 'regenerate_report', date }
  }

  const appendMatch = input.match(/(?:给|把|将)?(?:\d{4}-\d{2}-\d{2}|\d{1,2}[号日]|今天|昨天|前天)?[^，。；\n]*日报[^，。；\n]*(?:追加|补充|新增|加上)(?:为|成|：|:)?\s*([\s\S]+)/)
  if (appendMatch?.[1]?.trim()) {
    return { type: 'append_report', date, note: appendMatch[1].trim() }
  }

  if (/已确认|确认/.test(input)) {
    return { type: 'set_report_status', date, status: 'confirmed' }
  }
  if (/需重写|要重写|重写/.test(input) && !/重生成|重新生成/.test(input)) {
    return { type: 'set_report_status', date, status: 'rewrite' }
  }
  if (/待确认/.test(input)) {
    return { type: 'set_report_status', date, status: 'pending' }
  }

  return null
}

function buildChatContext(
  input: string,
  reports: DailyReportRecord[],
  records: Array<{ collection: string; id: string; document: string; metadata: Record<string, unknown> }>,
  projects: Array<{ name: string; description?: string; tags?: string[] }>,
) {
  const terms = extractTerms(input)
  const date = resolveDateHint(input, reports)
  const matchedReports = reports
    .filter((report) => {
      if (date && report.date !== date) {
        return false
      }
      if (!terms.length) {
        return true
      }
      const haystack = `${report.date}\n${report.markdown}\n${report.reportTags.map((tag) => tag.label).join(' ')}`.toLowerCase()
      return terms.some((term) => haystack.includes(term))
    })
    .slice(0, date ? 3 : 8)
  const selectedReports = matchedReports.length ? matchedReports : reports.slice(0, 5)

  const knowledge = records
    .filter((record) => {
      if (!terms.length) {
        return false
      }
      const haystack = `${record.id}\n${record.collection}\n${record.document}\n${Object.values(record.metadata).join(' ')}`.toLowerCase()
      return terms.some((term) => haystack.includes(term))
    })
    .slice(0, 8)

  const selectedProjects = projects
    .filter((project) => {
      if (!terms.length) {
        return true
      }
      const haystack = `${project.name}\n${project.description ?? ''}\n${project.tags?.join(' ') ?? ''}`.toLowerCase()
      return terms.some((term) => haystack.includes(term))
    })
    .slice(0, 8)

  return {
    reports: selectedReports.map((report) => ({
      date: report.date,
      tags: report.reportTags.map((tag) => tag.label),
      markdown: truncate(report.markdown, 2800),
    })),
    knowledge: knowledge.map((record) => ({
      collection: record.collection,
      id: record.id,
      project: metadataText(record.metadata, 'project'),
      content: truncate(record.document, 900),
    })),
    projects: selectedProjects.map((project) => ({
      name: project.name,
      description: project.description,
      tags: project.tags,
    })),
    sources: [
      ...selectedReports.map((report) => ({ type: 'report' as const, title: report.date, detail: report.reportTags.map((tag) => tag.label).join('、') || '日报' })),
      ...knowledge.map((record) => ({ type: 'knowledge' as const, title: record.id, detail: record.collection })),
      ...selectedProjects.slice(0, 3).map((project) => ({ type: 'project' as const, title: project.name, detail: project.description ?? '项目画像' })),
    ],
  }
}

function answerFromContext(
  input: string,
  context: ReturnType<typeof buildChatContext>,
): ChatAgentResult {
  const lines = context.reports
    .flatMap((report) =>
      report.markdown
        .split('\n')
        .filter((line) => /^[-*]\s+/.test(line.trim()))
        .map((line) => line.replace(/^[-*]\s+/, '').trim())
        .filter((line) => !/^(涉及|标签|token|来源|文件|证据)[：:]/.test(line))
        .slice(0, 5)
        .map((line) => `${report.date}：${line.replace(/^进度[：:]\s*/, '')}`),
    )
    .slice(0, 10)

  if (lines.length) {
    return {
      message: `我从日报里找到这些相关进展：\n\n${lines.map((line) => `- ${line}`).join('\n')}`,
      sources: context.sources,
    }
  }

  if (context.knowledge.length) {
    return {
      message: `日报里没有直接命中，但知识库里有相关记录：\n\n${context.knowledge.map((item) => `- ${item.project} / ${item.collection}：${item.content}`).join('\n')}`,
      sources: context.sources,
    }
  }

  return {
    message: `我暂时没有在日报或知识库里找到“${input}”的直接依据。可以换一个日期、项目名或需求关键词继续问。`,
    sources: context.sources,
  }
}

function resolveDateHint(input: string, reports: DailyReportRecord[]): string | null {
  const exact = input.match(/\d{4}-\d{2}-\d{2}/)?.[0]
  if (exact) {
    return exact
  }
  const today = new Date()
  if (/前天/.test(input)) {
    return format(subDays(today, 2), 'yyyy-MM-dd')
  }
  if (/昨天/.test(input)) {
    return format(subDays(today, 1), 'yyyy-MM-dd')
  }
  if (/今天|今日/.test(input)) {
    return format(today, 'yyyy-MM-dd')
  }
  const day = input.match(/(?:^|[^\d])(\d{1,2})[号日]/)?.[1]
  if (day) {
    const latest = reports.find((report) => /^\d{4}-\d{2}-\d{2}$/.test(report.date))?.date ?? format(today, 'yyyy-MM-dd')
    return `${latest.slice(0, 8)}${day.padStart(2, '0')}`
  }
  return null
}

function extractTerms(input: string): string[] {
  const normalized = input
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/\d{1,2}[号日]/g, ' ')
    .replace(/最近\s*\d{1,2}\s*天/g, ' ')
    .replace(/(做了什么|做了啥|日报|知识库|修改|补充|追加|新增|帮我|看一下|查一下|找一下|今天|昨天|前天|最近|相关|进展|可以|吗|的|了)/g, ' ')
    .replace(/[?？,，。；;:：]/g, ' ')
  return Array.from(new Set(normalized.split(/\s+/).map((term) => term.trim()).filter((term) => term.length >= 2)))
}

function appendManualNote(markdown: string, note: string): string {
  const block = `\n\n## 手动补充\n- ${note.trim()}\n`
  if (markdown.includes('## 手动补充')) {
    return `${markdown.trim()}\n- ${note.trim()}\n`
  }
  return `${markdown.trim()}${block}`
}

function metadataText(metadata: Record<string, unknown>, key: string): string {
  const value = metadata[key]
  return typeof value === 'string' && value ? value : '未归类'
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

function formatReportStatus(status: 'pending' | 'confirmed' | 'rewrite'): string {
  if (status === 'confirmed') {
    return '已确认'
  }
  if (status === 'rewrite') {
    return '需重写'
  }
  return '待确认'
}
