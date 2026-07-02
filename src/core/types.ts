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

// ---------------------------------------------------------------------------
// 以下是 server 接口与前端（App.tsx）共享的 DTO 类型。
// 本文件必须保持浏览器安全：只放纯类型，不 import 任何 node 模块。
// 各 core 模块（kbDashboard / qaRecords / agentDiscovery / chatAgent 等）
// 从这里 import 并 re-export，前端统一从 ./core/types 引用。
// ---------------------------------------------------------------------------

export type ReportStatus = 'pending' | 'confirmed' | 'rewrite'

export interface DailyReportRecord {
  date: string
  markdown: string
  reportTags: ReportTag[]
  tokenUsage?: DailyTokenUsage
  summaryTokenUsage?: TokenUsage
}

/** data/runs/<date>.json 的内容，由 runDailyReport 写入；旧文件可能只有部分字段。 */
export interface ReportRunMetadata {
  date?: string
  projects?: ProjectInfo[]
  tags?: XlsxCategoryTag[]
  reportTags?: ReportTag[]
  tokenUsage?: DailyTokenUsage
  summaryTokenUsage?: TokenUsage
  rawItems?: WorkItem[]
  items?: WorkItem[]
}

export type QaTool = 'codex' | 'claude-code' | 'opencode'
export type QaUsefulness = 'useful' | 'maybe' | 'not_useful'

export interface QaTokenUsage {
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  reportedTotalTokens: number
  allTokens: number
}

export interface QaRecord {
  id: string
  date: string
  tool: QaTool
  sessionId: string
  sourcePath: string
  startedAt: string
  endedAt: string
  userSummary: string
  assistantSummary: string
  usefulness: QaUsefulness
  usefulnessReason: string
  decisionMethod: 'rules' | 'llm'
  evidence: string[]
  tokenUsage: QaTokenUsage
  includedInReport: boolean
}

export interface QaRecordsSummary {
  date: string
  totalRecords: number
  usefulRecords: number
  maybeRecords: number
  notUsefulRecords: number
  tokenUsage: QaTokenUsage
  tools: Array<{
    tool: QaTool
    records: number
    usefulRecords: number
    tokenUsage: QaTokenUsage
  }>
  recentUsefulRecords: QaRecord[]
}

export interface QaRecordsResult {
  date: string
  records: QaRecord[]
  summary: QaRecordsSummary
}

/** GET /api/status 的响应体。 */
export interface StatusResponse {
  config: {
    scanRoot: string
    reportTime: string
    reportDir: string
    llmEnabled: boolean
  }
  projects: ProjectInfo[]
  tags: XlsxCategoryTag[]
  reportTags: ReportTag[]
  latestReport: string
  reports: DailyReportRecord[]
  qaRecordsSummary?: QaRecordsSummary
}

