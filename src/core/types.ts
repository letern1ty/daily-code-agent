export type ChangeSource = 'commit' | 'uncommitted_diff' | 'snapshot_diff' | 'qa' | 'manual'

export type Confidence = 'high' | 'medium' | 'low'

export type ProjectKind = 'git' | 'folder'

/** work=公司项目（~/code），personal=个人项目（~/personal），按扫描根目录判定。 */
export type ProjectCategory = 'work' | 'personal'
/** 统计归属可保留未判定状态，避免将未知会话误记为公司投入。 */
export type StatsCategory = ProjectCategory | 'unknown'

export interface ProjectInfo {
  name: string
  path: string
  kind: ProjectKind
  category: ProjectCategory
  description?: string
  tags?: string[]
}

export interface WorkItem {
  id?: string
  sourceId?: string
  sourceIds?: string[]
  sourceLinkMethod?: 'direct' | 'model' | 'unlinked'
  deliveryStage?: 'in_progress' | 'implemented' | 'verified' | 'released'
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

export interface ManualWorkEntry {
  id: string
  date: string
  project: string
  category: ProjectCategory
  requirement: string
  progress: string
  produced?: string
  referenceUrl?: string
  importance: 'high' | 'normal'
  createdAt: string
}

export interface DailyRunHealth {
  date: string
  startedAt: string
  finishedAt: string
  status: 'completed' | 'partial' | 'skipped' | 'failed'
  itemCount: number
  protected?: boolean
  reason?: string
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

/** 按真实项目归属聚合的 coding tool token。来源为当天 QA/会话记录，未知归属进入「未归类」。 */
export interface ProjectTokenStat {
  allTokens: number
  reportedTotalTokens: number
  events: number
  /** 工具名 -> allTokens，便于详情页解释来源。 */
  tools: Record<string, number>
}

export type ProjectTokenUsage = Record<string, ProjectTokenStat>

export type DailyTokenUsage = TokenUsage | CodingTokenUsage

export interface DailyReport {
  date: string
  tags?: ReportTag[]
  items: WorkItem[]
  tokenUsage?: DailyTokenUsage
  /** 项目名 -> 分类；渲染时公司项目在前，个人项目标题加「（个人）」后缀。缺省全按公司处理。 */
  projectCategories?: Record<string, ProjectCategory>
}

// ---------------------------------------------------------------------------
// 以下是 server 接口与前端（App.tsx）共享的 DTO 类型。
// 本文件必须保持浏览器安全：只放纯类型，不 import 任何 node 模块。
// 各 core 模块（kbDashboard / qaRecords / agentDiscovery 等）
// 从这里 import 并 re-export，前端统一从 ./core/types 引用。
// ---------------------------------------------------------------------------

export type ReportStatus = 'pending' | 'confirmed' | 'rewrite'

export interface ReportRevision {
  version: number
  markdown: string
  status: ReportStatus
  source: 'generated' | 'manual' | 'status' | 'candidate' | 'imported'
  updatedAt: string
}

export interface ReportRevisionState {
  date: string
  version: number
  status: ReportStatus
  /** 最近一次自动生成的正文；与当前正文分开保存。 */
  generatedMarkdown?: string
  /** 人工内容受保护时，新生成的待审候选。 */
  candidateMarkdown?: string
  history: ReportRevision[]
}

export interface DailyReportRecord {
  date: string
  markdown: string
  reportTags: ReportTag[]
  tokenUsage?: DailyTokenUsage
  summaryTokenUsage?: TokenUsage
  projectTokenUsage?: ProjectTokenUsage
  projectCategories?: Record<string, ProjectCategory>
  status?: ReportStatus
  version?: number
  candidateMarkdown?: string
}

/** data/runs/<date>.json 的内容，由 runDailyReport 写入；旧文件可能只有部分字段。 */
export interface ReportRunMetadata {
  date?: string
  /** 生成该运行记录时所对应的日报正文哈希，用于采用候选稿前校验。 */
  reportMarkdownSha256?: string
  projects?: ProjectInfo[]
  /** 项目名→公司/个人分类，含被排除采集的项目与知识库虚拟项目；旧文件缺失时退回 projects 字段推导。 */
  projectCategories?: Record<string, ProjectCategory>
  tags?: XlsxCategoryTag[]
  reportTags?: ReportTag[]
  tokenUsage?: DailyTokenUsage
  summaryTokenUsage?: TokenUsage
  projectTokenUsage?: ProjectTokenUsage
  rawItems?: WorkItem[]
  items?: WorkItem[]
}

/** 周报投入分布图用的体系条目（由该周 runs 数据实时聚合）。 */
export interface WeeklySystemStat {
  system: string
  days: number
  category: StatsCategory
}

/** 季度 OKR（.data/okr.json，本地数据不入库）。 */
export interface OkrMilestone {
  id: string
  title: string
  done: boolean
}

export interface OkrKeyResult {
  id: string
  title: string
  /** 本季度新做的方向（区别于延续性 KR）。 */
  isNew?: boolean
  /** 里程碑：进度 = 已完成 / 总数；由用户在页面勾选。 */
  milestones?: OkrMilestone[]
}

export interface OkrObjective {
  id: string
  title: string
  /** 承诺型/挑战型等。 */
  type?: string
  keyResults: OkrKeyResult[]
}

export interface OkrData {
  quarter: string
  objectives: OkrObjective[]
}

/** 某周周报里对齐到某 KR 的进展摘要（从 reports/weekly 的「OKR 进展」小节抽取）。 */
export interface KrProgressNote {
  week: string
  note: string
}

/** GET /api/okr 的响应体：OKR + 里程碑进度 + 周报工作线佐证。 */
export interface OkrKrView extends OkrKeyResult {
  milestones: OkrMilestone[]
  /** 里程碑完成百分比（0-100，无里程碑时为 null）。 */
  progress: number | null
  /** 近期周报里对齐到该 KR 的进展摘要（按周倒序）。 */
  notes: KrProgressNote[]
}

export interface OkrBoard {
  quarter: string
  /** 看板构建日期（yyyy-MM-dd），用于展示数据新鲜度。 */
  generatedAt: string
  /** 全部里程碑加总完成率（0-100）。 */
  overallProgress: number
  /** 已完成 / 全部里程碑数。 */
  doneMilestones: number
  totalMilestones: number
  objectives: Array<{
    id: string
    title: string
    type?: string
    keyResults: OkrKrView[]
  }>
}

/** reports/weekly/<from>_<to>.md 的列表项，GET /api/weekly 返回（按周起始日期倒序）。 */
export interface WeeklyReportRecord {
  from: string
  to: string
  markdown: string
  /** 内容为规则兜底（LLM 浓缩未生效）时为 true。 */
  degraded: boolean
  /** 按体系投入天数（降序），供前端图表使用。 */
  systemStats: WeeklySystemStat[]
  /** 公司/个人投入天数（活跃日期并集）。 */
  categoryDays: Record<StatsCategory, number>
  status?: ReportStatus
  version?: number
  candidateMarkdown?: string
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
  nativeSessionId?: string
  turnId?: string
  parentSessionId?: string
  sourceKind?: 'user' | 'subagent'
  taskState?: 'completed' | 'in_progress' | 'interrupted'
  userTextStatus?: 'captured' | 'missing'
  parserVersion?: number
  sourceLine?: number
  sourcePath: string
  /** 会话工作目录（Claude 记录顶层 cwd / codex session_meta.cwd / opencode session.directory），仅在会话没有实际修改文件时作归属兜底。 */
  cwd?: string
  /** 会话实际修改的文件路径（Claude Edit/Write、codex patch_apply_end、opencode edit/write tool），项目归属的第一优先证据。 */
  modifiedPaths?: string[]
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
    llmBaseUrl?: string
    llmModel?: string
    excludedProjects: string[]
  }
  projects: ProjectInfo[]
  /** 项目名 → 业务体系（来自 hupu-kb 的 project-aliases.json），卡片体系标签用。 */
  projectSystems?: Record<string, string>
  /** 在日报卡片上合并成一个组展示的体系名（体系目录里 mergedInDaily=true 的）。 */
  mergedSystems?: string[]
  tags: XlsxCategoryTag[]
  reportTags: ReportTag[]
  latestReport: string
  reports: DailyReportRecord[]
  qaRecordsSummary?: QaRecordsSummary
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
  /** 由 dashboard 派生：candidate 超过阈值天数未处理即沉底，不写入本地 store。 */
  stale?: boolean
}

/** 一次发现刷新的结果记录，用于展示"上次刷新 / 今日新增"。 */
export interface DiscoveryRefreshEntry {
  at: string
  added: number
  updated: number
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
  refreshHistory: DiscoveryRefreshEntry[]
  stats: {
    total: number
    candidate: number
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
