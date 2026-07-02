export type ChangeSource = 'commit' | 'uncommitted_diff' | 'snapshot_diff' | 'qa'

export type Confidence = 'high' | 'medium' | 'low'

export type ProjectKind = 'git' | 'folder'

export interface ProjectInfo {
  name: string
  path: string
  kind: ProjectKind
  description?: string
  tags?: string[]
}

export interface WorkItem {
  project: string
  text: string
  source: ChangeSource
  confidence: Confidence
  module?: string
  requirement?: string
  progress?: string
  produced?: string
  /** 是否是今日重点，渲染时用来分层展示；未标注按 'normal' 处理。 */
  importance?: 'high' | 'normal'
  files?: string[]
  evidence?: string[]
}

export interface XlsxCategoryTag {
  id: string
  label: string
  group: string
  detail?: string
  column: number
}

export interface ReportTag {
  id: string
  label: string
  group: string
  reason: string
  confidence: Confidence
}

export interface TokenUsage {
  source: 'openai' | 'estimated'
  promptTokens: number
  completionTokens: number
  totalTokens: number
  model?: string
}

export interface CodingToolTokenSource {
  tool: 'codex' | 'claude-code' | 'cursor' | 'daily-agent' | 'opencode'
  status: 'exact' | 'estimated' | 'unavailable'
  events: number
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  reportedTotalTokens: number
  allTokens: number
  note?: string
}

export interface CodingTokenUsage {
  source: 'coding_tools'
  date: string
  timezone: string
  generatedAt: string
  tools: CodingToolTokenSource[]
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  reportedTotalTokens: number
  allTokens: number
  summaryTokenUsage?: TokenUsage
}

export type DailyTokenUsage = TokenUsage | CodingTokenUsage

export interface DailyReport {
  date: string
  tags?: ReportTag[]
  items: WorkItem[]
  tokenUsage?: DailyTokenUsage
  /** LLM 汇总未生效、退回规则兜底时为 true，渲染时在报告顶部提示。 */
  degraded?: boolean
  degradedReason?: string
}