export interface ChatSource {
  type: 'report' | 'knowledge' | 'project' | 'action'
  title: string
  detail: string
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

/** POST /api/chat 的响应体。 */
export interface ChatAgentResult {
  message: string
  sources: ChatSource[]
  action?: {
    type: 'regenerate_report' | 'append_report' | 'set_report_status'
    date?: string
    status?: ReportStatus
  }
  report?: DailyReportRecord
}

export type KbSeverity = 'high' | 'medium' | 'low'

export interface KnowledgeRecord {
  collection: string
  id: string
  document: string
  metadata: Record<string, unknown>
}

export interface MetadataIssue {
  severity: KbSeverity
  recordId: string
  collection: string
  missingRequired: string[]
  missingRecommended: string[]
}

export interface DuplicateCandidate {
  severity: KbSeverity
  recordIds: string[]
  reason: string
  suggestion: string
}

export interface ConflictCandidate {
  severity: KbSeverity
  recordIds: string[]
  topic: string
  reason: string
}

export interface StaleCandidate {
  severity: KbSeverity
  recordId: string
  collection: string
  reason: string
  suggestion: string
}

export interface WeakRecord {
  severity: KbSeverity
  recordId: string
  collection: string
  reason: string
  suggestion: string
}

export interface KbWeeklyAuditDimension {
  name: string
  got: number
  full: number
  note: string
}

export interface KbWeeklyAuditSummary {
  date: string
  healthScore: number | null
  dimensions: KbWeeklyAuditDimension[]
  totalRecords: number | null
  nearDuplicates: number | null
  coverage: { covered: number; classified: number; ratio: number } | null
  reportPath: string
}

export interface KbCollectionSummary {
  collection: string
  count: number
}

export interface KbProjectSummary {
  project: string
  total: number
  byCollection: Record<string, number>
  latestDate?: string
  hasMemoryFile: boolean
  memoryPath?: string
}

export interface KbTypeSummary {
  type: string
  count: number
}

export interface KbRecordSummary {
  collection: string
  id: string
  document: string
  metadata: Record<string, unknown>
}

export interface KbOperationEntry {
  id: string
  timestamp: string
  action: string
  collection: string | null
  recordIds: string[]
  files: string[]
  risk: string
  result: string
  summary: string
}

export interface KbAliasSummary {
  updatedAt?: string
  defaultProject?: string
  aliasCount: number
  projects: string[]
}

export interface KbMarkdownMemorySummary {
  path: string
  label: string
  exists: boolean
  updatedAt?: string
}

/** GET /api/kb/status 的响应体。 */
export interface KbDashboardData {
  generatedAt: string
  dbPath: string
  hupuKbRoot: string
  totalRecords: number
  collections: KbCollectionSummary[]
  types: KbTypeSummary[]
  projects: KbProjectSummary[]
  records: KbRecordSummary[]
  recentRecords: KbRecordSummary[]
  operations: KbOperationEntry[]
  aliasSummary: KbAliasSummary
  markdownMemories: KbMarkdownMemorySummary[]
  health: {
    metadataIssues: number
    duplicateCandidates: number
    conflictCandidates: number
    staleCandidates: number
    weakRecords: number
  }
  healthDetails: {
    metadataIssues: MetadataIssue[]
    duplicateCandidates: DuplicateCandidate[]
    conflictCandidates: ConflictCandidate[]
    staleCandidates: StaleCandidate[]
    weakRecords: WeakRecord[]
  }
  weeklyAudits: KbWeeklyAuditSummary[]
}

export type DiscoveryStatus = 'candidate' | 'saved' | 'researching' | 'portable' | 'absorbed' | 'ignored'
export type DiscoveryKind = 'agent-framework' | 'skill-workflow' | 'tool-use' | 'agent-product' | 'infra' | 'learning'
export type DiscoveryValidity = 'high' | 'medium' | 'low'
export type DiscoveryAction = 'ignore' | 'save' | 'research' | 'portable'

export interface AgentDiscoveryItem {
  id: string
  name: string
  fullName: string
  url: string
  description: string
  kind: DiscoveryKind
  status: DiscoveryStatus
  stars: number
  forks: number
  openIssues: number
  language?: string
  license?: string
  topics: string[]
  pushedAt?: string
  discoveredAt: string
  updatedAt: string
  score: number
  scoreReasons: string[]
  summary: string
  reusableIdeas: string[]
  risks: string[]
  validity: DiscoveryValidity
  action: DiscoveryAction
  usefulness: string
  evidence: string[]
  readmeSignals: string[]
  analyzedAt?: string
  source: 'github-search' | 'manual'
}

export interface DiscoveryFilters {
  statuses: DiscoveryStatus[]
  kinds: DiscoveryKind[]
}

/** GET /api/discoveries 及其写操作接口的响应体。 */
export interface AgentDiscoveryDashboard {
  updatedAt?: string
  items: AgentDiscoveryItem[]
  filters: DiscoveryFilters
  stats: {
    total: number
    saved: number
    portable: number
    absorbed: number
    ignored: number
  }
}

export interface DiscoverySkillDraft {
  path: string
  markdown: string
}
