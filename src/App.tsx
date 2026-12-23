import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Masonry from 'react-masonry-css'
import ReactMarkdown from 'react-markdown'
import { addDays, format } from 'date-fns'
import {
  AlertCircle,
  BookOpen,
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Clipboard,
  Database,
  Eye,
  FolderGit2,
  Link2,
  ListChecks,
  MousePointerClick,
  MessageSquareText,
  Network,
  Pencil,
  Play,
  RefreshCw,
  Save,
  Search,
  Tags,
  X,
} from 'lucide-react'
import { describeActionResult, type ActionKey, type ActionResultView } from './core/actionResults'
import { hasDegradedBanner } from './core/renderMarkdown'
import { splitMarkdownDate } from './core/markdownDisplay'
import { describeTokenUsage } from './core/tokenUsage'
import { buildVerifiedShareDraft } from './core/shareText'
import type {
  AgentDiscoveryDashboard,
  AgentDiscoveryItem,
  DailyReportRecord,
  DailyRunHealth,
  ManualWorkEntry,
  DailyTokenUsage,
  DiscoveryAction,
  DiscoveryKind,
  DiscoverySkillDraft,
  DiscoveryStatus,
  DiscoveryValidity,
  KbDashboardData,
  KbOperationEntry,
  KbRecordSummary,
  ProjectCategory,
  ProjectInfo,
  ReportRunMetadata,
  ReportRevisionState,
  ReportStatus,
  StatsCategory,
  StatusResponse,
  OkrData,
  OkrBoard,
  WeeklyReportRecord,
} from './core/types'
import './App.css'
import { AgentLearning } from './features/agent-learning/AgentLearning'
import { FileGovernanceView } from './features/knowledge/FileGovernanceView'
import { knowledgeListExcerpt } from './core/knowledgeCaptureExcerpt'
import { KnowledgeCurrentView } from './features/knowledge/KnowledgeCurrentView'

type ActiveTab = 'reports' | 'weekly' | 'okr' | 'discoveries' | 'knowledge' | 'settings' | 'learning'
type KnowledgeTab = 'files' | 'current' | 'overview' | 'browse' | 'governance'

type DiscoveryCapability = 'all' | 'tools' | 'workflow' | 'memory' | 'evals' | 'guardrails' | 'coding' | 'product'

/** 发现页双池视图：今日机选（活跃 candidate）、自选库（人工沉淀）、全部。 */
type DiscoveryPool = 'auto' | 'curated' | 'all'

/** 日报/项目展示范围：全部、公司（work）、个人（personal）。 */
type ProjectScope = 'all' | ProjectCategory

type RecoveryPreview = { from: string; to: string; modelEnabled: boolean; recoverable: string[]; unavailable: string[] }
type RecoveryResult = { date: string; status: 'recovered' | 'candidate' | 'failed' | 'skipped'; reason?: string }
type RecoveryJob = { id: string; status: 'running' | 'completed' | 'failed'; preview: RecoveryPreview; results: RecoveryResult[]; error?: string }

const PROJECT_SCOPE_LABELS: Record<ProjectScope, string> = { all: '全部', work: '公司', personal: '个人' }

/** QA 归属兜不到真实项目时的工具名桶；这类条目信息量低，不在日报卡片上展示。 */
const TOOL_FALLBACK_PROJECTS = new Set(['claude-code', 'codex', 'opencode'])

/** busy 动作运行时展示的过程说明，管理长任务预期（生成日报要跑全量采集 + 两次模型调用）。 */
const ACTION_RUNNING_HINTS: Record<string, string> = {
  report: '正在采集全量代码改动并调用模型汇总——全天数据通常需要 1~3 分钟，请勿重复点击',
  current: '正在重新采集今日改动快照并刷新当前任务',
  tokens: '正在统计各 coding 工具今日的 token 消耗',
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) {
    return `${seconds}s`
  }
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function actionClock(): number {
  return performance.now()
}

/** 老日报存在「codex、claude-code」这种合并组，各段全是工具名时同样视为工具桶。 */
function isToolFallbackProject(project: string): boolean {
  const parts = project
    .split('、')
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length > 0 && parts.every((part) => TOOL_FALLBACK_PROJECTS.has(part))
}

/** 历史日报的归属漏洞会把扫描根下的散落文件（project-directory.md 等）当项目组，卡片上一并隐藏。 */
const FILE_LIKE_PROJECT_PATTERN = /\.(md|markdown|txt|json|ya?ml|xlsx?|csv)$/i

function isHiddenCardProject(project: string): boolean {
  return isToolFallbackProject(project) || FILE_LIKE_PROJECT_PATTERN.test(project.trim())
}

interface ReportProjectSection {
  project: string
  /** 来自标题「（个人）」后缀；老日报无标记时为 undefined，展示层再用项目列表兜底判定。 */
  category?: ProjectCategory
  modules: Array<{
    name: string
    body: string
  }>
}

interface ReportDisplayItem {
  requirement: string
  project?: string
  module?: string
  text: string
}

/** 日卡片内的项目分组：项目名作分组标题，需求条目挂在项目下（先看项目，再看做了什么）。 */
interface ReportProjectGroup {
  project: string
  category: StatsCategory
  items: ReportDisplayItem[]
  tokenCount: number
  tokenProjects: Set<string>
}

interface ReportCardView {
  dailyReport: DailyReportRecord
  groups: ReportProjectGroup[]
  totalItems: number
}

interface MonthlyProjectTokenResponse {
  month: string
  projectTokens: Array<{ project: string; tokens: number }>
}

interface CalendarDaySummary {
  date: string
  hasReport: boolean
  isMatched: boolean
  itemCount: number
  tokenCount: number
  tokenLabel: string
}

interface CalendarCell {
  key: string
  days: CalendarDaySummary[]
  isWeekend: boolean
}

/** 将月份日期按周一至周五 + 周末合并为 6 列，保留月初/月末占位以维持星期对齐。 */
function buildCalendarCells(days: CalendarDaySummary[]): CalendarCell[][] {
  if (!days.length) {
    return []
  }
  const firstDate = new Date(`${days[0].date}T00:00:00`)
  const leadingDays = (firstDate.getDay() + 6) % 7
  const weekCount = Math.ceil((leadingDays + days.length) / 7)
  const weeks: CalendarCell[][] = []

  for (let week = 0; week < weekCount; week += 1) {
    const cells: CalendarCell[] = []
    for (let column = 0; column < 6; column += 1) {
      if (column === 5) {
        const weekendDays = [5, 6]
          .map((weekday) => days[week * 7 + weekday - leadingDays])
          .filter((day): day is CalendarDaySummary => Boolean(day))
        cells.push({
          key: `${days[0].date.slice(0, 7)}-weekend-${week}`,
          days: weekendDays,
          isWeekend: true,
        })
        continue
      }

      const day = days[week * 7 + column - leadingDays]
      cells.push({
        key: day?.date ?? `${days[0].date.slice(0, 7)}-empty-${week}-${column}`,
        days: day ? [day] : [],
        isWeekend: false,
      })
    }
    weeks.push(cells)
  }
  return weeks
}

function App() {
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [kbDashboard, setKbDashboard] = useState<KbDashboardData | null>(null)
  const [kbDashboardError, setKbDashboardError] = useState<string | null>(null)
  const [discoveryDashboard, setDiscoveryDashboard] = useState<AgentDiscoveryDashboard | null>(null)
  const [discoveryUrl, setDiscoveryUrl] = useState('')
  const [discoveryStatusFilter, setDiscoveryStatusFilter] = useState<DiscoveryStatus | 'all'>('all')
  const [discoveryCapabilityFilter, setDiscoveryCapabilityFilter] = useState<DiscoveryCapability>('all')
  const [discoveryPool, setDiscoveryPool] = useState<DiscoveryPool>('auto')
  const [selectedDiscovery, setSelectedDiscovery] = useState<AgentDiscoveryItem | null>(null)
  const [discoveryDraft, setDiscoveryDraft] = useState<DiscoverySkillDraft | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [llmForm, setLlmForm] = useState<{ apiKey?: string; baseUrl?: string; model?: string }>({})
  /** busy 动作的起始时间戳，驱动按钮上的实时耗时显示。 */
  const [busyStartedAt, setBusyStartedAt] = useState<number | null>(null)
  const [busyElapsed, setBusyElapsed] = useState(0)
  const [toast, setToast] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [message, setMessage] = useState('准备就绪')
  const [editing, setEditing] = useState<DailyReportRecord | null>(null)
  const [editingBase, setEditingBase] = useState<{ markdown: string; version: number } | null>(null)
  const [actionResult, setActionResult] = useState<ActionResultView | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [showAllProjects, setShowAllProjects] = useState(false)
  const [projectScope, setProjectScope] = useState<ProjectScope>('all')
  const [selectedProject, setSelectedProject] = useState<string | null>(null)
  const [reportQuery, setReportQuery] = useState('')
  const [reportDateFrom, setReportDateFrom] = useState('')
  const [reportDateTo, setReportDateTo] = useState('')
  const [reportStatusFilter, setReportStatusFilter] = useState<ReportStatus | 'all'>('all')
  const [showReportFilters, setShowReportFilters] = useState(false)
  const [editingRun, setEditingRun] = useState<ReportRunMetadata | null>(null)
  const reportEvidenceRequest = useRef(0)
  const reportEditorSession = useRef(0)
  const reportDraftChangeSeq = useRef(0)
  const [editingRevision, setEditingRevision] = useState<ReportRevisionState | null>(null)
  const [sharePreview, setSharePreview] = useState<{ scope: 'work' | 'personal'; text: string; date: string; markdown: string; version?: number; omitted: string[] } | null>(null)
  const [manualDraft, setManualDraft] = useState({
    date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()),
    project: '', category: 'work' as ProjectCategory, requirement: '', progress: '', produced: '', referenceUrl: '', importance: 'normal' as 'high' | 'normal',
  })
  const [manualPanelOpen, setManualPanelOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.localStorage.getItem('daily-code-agent:sidebar-collapsed') === 'true')
  const [recoveryFrom, setRecoveryFrom] = useState(() => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(addDays(new Date(), -6)))
  const [recoveryTo, setRecoveryTo] = useState(() => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()))
  const [recoveryPreview, setRecoveryPreview] = useState<RecoveryPreview | null>(null)
  const [recoveryResults, setRecoveryResults] = useState<RecoveryResult[] | null>(null)
  const [recoveryJob, setRecoveryJob] = useState<RecoveryJob | null>(null)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const [manualEntries, setManualEntries] = useState<ManualWorkEntry[]>([])
  const [manualEditingId, setManualEditingId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<ActiveTab>(() =>
    window.location.hash.startsWith('#knowledge-files') || window.location.hash === '#knowledge-current' ? 'knowledge' : 'reports')
  const [knowledgeTab, setKnowledgeTab] = useState<KnowledgeTab>(() =>
    window.location.hash === '#knowledge-files' || window.location.hash.startsWith('#knowledge-files?') ? 'files' : 'current')
  const [fileRoute, setFileRoute] = useState(window.location.hash)
  const [initialKnowledgeScope, setInitialKnowledgeScope] = useState<'personal' | 'work'>('work')
  useEffect(() => {
    function openKnowledgeRoute() {
      const hash = window.location.hash
      if (hash === '#knowledge-current') {
        setActiveTab('knowledge')
        setKnowledgeTab('current')
        return
      }
      if (hash === '#knowledge-files' || hash.startsWith('#knowledge-files?')) {
        setFileRoute(hash)
        setActiveTab('knowledge')
        setKnowledgeTab('files')
      }
    }
    window.addEventListener('hashchange', openKnowledgeRoute)
    return () => window.removeEventListener('hashchange', openKnowledgeRoute)
  }, [])
  const [okr, setOkr] = useState<OkrData | null>(null)
  const [okrBoard, setOkrBoard] = useState<OkrBoard | null>(null)
  const [weeklyReports, setWeeklyReports] = useState<WeeklyReportRecord[]>([])
  const [weeklyLoading, setWeeklyLoading] = useState(false)
  const [selectedWeeklyFrom, setSelectedWeeklyFrom] = useState<string | null>(null)
  const [weeklyEditing, setWeeklyEditing] = useState<WeeklyReportRecord | null>(null)
  const [weeklyBase, setWeeklyBase] = useState<{ markdown: string; version: number } | null>(null)
  const [weeklyRevision, setWeeklyRevision] = useState<ReportRevisionState | null>(null)
  const weeklyEditorSession = useRef(0)
  const weeklyDraftChangeSeq = useRef(0)
  const [weeklyConfirmedOnly, setWeeklyConfirmedOnly] = useState(true)
  const [weeklySharePreview, setWeeklySharePreview] = useState<{ from: string; to: string; scope: 'raw' | 'work' | 'personal'; text: string; markdown: string; sources: Array<{ date: string; markdown: string; version?: number; status?: ReportStatus }>; omitted: string[] } | null>(null)
  const [runHealth, setRunHealth] = useState<DailyRunHealth[]>([])
  const [backupDate, setBackupDate] = useState(() => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()))
  const [dailyBackups, setDailyBackups] = useState<Array<{ id: string; createdAt: string; fileCount: number }>>([])
  const [systemBackupInput, setSystemBackupInput] = useState<{ name: string; archive: unknown; preview: { fileCount: number; changed: number; newFiles: number; totalBytes: number; paths: string[]; fingerprint: string; consistency: 'verified' | 'unverified-safety-snapshot' } } | null>(null)
  const [attributionView, setAttributionView] = useState<{
    date: string
    projects: Array<{ name: string; category: ProjectCategory }>
    records: Array<{ id: string; tool: string; cwd?: string; tokens: number; inferredProject: string; project: string; overridden: boolean; ruleApplied?: boolean }>
  } | null>(null)
  const attributionRequest = useRef(0)
  const currentAttributionDate = useRef(backupDate)
  const [showAllAttribution, setShowAllAttribution] = useState(false)
  const [rememberAttributionCwd, setRememberAttributionCwd] = useState(false)
  const [calendarYear, setCalendarYear] = useState(() => new Date().getFullYear())
  const [calendarMonth, setCalendarMonth] = useState(() => new Date().getMonth() + 1)
  const [selectedCalendarDate, setSelectedCalendarDate] = useState<string | null>(null)
  const [monthlyProjectTokenData, setMonthlyProjectTokenData] = useState<MonthlyProjectTokenResponse | null>(null)
  const [monthlyStatsRevision, setMonthlyStatsRevision] = useState(0)
  const [showAllProjectTokens, setShowAllProjectTokens] = useState(false)

  useEffect(() => {
    window.localStorage.setItem('daily-code-agent:sidebar-collapsed', String(sidebarCollapsed))
  }, [sidebarCollapsed])

  useEffect(() => {
    fetch('/api/report/recovery-job')
      .then((response) => response.ok ? response.json() : null)
      .then((data: { job: RecoveryJob | null } | null) => {
        if (data?.job) {
          setRecoveryJob(data.job)
          if (data.job.status === 'completed') setRecoveryResults(data.job.results)
        }
      })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    if (recoveryJob?.status !== 'running') return
    const timer = window.setInterval(() => {
      void fetch('/api/report/recovery-job')
        .then((response) => response.ok ? response.json() : null)
        .then(async (data: { job: RecoveryJob | null } | null) => {
          const job = data?.job
          if (!job || job.id !== recoveryJob.id) return
          setRecoveryJob(job)
          if (job.status === 'completed') {
            setRecoveryResults(job.results)
            const statusResponse = await fetch('/api/status')
            if (statusResponse.ok) setStatus(await statusResponse.json() as StatusResponse)
            setMonthlyStatsRevision((value) => value + 1)
          } else if (job.status === 'failed') {
            setRecoveryError(job.error ?? '批量恢复失败')
          }
        })
        .catch(() => undefined)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [recoveryJob?.id, recoveryJob?.status])

  const projectCategoryByName = useMemo(
    () => new Map((status?.projects ?? []).map((project) => [project.name, project.category])),
    [status?.projects],
  )
  const scopedProjects = useMemo(
    () => (status?.projects ?? []).filter((project) => projectScope === 'all' || project.category === projectScope),
    [status?.projects, projectScope],
  )
  const gitCount = useMemo(() => scopedProjects.filter((project) => project.kind === 'git').length, [scopedProjects])
  const folderCount = useMemo(
    () => scopedProjects.filter((project) => project.kind === 'folder').length,
    [scopedProjects],
  )
  const allReportRecords = useMemo<DailyReportRecord[]>(
    () => {
      const loadedReports = status?.reports ?? []
      return loadedReports.length
        ? loadedReports
        : [{ date: '今日', markdown: '# 今日\n\n## 暂无日报\n- 点击“生成今日日报”开始。', reportTags: [] }]
    },
    [status?.reports],
  )
  const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const todayReport = status?.reports.find((report) => report.date === todayKey)
  const reportCardViews = useMemo(() => {
    const views = buildReportCardViews(
      allReportRecords,
      projectScope,
      projectCategoryByName,
      status?.projectSystems ?? {},
      new Set(status?.mergedSystems ?? []),
      selectedProject,
    )
    // 公司/个人模式下隐藏当天没有对应事项的空卡片
    const scoped = projectScope === 'all' ? views : views.filter((view) => view.totalItems > 0)
    const dated = selectedCalendarDate ? scoped.filter((view) => view.dailyReport.date === selectedCalendarDate) : scoped
    const ranged = dated.filter((view) =>
      (!reportDateFrom || view.dailyReport.date >= reportDateFrom) &&
      (!reportDateTo || view.dailyReport.date <= reportDateTo) &&
      (reportStatusFilter === 'all' || (view.dailyReport.status ?? 'pending') === reportStatusFilter),
    )
    const needle = reportQuery.trim().toLocaleLowerCase()
    return needle ? ranged.filter((view) => `${view.dailyReport.date}\n${view.dailyReport.markdown}`.toLocaleLowerCase().includes(needle)) : ranged
  }, [allReportRecords, selectedCalendarDate, projectScope, projectCategoryByName, status?.projectSystems, status?.mergedSystems, selectedProject, reportQuery, reportDateFrom, reportDateTo, reportStatusFilter])
  const monthSummary = useMemo(() => {
    const local = buildMonthSummary(allReportRecords, calendarYear, calendarMonth)
    const month = `${calendarYear}-${String(calendarMonth).padStart(2, '0')}`
    if (!monthlyProjectTokenData || monthlyProjectTokenData.month !== month) {
      return local
    }
    const projectTokens = monthlyProjectTokenData.projectTokens
    return {
      ...local,
      projectTokens,
      projectTokenMax: Math.max(projectTokens[0]?.tokens ?? 0, 1),
      projectTokenTotal: projectTokens.reduce((sum, item) => sum + item.tokens, 0),
    }
  }, [allReportRecords, calendarYear, calendarMonth, monthlyProjectTokenData])
  const calendarWeeks = useMemo(() => buildCalendarCells(monthSummary.days), [monthSummary.days])
  const activeProjects = useMemo(() => getActiveProjects(allReportRecords, scopedProjects), [allReportRecords, scopedProjects])
  const visibleProjects = showAllProjects ? scopedProjects : activeProjects.slice(0, 7)
  const discoveryItems = useMemo(() => discoveryDashboard?.items ?? [], [discoveryDashboard?.items])
  // 顶部统计口径与「候选」一致：仅统计未沉底的候选条目，避免把历史沉底条目算进高有效 / README 受限。
  const activeCandidates = useMemo(
    () => discoveryItems.filter((item) => item.status === 'candidate' && !item.stale),
    [discoveryItems],
  )
  const filteredDiscoveries = useMemo(
    () =>
      discoveryItems.filter((item) => {
        // 状态筛选只在「全部」视图下生效；机选/自选池本身已按状态划分
        const statusMatched =
          discoveryPool !== 'all' || discoveryStatusFilter === 'all' || item.status === discoveryStatusFilter
        const capabilityMatched = discoveryCapabilityFilter === 'all' || inferDiscoveryCapability(item) === discoveryCapabilityFilter
        return matchDiscoveryPool(item, discoveryPool) && statusMatched && capabilityMatched
      }),
    [discoveryCapabilityFilter, discoveryItems, discoveryPool, discoveryStatusFilter],
  )
  const priorityDiscoveries = useMemo(
    () =>
      discoveryItems
        .filter(
          (item) =>
            item.status === 'candidate' && !item.stale && item.validity === 'high' && ['portable', 'research'].includes(item.action),
        )
        .sort(
          (left, right) =>
            Number(isDiscoveredToday(right)) - Number(isDiscoveredToday(left)) || right.score - left.score,
        )
        .slice(0, 4),
    [discoveryItems],
  )
  const newTodayCount = useMemo(() => discoveryItems.filter(isDiscoveredToday).length, [discoveryItems])
  const lastDiscoveryRefresh = discoveryDashboard?.refreshHistory?.length
    ? discoveryDashboard.refreshHistory[discoveryDashboard.refreshHistory.length - 1]
    : undefined
  const selectedDiscoveryView = useMemo(
    () => discoveryItems.find((item) => item.id === selectedDiscovery?.id) ?? selectedDiscovery,
    [discoveryItems, selectedDiscovery],
  )

  async function loadStatus() {
    const response = await fetch('/api/status')
    if (!response.ok) throw new Error(`状态读取失败：${response.status}`)
    setStatus(await response.json())
    setMonthlyProjectTokenData(null)
    setMonthlyStatsRevision((revision) => revision + 1)
  }

  async function saveLlmConfig() {
    setBusy('llm')
    try {
      const baseUrl = (llmForm.baseUrl ?? status?.config.llmBaseUrl ?? 'https://api.openai.com/v1').trim()
      const model = (llmForm.model ?? status?.config.llmModel ?? 'gpt-4.1-mini').trim()
      const apiKey = llmForm.apiKey?.trim()
      const response = await fetch('/api/config/llm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(apiKey ? { apiKey } : {}),
          baseUrl,
          model,
        }),
      })
      const data = (await response.json()) as { message?: string; llmEnabled?: boolean; llmBaseUrl?: string; llmModel?: string }
      if (!response.ok) throw new Error(data.message ?? `保存失败：${response.status}`)
      await loadStatus()
      setLlmForm({ apiKey: '', baseUrl: data.llmBaseUrl ?? baseUrl, model: data.llmModel ?? model })
      setToast({ kind: 'success', text: data.llmEnabled ? '模型配置已保存' : '已保存，但尚未填写 API Key' })
    } catch (error) {
      setToast({ kind: 'error', text: `保存失败：${error instanceof Error ? error.message : '未知错误'}` })
    } finally {
      setBusy(null)
    }
  }

  async function loadWeeklyReports(): Promise<WeeklyReportRecord[]> {
    const response = await fetch('/api/weekly')
    if (!response.ok) throw new Error(`周报读取失败：${response.status}`)
    const data = (await response.json()) as { reports: WeeklyReportRecord[] }
    setWeeklyReports(data.reports)
    return data.reports
  }

  async function loadDailyBackups(date: string) {
    const response = await fetch(`/api/backups/daily/${date}`)
    if (!response.ok) throw new Error(`备份读取失败：${response.status}`)
    const data = (await response.json()) as { backups: Array<{ id: string; createdAt: string; fileCount: number }> }
    setDailyBackups(data.backups)
  }

  async function loadProjectAttribution(date: string) {
    const request = ++attributionRequest.current
    try {
      const response = await fetch(`/api/project-attribution/${date}`)
      if (!response.ok) throw new Error(`归属记录读取失败：${response.status}`)
      const data = await response.json()
      if (request === attributionRequest.current) setAttributionView(data)
    } catch (error) {
      if (request === attributionRequest.current) setAttributionView(null)
      throw error
    }
  }

  async function correctProjectAttribution(recordId: string, project: string | null) {
    if (attributionView?.date !== backupDate) return
    const request = attributionRequest.current
    try {
      setBusy('project-attribution')
      setActionError(null)
      const response = await fetch(`/api/project-attribution/${attributionView.date}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recordId, project, rememberCwd: rememberAttributionCwd }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message ?? `归属更正失败：${response.status}`)
      if (request === attributionRequest.current && data.date === currentAttributionDate.current) setAttributionView(data)
      setRememberAttributionCwd(false)
      await loadStatus()
      setMessage(data.statsRefreshed ? '项目归属已更正，统计已刷新' : '项目归属已保存；该日期没有运行数据可刷新')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '项目归属更正失败')
    } finally { setBusy(null) }
  }

  async function createDailyBackup() {
    try {
      setBusy('backup-create')
      const response = await fetch(`/api/backups/daily/${backupDate}`, { method: 'POST' })
      const data = (await response.json()) as { backup?: unknown; message?: string }
      if (!response.ok) throw new Error(data.message ?? `备份失败：${response.status}`)
      await loadDailyBackups(backupDate)
      setMessage(data.backup ? '日报备份已创建' : '该日期暂无可备份数据')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '备份失败')
    } finally { setBusy(null) }
  }

  async function restoreDailyBackup(id: string) {
    try {
      setBusy('backup-restore')
      setActionError(null)
      const response = await fetch(`/api/backups/daily/${backupDate}/restore`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      })
      const data = (await response.json()) as { message?: string }
      if (!response.ok) throw new Error(data.message ?? `恢复失败：${response.status}`)
      await Promise.all([loadStatus(), loadDailyBackups(backupDate)])
      setMessage('日报备份已恢复；恢复前状态也已自动备份')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '恢复失败')
    } finally { setBusy(null) }
  }

  async function exportSystemBackup() {
    try {
      setBusy('system-backup-export')
      setActionError(null)
      const response = await fetch('/api/system-backup/export', { method: 'POST' })
      if (!response.ok) {
        const data = await response.json() as { message?: string }
        throw new Error(data.message ?? `整库导出失败：${response.status}`)
      }
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `daily-code-agent-${new Date().toISOString().slice(0, 10)}.json`
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      setMessage('整库备份已导出；请妥善保存，文件包含日报正文与项目记录')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '整库导出失败')
    } finally { setBusy(null) }
  }

  async function previewSystemBackupFile(file?: File) {
    setSystemBackupInput(null)
    if (!file) return
    try {
      setBusy('system-backup-preview')
      setActionError(null)
      const archive = JSON.parse(await file.text()) as unknown
      const response = await fetch('/api/system-backup/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archive }),
      })
      const data = await response.json() as { preview?: { fileCount: number; changed: number; newFiles: number; totalBytes: number; paths: string[]; fingerprint: string; consistency: 'verified' | 'unverified-safety-snapshot' }; message?: string }
      if (!response.ok || !data.preview) throw new Error(data.message ?? `备份预览失败：${response.status}`)
      setSystemBackupInput({ name: file.name, archive, preview: data.preview })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '备份文件读取失败')
    } finally { setBusy(null) }
  }

  async function restoreSystemBackupFile() {
    if (!systemBackupInput) return
    const { archive, preview } = systemBackupInput
    const warning = preview.consistency === 'unverified-safety-snapshot' ? '此备份是故障态安全快照，报告与版本证据可能不一致；恢复后需检查并修复。\n' : ''
    if (!window.confirm(`${warning}将恢复 ${preview.fileCount} 个文件，其中 ${preview.changed} 个会被覆盖、${preview.newFiles} 个会新增。恢复前会自动保存当前状态。确定继续吗？`)) return
    try {
      setBusy('system-backup-restore')
      setActionError(null)
      const response = await fetch('/api/system-backup/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archive, expectedFingerprint: preview.fingerprint }),
      })
      const data = await response.json() as { safetyBackupPath?: string; message?: string }
      if (!response.ok) {
        if (response.status === 409) setSystemBackupInput(null)
        throw new Error(data.message ?? `整库恢复失败：${response.status}`)
      }
      window.alert(`恢复完成。恢复前状态已保存到：${data.safetyBackupPath ?? '本机备份目录'}。页面将重新载入。`)
      window.location.reload()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '整库恢复失败')
    } finally { setBusy(null) }
  }

  useEffect(() => {
    let active = true
    const month = `${calendarYear}-${String(calendarMonth).padStart(2, '0')}`
    fetch(`/api/project-stats?month=${month}`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`项目统计请求失败：${response.status}`)
        return (await response.json()) as MonthlyProjectTokenResponse
      })
      .then((data) => {
        if (active) setMonthlyProjectTokenData(data)
      })
      .catch(() => {
        if (active) setMonthlyProjectTokenData(null)
      })
    return () => {
      active = false
    }
  }, [calendarYear, calendarMonth, monthlyStatsRevision])

  const loadKbDashboard = useCallback(async () => {
    try {
      const response = await fetch('/api/kb/status')
      if (!response.ok) {
        throw new Error(`知识库请求失败：${response.status}`)
      }
      setKbDashboard(await response.json())
      setKbDashboardError(null)
    } catch (error) {
      setKbDashboard(null)
      setKbDashboardError(error instanceof Error ? error.message : '知识库暂不可用')
    }
  }, [])

  async function loadDiscoveryDashboard() {
    const response = await fetch('/api/discoveries')
    if (response.ok) {
      setDiscoveryDashboard((await response.json()) as AgentDiscoveryDashboard)
    }
  }

  async function refresh() {
    setBusy('refresh')
    await Promise.all([loadStatus(), activeTab === 'knowledge' && knowledgeTab !== 'current' && knowledgeTab !== 'files' ? loadKbDashboard() : Promise.resolve(), loadDiscoveryDashboard()])
    setMessage('状态已刷新')
    setBusy(null)
  }

  async function previewRecovery() {
    setBusy('preview-recovery')
    setRecoveryError(null)
    setRecoveryResults(null)
    try {
      const query = new URLSearchParams({ from: recoveryFrom, to: recoveryTo })
      const response = await fetch(`/api/report/recovery-preview?${query}`)
      const data = await response.json() as RecoveryPreview & { message?: string }
      if (!response.ok) throw new Error(data.message ?? '预览失败')
      setRecoveryPreview(data)
    } catch (error) {
      setRecoveryPreview(null)
      setRecoveryError(error instanceof Error ? error.message : '预览失败')
    } finally {
      setBusy(null)
    }
  }

  async function runRecovery() {
    if (!recoveryPreview?.recoverable.length) return
    setBusy('recover-fallback')
    setRecoveryError(null)
    try {
      const response = await fetch('/api/report/recover', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: recoveryPreview.from, to: recoveryPreview.to }),
      })
      const data = await response.json() as RecoveryJob & { message?: string }
      if (!response.ok || !data.id) throw new Error(data.message ?? '恢复失败')
      setRecoveryJob(data)
      setRecoveryResults(null)
      setRecoveryPreview(null)
    } catch (error) {
      setRecoveryError(error instanceof Error ? error.message : '恢复失败')
    } finally {
      setBusy(null)
    }
  }

  async function refreshDiscoveries() {
    try {
      setBusy('discoveries')
      const response = await fetch('/api/discoveries/refresh', { method: 'POST' })
      const data = (await response.json()) as AgentDiscoveryDashboard
      if (!response.ok) {
        throw new Error((data as { message?: string })?.message ?? `请求失败：${response.status}`)
      }
      setDiscoveryDashboard(data)
      setMessage('GitHub 发现已更新')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'GitHub 发现更新失败')
      setMessage('操作失败')
    } finally {
      setBusy(null)
    }
  }

  async function addDiscoveryUrl() {
    const url = discoveryUrl.trim()
    if (!url) {
      return
    }
    try {
      setBusy('discovery-manual')
      const response = await fetch('/api/discoveries/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      })
      const data = (await response.json()) as AgentDiscoveryDashboard
      if (!response.ok) {
        throw new Error((data as { message?: string })?.message ?? `请求失败：${response.status}`)
      }
      setDiscoveryDashboard(data)
      setDiscoveryUrl('')
      setMessage('已添加 GitHub 项目')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '手动添加失败')
      setMessage('操作失败')
    } finally {
      setBusy(null)
    }
  }

  async function updateDiscoveryItemStatus(id: string, nextStatus: DiscoveryStatus) {
    const response = await fetch(`/api/discoveries/${id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: nextStatus }),
    })
    if (response.ok) {
      setDiscoveryDashboard((await response.json()) as AgentDiscoveryDashboard)
      setMessage('发现状态已更新')
    }
  }

  function openDiscoveryDetail(item: AgentDiscoveryItem) {
    setSelectedDiscovery(item)
    setDiscoveryDraft(null)
  }

  async function generateDiscoveryDraft(item: AgentDiscoveryItem) {
    try {
      setBusy(`discovery-draft-${item.id}`)
      setActionError(null)
      const response = await fetch(`/api/discoveries/${item.id}/skill-draft`, { method: 'POST' })
      const data = (await response.json()) as DiscoverySkillDraft & { message?: string }
      if (!response.ok) {
        throw new Error(data.message ?? `请求失败：${response.status}`)
      }
      setDiscoveryDraft({ path: data.path, markdown: data.markdown })
      await loadDiscoveryDashboard()
      setSelectedDiscovery((current) => (current?.id === item.id ? { ...current, status: 'portable' } : current))
      setMessage('Skill 草案已生成')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '生成 Skill 草案失败')
      setMessage('操作失败')
    } finally {
      setBusy(null)
    }
  }

  async function copyDiscoveryDraftPath() {
    if (!discoveryDraft?.path) {
      return
    }
    await navigator.clipboard.writeText(discoveryDraft.path)
    setMessage('已复制 Skill 草案路径')
  }

  async function saveEditedReport() {
    if (!editing) {
      return
    }
    try {
      setBusy('save-report')
      setActionError(null)
      const response = await fetch(`/api/reports/${editing.date}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: editing.markdown, expectedMarkdown: editingBase?.markdown, expectedVersion: editingBase?.version }),
      })
      const data = (await response.json()) as { report?: DailyReportRecord; message?: string }
      if (!response.ok || !data.report) throw new Error(data.message ?? `保存失败：${response.status}`)
      const saved = data.report
      setStatus((current) => current ? {
        ...current,
        latestReport: saved.date === splitMarkdownDate(current.latestReport).date ? saved.markdown : current.latestReport,
        reports: current.reports.map((report) => report.date === saved.date ? saved : report),
      } : current)
      reportEvidenceRequest.current += 1
      reportEditorSession.current += 1
      setEditing(null)
      setEditingBase(null)
      setEditingRun(null)
      setMessage('日报已修改')
      setToast({ kind: 'success', text: '日报已保存' })
    } catch (error) {
      const detail = error instanceof Error ? error.message : '日报保存失败'
      setActionError(detail)
      setMessage('日报保存失败，编辑内容已保留')
      setToast({ kind: 'error', text: `保存失败，内容已保留：${detail}` })
    } finally {
      setBusy(null)
    }
  }

  const closeReportEditor = useCallback(() => {
    if (editing && editingBase && editing.markdown !== editingBase.markdown &&
        !window.confirm('当前日报有未保存的修改，确定关闭吗？')) return
    reportEvidenceRequest.current += 1
    reportEditorSession.current += 1
    setEditing(null)
    setEditingBase(null)
    setEditingRun(null)
    setEditingRevision(null)
    setSharePreview(null)
  }, [editing, editingBase])

  async function loadReportEvidence(date: string) {
    const request = ++reportEvidenceRequest.current
    try {
      const [response, revisionResponse] = await Promise.all([
        fetch(`/api/reports/${date}/run`),
        fetch(`/api/reports/${date}/revisions`),
      ])
      const run = response.ok ? await response.json() as ReportRunMetadata : null
      const revision = revisionResponse.ok
        ? ((await revisionResponse.json()) as { revision: ReportRevisionState | null }).revision
        : null
      if (request !== reportEvidenceRequest.current) return
      setEditingRun(run)
      setEditingRevision(revision)
    } catch {
      if (request === reportEvidenceRequest.current) {
        setEditingRun(null)
        setEditingRevision(null)
      }
    }
  }

  async function openReportDetail(report: DailyReportRecord) {
    reportEditorSession.current += 1
    setEditing(report)
    setEditingBase({ markdown: report.markdown, version: report.version ?? 0 })
    setEditingRun(null)
    setEditingRevision(null)
    setSharePreview(null)
    setActionError(null)
    await loadReportEvidence(report.date)
  }

  async function updateItemStage(date: string, itemId: string, stage: NonNullable<ReportRunMetadata['items']>[number]['deliveryStage']) {
    try {
      setBusy('item-stage')
      setActionError(null)
      const response = await fetch(`/api/reports/${date}/items/${itemId}/stage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stage }),
      })
      const data = (await response.json()) as { item?: NonNullable<ReportRunMetadata['items']>[number]; message?: string }
      if (!response.ok || !data.item) throw new Error(data.message ?? `状态更新失败：${response.status}`)
      setEditingRun((current) => current ? { ...current, items: current.items?.map((item) => item.id === itemId ? data.item! : item) } : current)
      setMessage('条目进度已更新')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '条目进度更新失败')
    } finally { setBusy(null) }
  }

  async function regenerateReport(date: string) {
    if (editing && editingBase && editing.markdown !== editingBase.markdown) {
      setActionError('请先保存当前编辑内容，再重新生成日报。')
      return
    }
    const session = reportEditorSession.current
    const draftChangeSeq = reportDraftChangeSeq.current
    const success = await runAction('report', '/api/report/generate', { date })
    if (!success || session !== reportEditorSession.current || draftChangeSeq !== reportDraftChangeSeq.current) return
    const response = await fetch('/api/reports')
    if (response.ok) {
      const data = (await response.json()) as { reports: DailyReportRecord[] }
      if (session !== reportEditorSession.current || draftChangeSeq !== reportDraftChangeSeq.current) return
      const refreshed = data.reports.find((report) => report.date === date)
      if (refreshed) {
        setSharePreview(null)
        setEditing(refreshed)
        setEditingBase({ markdown: refreshed.markdown, version: refreshed.version ?? 0 })
        await loadReportEvidence(date)
      }
    }
  }

  async function updateReportStatus(date: string, nextStatus: ReportStatus) {
    if (!editing || (editingBase && editing.markdown !== editingBase.markdown)) {
      setActionError('请先保存当前编辑内容，再修改确认状态。')
      return
    }
    try {
      setBusy('report-status')
      setActionError(null)
      const response = await fetch(`/api/reports/${date}/status`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus, expectedVersion: editing.version ?? 0 }),
      })
      const data = (await response.json()) as { revision?: { version: number; status: ReportStatus }; message?: string }
      if (!response.ok || !data.revision) throw new Error(data.message ?? `状态更新失败：${response.status}`)
      setSharePreview(null)
      setEditing((current) => current ? { ...current, status: data.revision!.status, version: data.revision!.version } : current)
      setEditingBase((current) => current ? { ...current, version: data.revision!.version } : current)
      setStatus((current) => current ? { ...current, reports: current.reports.map((report) => report.date === date ? { ...report, status: data.revision!.status, version: data.revision!.version } : report) } : current)
      setMessage('日报状态已更新')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '状态更新失败')
    } finally {
      setBusy(null)
    }
  }

  async function applyReportCandidate() {
    if (!editing || !editing.candidateMarkdown || !editingBase) return
    if (editing.markdown !== editingBase.markdown) {
      setActionError('请先保存当前编辑内容，再采用候选版本。')
      return
    }
    try {
      setBusy('apply-candidate')
      setActionError(null)
      const response = await fetch(`/api/reports/${editing.date}/apply-candidate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: editing.version ?? 0 }),
      })
      const data = (await response.json()) as { report?: DailyReportRecord; message?: string }
      if (!response.ok || !data.report) throw new Error(data.message ?? `采用失败：${response.status}`)
      setSharePreview(null)
      setEditing(data.report)
      setEditingBase({ markdown: data.report.markdown, version: data.report.version ?? 0 })
      await loadStatus()
      setMessage('已采用生成版本')
      await loadReportEvidence(data.report.date)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '采用生成版本失败')
    } finally {
      setBusy(null)
    }
  }

  async function restoreReportVersion(restoreVersion: number) {
    if (!editing || !editingBase) return
    if (editing.markdown !== editingBase.markdown) {
      setActionError('请先保存当前编辑内容，再恢复历史版本。')
      return
    }
    try {
      setBusy('restore-report')
      setActionError(null)
      const response = await fetch(`/api/reports/${editing.date}/restore`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ restoreVersion, expectedVersion: editing.version ?? 0 }),
      })
      const data = (await response.json()) as { report?: DailyReportRecord; message?: string }
      if (!response.ok || !data.report) throw new Error(data.message ?? `恢复失败：${response.status}`)
      setSharePreview(null)
      setEditing(data.report)
      setEditingBase({ markdown: data.report.markdown, version: data.report.version ?? 0 })
      await loadStatus()
      await loadReportEvidence(data.report.date)
      setMessage(`已恢复版本 ${restoreVersion}`)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '恢复历史版本失败')
    } finally {
      setBusy(null)
    }
  }

  function previewReportShare(scope: 'work' | 'personal') {
    if (!editing) return
    const draft = scope === 'work' && (editing.status !== 'confirmed' || editing.markdown !== editingBase?.markdown)
      ? { text: `${editing.date} 工作汇报\n\n当前日报尚未确认，或存在未保存改动；请先保存、核对并确认正文。`, omitted: [] }
      : buildVerifiedShareDraft(editing.date, editing.markdown, editingRun, projectCategoryByName, scope)
    setSharePreview({ scope, date: editing.date, markdown: editing.markdown, version: editing.version, ...draft })
  }

  async function previewWeeklyShare(report: WeeklyReportRecord, scope: 'work' | 'personal') {
    try {
      setBusy('weekly-share')
      setActionError(null)
      const dailyReports = (status?.reports ?? [])
        .filter((daily) => daily.date >= report.from && daily.date <= report.to && (scope === 'personal' || daily.status === 'confirmed'))
        .sort((a, b) => a.date.localeCompare(b.date))
      const evidence = await Promise.all(dailyReports.map(async (daily) => {
        const response = await fetch(`/api/reports/${daily.date}/run`)
        if (!response.ok) throw new Error(`${daily.date} 来源读取失败：${response.status}`)
        return { daily, run: await response.json() as ReportRunMetadata }
      }))
      const lines = [`${report.from} ~ ${report.to} ${scope === 'work' ? '公司工作汇报' : '个人工作复盘'}`]
      const omitted: string[] = []
      for (const { daily, run } of evidence) {
        const draft = buildVerifiedShareDraft(daily.date, daily.markdown, run, projectCategoryByName, scope)
        omitted.push(...draft.omitted)
        const body = draft.text.split('\n').slice(1).join('\n').trim()
        if (body && !body.includes('暂无可从当前正文与来源同时核验的对应类别事项。')) lines.push('', `## ${daily.date}`, body)
      }
      if (lines.length === 1) lines.push('', '本周暂无可从当前正文与来源同时核验的对应类别事项。')
      setWeeklySharePreview({ from: report.from, to: report.to, scope, text: lines.join('\n'), markdown: report.markdown, sources: (status?.reports ?? []).filter((daily) => daily.date >= report.from && daily.date <= report.to).map((daily) => ({ date: daily.date, markdown: daily.markdown, version: daily.version, status: daily.status })), omitted })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '周报来源读取失败')
    } finally { setBusy(null) }
  }

  async function copyReportShare() {
    if (!sharePreview || !editing || editing.date !== sharePreview.date || editing.markdown !== sharePreview.markdown || editing.version !== sharePreview.version ||
      (sharePreview.scope === 'work' && (editing.status !== 'confirmed' || editing.markdown !== editingBase?.markdown))) {
      setActionError('日报正文或状态已变化，请重新生成预览。')
      setSharePreview(null)
      return
    }
    try {
      const response = await fetch('/api/reports')
      if (!response.ok) throw new Error('无法核对日报当前版本')
      const data = await response.json() as { reports: DailyReportRecord[] }
      const current = data.reports.find((report) => report.date === sharePreview.date)
      if (!current || current.markdown !== sharePreview.markdown || current.version !== sharePreview.version ||
        (sharePreview.scope === 'work' && current.status !== 'confirmed')) {
        setSharePreview(null)
        throw new Error('日报正文或确认状态已变化，请重新生成预览')
      }
      await navigator.clipboard.writeText(sharePreview.text)
      setMessage('汇报正文已复制')
      setToast({ kind: 'success', text: '汇报正文已复制' })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '复制失败，请从预览框中手动复制。')
    }
  }

  async function submitManualWork() {
    try {
      setBusy('manual-work')
      setActionError(null)
      const response = await fetch(manualEditingId ? `/api/manual-work/${manualDraft.date}/${manualEditingId}` : '/api/manual-work', {
        method: manualEditingId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(manualDraft),
      })
      const data = (await response.json()) as { result?: { protected?: boolean }; message?: string }
      if (!response.ok) throw new Error(data.message ?? `保存失败：${response.status}`)
      await loadStatus()
      await loadManualEntries(manualDraft.date)
      setManualEditingId(null)
      setManualDraft((current) => ({ ...current, requirement: '', progress: '', produced: '', referenceUrl: '', importance: 'normal' }))
      const detail = data.message ?? (data.result?.protected ? '人工事项已保存，新生成版本待审' : '人工事项已加入日报')
      setMessage(detail)
      setToast({ kind: 'success', text: detail })
    } catch (error) {
      const detail = error instanceof Error ? error.message : '人工事项保存失败'
      setActionError(detail)
      setMessage('人工事项保存失败，输入已保留')
    } finally {
      setBusy(null)
    }
  }

  async function loadManualEntries(date: string) {
    const response = await fetch(`/api/manual-work/${date}`)
    if (!response.ok) throw new Error(`人工事项读取失败：${response.status}`)
    setManualEntries(((await response.json()) as { entries: ManualWorkEntry[] }).entries)
  }

  async function removeManualEntry(entry: ManualWorkEntry) {
    try {
      setBusy('manual-delete')
      setActionError(null)
      const response = await fetch(`/api/manual-work/${entry.date}/${entry.id}`, { method: 'DELETE' })
      const data = (await response.json()) as { message?: string }
      if (!response.ok) throw new Error(data.message ?? `删除失败：${response.status}`)
      await Promise.all([loadStatus(), loadManualEntries(entry.date)])
      if (manualEditingId === entry.id) setManualEditingId(null)
      setMessage(data.message ?? '人工事项已删除，新日报版本待审')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '删除人工事项失败')
    } finally { setBusy(null) }
  }

  function promoteLearningOutcome(input: { id: string; title: string; note: string }) {
    setManualEditingId(null)
    setManualDraft((current) => ({ ...current, project: 'daily-code-agent', category: 'personal', requirement: `Agent 学习：${input.title}`, progress: input.note, produced: '', referenceUrl: '', importance: 'normal' }))
    setManualPanelOpen(true)
    setActiveTab('reports')
    setMessage(`第 ${input.id} 课的复盘已带入补记表单，请核对后保存。`)
  }

  function promoteDiscoveryOutcome(item: AgentDiscoveryItem) {
    setManualEditingId(null)
    setManualDraft((current) => ({ ...current, project: 'daily-code-agent', category: 'personal', requirement: `研究 ${item.name}`, progress: '', produced: '', referenceUrl: item.url, importance: 'normal' }))
    setManualPanelOpen(true)
    setSelectedDiscovery(null)
    setActiveTab('reports')
    setMessage('发现链接已带入补记表单；请填写实际完成的研究结果。')
  }

  function closeWeeklyEditor(): boolean {
    if (weeklyEditing && weeklyBase && weeklyEditing.markdown !== weeklyBase.markdown &&
        !window.confirm('当前周报有未保存的修改，确定放弃吗？')) return false
    weeklyEditorSession.current += 1
    setWeeklyEditing(null)
    setWeeklyBase(null)
    setWeeklyRevision(null)
    return true
  }

  async function copyWeeklyShare() {
    if (!weeklySharePreview) return
    try {
      if (weeklySharePreview.scope === 'raw') {
        const response = await fetch('/api/weekly')
        if (!response.ok) throw new Error('无法核对周报当前版本')
        const data = await response.json() as { reports: WeeklyReportRecord[] }
        const current = data.reports.find((report) => report.from === weeklySharePreview.from && report.to === weeklySharePreview.to)
        if (current?.markdown !== weeklySharePreview.markdown) throw new Error('周报正文已变化，请重新预览')
      } else {
        const response = await fetch('/api/reports')
        if (!response.ok) throw new Error('无法核对日报当前版本')
        const data = await response.json() as { reports: DailyReportRecord[] }
        const current = data.reports.filter((daily) => daily.date >= weeklySharePreview.from && daily.date <= weeklySharePreview.to)
          .map((daily) => ({ date: daily.date, markdown: daily.markdown, version: daily.version, status: daily.status }))
        if (JSON.stringify(current) !== JSON.stringify(weeklySharePreview.sources)) throw new Error('周内日报正文或确认状态已变化，请重新预览')
      }
      await navigator.clipboard.writeText(weeklySharePreview.text)
      setToast({ kind: 'success', text: '已复制周报正文' })
    } catch (error) {
      setWeeklySharePreview(null)
      setActionError(error instanceof Error ? error.message : '复制失败，请重新预览')
      setToast({ kind: 'error', text: error instanceof Error ? error.message : '复制失败，请重新预览' })
    }
  }

  async function loadWeeklyRevision(report: WeeklyReportRecord, session: number) {
    const response = await fetch(`/api/weekly/${report.from}/${report.to}/revisions`)
    if (response.ok) {
      const data = (await response.json()) as { revision: ReportRevisionState | null }
      if (session === weeklyEditorSession.current) setWeeklyRevision(data.revision)
    }
  }

  async function regenerateWeekly(report: WeeklyReportRecord) {
    if (weeklyEditing && weeklyBase && weeklyEditing.markdown !== weeklyBase.markdown) {
      setActionError('请先保存周报编辑内容，再重新生成。')
      return
    }
    const session = weeklyEditorSession.current
    const draftChangeSeq = weeklyDraftChangeSeq.current
    try {
      setBusy('weekly-generate')
      setActionError(null)
      const response = await fetch('/api/weekly/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: report.from, confirmedOnly: weeklyConfirmedOnly }),
      })
      const data = (await response.json()) as { protected?: boolean; message?: string }
      if (!response.ok) throw new Error(data.message ?? `周报生成失败：${response.status}`)
      const reports = await loadWeeklyReports()
      if (session !== weeklyEditorSession.current || draftChangeSeq !== weeklyDraftChangeSeq.current) return
      setWeeklySharePreview(null)
      const refreshed = reports.find((item) => item.from === report.from)
      if (refreshed && weeklyEditing?.from === report.from) {
        setWeeklyEditing(refreshed)
        setWeeklyBase({ markdown: refreshed.markdown, version: refreshed.version ?? 0 })
        await loadWeeklyRevision(refreshed, session)
      }
      setMessage(data.protected ? '新周报已生成待审，原文保留' : '周报已更新')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '周报生成失败')
    } finally {
      setBusy(null)
    }
  }

  async function openWeeklyEditor(report: WeeklyReportRecord) {
    const session = ++weeklyEditorSession.current
    setWeeklyEditing(report)
    setWeeklyBase({ markdown: report.markdown, version: report.version ?? 0 })
    setWeeklyRevision(null)
    setActionError(null)
    await loadWeeklyRevision(report, session)
  }

  async function saveWeeklyEditor() {
    if (!weeklyEditing || !weeklyBase) return
    const session = weeklyEditorSession.current
    try {
      setBusy('weekly-save')
      setActionError(null)
      const response = await fetch(`/api/weekly/${weeklyEditing.from}/${weeklyEditing.to}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: weeklyEditing.markdown, expectedMarkdown: weeklyBase.markdown, expectedVersion: weeklyBase.version }),
      })
      const data = (await response.json()) as { revision?: ReportRevisionState; message?: string }
      if (!response.ok || !data.revision) throw new Error(data.message ?? `周报保存失败：${response.status}`)
      const reports = await loadWeeklyReports()
      if (session !== weeklyEditorSession.current) return
      setWeeklySharePreview(null)
      const refreshed = reports.find((item) => item.from === weeklyEditing.from)
      if (refreshed) {
        setWeeklyEditing(refreshed)
        setWeeklyBase({ markdown: refreshed.markdown, version: refreshed.version ?? 0 })
      }
      setWeeklyRevision(data.revision)
      setMessage('周报已保存')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '周报保存失败，输入已保留')
    } finally {
      setBusy(null)
    }
  }

  async function mutateWeeklyRevision(report: WeeklyReportRecord, action: 'status' | 'apply-candidate' | 'restore', body: Record<string, unknown>) {
    if (weeklyEditing && weeklyBase && weeklyEditing.markdown !== weeklyBase.markdown) {
      setActionError('请先保存周报编辑内容。')
      return
    }
    const session = weeklyEditorSession.current
    try {
      setBusy(`weekly-${action}`)
      setActionError(null)
      const response = await fetch(`/api/weekly/${report.from}/${report.to}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, expectedVersion: report.version ?? 0 }),
      })
      const data = (await response.json()) as { revision?: ReportRevisionState; message?: string }
      if (!response.ok || !data.revision) throw new Error(data.message ?? `周报操作失败：${response.status}`)
      const reports = await loadWeeklyReports()
      if (session !== weeklyEditorSession.current) return
      setWeeklySharePreview(null)
      const refreshed = reports.find((item) => item.from === report.from)
      if (refreshed) {
        setWeeklyEditing(refreshed)
        setWeeklyBase({ markdown: refreshed.markdown, version: refreshed.version ?? 0 })
      }
      setWeeklyRevision(data.revision)
      setMessage('周报版本已更新')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '周报操作失败')
    } finally {
      setBusy(null)
    }
  }

  function shiftCalendar(delta: number): void {
    setCalendarMonth((prev) => {
      let month = prev + delta
      let year = calendarYear
      if (month < 1) {
        month = 12
        year -= 1
      }
      if (month > 12) {
        month = 1
        year += 1
      }
      setCalendarYear(year)
      return month
    })
  }

  function resetCalendar(): void {
    const now = new Date()
    setCalendarYear(now.getFullYear())
    setCalendarMonth(now.getMonth() + 1)
    setSelectedCalendarDate(null)
  }

  async function copyProjectPath(project: ProjectInfo) {
    await navigator.clipboard.writeText(project.path)
    setMessage(`已复制 ${project.name} 路径`)
  }

  async function copyActionResult() {
    if (!actionResult?.copyText) {
      return
    }
    await navigator.clipboard.writeText(actionResult.copyText)
    setMessage('结果已复制')
  }

  async function runAction(action: ActionKey, url: string, body?: Record<string, unknown>) {
    const startedAt = actionClock()
    try {
      setBusy(action)
      setBusyStartedAt(startedAt)
      setBusyElapsed(0)
      setActionError(null)
      setActionResult(null)
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
      const data = await response.json()
      if (!response.ok) {
        throw new Error(data?.message ?? `请求失败：${response.status}`)
      }
      if (data.markdown) {
        setStatus((current) =>
          current ? { ...current, latestReport: data.markdown, reportTags: data.reportTags ?? [] } : current,
        )
      }
      const resultView = describeActionResult(action, data)
      setActionResult(resultView)
      setMessage(resultView.title)
      setToast({ kind: 'success', text: `${resultView.title} · 耗时 ${formatElapsed(actionClock() - startedAt)}` })
      await loadStatus()
      return true
    } catch (error) {
      const detail = error instanceof Error ? error.message : '操作失败'
      setActionError(detail)
      setMessage('操作失败')
      setToast({ kind: 'error', text: `操作失败：${detail}` })
      return false
    } finally {
      setBusy(null)
      setBusyStartedAt(null)
    }
  }

  const isWeeklyTab = activeTab === 'weekly'
  useEffect(() => {
    if (activeTab !== 'settings') return
    fetch('/api/run-health')
      .then((response) => response.ok ? response.json() : null)
      .then((data: { runs: DailyRunHealth[] } | null) => setRunHealth(data?.runs ?? []))
      .catch(() => setRunHealth([]))
  }, [activeTab])
  useEffect(() => {
    if (activeTab !== 'settings') return
    void Promise.resolve().then(() => loadDailyBackups(backupDate)).catch(() => setDailyBackups([]))
    void Promise.resolve().then(() => loadProjectAttribution(backupDate)).catch(() => undefined)
  }, [activeTab, backupDate])
  useEffect(() => {
    if (activeTab !== 'reports') return
    void loadManualEntries(manualDraft.date).catch(() => setManualEntries([]))
  }, [activeTab, manualDraft.date])
  useEffect(() => {
    if (!isWeeklyTab) {
      return
    }
    let active = true
    void (async () => {
      try {
        if (active) {
          setWeeklyLoading(true)
        }
        void fetch('/api/okr')
          .then((res) => (res.ok ? res.json() : null))
          .then((data: { okr: OkrData | null } | null) => {
            if (active && data) {
              setOkr(data.okr)
            }
          })
          .catch(() => undefined)
        const response = await fetch('/api/weekly')
        if (!response.ok) {
          return
        }
        const data = (await response.json()) as { reports: WeeklyReportRecord[] }
        if (active) {
          setWeeklyReports(data.reports)
        }
      } catch {
        // 周报列表加载失败不影响其他页面
      } finally {
        if (active) {
          setWeeklyLoading(false)
        }
      }
    })()
    return () => {
      active = false
    }
  }, [isWeeklyTab])

  // busy 期间每秒刷新耗时显示；toast 展示后自动消失（失败多留一会）
  useEffect(() => {
    if (!busyStartedAt) {
      return
    }
    const timer = setInterval(() => {
      setBusyElapsed(Math.floor((performance.now() - busyStartedAt) / 1000))
    }, 1000)
    return () => clearInterval(timer)
  }, [busyStartedAt])

  useEffect(() => {
    if (!toast) {
      return
    }
    const timer = setTimeout(() => setToast(null), toast.kind === 'error' ? 6000 : 4000)
    return () => clearTimeout(timer)
  }, [toast])

  async function refreshOkrBoard() {
    try {
      const res = await fetch('/api/okr')
      if (!res.ok) {
        return
      }
      const data = (await res.json()) as { board: OkrBoard | null }
      setOkrBoard(data.board)
    } catch {
      // OKR 加载失败不影响其他页面
    }
  }

  useEffect(() => {
    if (activeTab !== 'okr') {
      return
    }
    let active = true
    void (async () => {
      try {
        const res = await fetch('/api/okr')
        if (res.ok && active) {
          setOkrBoard(((await res.json()) as { board: OkrBoard | null }).board)
        }
      } catch {
        // OKR 加载失败不影响其他页面
      }
    })()
    return () => {
      active = false
    }
  }, [activeTab])

  async function toggleMilestone(krId: string, milestoneId: string, done: boolean) {
    try {
      const response = await fetch('/api/okr/milestone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ krId, milestoneId, done }),
      })
      if (!response.ok) {
        throw new Error(`status ${response.status}`)
      }
      const data = (await response.json()) as { board: OkrBoard | null }
      setOkrBoard(data.board)
    } catch {
      setToast({ kind: 'error', text: '里程碑保存失败，请重试' })
    }
  }

  useEffect(() => {
    if (!editing) {
      return
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        closeReportEditor()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editing, closeReportEditor])

  useEffect(() => {
    let active = true
    async function loadInitial(attempt = 1): Promise<void> {
      try {
        const statusResponse = await fetch('/api/status')
        if (!statusResponse.ok) {
          throw new Error(`Status request failed: ${statusResponse.status}`)
        }
        const data = (await statusResponse.json()) as StatusResponse
        if (active) {
          setStatus(data)
          setMessage('状态已加载')
        }
        await loadDiscoveryDashboard()
      } catch {
        if (active && attempt < 5) {
          window.setTimeout(() => void loadInitial(attempt + 1), 500)
        } else if (active) {
          setMessage('等待 API 服务')
        }
      }
    }
    void loadInitial()
    return () => {
      active = false
    }
  }, [])

  return (
    <main className={activeTab === 'learning' ? 'shell learningShell' : 'shell'}>
      <section className="topbar">
        <div>
          <p className="eyebrow">研发工作台</p>
          <h1>研发日报工作台</h1>
        </div>
        <nav className="viewTabs" aria-label="页面分区">
          <button
            className={activeTab === 'reports' ? 'active' : ''}
            type="button"
            onClick={() => setActiveTab('reports')}
          >
            日报
          </button>
          <button
            className={activeTab === 'weekly' ? 'active' : ''}
            type="button"
            onClick={() => setActiveTab('weekly')}
          >
            周报
          </button>
          <button
            className={activeTab === 'okr' ? 'active' : ''}
            type="button"
            onClick={() => setActiveTab('okr')}
          >
            OKR
          </button>
          <button
            className={`secondaryTab ${activeTab === 'discoveries' ? 'active' : ''}`}
            type="button"
            onClick={() => setActiveTab('discoveries')}
          >
            发现
            <Network size={13} />
          </button>
          <button
            className={activeTab === 'knowledge' ? 'active' : ''}
            type="button"
            onClick={() => setActiveTab('knowledge')}
          >
            知识库
          </button>
          <button
            className={activeTab === 'settings' ? 'active' : ''}
            type="button"
            onClick={() => setActiveTab('settings')}
          >
            设置
          </button>
          <button
            className={`secondaryTab ${activeTab === 'learning' ? 'active' : ''}`}
            type="button"
            onClick={() => setActiveTab('learning')}
          >
            Agent 学习
            <BookOpen size={13} />
          </button>
        </nav>
        <button className="iconButton" type="button" onClick={refresh} aria-label="刷新状态" title="刷新状态">
          <RefreshCw size={18} />
        </button>
      </section>

      {activeTab === 'learning' ? <AgentLearning onPromoteOutcome={promoteLearningOutcome} /> : null}

      {activeTab === 'reports' ? (
      <section className={`workspace${sidebarCollapsed ? ' sidebarCollapsed' : ''}`}>
        <aside className="panel controls">
          <div className="panelHeader sidebarHeader">
            {!sidebarCollapsed ? <h2>操作</h2> : null}
            {!sidebarCollapsed ? <span>{message}</span> : null}
            <button type="button" className="sidebarToggle" aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'} aria-expanded={!sidebarCollapsed} aria-controls="report-sidebar-body" onClick={() => setSidebarCollapsed((value) => !value)} title={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}>
              {sidebarCollapsed ? <ChevronRight size={18} /> : <ChevronLeft size={18} />}
            </button>
          </div>

          <div id="report-sidebar-body" hidden={sidebarCollapsed}>

          <section className="sideBlock monthBlock" aria-label="时间导航">
            <div className="sideTitle">
              <h2>{monthSummary.label}</h2>
              <span>{monthSummary.reportCount} 天</span>
            </div>
            <div className="calendarNav">
              <button type="button" onClick={() => shiftCalendar(-1)} aria-label="上一月">
                <ChevronLeft size={14} />
              </button>
              <button type="button" onClick={resetCalendar}>
                本月
              </button>
              <button type="button" onClick={() => shiftCalendar(1)} aria-label="下一月">
                <ChevronRight size={14} />
              </button>
            </div>
            <div className="monthStats">
              <div>
                <strong>{allReportRecords.length}</strong>
                <span>全部日报</span>
              </div>
              <div>
                <strong>{reportCardViews.length}</strong>
                <span>当前命中</span>
              </div>
              <div>
                <strong>{status?.config.reportTime ?? '21:00'}</strong>
                <span>定时</span>
              </div>
            </div>
            <section className="projectTokenSummary" aria-label="本月项目 token">
              <div className="projectTokenSummaryHeader">
                <strong>项目归属 token {formatTokenCompact(monthSummary.projectTokenTotal)}</strong>
                <span>本月</span>
              </div>
              <p className="projectTokenScope">来自已采集的会话记录，含未归类；与日卡片“工具总用量”来源不同，不能直接相减或计算覆盖率。</p>
              {monthSummary.projectTokens.length ? (
                <>
                  <div className="projectTokenList">
                    {(showAllProjectTokens ? monthSummary.projectTokens : monthSummary.projectTokens.slice(0, 6)).map((item) => (
                      <div className="projectTokenRow" key={item.project}>
                        <span title={item.project}>{item.project}</span>
                        <div className="projectTokenTrack">
                          <i style={{ width: `${Math.max(4, Math.round((item.tokens / monthSummary.projectTokenMax) * 100))}%` }} />
                        </div>
                        <b>{formatTokenCompact(item.tokens)}</b>
                      </div>
                    ))}
                  </div>
                  {monthSummary.projectTokens.length > 6 ? (
                    <button
                      type="button"
                      className="projectTokenToggle"
                      aria-expanded={showAllProjectTokens}
                      onClick={() => setShowAllProjectTokens((current) => !current)}
                    >
                      {showAllProjectTokens ? '收起项目' : `展开全部 ${monthSummary.projectTokens.length} 个项目`}
                    </button>
                  ) : null}
                </>
              ) : (
                <p className="projectTokenEmpty">本月暂无可归属的 token 记录</p>
              )}
            </section>
            <div className="calendarWeekdays" aria-hidden="true">
              <span>一</span>
              <span>二</span>
              <span>三</span>
              <span>四</span>
              <span>五</span>
              <span className="weekendLabel">周末</span>
            </div>
            <div className="dateDots" aria-label="日报日期">
              {calendarWeeks.map((week, weekIndex) => (
                <div className="calendarWeek" key={`calendar-week-${weekIndex}`}>
                  {week.map((cell) => {
                    if (cell.isWeekend) {
                      const weekendHasReport = cell.days.some((day) => day.hasReport)
                      return (
                        <div className={`weekendCell ${weekendHasReport ? 'hasReport' : ''}`} key={cell.key}>
                          <div className="weekendDays">
                            {cell.days.length ? (
                              cell.days.map((day) => (
                                <button
                                  className={`weekendDateButton ${day.hasReport ? 'hasReport' : ''} ${day.date === selectedCalendarDate ? 'selected' : ''}`}
                                  type="button"
                                  key={day.date}
                                  onClick={() => day.hasReport && setSelectedCalendarDate(day.date === selectedCalendarDate ? null : day.date)}
                                  title={day.hasReport ? `${day.date}：${day.itemCount} 项 / ${day.tokenLabel}` : day.date}
                                  aria-label={`查看 ${day.date} 日报`}
                                >
                                  <strong>{Number(day.date.slice(-2))}</strong>
                                  {day.hasReport ? <i className="calendarActivity" aria-hidden="true" /> : null}
                                </button>
                              ))
                            ) : (
                              <span className="weekendEmpty">—</span>
                            )}
                          </div>
                        </div>
                      )
                    }

                    const day = cell.days[0]
                    if (!day) {
                      return <span className="calendarSpacer" key={cell.key} aria-hidden="true" />
                    }
                    return (
                      <button
                        className={`dateDot ${day.hasReport ? 'hasReport' : ''} ${day.date === selectedCalendarDate ? 'selected' : ''}`}
                        type="button"
                        key={cell.key}
                        onClick={() => day.hasReport && setSelectedCalendarDate(day.date === selectedCalendarDate ? null : day.date)}
                        title={day.hasReport ? `${day.date}：${day.itemCount} 项 / ${day.tokenLabel}` : day.date}
                        aria-label={`查看 ${day.date} 日报`}
                      >
                        <span className="dateDotDay">{Number(day.date.slice(-2))}</span>
                        {day.hasReport ? <i className="calendarActivity" aria-hidden="true" /> : null}
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>
            {selectedCalendarDate ? (
              <button className="plainSideButton" type="button" onClick={() => setSelectedCalendarDate(null)}>
                显示全部日报
              </button>
            ) : null}
          </section>

          <div className="sideBlock projectBlock">
            <div className="sideTitle">
              <h2>{showAllProjects ? '全部项目' : '活跃项目'}</h2>
              <span>{gitCount} git / {folderCount} folder</span>
            </div>
            <div className="compactProjectList">
              {visibleProjects.map((project) => (
                <article className="projectRow" key={project.path}>
                  <button
                    className="projectLink"
                    type="button"
                    onClick={() => { setSelectedProject(project.name); setProjectScope('all') }}
                    aria-label={`筛选 ${project.name} 日报`}
                    title="筛选项目日报"
                  >
                    <span>{project.name}</span>
                    {project.category === 'personal' ? <i className="projectCategoryTag">个人</i> : null}
                  </button>
                  <button className="projectCopyButton" type="button" onClick={() => copyProjectPath(project)} title="复制路径">
                    <Link2 size={13} />
                  </button>
                </article>
              ))}
            </div>
            {scopedProjects.length > activeProjects.slice(0, 7).length ? (
              <button className="plainSideButton" type="button" onClick={() => setShowAllProjects((value) => !value)}>
                {showAllProjects ? '收起项目' : `展开全部 ${scopedProjects.length} 个`}
              </button>
            ) : null}
          </div>

          <button type="button" onClick={() => runAction('report', '/api/report/generate')} disabled={Boolean(busy)}>
            <Play size={17} className={busy === 'report' ? 'spinIcon' : ''} />
            {busy === 'report' ? `正在生成日报 · ${formatElapsed(busyElapsed * 1000)}` : '生成今日日报'}
          </button>
          <button type="button" onClick={() => runAction('tokens', '/api/tokens/update')} disabled={Boolean(busy)}>
            <RefreshCw size={17} className={busy === 'tokens' ? 'spinIcon' : ''} />
            {busy === 'tokens' ? `正在更新 token · ${formatElapsed(busyElapsed * 1000)}` : '更新 token'}
          </button>
          <details className="manualWorkPanel" open={manualPanelOpen} onToggle={(event) => setManualPanelOpen(event.currentTarget.open)}>
            <summary><ChevronRight size={17} />补记非代码工作</summary>
            <div className="manualWorkFields">
            <p>会议、方案、沟通和验收可人工补记；保存后会纳入日报，周末也可记录。</p>
            <label>日期<input type="date" value={manualDraft.date} onChange={(event) => setManualDraft({ ...manualDraft, date: event.target.value })} disabled={Boolean(manualEditingId)} /></label>
            <label>项目<input list="manual-projects" value={manualDraft.project} onChange={(event) => {
              const project = status?.projects.find((item) => item.name === event.target.value)
              setManualDraft({ ...manualDraft, project: event.target.value, category: project?.category ?? manualDraft.category })
            }} placeholder="项目名" /></label>
            <datalist id="manual-projects">{status?.projects.map((project) => <option value={project.name} key={project.path} />)}</datalist>
            <label>归属<select value={manualDraft.category} onChange={(event) => setManualDraft({ ...manualDraft, category: event.target.value as ProjectCategory })}><option value="work">公司</option><option value="personal">个人</option></select></label>
            <label>事项标题<input value={manualDraft.requirement} onChange={(event) => setManualDraft({ ...manualDraft, requirement: event.target.value })} placeholder="例如：完成方案评审" /></label>
            <label>实际进展<textarea value={manualDraft.progress} onChange={(event) => setManualDraft({ ...manualDraft, progress: event.target.value })} placeholder="写已发生的工作和结果" /></label>
            <label>产出（可选）<input value={manualDraft.produced} onChange={(event) => setManualDraft({ ...manualDraft, produced: event.target.value })} /></label>
            <label>参考链接（可选）<input value={manualDraft.referenceUrl} onChange={(event) => setManualDraft({ ...manualDraft, referenceUrl: event.target.value })} placeholder="https://…" /></label>
            <label><input type="checkbox" checked={manualDraft.importance === 'high'} onChange={(event) => setManualDraft({ ...manualDraft, importance: event.target.checked ? 'high' : 'normal' })} /> 今日重点</label>
            <button type="button" onClick={() => void submitManualWork()} disabled={Boolean(busy) || !manualDraft.project.trim() || !manualDraft.requirement.trim() || !manualDraft.progress.trim()}>
              {busy === 'manual-work' ? '正在保存并生成…' : manualEditingId ? '保存修改并更新日报' : '保存并加入日报'}
            </button>
            {manualEditingId ? <button type="button" onClick={() => { setManualEditingId(null); setManualDraft((current) => ({ ...current, requirement: '', progress: '', produced: '', referenceUrl: '' })) }}>取消修改</button> : null}
            {manualEntries.length ? <div className="manualEntries"><strong>本日已补记 {manualEntries.length} 项</strong>{manualEntries.map((entry) => <div key={entry.id}><span>{entry.requirement}</span><button type="button" onClick={() => { setManualEditingId(entry.id); setManualDraft({ date: entry.date, project: entry.project, category: entry.category, requirement: entry.requirement, progress: entry.progress, produced: entry.produced ?? '', referenceUrl: entry.referenceUrl ?? '', importance: entry.importance }) }}>修改</button><button type="button" onClick={() => void removeManualEntry(entry)} disabled={Boolean(busy)}>删除</button></div>)}</div> : null}
            </div>
          </details>
          {busy && ACTION_RUNNING_HINTS[busy] ? (
            <p className="runningHint" aria-live="polite">
              <RefreshCw size={13} className="spinIcon" />
              {ACTION_RUNNING_HINTS[busy]}
            </p>
          ) : null}

          {actionResult ? (
            <section className="actionResult" aria-live="polite">
              <div className="actionResultTitle">
                <CheckCircle2 size={15} />
                <strong>{actionResult.title}</strong>
              </div>
              <p>{actionResult.detail}</p>
              {actionResult.copyText ? (
                <button className="copyResultButton" type="button" onClick={copyActionResult}>
                  <Clipboard size={14} />
                  {actionResult.copyLabel ?? '复制结果'}
                </button>
              ) : null}
            </section>
          ) : null}

          {actionError ? (
            <section className="actionResult error" aria-live="polite">
              <div className="actionResultTitle">
                <AlertCircle size={15} />
                <strong>操作失败</strong>
              </div>
              <p>{actionError}</p>
            </section>
          ) : null}

          </div>

        </aside>

        <section className="reportBoard">
          <section className="todayOverview panel" aria-label="今日状态">
            <div><strong>今天 · {todayKey}</strong><span>{todayReport ? `日报${formatReportStatus(todayReport.status ?? 'pending')}${todayReport.candidateMarkdown ? ' · 有待审生成版本' : ''}` : '尚无日报'}</span></div>
            <button type="button" onClick={() => todayReport ? void openReportDetail(todayReport) : void runAction('report', '/api/report/generate')} disabled={Boolean(busy)}>{todayReport ? '查看今日' : '生成今日'}</button>
          </section>
          <section className="reportToolbar" aria-label="日报筛选">
            <div className="reportToolbarMain">
              <label className="reportHistorySearch"><Search size={16} /><input value={reportQuery} onChange={(event) => { setReportQuery(event.target.value); setSelectedCalendarDate(null) }} placeholder="搜索全部历史日报" aria-label="搜索全部历史日报" /></label>
              <div className="scopeSwitch" role="group" aria-label="日报展示范围">
                {(['all', 'work', 'personal'] as const).map((scope) => (
                  <button
                    key={scope}
                    type="button"
                    className={projectScope === scope ? 'active' : ''}
                    aria-pressed={projectScope === scope}
                    onClick={() => { setProjectScope(scope); setSelectedProject(null) }}
                  >
                    {PROJECT_SCOPE_LABELS[scope]}
                  </button>
                ))}
              </div>
              <button type="button" className="reportFilterToggle" aria-expanded={showReportFilters} aria-controls="report-history-filters" onClick={() => setShowReportFilters((value) => !value)}>
                筛选{reportDateFrom || reportDateTo || reportStatusFilter !== 'all' ? ' · 已启用' : ''}
              </button>
            </div>
            {showReportFilters ? <div className="reportHistoryFilters" id="report-history-filters" role="group" aria-label="历史日报筛选">
              <label>开始日期 <input type="date" value={reportDateFrom} max={reportDateTo || undefined} onChange={(event) => { setReportDateFrom(event.target.value); setSelectedCalendarDate(null) }} /></label>
              <label>结束日期 <input type="date" value={reportDateTo} min={reportDateFrom || undefined} onChange={(event) => { setReportDateTo(event.target.value); setSelectedCalendarDate(null) }} /></label>
              <label>确认状态 <select value={reportStatusFilter} onChange={(event) => setReportStatusFilter(event.target.value as ReportStatus | 'all')}><option value="all">全部状态</option><option value="pending">待确认</option><option value="confirmed">已确认</option><option value="rewrite">需重写</option></select></label>
              {(reportDateFrom || reportDateTo || reportStatusFilter !== 'all') ? <button type="button" onClick={() => { setReportDateFrom(''); setReportDateTo(''); setReportStatusFilter('all') }}>清除筛选</button> : null}
            </div> : null}
            {selectedProject ? <button type="button" className="selectedProjectFilter" onClick={() => setSelectedProject(null)}>项目：{selectedProject} × 清除</button> : null}
          </section>
          <Masonry
            breakpointCols={{ default: 4, 820: 2, 560: 1 }}
            className="masonry"
            columnClassName="masonryColumn"
          >
            {reportCardViews.map(({ dailyReport, groups, totalItems }) => {
              return (
                <article
                  className="dayCard panel"
                  data-report-date={dailyReport.date}
                  key={dailyReport.date}
                  role="button"
                  tabIndex={0}
                  onClick={() => void openReportDetail(dailyReport)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      void openReportDetail(dailyReport)
                    }
                  }}
                  aria-label={`查看 ${dailyReport.date} 日报详情`}
                >
                  <header className="dayCardHeader">
                    <time>{dailyReport.date}</time>
                    {hasDegradedBanner(dailyReport.markdown) ? (
                      <i className="degradedTag" title="本次为规则兜底（LLM 汇总未生效），标题为占位文案，建议重新生成日报">
                        兜底
                      </i>
                    ) : null}
                    <span
                      className="dayCardMeta"
                      title={dailyReport.tokenUsage ? formatTokenUsageTitle(dailyReport.tokenUsage) : undefined}
                      translate="no"
                    >
                      {totalItems} 项
                      {dailyReport.tokenUsage ? ` · ${formatDailyTokenCount(dailyReport.tokenUsage)}` : ''}
                    </span>
                  </header>
                  <div className="dayTags">
                    {dailyReport.reportTags.length ? (
                      dailyReport.reportTags.map((tag) => (
                        <span className={`tag daily ${tag.confidence}`} key={tag.id} title={tag.reason}>
                          {displayTagLabel(tag.label)}
                        </span>
                      ))
                    ) : (
                      <span className="emptyTags">暂无标签</span>
                    )}
                  </div>
                  <div className="reportItems">
                    {groups.map((group) => (
                      <section className="reportProjectGroup" key={`${dailyReport.date}-${group.project}`}>
                        <h3 className="reportProjectTitle">
                          <span className="reportProjectIdentity">
                            <span className="reportProjectName" title={group.project}>{group.project}</span>
                            {status?.projectSystems?.[group.project] ? (
                              <i className="projectSystemTag">{status.projectSystems[group.project]}</i>
                            ) : null}
                            {group.category === 'personal' ? <i className="projectCategoryTag">个人</i> : group.category === 'unknown' ? <i className="projectCategoryTag">待归类</i> : null}
                          </span>
                          <span className="reportProjectCount">{group.items.length} 项{group.tokenCount ? ` · ${formatTokenCompact(group.tokenCount)} token` : ''}</span>
                        </h3>
                        <ul className="reportRequirementList">
                          {group.items.map((item, index) => {
                            const requirement = stripImportanceMark(item.requirement)
                            return (
                              <li key={`${dailyReport.date}-${group.project}-${item.requirement}-${index}`} title={requirement}>
                                {requirement}
                              </li>
                            )
                          })}
                        </ul>
                      </section>
                    ))}
                  </div>
                  {totalItems ? null : (
                    <div className="emptyReportCard">
                      <MessageSquareText size={14} />
                      <span>暂无匹配条目</span>
                    </div>
                  )}
                </article>
              )
            })}
          </Masonry>
        </section>
      </section>
      ) : null}

      {activeTab === 'weekly' ? (
        <section className="weeklyPage">
          <aside className="panel weeklyList" aria-label="周报列表">
            <div className="panelHeader">
              <h2>周报</h2>
              <span>{weeklyLoading && !weeklyReports.length ? '加载中' : `${weeklyReports.length} 份`}</span>
            </div>
            {!weeklyReports.length && weeklyLoading ? (
              <p className="weeklyEmpty" role="status">正在加载周报列表…</p>
            ) : weeklyReports.length ? (
              <ul>
                {weeklyReports.map((report) => {
                  const activeFrom = selectedWeeklyFrom ?? weeklyReports[0].from
                  return (
                    <li key={report.from}>
                      <button
                        type="button"
                        className={activeFrom === report.from ? 'active' : ''}
                        onClick={() => { if (closeWeeklyEditor()) { setSelectedWeeklyFrom(report.from); setWeeklySharePreview(null) } }}
                      >
                        <strong>
                          {report.from.slice(5).replace('-', '/')} ~ {report.to.slice(5).replace('-', '/')}
                        </strong>
                        <span>
                          {report.from.slice(0, 4)} 年{report.degraded ? ' · 规则兜底' : ''}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p className="weeklyEmpty">暂无周报。每周一早上自动生成，也可手动运行 npm run agent -- weekly。</p>
            )}
          </aside>
          {(() => {
            const current = weeklyReports.find((report) => report.from === (selectedWeeklyFrom ?? weeklyReports[0]?.from))
            const maxDays = Math.max(1, ...(current?.systemStats.map((stat) => stat.days) ?? []))
            const chartGroup = (category: StatsCategory) => {
              const rows = (current?.systemStats ?? []).filter((stat) => stat.category === category)
              if (!rows.length) {
                return null
              }
              return (
                <div className="chartGroup" key={category}>
                  <h3>
                    {category === 'work' ? '公司' : category === 'personal' ? '个人' : '未归类'}
                    <span>{current?.categoryDays[category]} 天</span>
                  </h3>
                  {rows.map((stat) => (
                    <div className="chartRow" key={`${category}-${stat.system}`}>
                      <span className="chartLabel">{stat.system}</span>
                      <div className="chartTrack">
                        <div
                          className={`chartBar ${category}`}
                          style={{ width: `${Math.round((stat.days / maxDays) * 100)}%` }}
                        />
                      </div>
                      <span className="chartValue">{stat.days} 天</span>
                    </div>
                  ))}
                </div>
              )
            }
            return (
              <>
                <article className="panel weeklyArticle">
                  {current ? (
                    <>
                      <div className="weeklyActions">
                        <span>{formatReportStatus(current.status ?? 'pending')}</span>
                        <button type="button" onClick={() => void openWeeklyEditor(current)}>编辑/版本</button>
                        <label><input type="checkbox" checked={weeklyConfirmedOnly} onChange={(event) => setWeeklyConfirmedOnly(event.target.checked)} /> 仅用已确认日报</label>
                        <button type="button" onClick={() => void regenerateWeekly(current)} disabled={Boolean(busy)}>重生成周报</button>
                        <button type="button" onClick={() => void previewWeeklyShare(current, 'work')} disabled={Boolean(busy)}>公司汇报预览</button>
                        <button type="button" onClick={() => void previewWeeklyShare(current, 'personal')} disabled={Boolean(busy)}>个人复盘预览</button>
                        <button type="button" onClick={() => setWeeklySharePreview({ from: current.from, to: current.to, scope: 'raw', text: current.markdown, markdown: current.markdown, sources: [], omitted: [] })}>周报原文预览</button>
                      </div>
                      {weeklySharePreview?.from === current.from ? (
                        <section className="weeklySharePreview" aria-label="周报复制预览">
                          <p>{weeklySharePreview.scope === 'work' ? '公司稿以已确认日报正文为内容依据，并按来源校验项目边界；请核对事实与措辞。' : weeklySharePreview.scope === 'personal' ? '个人稿以本周日报正文为内容依据，并按来源校验项目边界；未确认日报请自行复核。' : '原文可能混有公司、个人与未确认内容，复制前请逐条核对。'}</p>
                          {weeklySharePreview.omitted.length ? <p>有 {weeklySharePreview.omitted.length} 条正文事项因来源无法核验而未自动纳入：{weeklySharePreview.omitted.join('；')}</p> : null}
                          <textarea value={weeklySharePreview.text} onChange={(event) => setWeeklySharePreview({ ...weeklySharePreview, text: event.target.value })} aria-label="可编辑的周报正文" />
                          <button type="button" onClick={() => void copyWeeklyShare()}>复制预览正文</button>
                        </section>
                      ) : null}
                      {weeklyEditing?.from === current.from ? (
                        <section className="weeklyEditor">
                          <div className="weeklyActions">
                            {(['pending', 'confirmed', 'rewrite'] as const).map((reportStatus) => (
                              <button type="button" key={reportStatus} className={(current.status ?? 'pending') === reportStatus ? 'active' : ''} disabled={Boolean(busy)} onClick={() => void mutateWeeklyRevision(current, 'status', { status: reportStatus })}>{formatReportStatus(reportStatus)}</button>
                            ))}
                          </div>
                          {current.candidateMarkdown ? (
                            <div className="weeklyCandidate">
                              <strong>新生成周报待审，当前正文已保留</strong>
                              <div className="candidateComparison"><div><strong>当前版本</strong><pre>{current.markdown}</pre></div><div><strong>候选版本</strong><pre>{current.candidateMarkdown}</pre></div></div>
                              <button type="button" disabled={Boolean(busy)} onClick={() => void mutateWeeklyRevision(current, 'apply-candidate', {})}>采用候选版本</button>
                            </div>
                          ) : null}
                          <textarea value={weeklyEditing.markdown} onChange={(event) => { weeklyDraftChangeSeq.current += 1; setWeeklySharePreview(null); setWeeklyEditing({ ...weeklyEditing, markdown: event.target.value }) }} disabled={Boolean(busy)} aria-label="编辑周报 Markdown" />
                          <div className="weeklyActions"><button type="button" onClick={() => void saveWeeklyEditor()} disabled={Boolean(busy)}>保存周报</button><button type="button" onClick={closeWeeklyEditor}>取消编辑</button></div>
                          {weeklyRevision?.history.length ? <details><summary>版本记录（{weeklyRevision.history.length}）</summary><div className="revisionList">{[...weeklyRevision.history].reverse().map((revision) => <div key={revision.version}><span>版本 {revision.version} · {formatReportRevisionSource(revision.source)}</span><button type="button" disabled={Boolean(busy) || revision.markdown === current.markdown} onClick={() => void mutateWeeklyRevision(current, 'restore', { restoreVersion: revision.version })}>恢复</button></div>)}</div></details> : null}
                          {actionError ? <p className="editorError" role="alert">{actionError}</p> : null}
                        </section>
                      ) : null}
                      <ReactMarkdown>{stripDistributionSection(current.markdown)}</ReactMarkdown>
                    </>
                  ) : (
                    <p className="weeklyEmpty">选择左侧一份周报查看。</p>
                  )}
                </article>
                <div className="weeklySide">
                  {current ? (
                    <aside className="panel weeklyChart" aria-label="周报日报覆盖情况">
                      <div className="panelHeader"><h2>日报覆盖情况</h2></div>
                      <div className="runHealthList">{buildWeeklyCoverage(current, status?.reports ?? [], todayKey).map((day) => <div key={day.date}><strong>{day.date.slice(5)}</strong><span>{day.status}</span></div>)}</div>
                    </aside>
                  ) : null}
                  {okr ? (
                    <aside className="panel okrPanel" aria-label="季度 OKR">
                      <div className="panelHeader">
                        <h2>{okr.quarter} OKR</h2>
                      </div>
                      {okr.objectives.map((objective) => (
                        <div className="okrObjective" key={objective.id}>
                          <p className="okrTitle">
                            <strong>{objective.id}</strong>
                            {objective.type ? <i className="okrTypeTag">{objective.type}</i> : null}
                            {objective.title}
                          </p>
                          <ul className="okrKrList">
                            {objective.keyResults.map((kr) => (
                              <li key={kr.id}>
                                <strong>{kr.id}</strong>
                                {kr.isNew ? <i className="okrNewTag">新</i> : null}
                                {kr.title}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </aside>
                  ) : null}
                  <aside className="panel weeklyChart" aria-label="项目活跃天数图">
                    <div className="panelHeader">
                      <h2>项目活跃天数</h2>
                      {current ? (
                        <span>
                          公司 {current.categoryDays.work} 天 · 个人 {current.categoryDays.personal} 天 · 未归类 {current.categoryDays.unknown} 天
                        </span>
                      ) : null}
                    </div>
                    {current?.systemStats.length ? (
                      <>
                        {chartGroup('work')}
                        {chartGroup('personal')}
                        {chartGroup('unknown')}
                        <p>按有日报事项或 coding 工具记录的日期计数；同一天可计入多个项目或分类，不能相加当作工时。</p>
                      </>
                    ) : (
                      <p className="weeklyEmpty">该周暂无统计数据。</p>
                    )}
                  </aside>
                </div>
              </>
            )
          })()}
        </section>
      ) : null}

      {activeTab === 'okr' ? (
        <section className="okrPage">
          {okrBoard ? (
            <>
              <header className="okrHero panel">
                <div className="okrHeroLeft">
                  <span className="okrQuarter">{okrBoard.quarter} 季度</span>
                  <p className="okrHeroSub">
                    {okrBoard.doneMilestones}/{okrBoard.totalMilestones} 里程碑完成 · 更新于 {okrBoard.generatedAt}
                  </p>
                </div>
                <div className="okrHeroRight">
                  <OkrRing progress={okrBoard.overallProgress} size={92} />
                  <button className="okrRefreshBtn" type="button" onClick={() => void refreshOkrBoard()}>
                    <RefreshCw size={13} />
                    刷新
                  </button>
                </div>
              </header>
              {okrBoard.objectives.map((objective) => (
                <div className="okrObjectiveBlock" key={objective.id}>
                  <p className="okrObjectiveTitle">
                    <strong>{objective.id}</strong>
                    {objective.type ? <i className="okrTypeTag">{objective.type}</i> : null}
                    {objective.title}
                  </p>
                  <div className="okrKrGrid">
                    {objective.keyResults.map((kr) => (
                      <article className="panel okrKrCard" key={kr.id}>
                        <div className="okrKrHead">
                          <div className="okrKrTitle">
                            <div className="okrKrId">
                              <strong>{kr.id}</strong>
                              {kr.isNew ? <i className="okrNewTag">新</i> : null}
                            </div>
                            <span>{kr.title}</span>
                          </div>
                          {kr.progress !== null ? <OkrRing progress={kr.progress} size={62} /> : null}
                        </div>
                        {kr.milestones.length ? (
                          <ul className="okrMilestones">
                            {kr.milestones.map((milestone) => (
                              <li key={milestone.id} className={milestone.done ? 'done' : ''}>
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={milestone.done}
                                    onChange={(event) => void toggleMilestone(kr.id, milestone.id, event.target.checked)}
                                  />
                                  <span className="okrCheckbox" aria-hidden="true">
                                    {milestone.done ? <Check size={11} /> : null}
                                  </span>
                                  <span className="okrMilestoneText">{milestone.title}</span>
                                </label>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        <div className="okrNotes">
                          <p className="okrNotesLabel">近期推进 · 来自周报</p>
                          {kr.notes.length ? (
                            <ol className="okrTimeline">
                              {kr.notes.map((note, index) => (
                                <li key={`${note.week}-${index}`}>
                                  <span className="okrNoteWeek">{note.week}</span>
                                  <span className="okrNoteText">{note.note}</span>
                                </li>
                              ))}
                            </ol>
                          ) : (
                            <p className="okrNotesEmpty">周报里还没有对齐到该 KR 的进展。</p>
                          )}
                        </div>
                      </article>
                    ))}
                  </div>
                </div>
              ))}
            </>
          ) : (
            <div className="panel okrEmpty">
              <p>未配置季度 OKR。在 <code>.data/okr.json</code> 填入 objectives 即可显示；里程碑用于计算进度，周报的「OKR 进展」小节会自动作为佐证挂到对应 KR 下。</p>
            </div>
          )}
        </section>
      ) : null}

      {activeTab === 'discoveries' ? (
        <section className="discoveryPage">
          <section className="discoveryHero panel">
            <div>
              <p className="eyebrow">开源雷达</p>
              <h2>Agent 发现</h2>
            </div>
            <p>每天挖掘 GitHub 上值得长期跟进的 agent、skill、workflow 和 tool-use 项目，优先保留能迁移到本地研发工作流的内容。</p>
            <div className="discoveryHeroSide">
              <button type="button" onClick={refreshDiscoveries} disabled={busy === 'discoveries'}>
                <RefreshCw size={15} />
                {busy === 'discoveries' ? '正在发现' : '发现今日项目'}
              </button>
              <span className="discoveryRefreshInfo">
                {lastDiscoveryRefresh
                  ? `上次刷新 ${formatDateTime(lastDiscoveryRefresh.at)} · 今日新增 ${newTodayCount} 个`
                  : '尚未记录自动刷新'}
              </span>
            </div>
          </section>

          <section className="discoveryToolbar panel">
            <div className="discoveryStats">
              <div>
                <strong>{discoveryDashboard?.stats.candidate ?? 0}</strong>
                <span>候选</span>
              </div>
              <div>
                <strong>{activeCandidates.filter((item) => item.validity === 'high').length}</strong>
                <span>高有效</span>
              </div>
              <div>
                <strong>{discoveryDashboard?.stats.portable ?? 0}</strong>
                <span>可迁移</span>
              </div>
              <div>
                <strong>{activeCandidates.filter((item) => item.readmeSignals?.includes('README 不可用')).length}</strong>
                <span>README 受限</span>
              </div>
            </div>
            <div className="discoveryManual">
              <input
                value={discoveryUrl}
                onChange={(event) => setDiscoveryUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && busy !== 'discovery-manual') {
                    void addDiscoveryUrl()
                  }
                }}
                placeholder="手动添加 GitHub URL"
                aria-label="手动添加 GitHub URL"
              />
              <button type="button" onClick={addDiscoveryUrl} disabled={busy === 'discovery-manual'}>
                <Link2 size={14} />
                添加
              </button>
            </div>
          </section>

          {discoveryItems.some((item) => item.readmeSignals?.includes('README 不可用')) ? (
            <section className="discoveryNotice panel">
              <AlertCircle size={15} />
              <p>部分仓库 README 暂时不可读，发现判断会偏保守。配置 <code>GITHUB_TOKEN</code> 后可提升 GitHub API 限额和证据质量。</p>
            </section>
          ) : null}

          <section className="discoveryQueue panel" aria-label="今日机选推荐">
            <div className="discoveryQueueTitle">
              <div>
                <p className="eyebrow">今日机选</p>
                <h2>今日机选推荐</h2>
              </div>
              <span>{priorityDiscoveries.length || 0} 个高有效机选候选</span>
            </div>
            <div className="discoveryQueueList">
              {priorityDiscoveries.length ? (
                priorityDiscoveries.map((item) => (
                  <article key={item.id}>
                    <div>
                      <strong>
                        {item.fullName}
                        {isDiscoveredToday(item) ? <em className="newBadge">NEW</em> : null}
                      </strong>
                      <span>{formatDiscoveryAction(item.action)} / {formatDiscoveryCapability(inferDiscoveryCapability(item))}</span>
                    </div>
                    <p>{item.summary}</p>
                    <button type="button" onClick={() => openDiscoveryDetail(item)}>
                      详情
                    </button>
                  </article>
                ))
              ) : (
                <div className="discoveryQueueEmpty">暂无高有效机选候选，先刷新或手动添加 GitHub URL。</div>
              )}
            </div>
          </section>

          <section className="discoveryFilters" aria-label="发现筛选">
            <div className="discoveryFilterGroup">
              <span>视图</span>
              {(['auto', 'curated', 'all'] as DiscoveryPool[]).map((pool) => (
                <button
                  className={discoveryPool === pool ? 'active' : ''}
                  type="button"
                  key={pool}
                  onClick={() => setDiscoveryPool(pool)}
                >
                  {formatDiscoveryPool(pool)}
                </button>
              ))}
            </div>
            <div className="discoveryFilterGroup">
              <span>能力方向</span>
              {(['all', 'tools', 'workflow', 'memory', 'evals', 'guardrails', 'coding', 'product'] as DiscoveryCapability[]).map((capability) => (
                <button
                  className={discoveryCapabilityFilter === capability ? 'active' : ''}
                  type="button"
                  key={capability}
                  onClick={() => setDiscoveryCapabilityFilter(capability)}
                >
                  {formatDiscoveryCapability(capability)}
                </button>
              ))}
            </div>
            {discoveryPool === 'all' ? (
              <div className="discoveryFilterGroup">
                <span>状态</span>
                {(['all', 'candidate', 'saved', 'researching', 'portable', 'absorbed', 'ignored'] as Array<DiscoveryStatus | 'all'>).map((statusValue) => (
                  <button
                    className={discoveryStatusFilter === statusValue ? 'active' : ''}
                    type="button"
                    key={statusValue}
                    onClick={() => setDiscoveryStatusFilter(statusValue)}
                  >
                    {formatDiscoveryStatus(statusValue)}
                  </button>
                ))}
              </div>
            ) : null}
          </section>

          <section className="discoveryGrid">
            {filteredDiscoveries.map((item) => (
                <article className="discoveryCard panel" key={item.id}>
                  <header>
                    <div>
                      <span>
                        {formatDiscoveryKind(item.kind)}
                        {isDiscoveredToday(item) ? <em className="newBadge">NEW</em> : null}
                        {item.stale ? <em className="staleBadge">沉底</em> : null}
                      </span>
                      <h3>{item.fullName}</h3>
                    </div>
                    <strong className={`validityBadge ${item.validity ?? 'medium'}`}>{formatDiscoveryValidity(item.validity ?? 'medium')}</strong>
                  </header>
                  <p className="discoverySummary">{item.summary}</p>
                  <div className="discoveryMeta">
                    <span>{item.stars.toLocaleString()} stars</span>
                    {item.language ? <span>{item.language}</span> : null}
                    {item.license ? <span>{item.license}</span> : null}
                    {item.pushedAt ? <span>{item.pushedAt.slice(0, 10)}</span> : null}
                  </div>
                  <div className="discoveryUsefulness">
                    <span>实际用处</span>
                    <p>{item.usefulness}</p>
                  </div>
                  <div className="discoverySignalGrid">
                    <div>
                      <strong>建议动作</strong>
                      <span>{formatDiscoveryAction(item.action ?? 'research')}</span>
                    </div>
                    <div>
                      <strong>能力方向</strong>
                      <span>{formatDiscoveryCapability(inferDiscoveryCapability(item))}</span>
                    </div>
                  </div>
                  <div className="discoveryEvidence">
                    <strong>判断依据</strong>
                    {(item.evidence?.length ? item.evidence : item.scoreReasons ?? []).slice(0, 3).map((reason) => (
                      <span key={reason}>{reason}</span>
                    ))}
                  </div>
                  <div className="discoverySignals">
                    {(item.readmeSignals?.length ? item.readmeSignals : item.reusableIdeas ?? []).slice(0, 3).map((signal) => (
                      <span key={signal}>{signal}</span>
                    ))}
                  </div>
                  <footer>
                    <a href={item.url} target="_blank" rel="noreferrer">
                      GitHub
                    </a>
                    <div className="discoveryActions" aria-label={`更新 ${item.fullName} 状态`}>
                      <button type="button" onClick={() => openDiscoveryDetail(item)}>
                        详情
                      </button>
                      <button type="button" onClick={() => void updateDiscoveryItemStatus(item.id, 'saved')}>
                        收藏
                      </button>
                      <button type="button" onClick={() => void updateDiscoveryItemStatus(item.id, 'portable')}>
                        可迁移
                      </button>
                      <button type="button" onClick={() => void updateDiscoveryItemStatus(item.id, 'ignored')}>
                        忽略
                      </button>
                    </div>
                  </footer>
                </article>
              ))}
          </section>
        </section>
      ) : null}

      {selectedDiscoveryView ? (
        <div className="discoveryDetailBackdrop" role="presentation">
          <section className="discoveryDetail panel" role="dialog" aria-modal="true" aria-label={`${selectedDiscoveryView.fullName} 发现详情`}>
            <header className="discoveryDetailHeader">
              <div>
                <p>{formatDiscoveryCapability(inferDiscoveryCapability(selectedDiscoveryView))}</p>
                <h2>{selectedDiscoveryView.fullName}</h2>
                <span>
                  {formatDiscoveryKind(selectedDiscoveryView.kind)} / {formatDiscoveryValidity(selectedDiscoveryView.validity)} / {formatDiscoveryStatus(selectedDiscoveryView.status)}
                </span>
              </div>
              <button type="button" onClick={() => setSelectedDiscovery(null)} aria-label="关闭发现详情">
                <X size={18} />
              </button>
            </header>

            <div className="discoveryDetailBody">
              <section className="discoveryDetailLead">
                <h3>真实用处</h3>
                <p>{selectedDiscoveryView.usefulness}</p>
              </section>

              <div className="discoveryDetailGrid">
                <section>
                  <h3>可迁移点</h3>
                  {(selectedDiscoveryView.reusableIdeas?.length ? selectedDiscoveryView.reusableIdeas : ['暂无可迁移点，建议先阅读 README。']).map((idea) => (
                    <p key={idea}>{idea}</p>
                  ))}
                </section>
                <section>
                  <h3>判断证据</h3>
                  {(selectedDiscoveryView.evidence?.length ? selectedDiscoveryView.evidence : selectedDiscoveryView.scoreReasons ?? []).map((reason) => (
                    <p key={reason}>{reason}</p>
                  ))}
                </section>
                <section>
                  <h3>README 信号</h3>
                  {(selectedDiscoveryView.readmeSignals?.length ? selectedDiscoveryView.readmeSignals : ['暂无 README 信号。']).map((signal) => (
                    <p key={signal}>{signal}</p>
                  ))}
                </section>
                <section>
                  <h3>风险限制</h3>
                  {(selectedDiscoveryView.risks?.length ? selectedDiscoveryView.risks : ['需要进一步验证真实工程价值。']).map((risk) => (
                    <p key={risk}>{risk}</p>
                  ))}
                </section>
              </div>

              <div className="discoveryDetailMeta">
                <span>{selectedDiscoveryView.stars.toLocaleString()} stars</span>
                <span>{selectedDiscoveryView.forks.toLocaleString()} forks</span>
                {selectedDiscoveryView.language ? <span>{selectedDiscoveryView.language}</span> : null}
                {selectedDiscoveryView.license ? <span>{selectedDiscoveryView.license}</span> : null}
                {selectedDiscoveryView.pushedAt ? <span>更新 {selectedDiscoveryView.pushedAt.slice(0, 10)}</span> : null}
              </div>

              {discoveryDraft ? (
                <section className="discoveryDraftResult">
                  <div>
                    <strong>Skill 草案已生成</strong>
                    <span>{discoveryDraft.path}</span>
                  </div>
                  <button type="button" onClick={copyDiscoveryDraftPath}>
                    <Clipboard size={14} />
                    复制路径
                  </button>
                </section>
              ) : null}
            </div>

            <footer className="discoveryDetailActions">
              <a href={selectedDiscoveryView.url} target="_blank" rel="noreferrer">
                打开 GitHub
              </a>
              <button type="button" onClick={() => void updateDiscoveryItemStatus(selectedDiscoveryView.id, 'saved')}>
                收藏
              </button>
              <button type="button" onClick={() => void updateDiscoveryItemStatus(selectedDiscoveryView.id, 'portable')}>
                可迁移
              </button>
              <button type="button" onClick={() => void generateDiscoveryDraft(selectedDiscoveryView)} disabled={busy === `discovery-draft-${selectedDiscoveryView.id}`}>
                {busy === `discovery-draft-${selectedDiscoveryView.id}` ? '生成中' : '生成 Skill 草案'}
              </button>
              <button type="button" onClick={() => void updateDiscoveryItemStatus(selectedDiscoveryView.id, 'ignored')}>
                忽略
              </button>
              <button type="button" onClick={() => promoteDiscoveryOutcome(selectedDiscoveryView)}>整理为日报事项</button>
            </footer>
          </section>
        </div>
      ) : null}

      {activeTab === 'knowledge' ? (
        <section className="knowledgePage">
          <nav className="knowledgeTabs" aria-label="知识库二级导航">
            {([
              ['files', '文件与知识总览'],
              ['current', '当前知识（试点）'],
              ['overview', '原始资料总览'],
              ['browse', '原始资料浏览'],
              ['governance', '原始资料治理'],
            ] as Array<[KnowledgeTab, string]>).map(([tab, label]) => (
              <button key={tab} type="button" className={knowledgeTab === tab ? 'active' : ''} onClick={() => {
                setKnowledgeTab(tab)
                if (tab === 'files') setFileRoute('')
                if (tab !== 'current' && tab !== 'files') void loadKbDashboard()
              }}>
                {label}
              </button>
            ))}
          </nav>
          {knowledgeTab === 'files' ? <FileGovernanceView key={fileRoute} route={fileRoute} onKnowledge={scope => { setInitialKnowledgeScope(scope); setKnowledgeTab('current') }} /> :
            knowledgeTab === 'current' ? <KnowledgeCurrentView initialScope={initialKnowledgeScope} /> :
            <p role="note">原始资料用于查证历史；日常使用请查看“当前知识（试点）”，其中已应用更正和停止使用的要求。</p>}
          {knowledgeTab === 'overview' ? <KbDashboardPanel dashboard={kbDashboard} error={kbDashboardError} /> : null}
          {knowledgeTab === 'browse' ? <><KbGlobalSearch dashboard={kbDashboard} /><KbHierarchyBrowser dashboard={kbDashboard} /></> : null}
          {knowledgeTab === 'governance' ? (
            <>
              <KbGovernanceQueue dashboard={kbDashboard} />
              <KbPipelineRuns dashboard={kbDashboard} />
              <KbApplyGuardPanel dashboard={kbDashboard} />
            </>
          ) : null}
        </section>
      ) : null}

      {activeTab === 'settings' ? (
        <section className="settingsPage">
          <section className="settingsHero panel">
            <div>
              <p className="eyebrow">自动化</p>
              <h2>设置 / 自动化</h2>
            </div>
            <p>低频配置和后台维护动作集中在这里，日报页只服务每天的阅读、追问和编辑。</p>
          </section>

          <div className="settingsGrid">
            <section className="settingsPanel panel">
              <div className="settingsPanelHeader">
                <div>
                  <h2>运行配置</h2>
                  <span>基础路径与模型状态</span>
                </div>
                <Database size={16} />
              </div>
              <div className="settingsList">
                <div>
                  <span>扫描目录</span>
                  <code>{status?.config.scanRoot ?? '/Users/litianyu/code,/Users/litianyu/personal'}</code>
                </div>
                <div>
                  <span>排除采集</span>
                  <strong>{status?.config.excludedProjects?.length ? status.config.excludedProjects.join('、') : '无'}</strong>
                </div>
                <details className="scanPreview">
                  <summary>预览当前扫描项目（{status?.projects.length ?? 0} 个）</summary>
                  <p>只扫描上述根目录的直接子目录。排除项目不采集代码改动，但仍可用于归属识别；根目录以外的项目不会自动纳入。</p>
                  <ul>{(status?.projects ?? []).map((project) => <li key={project.path}><span>{project.name} · {project.category === 'personal' ? '个人' : '公司'}{status?.config.excludedProjects?.includes(project.name) ? ' · 已排除采集' : ''}</span><code>{project.path}</code></li>)}</ul>
                </details>
                <div>
                  <span>日报目录</span>
                  <code>{status?.config.reportDir ?? 'reports'}</code>
                </div>
                <div>
                  <span>外部汇总模型</span>
                  <strong>{status?.config.llmEnabled ? `已配置 · ${status.config.llmModel ?? ''}` : '未配置，使用规则总结'}</strong>
                </div>
                <details className="scanPreview">
                  <summary>{status?.config.llmEnabled ? '修改模型配置' : '填写模型配置（可选，让日报更像人话）'}</summary>
                  <div className="settingsActions recoveryActions llmConfigForm">
                    <label>API Key<input type="password" autoComplete="off" value={llmForm.apiKey ?? ''} placeholder={status?.config.llmEnabled ? '已配置，留空保持不变' : 'sk-...'} onChange={(event) => setLlmForm((current) => ({ ...current, apiKey: event.target.value }))} /></label>
                    <label>Base URL<input value={llmForm.baseUrl ?? status?.config.llmBaseUrl ?? 'https://api.openai.com/v1'} onChange={(event) => setLlmForm((current) => ({ ...current, baseUrl: event.target.value }))} /></label>
                    <label>Model<input value={llmForm.model ?? status?.config.llmModel ?? 'gpt-4.1-mini'} onChange={(event) => setLlmForm((current) => ({ ...current, model: event.target.value }))} /></label>
                    <button type="button" onClick={() => void saveLlmConfig()} disabled={Boolean(busy)}>
                      <Save size={16} />
                      {busy === 'llm' ? '正在保存' : '保存模型配置'}
                    </button>
                  </div>
                  <p>留空 API Key 也能用规则摘要；填写后立即生效并写入本机 .env（不会上传到其他地方）。</p>
                </details>
                <p>配置模型后，日报会发送项目名称/描述/标签、工作事项、代码或会话证据（可能含本地路径）；周报会发送本周日报正文、活跃统计和已配置的 OKR。请求发往所配置的模型服务，发送前不逐条审核敏感内容；日报文件和会话缓存保存在本机。</p>
                <div>
                  <span>自动生成</span>
                  <strong>{status?.config.reportTime ?? '21:00'}</strong>
                </div>
              </div>
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader"><div><h2>运行健康</h2><span>最近 30 次日报执行</span></div><ListChecks size={16} /></div>
              {runHealth.length ? <div className="runHealthList">{runHealth.slice(0, 10).map((run) => <div key={run.date}><strong>{run.date}</strong><span>{run.status === 'completed' ? '完成' : run.status === 'partial' ? '部分完成' : run.status === 'skipped' ? '跳过' : '失败'} · {run.itemCount} 项{run.protected ? ' · 新版本待审' : ''}</span>{run.reason ? <small className={run.status === 'skipped' ? 'runReasonMuted' : undefined} title={run.reason}>{run.reason}</small> : null}</div>)}</div> : <p>暂无执行记录。下一次生成日报后会显示结果。</p>}
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader"><div><h2>兜底日报恢复</h2><span>按时间段重试模型汇总，最长 31 天</span></div><RefreshCw size={16} /></div>
              <p>只处理带“规则兜底”标记、且保留原始采集记录的日报。已编辑、已确认或缺少版本记录的日报会生成待审版本，原文不会被覆盖。</p>
              <div className="settingsActions recoveryActions">
                <label>开始日期<input type="date" value={recoveryFrom} max={recoveryTo} onChange={(event) => { setRecoveryFrom(event.target.value); setRecoveryPreview(null); setRecoveryResults(null) }} /></label>
                <label>结束日期<input type="date" value={recoveryTo} min={recoveryFrom} onChange={(event) => { setRecoveryTo(event.target.value); setRecoveryPreview(null); setRecoveryResults(null) }} /></label>
                <button type="button" onClick={() => void previewRecovery()} disabled={Boolean(busy) || recoveryJob?.status === 'running'}>查看可恢复日期</button>
              </div>
              {recoveryPreview ? <div className="recoveryPreview" aria-live="polite">
                <strong>可恢复 {recoveryPreview.recoverable.length} 天{recoveryPreview.recoverable.length ? `：${recoveryPreview.recoverable.join('、')}` : ''}</strong>
                {recoveryPreview.unavailable.length ? <span>缺少原始记录 {recoveryPreview.unavailable.length} 天：{recoveryPreview.unavailable.join('、')}</span> : null}
                {!recoveryPreview.modelEnabled ? <span>尚未配置汇总模型，暂不能执行恢复。</span> : null}
                <button type="button" onClick={() => void runRecovery()} disabled={Boolean(busy) || recoveryJob?.status === 'running' || !recoveryPreview.modelEnabled || !recoveryPreview.recoverable.length}>恢复这 {recoveryPreview.recoverable.length} 天</button>
              </div> : null}
              {recoveryJob?.status === 'running' ? <p aria-live="polite">正在逐日恢复：{recoveryJob.results.length}/{recoveryJob.preview.recoverable.length} 天完成。可以离开此页，稍后返回查看结果。</p> : null}
              {recoveryResults ? <div className="recoveryPreview" aria-live="polite">
                <strong>恢复完成：{recoveryResults.filter((item) => item.status === 'recovered').length} 天已更新，{recoveryResults.filter((item) => item.status === 'candidate').length} 天待审，{recoveryResults.filter((item) => item.status === 'failed').length} 天失败。</strong>
                {recoveryResults.map((item) => <span key={item.date}>{item.date} · {item.status === 'recovered' ? '已更新' : item.status === 'candidate' ? '待审版本' : item.status === 'skipped' ? '已跳过' : '失败'}{item.reason ? `：${item.reason}` : ''}</span>)}
              </div> : null}
              {recoveryError ? <p className="recoveryError" role="alert">{recoveryError}</p> : null}
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader"><div><h2>日报备份</h2><span>覆盖前自动快照，可按日期恢复</span></div><Save size={16} /></div>
              <div className="settingsActions"><input type="date" value={backupDate} onChange={(event) => { currentAttributionDate.current = event.target.value; setBackupDate(event.target.value) }} disabled={Boolean(busy)} aria-label="备份日期" /><button type="button" onClick={() => void createDailyBackup()} disabled={Boolean(busy)}>立即备份</button></div>
              <div className="runHealthList">{dailyBackups.slice(0, 8).map((backup) => <div key={backup.id}><strong>{new Date(backup.createdAt).toLocaleString('zh-CN')}</strong><span>{backup.fileCount} 个文件</span><button type="button" onClick={() => void restoreDailyBackup(backup.id)} disabled={Boolean(busy)}>恢复此备份</button></div>)}</div>
              {!dailyBackups.length ? <p>该日期暂无备份。</p> : null}
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader"><div><h2>整库备份与恢复</h2><span>报告、版本、运行证据、人工事项、发现、归属规则及 OKR</span></div><Database size={16} /></div>
              <p>导出文件包含工作正文和项目记录；环境变量与常见密钥文件不自动打包，但正文中写入的秘密仍会被导出。浏览器学习进度需单独导出。恢复只覆盖备份内文件，不删除其他文件。</p>
              <div className="settingsActions"><button type="button" onClick={() => void exportSystemBackup()} disabled={Boolean(busy)}>导出整库备份</button><input type="file" accept=".json,application/json" aria-label="选择整库备份文件" disabled={Boolean(busy)} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; void previewSystemBackupFile(file) }} /></div>
              {systemBackupInput ? <div className="runHealthList"><div><strong>{systemBackupInput.name}</strong><span>{systemBackupInput.preview.fileCount} 个文件 · {systemBackupInput.preview.changed} 个覆盖 · {systemBackupInput.preview.newFiles} 个新增</span><button type="button" onClick={() => void restoreSystemBackupFile()} disabled={Boolean(busy) || systemBackupInput.preview.changed + systemBackupInput.preview.newFiles === 0}>恢复此备份</button></div>{systemBackupInput.preview.consistency === 'unverified-safety-snapshot' ? <p>这是恢复前保存的故障态快照，报告与版本证据可能不一致；仅在需要撤销恢复时使用。</p> : null}<small title={systemBackupInput.preview.paths.join('\n')}>范围：{systemBackupInput.preview.paths.slice(0, 5).join('、')}{systemBackupInput.preview.paths.length > 5 ? ` 等 ${systemBackupInput.preview.paths.length} 个文件` : ''}</small></div> : null}
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader"><div><h2>会话项目归属</h2><span>按上方日期更正 token 统计</span></div><FolderGit2 size={16} /></div>
              <button type="button" onClick={() => setShowAllAttribution((value) => !value)}>{showAllAttribution ? '只看待归类/已更正' : '查看全部会话'}</button>
              <label><input type="checkbox" checked={rememberAttributionCwd} onChange={(event) => setRememberAttributionCwd(event.target.checked)} /> 下次更正时同时记住此工作目录；仅作用于规则保存后结束、无文件改动证据且目录完全相同的会话。撤销时勾选可删除规则。</label>
              <div className="attributionList">{(attributionView?.date === backupDate ? attributionView.records : []).filter((record) => showAllAttribution || record.project === '未归类' || record.overridden || record.ruleApplied).map((record) => <div key={record.id}><div><strong>{record.tool}</strong><small>{record.id.slice(0, 12)} · {formatTokenCompact(record.tokens)} token{record.ruleApplied ? ' · 目录规则' : ''}</small></div><span title={record.cwd}>{record.cwd ?? '无工作目录'}</span><select value={record.overridden || record.ruleApplied ? record.project : ''} onChange={(event) => void correctProjectAttribution(record.id, event.target.value || null)} disabled={Boolean(busy)} aria-label={`${record.id} 的项目归属`}><option value="">{record.overridden || record.ruleApplied ? '撤销更正' : `自动：${record.inferredProject}`}</option>{attributionView?.projects.map((project) => <option key={project.name} value={project.name}>{project.name}（{project.category === 'work' ? '公司' : '个人'}）</option>)}</select></div>)}</div>
              {attributionView?.date !== backupDate || !attributionView.records.length ? <p>该日期暂无可更正的会话记录，可能已过缓存保留期。</p> : null}
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader">
                <div>
                  <h2>日报维护</h2>
                  <span>高频生成与数据刷新</span>
                </div>
                <Play size={16} />
              </div>
              <div className="settingsActions">
                <button type="button" onClick={() => runAction('report', '/api/report/generate')} disabled={Boolean(busy)}>
                  <Play size={16} />
                  {busy === 'report' ? '正在生成日报' : '生成今日日报'}
                </button>
                <button type="button" onClick={() => runAction('tokens', '/api/tokens/update')} disabled={Boolean(busy)}>
                  <RefreshCw size={16} />
                  {busy === 'tokens' ? '正在更新 token' : '更新 token'}
                </button>
              </div>
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader">
                <div>
                  <h2>自动化与画像</h2>
                  <span>低频维护入口</span>
                </div>
                <CalendarClock size={16} />
              </div>
              <div className="settingsActions">
                <button type="button" onClick={() => runAction('schedule', '/api/schedule/write')} disabled={Boolean(busy)}>
                  <CalendarClock size={16} />
                  {busy === 'schedule' ? '正在生成定时任务' : '生成定时任务'}
                </button>
                <button type="button" onClick={() => runAction('profiles', '/api/profiles/init')} disabled={Boolean(busy)}>
                  <FolderGit2 size={16} />
                  {busy === 'profiles' ? '正在初始化画像' : '初始化项目画像'}
                </button>
                <button type="button" onClick={() => runAction('tags', '/api/tags/extract')} disabled={Boolean(busy)}>
                  <Tags size={16} />
                  {busy === 'tags' ? '正在提取标签' : '提取 XLSX 标签'}
                </button>
              </div>
            </section>

            <section className="settingsPanel panel">
              <div className="settingsPanelHeader">
                <div>
                  <h2>最近操作</h2>
                  <span>{message}</span>
                </div>
                <ListChecks size={16} />
              </div>
              {actionResult ? (
                <section className="actionResult settingsResult" aria-live="polite">
                  <div className="actionResultTitle">
                    <CheckCircle2 size={15} />
                    <strong>{actionResult.title}</strong>
                  </div>
                  <p>{actionResult.detail}</p>
                  {actionResult.copyText ? (
                    <button className="copyResultButton" type="button" onClick={copyActionResult}>
                      <Clipboard size={14} />
                      {actionResult.copyLabel ?? '复制结果'}
                    </button>
                  ) : null}
                </section>
              ) : (
                <div className="settingsEmpty">暂无新的操作结果。</div>
              )}
              {actionError ? (
                <section className="actionResult error settingsResult" aria-live="polite">
                  <div className="actionResultTitle">
                    <AlertCircle size={15} />
                    <strong>操作失败</strong>
                  </div>
                  <p>{actionError}</p>
                </section>
              ) : null}
            </section>
          </div>
        </section>
      ) : null}

      {toast ? (
        <div className={`actionToast ${toast.kind}`} role="status" aria-live="polite">
          {toast.kind === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span>{toast.text}</span>
        </div>
      ) : null}

      {editing ? (
        <div className="modalBackdrop" role="presentation">
          <section className="editorModal panel" role="dialog" aria-modal="true" aria-label="日报详情">
            <header className="editorHeader">
              <div>
                <p>日报详情</p>
                <strong>{editing.date}</strong>
              </div>
              <div className="detailHeaderActions">
                {(['pending', 'confirmed', 'rewrite'] as ReportStatus[]).map((statusValue) => (
                  <button
                    className={(editing.status ?? 'pending') === statusValue ? 'active' : ''}
                    type="button"
                    key={statusValue}
                    onClick={() => void updateReportStatus(editing.date, statusValue)}
                    disabled={Boolean(busy)}
                  >
                    {formatReportStatus(statusValue)}
                  </button>
                ))}
                <button type="button" onClick={() => void regenerateReport(editing.date)} disabled={Boolean(busy)}>
                  <RefreshCw size={14} />
                  重生成
                </button>
              </div>
              <button className="iconButton" type="button" onClick={closeReportEditor} aria-label="关闭编辑框">
                <X size={18} />
              </button>
            </header>
            {editing.candidateMarkdown ? (
              <section className="reportCandidate">
                <div className="detailPaneTitle"><RefreshCw size={14} /> 新生成版本待审 · 原日报已保留</div>
                <p>请比较当前正文和新版本。采用后状态会回到“待确认”；此前版本可从版本记录找回。</p>
                <div className="candidateComparison">
                  <div><strong>当前正文</strong><pre>{editing.markdown}</pre></div>
                  <div><strong>新生成版本</strong><pre>{editing.candidateMarkdown}</pre></div>
                </div>
                <button type="button" onClick={() => void applyReportCandidate()} disabled={Boolean(busy)}>采用新生成版本</button>
              </section>
            ) : null}
            {editingRevision?.history.length ? (
              <details className="reportRevisionHistory">
                <summary>版本记录（{editingRevision.history.length}）</summary>
                <div className="revisionList">
                  {[...editingRevision.history].reverse().map((revision) => (
                    <div key={revision.version}>
                      <span>版本 {revision.version} · {formatReportRevisionSource(revision.source)} · {new Date(revision.updatedAt).toLocaleString('zh-CN')}</span>
                      <button type="button" onClick={() => void restoreReportVersion(revision.version)} disabled={Boolean(busy) || revision.markdown === editing.markdown}>恢复此版本</button>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
            {sharePreview ? (
              <section className="reportSharePreview">
                <div className="detailPaneTitle"><Clipboard size={14} /> {sharePreview.scope === 'work' ? '公司汇报' : '个人复盘'}正文预览</div>
                <p>以当前日报正文为内容依据，并用来源校验项目归属；无法可靠核验的条目不会自动纳入。</p>
                {sharePreview.omitted.length ? <p>有 {sharePreview.omitted.length} 条正文事项因来源无法核验而未自动纳入：{sharePreview.omitted.join('；')}</p> : null}
                <textarea value={sharePreview.text} onChange={(event) => setSharePreview({ ...sharePreview, text: event.target.value })} aria-label="可编辑的汇报正文" />
                <button type="button" onClick={() => void copyReportShare()}>复制预览正文</button>
              </section>
            ) : null}
            {actionError ? <p className="editorError" role="alert">{actionError}</p> : null}
            <div className="detailGrid">
              <section className="detailPane renderedMarkdown" aria-label="转化后的日报">
                <div className="detailPaneTitle">
                  <Eye size={14} />
                  转化展示
                </div>
                <div className="markdownPreview">
                  <ReactMarkdown>{editing.markdown}</ReactMarkdown>
                </div>
              </section>
              <section className="detailPane markdownSource" aria-label="原始 Markdown">
                <div className="detailPaneTitle">
                  <Pencil size={14} />
                  Markdown 原文
                </div>
                <textarea
                  value={editing.markdown}
                  onChange={(event) => { reportDraftChangeSeq.current += 1; setSharePreview(null); setEditing({ ...editing, markdown: event.target.value }) }}
                  disabled={Boolean(busy)}
                  spellCheck={false}
                />
              </section>
              <section className="detailPane evidencePane" aria-label="来源证据">
                <div className="detailPaneTitle">
                  <Clipboard size={14} />
                  来源证据
                </div>
                <div className="itemEvidenceList">
                  {(editingRun?.items ?? []).map((item, index) => {
                    const sources = (item.sourceIds ?? []).map((id) => editingRun?.rawItems?.find((raw) => raw.sourceId === id)).filter((raw): raw is NonNullable<typeof raw> => Boolean(raw))
                    return <article className="itemEvidence" key={item.id ?? `${item.requirement}-${index}`}>
                      <strong>{item.requirement ?? item.text}</strong>
                      <small>{item.sourceLinkMethod === 'model' ? '模型关联的来源，需人工核对' : item.sourceLinkMethod === 'direct' ? '直接来源' : '尚无可验证的条目级来源'}</small>
                      {item.id ? <select value={item.deliveryStage ?? ''} onChange={(event) => void updateItemStage(editing.date, item.id!, event.target.value as NonNullable<typeof item.deliveryStage>)} disabled={Boolean(busy)} aria-label={`${item.requirement ?? item.text} 的工作阶段`}><option value="">未标记阶段</option><option value="in_progress">进行中</option><option value="implemented">已实现</option><option value="verified">已验证</option><option value="released">已发布</option></select> : null}
                      {sources.length ? <ul>{sources.map((source) => <li key={source.sourceId}>{source.source} · {source.files?.slice(0, 3).join('、') || source.text}</li>)}</ul> : null}
                    </article>
                  })}
                </div>
                <div className="evidenceList">
                  {buildEvidenceItems(editing, editingRun).map((item) => (
                    <article className="evidenceItem" key={`${item.title}-${item.detail}`}>
                      <strong>{item.title}</strong>
                      <p>{item.detail}</p>
                    </article>
                  ))}
                </div>
              </section>
            </div>
            <footer className="editorActions">
              <button type="button" onClick={() => previewReportShare('work')}>公司汇报预览</button>
              <button type="button" onClick={() => previewReportShare('personal')}>个人复盘预览</button>
              <button type="button" onClick={closeReportEditor}>
                取消
              </button>
              <button type="button" onClick={saveEditedReport} disabled={busy === 'save-report'}>
                <Save size={15} />
                保存
              </button>
            </footer>
          </section>
        </div>
      ) : null}
    </main>
  )
}

export default App

type KbHealthKey = keyof KbDashboardData['health']
type KbDirectoryKind = 'overview' | 'project' | 'collection' | 'type' | 'health' | 'memory' | 'operations'
type KbIndexKind = 'record' | 'health' | 'memory' | 'operation'
type KbGovernanceAction = 'merge' | 'repair' | 'refresh' | 'expand' | 'review'
type KbPipelineStatus = 'done' | 'review' | 'blocked' | 'pending'

interface KbDirectoryNode {
  id: string
  kind: KbDirectoryKind
  label: string
  count: number
  status?: 'normal' | 'warn' | 'missing'
}

interface KbIndexItem {
  id: string
  kind: KbIndexKind
  title: string
  subtitle: string
  excerpt: string
  status?: 'normal' | 'warn' | 'missing'
  record?: KbRecordSummary
  health?: {
    severity: string
    detail: string
    recordIds: string[]
  }
  memory?: KbDashboardData['markdownMemories'][number]
  operation?: KbOperationEntry
}

interface KbGovernanceQueueItem {
  id: string
  title: string
  source: string
  severity: string
  action: KbGovernanceAction
  recordIds: string[]
  dryRun: string
  rollback: string
  detail: string
}

interface KbPipelineStep {
  id: string
  label: string
  status: KbPipelineStatus
  count: number
  evidence: string
  next: string
}

interface KbApplyGuardDraft {
  id: string
  action: string
  risk: string
  recordIds: string[]
  snapshot: string
  rollback: string
}

type KbDashboardSelection =
  | { kind: 'overview' }
  | { kind: 'collection'; collection: string }
  | { kind: 'type'; type: string }
  | { kind: 'project'; project: string }
  | { kind: 'health'; key: KbHealthKey; label: string }
  | { kind: 'record'; id: string }
  | { kind: 'operation'; id: string }
  | { kind: 'memory'; path: string }

function KbGlobalSearch({ dashboard }: { dashboard: KbDashboardData | null }) {
  const [query, setQuery] = useState('')
  const [collection, setCollection] = useState('')
  const [result, setResult] = useState<{ total: number; records: KbRecordSummary[] } | null>(null)
  const [offset, setOffset] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function search(nextOffset = 0) {
    try {
      setLoading(true)
      setError(null)
      const params = new URLSearchParams({ q: query, offset: String(nextOffset) })
      if (collection) params.set('collection', collection)
      const response = await fetch(`/api/kb/search?${params}`)
      const data = (await response.json()) as { total?: number; records?: KbRecordSummary[]; message?: string }
      if (!response.ok || !data.records) throw new Error(data.message ?? `搜索失败：${response.status}`)
      setResult({ total: data.total ?? 0, records: data.records })
      setOffset(nextOffset)
      setSelectedId(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '搜索失败')
    } finally {
      setLoading(false)
    }
  }
  const selected = result?.records.find((record) => record.id === selectedId)
  return (
    <section className="kbGlobalSearch panel" aria-label="知识库全量搜索">
      <div className="panelHeader"><h2>全库搜索</h2><span>覆盖全部 {dashboard?.totalRecords ?? '—'} 条记录；下方目录仅展示最近索引</span></div>
      <div className="kbSearchControls">
        <input value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void search(0) }} placeholder="搜记录正文、编号或元数据" aria-label="知识库搜索词" />
        <select value={collection} onChange={(event) => setCollection(event.target.value)} aria-label="知识库集合"><option value="">全部集合</option>{dashboard?.collections.map((item) => <option key={item.collection} value={item.collection}>{item.collection}</option>)}</select>
        <button type="button" onClick={() => void search(0)} disabled={loading}>搜索</button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {result ? <>
        <p>命中 {result.total} 条 · 显示第 {result.total ? offset + 1 : 0}–{Math.min(offset + result.records.length, result.total)} 条</p>
        <div className="kbSearchResults">{result.records.map((record) => <button type="button" key={`${record.collection}-${record.id}`} onClick={() => setSelectedId(record.id)} className={selectedId === record.id ? 'active' : ''}><strong>{record.id}</strong><span>{record.collection} · {String(record.metadata.date ?? '')}</span><small>{knowledgeListExcerpt(record.document).slice(0, 180)}</small></button>)}</div>
        {selected ? <pre className="kbSearchDetail">{selected.document}</pre> : null}
        <div className="kbSearchPager"><button type="button" onClick={() => void search(Math.max(0, offset - 20))} disabled={loading || offset === 0}>上一页</button><button type="button" onClick={() => void search(offset + 20)} disabled={loading || offset + 20 >= result.total}>下一页</button></div>
      </> : null}
    </section>
  )
}

function KbHierarchyBrowser({ dashboard }: { dashboard: KbDashboardData | null }) {
  const nodes = useMemo(() => buildKbDirectoryNodes(dashboard), [dashboard])
  const [directoryQuery, setDirectoryQuery] = useState('')
  const [indexQuery, setIndexQuery] = useState('')
  const [selectedNodeId, setSelectedNodeId] = useState('overview')
  const visibleNodes = useMemo(() => filterKbDirectoryNodes(nodes, directoryQuery), [nodes, directoryQuery])
  const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? visibleNodes[0] ?? nodes[0]
  const allIndexItems = useMemo(() => buildKbIndexItems(dashboard, selectedNode), [dashboard, selectedNode])
  const indexItems = useMemo(() => filterKbIndexItems(allIndexItems, indexQuery), [allIndexItems, indexQuery])
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const selectedItem = allIndexItems.find((item) => item.id === selectedItemId) ?? indexItems[0]

  function selectNode(nodeId: string) {
    setSelectedNodeId(nodeId)
    setSelectedItemId(null)
    setIndexQuery('')
  }

  return (
    <section className="kbHierarchy panel" aria-label="知识库分层浏览">
      <KbDirectoryPane
        nodes={visibleNodes}
        selectedNodeId={selectedNode.id}
        query={directoryQuery}
        onQueryChange={setDirectoryQuery}
        onSelect={selectNode}
      />
      <KbIndexPane
        node={selectedNode}
        items={indexItems}
        selectedItemId={selectedItem?.id ?? ''}
        query={indexQuery}
        totalItems={allIndexItems.length}
        onQueryChange={setIndexQuery}
        onSelect={setSelectedItemId}
      />
      <KbDetailPane item={selectedItem} dashboard={dashboard} />
    </section>
  )
}

function KbDirectoryPane({
  nodes,
  selectedNodeId,
  query,
  onQueryChange,
  onSelect,
}: {
  nodes: KbDirectoryNode[]
  selectedNodeId: string
  query: string
  onQueryChange: (query: string) => void
  onSelect: (nodeId: string) => void
}) {
  const sections = [
    { label: '入口', nodes: nodes.filter((node) => node.kind === 'overview') },
    { label: '项目', nodes: nodes.filter((node) => node.kind === 'project') },
    { label: '集合', nodes: nodes.filter((node) => node.kind === 'collection') },
    { label: '类型', nodes: nodes.filter((node) => node.kind === 'type') },
    { label: '体检', nodes: nodes.filter((node) => node.kind === 'health') },
    { label: '文件与日志', nodes: nodes.filter((node) => node.kind === 'memory' || node.kind === 'operations') },
  ]

  return (
    <aside className="kbDirectoryPane" aria-label="知识库目录">
      <header>
        <p className="eyebrow">目录结构</p>
        <h3>目录</h3>
      </header>
      <label className="kbPaneSearch">
        <Search size={13} />
        <input value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder="搜索目录" />
      </label>
      {sections.map((section) => (
        <section className="kbDirectorySection" key={section.label}>
          <strong>{section.label}</strong>
          <div>
            {section.nodes.map((node) => (
              <button
                className={`kbDirectoryRow ${selectedNodeId === node.id ? 'active' : ''} ${node.status ?? 'normal'}`}
                type="button"
                key={node.id}
                onClick={() => onSelect(node.id)}
              >
                <span>{node.label}</span>
                <b>{node.count}</b>
              </button>
            ))}
          </div>
        </section>
      ))}
    </aside>
  )
}

function KbIndexPane({
  node,
  items,
  selectedItemId,
  query,
  totalItems,
  onQueryChange,
  onSelect,
}: {
  node: KbDirectoryNode
  items: KbIndexItem[]
  selectedItemId: string
  query: string
  totalItems: number
  onQueryChange: (query: string) => void
  onSelect: (itemId: string) => void
}) {
  return (
    <section className="kbIndexPane" aria-label="知识库索引">
      <header>
        <div>
          <p className="eyebrow">索引入口</p>
          <h3>{node.label}</h3>
        </div>
        <span>{query ? `${items.length}/${totalItems} 项` : `${items.length} 项`}</span>
      </header>
      <label className="kbPaneSearch">
        <Search size={13} />
        <input value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder="搜索当前索引" />
      </label>
      <div className="kbIndexChips">
        <span>{formatKbDirectoryKind(node.kind)}</span>
        <span>{node.status === 'missing' ? '缺记忆' : node.status === 'warn' ? '需关注' : '正常'}</span>
      </div>
      <div className="kbIndexList">
        {items.length ? (
          items.map((item) => (
            <button
              className={`kbIndexRow ${selectedItemId === item.id ? 'active' : ''} ${item.status ?? 'normal'}`}
              type="button"
              key={item.id}
              onClick={() => onSelect(item.id)}
            >
              <div>
                <span>{item.subtitle}</span>
                <strong>{item.title}</strong>
              </div>
              <p>{item.excerpt}</p>
            </button>
          ))
        ) : (
          <div className="kbEmptyState">当前目录暂无可展示条目</div>
        )}
      </div>
    </section>
  )
}

function KbDetailPane({ item, dashboard }: { item: KbIndexItem | undefined; dashboard: KbDashboardData | null }) {
  const [fullRecord, setFullRecord] = useState<KbRecordSummary | null>(null)
  const [fullRecordStatus, setFullRecordStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle')

  useEffect(() => {
    if (!item?.record) {
      return
    }
    let active = true
    async function loadRecord(recordId: string) {
      setFullRecordStatus('loading')
      setFullRecord(null)
      try {
        const response = await fetch(`/api/kb/records/${encodeURIComponent(recordId)}`)
        if (!response.ok) {
          throw new Error(`record request failed: ${response.status}`)
        }
        const data = (await response.json()) as { record: KbRecordSummary }
        if (active) {
          setFullRecord(data.record)
          setFullRecordStatus('loaded')
        }
      } catch {
        if (active) {
          setFullRecordStatus('error')
        }
      }
    }

    void loadRecord(item.record.id)

    return () => {
      active = false
    }
  }, [item?.record])

  if (!item) {
    return (
      <section className="kbDetailPane" aria-label="知识库详情">
        <div className="kbEmptyState">选择左侧目录和中间索引后，这里会展示详情。</div>
      </section>
    )
  }

  return (
    <section className="kbDetailPane" aria-label="知识库详情">
      <header>
        <p className="eyebrow">条目详情</p>
        <h3>{item.title}</h3>
        <span>{item.subtitle}</span>
      </header>
      {item.record ? <KbRecordDetail record={fullRecord ?? item.record} dashboard={dashboard} status={fullRecord ? fullRecordStatus : 'idle'} /> : null}
      {item.health ? <KbHealthDetail item={item} /> : null}
      {item.memory ? <KbMemoryFileDetail memory={item.memory} /> : null}
      {item.operation ? <KbOperationEntryDetail operation={item.operation} /> : null}
    </section>
  )
}

function KbRecordDetail({
  record,
  dashboard,
  status,
}: {
  record: KbRecordSummary
  dashboard: KbDashboardData | null
  status: 'idle' | 'loading' | 'loaded' | 'error'
}) {
  const related = (dashboard?.records ?? [])
    .filter(
      (item) =>
        item.id !== record.id &&
        metadataValue(item.metadata, 'project') === metadataValue(record.metadata, 'project') &&
        metadataValue(item.metadata, 'type') === metadataValue(record.metadata, 'type'),
    )
    .slice(0, 5)

  return (
    <>
      <div className="kbDetailMeta">
        <span>{record.collection}</span>
        <span>{metadataValue(record.metadata, 'project')}</span>
        <span>{metadataValue(record.metadata, 'type')}</span>
        <span>{metadataValue(record.metadata, 'date')}</span>
        <span>{status === 'loaded' ? '全量详情' : status === 'loading' ? '读取中' : status === 'error' ? '摘要详情' : '摘要'}</span>
      </div>
      <article className="kbDetailBody">
        <p>{record.document}</p>
      </article>
      <section className="kbRelatedList">
        <strong>相关记录</strong>
        {related.length ? related.map((item) => <p key={item.id}>{item.id}</p>) : <p>当前加载范围内暂无同项目同类型记录</p>}
      </section>
    </>
  )
}

function KbHealthDetail({ item }: { item: KbIndexItem }) {
  return (
    <>
      <div className="kbDetailMeta">
        <span>{item.health?.severity ?? 'unknown'}</span>
        <span>只读候选</span>
      </div>
      <article className="kbDetailBody">
        <p>{item.health?.detail ?? item.excerpt}</p>
      </article>
      <section className="kbRelatedList">
        <strong>涉及记录</strong>
        {(item.health?.recordIds ?? []).map((recordId) => <p key={recordId}>{recordId}</p>)}
      </section>
    </>
  )
}

function KbMemoryFileDetail({ memory }: { memory: KbDashboardData['markdownMemories'][number] }) {
  return (
    <>
      <div className="kbDetailMeta">
        <span>{memory.exists ? '存在' : '缺失'}</span>
        {memory.updatedAt ? <span>{formatDateTime(memory.updatedAt)}</span> : null}
      </div>
      <article className="kbDetailBody">
        <code>{memory.path}</code>
      </article>
    </>
  )
}

function KbOperationEntryDetail({ operation }: { operation: KbOperationEntry }) {
  return (
    <>
      <div className="kbDetailMeta">
        <span>{operation.action}</span>
        <span>{operation.result}</span>
        <span>{operation.risk}</span>
        <span>{formatDateTime(operation.timestamp)}</span>
      </div>
      <article className="kbDetailBody">
        <p>{operation.summary}</p>
      </article>
      <section className="kbRelatedList">
        <strong>记录和文件</strong>
        {operation.recordIds.map((recordId) => <p key={recordId}>{recordId}</p>)}
        {operation.files.map((file) => <p key={file}>{file}</p>)}
      </section>
    </>
  )
}

function KbGovernanceQueue({ dashboard }: { dashboard: KbDashboardData | null }) {
  const queueItems = useMemo(() => buildKbGovernanceQueue(dashboard), [dashboard])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = queueItems.find((item) => item.id === selectedId) ?? queueItems[0]
  const queueSummary = useMemo(() => summarizeKbGovernanceQueue(queueItems), [queueItems])

  return (
    <section className="kbGovernanceQueue panel" aria-label="知识库治理队列">
      <header className="kbGovernanceHeader">
        <div>
          <p className="eyebrow">治理队列</p>
          <h2>治理确认队列</h2>
        </div>
        <div className="kbGovernanceSummary">
          <span>{queueItems.length} 个候选</span>
          <span>{queueSummary.highRisk} 个高优先级</span>
          <span>只读预案</span>
        </div>
      </header>

      <div className="kbGovernanceLayout">
        <div className="kbGovernanceList">
          {queueItems.length ? (
            queueItems.map((item) => (
              <button
                className={`kbGovernanceItem ${selected?.id === item.id ? 'active' : ''}`}
                type="button"
                key={item.id}
                onClick={() => setSelectedId(item.id)}
              >
                <div>
                  <span>{formatKbGovernanceAction(item.action)}</span>
                  <b>{item.severity}</b>
                </div>
                <strong>{item.title}</strong>
                <p>{item.detail}</p>
              </button>
            ))
          ) : (
            <div className="kbEmptyState">当前没有需要人工确认的治理候选。</div>
          )}
        </div>

        <KbGovernanceDetail item={selected} />
      </div>
    </section>
  )
}

function KbGovernanceDetail({ item }: { item: KbGovernanceQueueItem | undefined }) {
  if (!item) {
    return (
      <section className="kbGovernanceDetail">
        <div className="kbEmptyState">选择一个候选后，这里会展示 dry-run 和回滚预案。</div>
      </section>
    )
  }

  return (
    <section className="kbGovernanceDetail">
      <header>
        <p className="eyebrow">{formatKbGovernanceSource(item.source)}</p>
        <h3>{item.title}</h3>
      </header>
      <div className="kbDetailMeta">
        <span>{formatKbGovernanceAction(item.action)}</span>
        <span>{item.severity}</span>
        <span>人工确认</span>
      </div>
      <article className="kbDetailBody">
        <p>{item.detail}</p>
      </article>
      <div className="kbGovernancePlanGrid">
        <section>
          <strong>Dry-run 预览</strong>
          <p>{item.dryRun}</p>
        </section>
        <section>
          <strong>回滚预案</strong>
          <p>{item.rollback}</p>
        </section>
      </div>
      <section className="kbRelatedList">
        <strong>涉及记录</strong>
        {item.recordIds.length ? item.recordIds.map((recordId) => <p key={recordId}>{recordId}</p>) : <p>无直接 record id</p>}
      </section>
    </section>
  )
}

function KbPipelineRuns({ dashboard }: { dashboard: KbDashboardData | null }) {
  const queueItems = useMemo(() => buildKbGovernanceQueue(dashboard), [dashboard])
  const steps = useMemo(() => buildKbPipelineSteps(dashboard, queueItems), [dashboard, queueItems])
  const activeStep = steps.find((step) => step.status === 'review' || step.status === 'blocked') ?? steps[0]

  return (
    <section className="kbPipelineRuns panel" aria-label="知识库治理流水线">
      <header className="kbPipelineHeader">
        <div>
          <p className="eyebrow">治理流水线</p>
          <h2>治理流水线</h2>
        </div>
        <div className="kbGovernanceSummary">
          <span>{dashboard ? formatDateTime(dashboard.generatedAt) : '加载中'}</span>
          <span>Dify-style 可观测链路</span>
          <span>只读</span>
        </div>
      </header>

      <div className="kbPipelineTrack">
        {steps.map((step) => (
          <article className={`kbPipelineStep ${step.status}`} key={step.id}>
            <div>
              <span>{formatKbPipelineStatus(step.status)}</span>
              <b>{step.count}</b>
            </div>
            <strong>{step.label}</strong>
            <p>{step.evidence}</p>
          </article>
        ))}
      </div>

      {activeStep ? (
        <section className="kbPipelineFocus">
          <div>
            <p className="eyebrow">当前关注</p>
            <h3>{activeStep.label}</h3>
          </div>
          <p>{activeStep.next}</p>
        </section>
      ) : null}
    </section>
  )
}

function KbApplyGuardPanel({ dashboard }: { dashboard: KbDashboardData | null }) {
  const queueItems = useMemo(() => buildKbGovernanceQueue(dashboard), [dashboard])
  const drafts = useMemo(() => buildKbApplyGuardDrafts(queueItems), [queueItems])
  const selectedDraft = drafts[0]

  return (
    <section className="kbApplyGuard panel" aria-label="知识库 Apply Guard">
      <header className="kbApplyGuardHeader">
        <div>
          <p className="eyebrow">应用护栏</p>
          <h2>审批与回滚预案</h2>
        </div>
        <div className="kbGovernanceSummary">
          <span>{drafts.length} 个草案</span>
          <span>pre/post snapshot</span>
          <span>写入未开放</span>
        </div>
      </header>

      <div className="kbApplyGuardGrid">
        <section className="kbApplyGuardColumn">
          <strong>审批批次</strong>
          <div className="kbApplyBatchList">
            {drafts.length ? (
              drafts.map((draft) => (
                <article key={draft.id}>
                  <div>
                    <span>{draft.action}</span>
                    <b>{draft.risk}</b>
                  </div>
                  <p>{draft.id}</p>
                </article>
              ))
            ) : (
              <div className="kbEmptyState">当前没有可生成审批草案的候选。</div>
            )}
          </div>
        </section>

        <section className="kbApplyGuardColumn">
          <strong>快照策略</strong>
          <div className="kbApplySnapshot">
            <p>{selectedDraft?.snapshot ?? '等待 Review queue 产生候选后，生成 pre/post 快照策略。'}</p>
            <p>{selectedDraft ? `涉及 ${selectedDraft.recordIds.length} 条记录。` : '当前无涉及记录。'}</p>
          </div>
        </section>

        <section className="kbApplyGuardColumn">
          <strong>回滚入口</strong>
          <div className="kbApplySnapshot">
            <p>{selectedDraft?.rollback ?? '真实 apply 开放前，回滚入口保持只读占位。'}</p>
            <button type="button" disabled>
              待接入 Apply Guard
            </button>
          </div>
        </section>
      </div>
    </section>
  )
}

function KbDashboardPanel({ dashboard, error }: { dashboard: KbDashboardData | null; error: string | null }) {
  const [selection, setSelection] = useState<KbDashboardSelection>({ kind: 'overview' })
  const topProjects = dashboard?.projects.slice(0, 8) ?? []
  const healthItems = dashboard
    ? [
        { key: 'metadataIssues' as const, label: 'metadata', value: dashboard.health.metadataIssues },
        { key: 'duplicateCandidates' as const, label: '重复候选', value: dashboard.health.duplicateCandidates },
        { key: 'conflictCandidates' as const, label: '冲突候选', value: dashboard.health.conflictCandidates },
        { key: 'staleCandidates' as const, label: '过期候选', value: dashboard.health.staleCandidates },
        { key: 'weakRecords' as const, label: '弱记录', value: dashboard.health.weakRecords },
      ]
    : []
  const weeklyAudits = dashboard?.weeklyAudits ?? []
  const scoredAudits = weeklyAudits.filter((audit) => audit.healthScore !== null).slice(-10)
  const latestAudit = scoredAudits[scoredAudits.length - 1]
  const latestReport = weeklyAudits[weeklyAudits.length - 1]

  return (
    <section className="kbDashboard panel" aria-label="知识库 Dashboard">
      <header className="kbHeader">
        <div>
          <p className="eyebrow">Chroma 知识库</p>
          <h2>知识库总览</h2>
        </div>
        <div className="kbHeaderMeta">
          <Database size={15} />
          <span>{error ? '暂不可用' : dashboard ? formatDateTime(dashboard.generatedAt) : '加载中'}</span>
        </div>
      </header>

      {error ? (
        <div className="kbError">
          <AlertCircle size={14} />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="kbMetricGrid">
        <button
          className={`kbMetric primary ${selection.kind === 'overview' ? 'active' : ''}`}
          type="button"
          onClick={() => setSelection({ kind: 'overview' })}
        >
          <Database size={16} />
          <strong>{dashboard?.totalRecords ?? '--'}</strong>
          <span>总记录</span>
        </button>
        {(dashboard?.collections ?? []).map((collection) => (
          <button
            className={`kbMetric ${selection.kind === 'collection' && selection.collection === collection.collection ? 'active' : ''}`}
            type="button"
            key={collection.collection}
            onClick={() => setSelection({ kind: 'collection', collection: collection.collection })}
          >
            <strong>{collection.count}</strong>
            <span>{collection.collection}</span>
          </button>
        ))}
      </div>

      <div className="kbTypeStrip" aria-label="知识类型分布">
        {(dashboard?.types ?? []).slice(0, 6).map((item) => (
          <button
            className={selection.kind === 'type' && selection.type === item.type ? 'active' : ''}
            type="button"
            key={item.type}
            onClick={() => setSelection({ kind: 'type', type: item.type })}
          >
            <span>{item.type}</span>
            <b>{item.count}</b>
          </button>
        ))}
      </div>

      <div className="kbSections">
        <section className="kbBlock">
          <div className="kbBlockTitle">
            <Network size={14} />
            <strong>Project 分布</strong>
            <span>{dashboard?.projects.length ?? 0} 个</span>
          </div>
          <div className="kbProjectList">
            {topProjects.map((project) => (
              <button
                className={`kbProjectRow ${selection.kind === 'project' && selection.project === project.project ? 'active' : ''}`}
                type="button"
                key={project.project}
                onClick={() => setSelection({ kind: 'project', project: project.project })}
              >
                <div>
                  <strong>{project.project}</strong>
                  <span>{project.latestDate ?? '无日期'} · {project.hasMemoryFile ? '有记忆' : '缺记忆'}</span>
                </div>
                <b>{project.total}</b>
              </button>
            ))}
          </div>
        </section>

        <section className="kbBlock">
          <div className="kbBlockTitle">
            <ListChecks size={14} />
            <strong>健康检查</strong>
            <span>只读</span>
          </div>
          {latestAudit ? (
            <div className="kbWeeklyScore" title={latestAudit.dimensions.map((d) => `${d.name} ${d.got}/${d.full}`).join(' · ')}>
              <strong className={latestAudit.healthScore! >= 85 ? 'scoreGood' : latestAudit.healthScore! >= 70 ? 'scoreWarn' : 'scoreBad'}>
                {latestAudit.healthScore}
              </strong>
              <div className="kbWeeklyScoreMeta">
                <span>周体检 Health Score · {latestAudit.date}</span>
                <span>
                  {latestAudit.totalRecords ?? '?'} 条记录
                  {latestAudit.coverage ? ` · 图谱 4 层覆盖 ${Math.round(latestAudit.coverage.ratio * 100)}%` : ''}
                </span>
              </div>
              <div className="kbScoreTrend" aria-label="Health Score 趋势">
                {scoredAudits.map((audit) => (
                  <i
                    key={audit.date}
                    title={`${audit.date}: ${audit.healthScore}`}
                    style={{ height: `${Math.max(3, (audit.healthScore! / 100) * 26)}px` }}
                  />
                ))}
              </div>
            </div>
          ) : latestReport ? (
            <div className="kbWeeklyScore">
              <strong className="scoreWarn">—</strong>
              <div className="kbWeeklyScoreMeta">
                <span>周体检 · 最近报告 {latestReport.date}</span>
                <span>当前报告未解析到 Health Score（旧格式或格式变化）</span>
              </div>
            </div>
          ) : null}
          <div className="kbHealthGrid">
            {healthItems.map((item) => (
              <button
                className={`${item.value ? 'kbHealthItem warn' : 'kbHealthItem'} ${selection.kind === 'health' && selection.key === item.key ? 'active' : ''}`}
                type="button"
                key={item.label}
                onClick={() => setSelection({ kind: 'health', key: item.key, label: item.label })}
              >
                <strong>{item.value}</strong>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
          <div className="kbAliasLine">
            <BookOpen size={13} />
            <span>Alias {dashboard?.aliasSummary.aliasCount ?? 0} 项，默认 {dashboard?.aliasSummary.defaultProject ?? '通用'}</span>
          </div>
        </section>

        <section className="kbBlock">
          <div className="kbBlockTitle">
            <BookOpen size={14} />
            <strong>核心记忆</strong>
            <span>{dashboard?.markdownMemories.filter((item) => item.exists).length ?? 0} 个</span>
          </div>
          <div className="kbMemoryList">
            {(dashboard?.markdownMemories ?? []).map((memory) => (
              <button
                className={`${memory.exists ? 'kbMemoryItem' : 'kbMemoryItem missing'} ${selection.kind === 'memory' && selection.path === memory.path ? 'active' : ''}`}
                type="button"
                key={memory.path}
                title={memory.path}
                onClick={() => setSelection({ kind: 'memory', path: memory.path })}
              >
                <span>{memory.label}</span>
                <b>{memory.exists ? '存在' : '缺失'}</b>
              </button>
            ))}
          </div>
        </section>
      </div>

      <KbInsightPanel dashboard={dashboard} selection={selection} onSelect={setSelection} />

      <div className="kbBottomGrid">
        <section className="kbBlock">
          <div className="kbBlockTitle">
            <MessageSquareText size={14} />
            <strong>最近记录</strong>
          </div>
          <div className="kbRecentList">
            {(dashboard?.recentRecords ?? []).slice(0, 5).map((record) => (
              <button
                className={`kbRecentRecord ${selection.kind === 'record' && selection.id === record.id ? 'active' : ''}`}
                type="button"
                key={`${record.collection}-${record.id}`}
                onClick={() => setSelection({ kind: 'record', id: record.id })}
              >
                <div>
                  <span>{record.collection}</span>
                  <b>{metadataValue(record.metadata, 'project')}</b>
                </div>
                <strong>{record.id}</strong>
                <p>{knowledgeListExcerpt(record.document)}</p>
              </button>
            ))}
          </div>
        </section>

        <section className="kbBlock">
          <div className="kbBlockTitle">
            <CalendarClock size={14} />
            <strong>操作日志</strong>
          </div>
          <div className="kbOperationList">
            {(dashboard?.operations ?? []).slice(0, 5).map((operation) => (
              <button
                className={`kbOperationItem ${selection.kind === 'operation' && selection.id === operation.id ? 'active' : ''}`}
                type="button"
                key={operation.id}
                onClick={() => setSelection({ kind: 'operation', id: operation.id })}
              >
                <div>
                  <span>{operation.action}</span>
                  <time>{formatDateTime(operation.timestamp)}</time>
                  <b>{operation.result}</b>
                </div>
                <p>{operation.summary}</p>
              </button>
            ))}
          </div>
        </section>
      </div>
    </section>
  )
}

function KbInsightPanel({
  dashboard,
  selection,
  onSelect,
}: {
  dashboard: KbDashboardData | null
  selection: KbDashboardSelection
  onSelect: (selection: KbDashboardSelection) => void
}) {
  const records = getKbSelectedRecords(dashboard, selection)
  const project = selection.kind === 'project' ? dashboard?.projects.find((item) => item.project === selection.project) : undefined
  const operation = selection.kind === 'operation' ? dashboard?.operations.find((item) => item.id === selection.id) : undefined
  const memory = selection.kind === 'memory' ? dashboard?.markdownMemories.find((item) => item.path === selection.path) : undefined
  const healthDetails = selection.kind === 'health' && dashboard ? getKbHealthDetails(dashboard, selection.key) : []

  return (
    <section className="kbInsightPanel" aria-label="知识库详情">
      <header className="kbInsightHeader">
        <div>
          <p className="eyebrow">下钻明细</p>
          <h3>{getKbSelectionTitle(selection)}</h3>
        </div>
        <div className="kbInsightMeta">
          <MousePointerClick size={14} />
          <span>{records.length ? `当前加载 ${records.length} 条` : selection.kind === 'health' ? `${healthDetails.length} 个候选` : '可点击探索'}</span>
        </div>
      </header>

      {selection.kind === 'overview' ? (
        <div className="kbInsightSummaryGrid">
          <div>
            <strong>{dashboard?.projects.length ?? 0}</strong>
            <span>项目</span>
          </div>
          <div>
            <strong>{dashboard?.types.length ?? 0}</strong>
            <span>类型</span>
          </div>
          <div>
            <strong>{dashboard?.aliasSummary.aliasCount ?? 0}</strong>
            <span>Alias</span>
          </div>
          <div>
            <strong>{dashboard?.operations.length ?? 0}</strong>
            <span>日志</span>
          </div>
        </div>
      ) : null}

      {project ? (
        <div className="kbCollectionBars">
          {Object.entries(project.byCollection).map(([collection, count]) => (
            <button type="button" key={collection} onClick={() => onSelect({ kind: 'collection', collection })}>
              <span>{collection}</span>
              <b>{count}</b>
            </button>
          ))}
        </div>
      ) : null}

      {memory ? (
        <div className="kbMemoryDetail">
          <span>{memory.exists ? '文件存在' : '文件缺失'}</span>
          <code>{memory.path}</code>
          {memory.updatedAt ? <time>{formatDateTime(memory.updatedAt)}</time> : null}
        </div>
      ) : null}

      {operation ? (
        <div className="kbOperationDetail">
          <p>{operation.summary}</p>
          <div>
            <span>{operation.action}</span>
            <span>{operation.risk}</span>
            <span>{operation.result}</span>
            <time>{formatDateTime(operation.timestamp)}</time>
          </div>
          {operation.recordIds.length ? <code>{operation.recordIds.join(' / ')}</code> : null}
        </div>
      ) : null}

      {healthDetails.length ? (
        <div className="kbHealthDetails">
          {healthDetails.map((item) => (
            <article key={item.id}>
              <div>
                <span>{item.severity}</span>
                <strong>{item.id}</strong>
              </div>
              <p>{item.detail}</p>
            </article>
          ))}
        </div>
      ) : null}

      {records.length ? (
        <div className="kbInsightRecords">
          {records.slice(0, 8).map((record) => (
            <button type="button" key={`${record.collection}-${record.id}`} onClick={() => onSelect({ kind: 'record', id: record.id })}>
              <div>
                <span>{record.collection}</span>
                <b>{metadataValue(record.metadata, 'project')}</b>
                <time>{metadataValue(record.metadata, 'date')}</time>
              </div>
              <strong>{record.id}</strong>
              <p>{record.document}</p>
              <ChevronRight size={14} />
            </button>
          ))}
        </div>
      ) : null}
    </section>
  )
}

function getKbSelectionTitle(selection: KbDashboardSelection): string {
  if (selection.kind === 'collection') {
    return `${selection.collection} collection`
  }
  if (selection.kind === 'type') {
    return `${selection.type} 类型`
  }
  if (selection.kind === 'project') {
    return `${selection.project} 项目`
  }
  if (selection.kind === 'health') {
    return `${selection.label} 检查`
  }
  if (selection.kind === 'record') {
    return '记录详情'
  }
  if (selection.kind === 'operation') {
    return '操作详情'
  }
  if (selection.kind === 'memory') {
    return '核心记忆文件'
  }
  return '总览探索'
}

function getKbSelectedRecords(dashboard: KbDashboardData | null, selection: KbDashboardSelection): KbRecordSummary[] {
  if (!dashboard) {
    return []
  }
  if (selection.kind === 'collection') {
    return dashboard.records.filter((record) => record.collection === selection.collection)
  }
  if (selection.kind === 'type') {
    return dashboard.records.filter((record) => metadataValue(record.metadata, 'type') === selection.type)
  }
  if (selection.kind === 'project') {
    return dashboard.records.filter((record) => metadataValue(record.metadata, 'project') === selection.project)
  }
  if (selection.kind === 'record') {
    return dashboard.records.filter((record) => record.id === selection.id)
  }
  return []
}

function buildKbGovernanceQueue(dashboard: KbDashboardData | null): KbGovernanceQueueItem[] {
  if (!dashboard) {
    return []
  }

  const duplicateItems = dashboard.healthDetails.duplicateCandidates.map((item) => ({
    id: `duplicate:${item.recordIds.join(':')}`,
    title: '重复记录合并确认',
    source: 'duplicateCandidates',
    severity: item.severity,
    action: 'merge' as const,
    recordIds: item.recordIds,
    detail: `${item.reason} ${item.suggestion}`,
    dryRun: `对比 ${item.recordIds.length} 条记录的正文、metadata、date 和 project，生成保留主记录、补齐字段、迁移有价值片段的合并草案。`,
    rollback: '保留原始 record id 和原文快照；若确认后发现误合并，可按 operation log 将主记录恢复并重新补回被合并记录。',
  }))

  const metadataItems = dashboard.healthDetails.metadataIssues.map((item) => ({
    id: `metadata:${item.collection}:${item.recordId}`,
    title: 'Metadata 字段修复确认',
    source: 'metadataIssues',
    severity: item.severity,
    action: 'repair' as const,
    recordIds: [item.recordId],
    detail: `缺少必填字段：${item.missingRequired.join('、') || '无'}；建议字段：${item.missingRecommended.join('、') || '无'}`,
    dryRun: '根据 collection、正文关键词、现有 project alias 和日期线索推断 metadata，输出待确认 patch，不直接写入 Chroma。',
    rollback: '修复前记录原 metadata；如归类错误，可用旧 metadata 覆盖恢复，并保留一次 correction operation。',
  }))

  const staleItems = dashboard.healthDetails.staleCandidates.map((item) => ({
    id: `stale:${item.collection}:${item.recordId}`,
    title: '过期记录刷新确认',
    source: 'staleCandidates',
    severity: item.severity,
    action: 'refresh' as const,
    recordIds: [item.recordId],
    detail: `${item.reason} ${item.suggestion}`,
    dryRun: '查找同项目、同主题、更新日期更近的记录，生成“保留为历史 / 更新为当前 / 建立 authority record”的建议。',
    rollback: '若刷新判断不成立，撤销新 authority 标记，保留原记录为当前参考，并在 notes 中记录误判原因。',
  }))

  const weakItems = dashboard.healthDetails.weakRecords.map((item) => ({
    id: `weak:${item.collection}:${item.recordId}`,
    title: '弱记录扩写确认',
    source: 'weakRecords',
    severity: item.severity,
    action: 'expand' as const,
    recordIds: [item.recordId],
    detail: `${item.reason} ${item.suggestion}`,
    dryRun: '从上下文记录和项目记忆中补齐独立可理解正文，生成扩写后的正文草案，等待人工确认。',
    rollback: '保留扩写前正文；如果扩写混入推断错误，恢复原文并改为 todo 记录等待补证据。',
  }))

  const operationItems = dashboard.operations
    .filter((operation) => operation.result !== 'success' || operation.risk === 'high')
    .map((operation) => ({
      id: `operation:${operation.id}`,
      title: '高风险操作复核',
      source: operation.action,
      severity: operation.risk,
      action: 'review' as const,
      recordIds: operation.recordIds,
      detail: operation.summary,
      dryRun: '读取 operation 涉及文件和 recordIds，复核实际结果、风险等级和是否需要补充回滚记录。',
      rollback: '优先依据 operation log 中的 files、recordIds、sourceRef 还原；无快照时先生成人工恢复清单。',
    }))

  return [...duplicateItems, ...metadataItems, ...staleItems, ...weakItems, ...operationItems].slice(0, 12)
}

function summarizeKbGovernanceQueue(items: KbGovernanceQueueItem[]): { highRisk: number } {
  return {
    highRisk: items.filter((item) => item.severity === 'high' || item.severity === 'critical').length,
  }
}

function formatKbGovernanceSource(source: string): string {
  const labels: Record<string, string> = {
    duplicateCandidates: '重复记录',
    metadataIssues: '元数据缺失',
    staleCandidates: '过期候选',
    weakRecords: '弱记录',
    mark: '人工标记',
    intake: '知识入库',
    curate: '治理执行',
    audit: '体检审计',
  }
  return labels[source] ?? '治理动作'
}

function formatKbGovernanceAction(action: KbGovernanceAction): string {
  if (action === 'merge') {
    return '合并'
  }
  if (action === 'repair') {
    return '修复'
  }
  if (action === 'refresh') {
    return '刷新'
  }
  if (action === 'expand') {
    return '扩写'
  }
  return '复核'
}

function buildKbApplyGuardDrafts(queueItems: KbGovernanceQueueItem[]): KbApplyGuardDraft[] {
  return queueItems.slice(0, 6).map((item) => ({
    id: item.id,
    action: formatKbGovernanceAction(item.action),
    risk: item.severity,
    recordIds: item.recordIds,
    snapshot: `apply 前保存 ${item.recordIds.length} 条 pre 快照，执行后保存 post 快照，并把 patch、操作者、时间和结果写入 operations.jsonl。`,
    rollback: item.rollback,
  }))
}

function buildKbPipelineSteps(
  dashboard: KbDashboardData | null,
  queueItems: KbGovernanceQueueItem[],
): KbPipelineStep[] {
  if (!dashboard) {
    return [
      {
        id: 'loading',
        label: '加载知识库状态',
        status: 'pending',
        count: 0,
        evidence: '等待 /api/kb/status 返回 Chroma、Markdown 和 operation log 摘要。',
        next: '确认本地 API 服务可用后刷新 Pipeline Runs。',
      },
    ]
  }

  const healthIssueCount =
    dashboard.health.metadataIssues +
    dashboard.health.duplicateCandidates +
    dashboard.health.conflictCandidates +
    dashboard.health.staleCandidates +
    dashboard.health.weakRecords
  const failedOperations = dashboard.operations.filter((operation) => operation.result !== 'success').length
  const highRiskOperations = dashboard.operations.filter((operation) => operation.risk === 'high').length
  const latestOperation = dashboard.operations[0]

  return [
    {
      id: 'ingest',
      label: 'Ingest / Index',
      status: dashboard.totalRecords ? 'done' : 'pending',
      count: dashboard.totalRecords,
      evidence: `${dashboard.collections.length} 个 collection 已读取，轻量索引加载 ${dashboard.records.length} 条摘要。`,
      next: '继续保持写入前查重，并把新增来源记录到 operations.jsonl。',
    },
    {
      id: 'audit',
      label: 'Audit / Health',
      status: healthIssueCount ? 'review' : 'done',
      count: healthIssueCount,
      evidence: `metadata ${dashboard.health.metadataIssues}，重复 ${dashboard.health.duplicateCandidates}，冲突 ${dashboard.health.conflictCandidates}，过期 ${dashboard.health.staleCandidates}，弱记录 ${dashboard.health.weakRecords}。`,
      next: healthIssueCount ? '优先进入 Review Queue 做人工确认，不自动修改 Chroma。' : '暂无健康候选，可进入检索评测或每日 digest。',
    },
    {
      id: 'review',
      label: 'Review Queue',
      status: queueItems.length ? 'review' : 'done',
      count: queueItems.length,
      evidence: `${queueItems.length} 个候选已生成 dry-run 预览和回滚预案。`,
      next: queueItems.length ? '下一步补真实 apply guard：先生成 patch 快照，再由人工确认执行。' : '没有待确认候选，保持只读观察。',
    },
    {
      id: 'apply',
      label: 'Apply Guard',
      status: 'pending',
      count: 0,
      evidence: '当前 Dashboard 不提供真实写库按钮，避免绕过确认流程。',
      next: '补充批量审批、单条 apply、快照写入和操作日志落库后再开放。',
    },
    {
      id: 'rollback',
      label: 'Rollback / Trace',
      status: failedOperations || highRiskOperations ? 'blocked' : 'done',
      count: failedOperations + highRiskOperations,
      evidence: latestOperation ? `最近操作：${latestOperation.action} / ${latestOperation.result} / ${latestOperation.risk}。` : '暂无 operation log。',
      next: failedOperations || highRiskOperations ? '先补齐失败/高风险操作的恢复清单。' : '后续为每次 apply 保存 pre/post 快照，形成可回滚链路。',
    },
  ]
}

function formatKbPipelineStatus(status: KbPipelineStatus): string {
  if (status === 'done') {
    return '完成'
  }
  if (status === 'review') {
    return '待确认'
  }
  if (status === 'blocked') {
    return '需处理'
  }
  return '待开始'
}

function getKbHealthDetails(
  dashboard: KbDashboardData,
  key: KbHealthKey,
): Array<{ id: string; severity: string; detail: string }> {
  if (key === 'metadataIssues') {
    return dashboard.healthDetails.metadataIssues.map((item) => ({
      id: item.recordId,
      severity: item.severity,
      detail: `缺少必填字段：${item.missingRequired.join('、') || '无'}`,
    }))
  }
  if (key === 'duplicateCandidates') {
    return dashboard.healthDetails.duplicateCandidates.map((item) => ({
      id: item.recordIds.join(' / '),
      severity: item.severity,
      detail: `${item.reason} ${item.suggestion}`,
    }))
  }
  if (key === 'conflictCandidates') {
    return dashboard.healthDetails.conflictCandidates.map((item) => ({
      id: item.topic,
      severity: item.severity,
      detail: `${item.reason} 涉及记录：${item.recordIds.join('、')}`,
    }))
  }
  if (key === 'staleCandidates') {
    return dashboard.healthDetails.staleCandidates.map((item) => ({
      id: item.recordId,
      severity: item.severity,
      detail: `${item.reason} ${item.suggestion}`,
    }))
  }
  return dashboard.healthDetails.weakRecords.map((item) => ({
    id: item.recordId,
    severity: item.severity,
    detail: `${item.reason} ${item.suggestion}`,
  }))
}

function buildKbDirectoryNodes(dashboard: KbDashboardData | null): KbDirectoryNode[] {
  if (!dashboard) {
    return [{ id: 'overview', kind: 'overview', label: '总览', count: 0 }]
  }

  return [
    { id: 'overview', kind: 'overview', label: '总览', count: dashboard.totalRecords },
    ...dashboard.projects.slice(0, 12).map((project) => ({
      id: `project:${project.project}`,
      kind: 'project' as const,
      label: project.project,
      count: project.total,
      status: project.hasMemoryFile ? ('normal' as const) : ('missing' as const),
    })),
    ...dashboard.collections.map((collection) => ({
      id: `collection:${collection.collection}`,
      kind: 'collection' as const,
      label: collection.collection,
      count: collection.count,
      status: 'normal' as const,
    })),
    ...dashboard.types.map((type) => ({
      id: `type:${type.type}`,
      kind: 'type' as const,
      label: type.type,
      count: type.count,
      status: 'normal' as const,
    })),
    ...buildKbHealthNodes(dashboard),
    { id: 'memory:all', kind: 'memory', label: '核心记忆', count: dashboard.markdownMemories.length },
    { id: 'operations:recent', kind: 'operations', label: '操作日志', count: dashboard.operations.length },
  ]
}

function filterKbDirectoryNodes(nodes: KbDirectoryNode[], query: string): KbDirectoryNode[] {
  const normalized = normalizeKbSearchText(query)
  if (!normalized) {
    return nodes
  }
  return nodes.filter((node) => normalizeKbSearchText(`${node.label} ${node.kind} ${node.count}`).includes(normalized))
}

function filterKbIndexItems(items: KbIndexItem[], query: string): KbIndexItem[] {
  const normalized = normalizeKbSearchText(query)
  if (!normalized) {
    return items
  }
  return items.filter((item) => normalizeKbSearchText(`${item.title} ${item.subtitle} ${item.excerpt}`).includes(normalized))
}

function normalizeKbSearchText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim()
}

function buildKbHealthNodes(dashboard: KbDashboardData): KbDirectoryNode[] {
  return [
    { id: 'health:duplicateCandidates', kind: 'health' as const, label: '重复候选', count: dashboard.health.duplicateCandidates },
    { id: 'health:metadataIssues', kind: 'health' as const, label: 'Metadata', count: dashboard.health.metadataIssues },
    { id: 'health:conflictCandidates', kind: 'health' as const, label: '冲突候选', count: dashboard.health.conflictCandidates },
    { id: 'health:staleCandidates', kind: 'health' as const, label: '过期候选', count: dashboard.health.staleCandidates },
    { id: 'health:weakRecords', kind: 'health' as const, label: '弱记录', count: dashboard.health.weakRecords },
  ].map((node) => ({
    ...node,
    status: node.count ? ('warn' as const) : ('normal' as const),
  }))
}

function buildKbIndexItems(dashboard: KbDashboardData | null, node: KbDirectoryNode | undefined): KbIndexItem[] {
  if (!dashboard || !node) {
    return []
  }
  if (node.kind === 'overview') {
    return dashboard.recentRecords.map(recordToIndexItem)
  }
  if (node.kind === 'project') {
    return dashboard.records.filter((record) => metadataValue(record.metadata, 'project') === node.label).map(recordToIndexItem)
  }
  if (node.kind === 'collection') {
    return dashboard.records.filter((record) => record.collection === node.label).map(recordToIndexItem)
  }
  if (node.kind === 'type') {
    return dashboard.records.filter((record) => metadataValue(record.metadata, 'type') === node.label).map(recordToIndexItem)
  }
  if (node.kind === 'health') {
    return getKbHealthIndexItems(dashboard, node.id)
  }
  if (node.kind === 'memory') {
    return dashboard.markdownMemories.map((memory) => ({
      id: `memory:${memory.path}`,
      kind: 'memory',
      title: memory.label,
      subtitle: memory.exists ? '文件存在' : '文件缺失',
      excerpt: memory.path,
      status: memory.exists ? 'normal' : 'missing',
      memory,
    }))
  }
  return dashboard.operations.map((operation) => ({
    id: `operation:${operation.id}`,
    kind: 'operation',
    title: operation.action,
    subtitle: `${formatDateTime(operation.timestamp)} · ${operation.result}`,
    excerpt: operation.summary,
    status: operation.result === 'success' ? 'normal' : 'warn',
    operation,
  }))
}

function recordToIndexItem(record: KbRecordSummary): KbIndexItem {
  return {
    id: `record:${record.collection}:${record.id}`,
    kind: 'record',
    title: record.id,
    subtitle: `${record.collection} · ${metadataValue(record.metadata, 'project')} · ${metadataValue(record.metadata, 'date')}`,
    excerpt: knowledgeListExcerpt(record.document),
    record,
  }
}

function getKbHealthIndexItems(dashboard: KbDashboardData, nodeId: string): KbIndexItem[] {
  if (nodeId === 'health:metadataIssues') {
    return dashboard.healthDetails.metadataIssues.map((item) => ({
      id: `health:metadata:${item.recordId}`,
      kind: 'health',
      title: item.recordId,
      subtitle: `${item.severity} · ${item.collection}`,
      excerpt: `缺少必填字段：${item.missingRequired.join('、') || '无'}`,
      status: 'warn',
      health: { severity: item.severity, detail: `缺少必填字段：${item.missingRequired.join('、') || '无'}`, recordIds: [item.recordId] },
    }))
  }
  if (nodeId === 'health:duplicateCandidates') {
    return dashboard.healthDetails.duplicateCandidates.map((item) => ({
      id: `health:duplicate:${item.recordIds.join(':')}`,
      kind: 'health',
      title: item.recordIds.join(' / '),
      subtitle: item.severity,
      excerpt: `${item.reason} ${item.suggestion}`,
      status: 'warn',
      health: { severity: item.severity, detail: `${item.reason} ${item.suggestion}`, recordIds: item.recordIds },
    }))
  }
  if (nodeId === 'health:conflictCandidates') {
    return dashboard.healthDetails.conflictCandidates.map((item) => ({
      id: `health:conflict:${item.recordIds.join(':')}`,
      kind: 'health',
      title: item.topic,
      subtitle: item.severity,
      excerpt: item.reason,
      status: 'warn',
      health: { severity: item.severity, detail: item.reason, recordIds: item.recordIds },
    }))
  }
  if (nodeId === 'health:staleCandidates') {
    return dashboard.healthDetails.staleCandidates.map((item) => ({
      id: `health:stale:${item.recordId}`,
      kind: 'health',
      title: item.recordId,
      subtitle: `${item.severity} · ${item.collection}`,
      excerpt: `${item.reason} ${item.suggestion}`,
      status: 'warn',
      health: { severity: item.severity, detail: `${item.reason} ${item.suggestion}`, recordIds: [item.recordId] },
    }))
  }
  return dashboard.healthDetails.weakRecords.map((item) => ({
    id: `health:weak:${item.recordId}`,
    kind: 'health',
    title: item.recordId,
    subtitle: `${item.severity} · ${item.collection}`,
    excerpt: `${item.reason} ${item.suggestion}`,
    status: 'warn',
    health: { severity: item.severity, detail: `${item.reason} ${item.suggestion}`, recordIds: [item.recordId] },
  }))
}

function formatKbDirectoryKind(kind: KbDirectoryKind): string {
  if (kind === 'project') {
    return '项目'
  }
  if (kind === 'collection') {
    return '集合'
  }
  if (kind === 'type') {
    return '类型'
  }
  if (kind === 'health') {
    return '体检'
  }
  if (kind === 'memory') {
    return '记忆文件'
  }
  if (kind === 'operations') {
    return '操作日志'
  }
  return '总览'
}

function buildReportCardViews(
  reports: DailyReportRecord[],
  scope: ProjectScope,
  categoryByName: Map<string, ProjectCategory>,
  systemsByProject: Record<string, string>,
  mergedSystems: Set<string>,
  selectedProject: string | null = null,
): ReportCardView[] {
  return reports.map((dailyReport) => {
    // 新日报的分类来自「（个人）」标题后缀；老日报无标记，用项目列表兜底，未知归属独立保留。
    const sections = parseDailyReport(dailyReport.markdown).filter(
      (section) => scope === 'all' || (section.category ?? dailyReport.projectCategories?.[section.project] ?? categoryByName.get(section.project) ?? 'unknown') === scope,
    )
    const displayItems = flattenReportSections(sections)
      .filter((item) => !selectedProject || item.project?.split('、').map((part) => part.trim()).includes(selectedProject))
      // 工具名兜底组与文件名伪项目组不上卡片，详情弹窗仍可看到完整 markdown
      .filter((item) => !item.project || !isHiddenCardProject(item.project))
      .map(toPanelDisplayItem)
      .filter(isReportDisplayItem)
    const categoryBySection = new Map(sections.map((section) => [section.project, section.category]))
    const groups: ReportProjectGroup[] = []
    for (const item of displayItems) {
      // 旧格式日报的条目可能没有 project（来源行缺项目名），归到「未标注项目」组兜底。
      const project = item.project ?? '未标注项目'
      const system = systemsByProject[project]
      // 标记合并的体系（如 Colorbox 的多个仓库）在卡片上归成一个体系组
      const groupKey = system && mergedSystems.has(system) ? system : project
      const category = categoryBySection.get(project) ?? dailyReport.projectCategories?.[project] ?? categoryByName.get(project) ?? 'unknown'
      let group = groups.find((candidate) => candidate.project === groupKey)
      if (!group) {
        group = { project: groupKey, category, items: [], tokenCount: 0, tokenProjects: new Set<string>() }
        groups.push(group)
      } else if (category === 'work' && group.category === 'personal') {
        // 合并组只要有公司项目成员就按公司展示
        group.category = 'work'
      }
      group.items.push(item)
      for (const sourceProject of (item.project ?? project).split('、').map((name) => name.trim()).filter(Boolean)) {
        if (group.tokenProjects.has(sourceProject)) {
          continue
        }
        group.tokenCount += dailyReport.projectTokenUsage?.[sourceProject]?.allTokens ?? 0
        group.tokenProjects.add(sourceProject)
      }
    }
    return {
      dailyReport,
      groups,
      totalItems: displayItems.length,
    }
  })
}

function buildWeeklyCoverage(weekly: WeeklyReportRecord, reports: DailyReportRecord[], today: string): Array<{ date: string; status: string }> {
  const byDate = new Map(reports.map((report) => [report.date, report]))
  const days: Array<{ date: string; status: string }> = []
  for (let cursor = weekly.from; cursor <= weekly.to; cursor = format(addDays(new Date(`${cursor}T12:00:00`), 1), 'yyyy-MM-dd')) {
    if (cursor > today) break
    const report = byDate.get(cursor)
    days.push({ date: cursor, status: report ? formatReportStatus(report.status ?? 'pending') : '缺失' })
  }
  return days
}

function formatReportStatus(status: ReportStatus): string {
  if (status === 'confirmed') {
    return '已确认'
  }
  if (status === 'rewrite') {
    return '需重写'
  }
  return '待确认'
}

function formatReportRevisionSource(source: ReportRevisionState['history'][number]['source']): string {
  if (source === 'manual') return '人工编辑'
  if (source === 'generated') return '自动生成'
  if (source === 'candidate') return '候选生成'
  if (source === 'imported') return '历史导入'
  return '状态调整'
}

/** 与后端 CURATED_STATUSES 对齐：这些状态属于人工沉淀的自选库。 */
const CURATED_DISCOVERY_STATUSES: DiscoveryStatus[] = ['saved', 'portable', 'absorbed']

function matchDiscoveryPool(item: AgentDiscoveryItem, pool: DiscoveryPool): boolean {
  if (pool === 'auto') {
    return item.status === 'candidate' && !item.stale
  }
  if (pool === 'curated') {
    return CURATED_DISCOVERY_STATUSES.includes(item.status)
  }
  return true
}

function isDiscoveredToday(item: AgentDiscoveryItem): boolean {
  return new Date(item.discoveredAt).toDateString() === new Date().toDateString()
}

function formatDiscoveryPool(pool: DiscoveryPool): string {
  const labels: Record<DiscoveryPool, string> = {
    auto: '今日机选',
    curated: '自选库',
    all: '全部',
  }
  return labels[pool]
}

function formatDiscoveryStatus(status: DiscoveryStatus | 'all'): string {
  const labels: Record<DiscoveryStatus | 'all', string> = {
    all: '全部',
    candidate: '候选',
    saved: '收藏',
    researching: '待研究',
    portable: '可迁移',
    absorbed: '已吸收',
    ignored: '忽略',
  }
  return labels[status]
}

function formatDiscoveryKind(kind: DiscoveryKind): string {
  const labels: Record<DiscoveryKind, string> = {
    'agent-framework': 'Agent 框架',
    'skill-workflow': 'Skill/Workflow',
    'tool-use': 'Tool-use',
    'agent-product': '产品型 Agent',
    infra: '基础设施',
    learning: '学习资料',
  }
  return labels[kind]
}

function formatDiscoveryValidity(validity: DiscoveryValidity): string {
  const labels: Record<DiscoveryValidity, string> = {
    high: '高有效',
    medium: '需验证',
    low: '低优先',
  }
  return labels[validity]
}

function formatDiscoveryAction(action: DiscoveryAction): string {
  const labels: Record<DiscoveryAction, string> = {
    ignore: '先忽略',
    save: '先收藏',
    research: '继续研究',
    portable: '可迁移',
  }
  return labels[action]
}

function inferDiscoveryCapability(item: AgentDiscoveryItem): DiscoveryCapability {
  const topics = item.topics ?? []
  const readmeSignals = item.readmeSignals ?? []
  const text = `${item.fullName} ${item.description} ${item.kind} ${topics.join(' ')} ${readmeSignals.join(' ')} ${item.usefulness}`.toLowerCase()
  if (/mcp|tool|function calling|function-calling|browser/.test(text)) {
    return 'tools'
  }
  if (/workflow|orchestration|multi-agent|subagent|agentic/.test(text)) {
    return 'workflow'
  }
  if (/memory|rag|knowledge|vector/.test(text)) {
    return 'memory'
  }
  if (/eval|benchmark|observability|trace|monitor/.test(text)) {
    return 'evals'
  }
  if (/guardrail|permission|policy|safety|approval|handoff/.test(text)) {
    return 'guardrails'
  }
  if (item.kind === 'agent-product') {
    return 'product'
  }
  if (/coding agent|code agent|terminal|cli|developer tool|tui/.test(text)) {
    return 'coding'
  }
  return 'all'
}

function formatDiscoveryCapability(capability: DiscoveryCapability): string {
  const labels: Record<DiscoveryCapability, string> = {
    all: '全部',
    tools: '工具/MCP',
    workflow: '工作流',
    memory: '记忆/RAG',
    evals: '评估观测',
    guardrails: '权限治理',
    coding: 'Coding',
    product: '产品交互',
  }
  return labels[capability]
}

function buildMonthSummary(
  reports: DailyReportRecord[],
  year: number,
  month: number,
): {
  label: string
  reportCount: number
  days: Array<{ date: string; hasReport: boolean; isMatched: boolean; itemCount: number; tokenCount: number; tokenLabel: string }>
  projectTokens: Array<{ project: string; tokens: number }>
  projectTokenMax: number
  projectTokenTotal: number
} {
  const monthStr = String(month).padStart(2, '0')
  const daysInMonth = new Date(year, month, 0).getDate()
  const reportByDate = new Map(
    reports.filter((report) => /^\d{4}-\d{2}-\d{2}$/.test(report.date)).map((report) => [report.date, report]),
  )
  const days = Array.from({ length: daysInMonth }, (_, index) => {
    const date = `${year}-${monthStr}-${String(index + 1).padStart(2, '0')}`
    const report = reportByDate.get(date)
    const hasReport = Boolean(report)
    const itemCount = report ? parseDailyReport(report.markdown).length : 0
    const tokenUsage = report?.tokenUsage
    const tokenCount = tokenUsage
      ? tokenUsage.source === 'coding_tools'
        ? tokenUsage.allTokens
        : tokenUsage.totalTokens
      : 0
    const tokenLabel = tokenUsage ? formatDailyTokenCount(tokenUsage) : '无用量记录'
    return { date, hasReport, isMatched: hasReport, itemCount, tokenCount, tokenLabel }
  })
  const projectTokenTotals = new Map<string, number>()
  for (const report of reports.filter((item) => item.date.startsWith(`${year}-${monthStr}-`))) {
    for (const [project, usage] of Object.entries(report.projectTokenUsage ?? {})) {
      projectTokenTotals.set(project, (projectTokenTotals.get(project) ?? 0) + usage.allTokens)
    }
  }
  const projectTokens = Array.from(projectTokenTotals.entries())
    .map(([project, tokens]) => ({ project, tokens }))
    .sort((left, right) => right.tokens - left.tokens || left.project.localeCompare(right.project))
  return {
    label: `${year}/${monthStr}`,
    reportCount: days.filter((day) => day.hasReport).length,
    days,
    projectTokens,
    projectTokenMax: Math.max(projectTokens[0]?.tokens ?? 0, 1),
    projectTokenTotal: projectTokens.reduce((sum, item) => sum + item.tokens, 0),
  }
}

function getActiveProjects(reports: DailyReportRecord[], projects: ProjectInfo[]): ProjectInfo[] {
  const projectScores = new Map<string, number>()
  for (const report of reports.slice(0, 10)) {
    for (const item of flattenReportSections(parseDailyReport(report.markdown))) {
      if (item.project) {
        projectScores.set(item.project, (projectScores.get(item.project) ?? 0) + 1)
      }
    }
  }
  const byName = new Map(projects.map((project) => [project.name, project]))
  const active = Array.from(projectScores.entries())
    .sort((left, right) => right[1] - left[1])
    .map(([name]) => byName.get(name))
    .filter((project): project is ProjectInfo => Boolean(project))
  return active.length ? active : projects.slice(0, 7)
}

function buildEvidenceItems(
  report: DailyReportRecord,
  run: ReportRunMetadata | null,
): Array<{ title: string; detail: string }> {
  const items = run?.items ?? []
  const rawItems = run?.rawItems ?? []
  const evidence = items.flatMap((item) => item.evidence ?? []).slice(0, 8)
  const files = items.flatMap((item) => item.files ?? []).slice(0, 8)
  const tokenDetail = report.tokenUsage ? formatTokenUsageTitle(report.tokenUsage) : ''
  return [
    { title: '日报事项', detail: `${flattenReportSections(parseDailyReport(report.markdown)).length} 条` },
    { title: '生成来源', detail: rawItems.length ? `${rawItems.length} 条原始改动 / ${items.length} 条摘要事项` : '暂无 run 元数据' },
    ...(tokenDetail ? [{ title: 'token 来源', detail: tokenDetail }] : []),
    ...(evidence.length ? [{ title: '证据摘要', detail: evidence.join('；') }] : []),
    ...(files.length ? [{ title: '涉及文件', detail: files.join('；') }] : []),
    { title: '标签', detail: report.reportTags.map((tag) => displayTagLabel(tag.label)).join('、') || '暂无标签' },
  ]
}

function parseDailyReport(markdown: string): ReportProjectSection[] {
  const { content } = splitMarkdownDate(markdown)
  const sections = content
    .split(/\n(?=##\s+)/)
    .map((section) => section.trim())
    .filter(Boolean)

  return sections.map((section) => {
    const lines = section.split('\n')
    const rawProject = lines[0]?.replace(/^##\s+/, '').trim() || '项目'
    const isPersonal = /（个人）$/.test(rawProject)
    const project = rawProject.replace(/（个人）$/, '').trim() || '项目'
    const body = lines.slice(1).join('\n').trim()
    return {
      project,
      category: isPersonal ? ('personal' as const) : undefined,
      modules: parseModules(body),
    }
  })
}

/** 周报正文不再重复展示活跃日期小节（右侧图表已承载）；兼容旧版「投入分布」标题。 */
function stripDistributionSection(markdown: string): string {
  return `${markdown.replace(/\n## (?:投入分布|项目活跃日期)[\s\S]*?(?=\n## |$)/, '').trimEnd()}\n`
}

/** 卡片列表只显示干净标题；重点标记 🔴 保留在 markdown 与详情弹窗中。 */
/** OKR 进度环：r=15.9 时周长≈100，strokeDasharray 直接用百分比。 */
function OkrRing({ progress, size }: { progress: number; size: number }) {
  const tone = progress >= 100 ? 'full' : progress >= 50 ? 'mid' : 'low'
  return (
    <div className="okrRing" style={{ width: size, height: size }}>
      <svg viewBox="0 0 36 36" className={`okrRingSvg ${tone}`}>
        <circle className="okrRingBg" cx="18" cy="18" r="15.9155" />
        <circle
          className="okrRingFg"
          cx="18"
          cy="18"
          r="15.9155"
          strokeDasharray={`${progress} 100`}
          transform="rotate(-90 18 18)"
        />
      </svg>
      <span className="okrRingLabel">{progress}%</span>
    </div>
  )
}

function stripImportanceMark(requirement: string): string {
  return requirement.replace(/^🔴\s*/, '').trim()
}

function displayTagLabel(label: string): string {
  return label.replace(/[（(].*?[）)]/g, '').replace(/\s+/g, ' ').trim()
}

function formatTokenCompact(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`
  }
  return String(value)
}

function formatDailyTokenCount(usage: DailyTokenUsage): string {
  if (usage.source === 'coding_tools') return `工具 ${formatTokenCompact(usage.allTokens)} token`
  return `${usage.source === 'estimated' ? '约 ' : ''}模型 ${formatTokenCompact(usage.totalTokens)} token`
}

function formatDateTime(value: string): string {
  if (!value) {
    return '--'
  }
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function metadataValue(metadata: Record<string, unknown>, key: string): string {
  const value = metadata[key]
  return typeof value === 'string' && value ? value : '未归类'
}

function formatTokenUsageTitle(usage: DailyTokenUsage): string {
  if (usage.source === 'coding_tools') {
    const toolDetail = usage.tools
      .map((tool) =>
        tool.status === 'unavailable'
          ? `${tool.tool}：不可用`
          : `${tool.tool}：${describeTokenUsage({
              source: 'coding_tools',
              date: usage.date,
              timezone: usage.timezone,
              generatedAt: usage.generatedAt,
              tools: [],
              inputTokens: tool.inputTokens,
              cacheReadTokens: tool.cacheReadTokens,
              cacheCreationTokens: tool.cacheCreationTokens,
              outputTokens: tool.outputTokens,
              reasoningOutputTokens: tool.reasoningOutputTokens,
              reportedTotalTokens: tool.reportedTotalTokens,
              allTokens: tool.allTokens,
            })}`,
      )
      .join('；')
    return `当天 coding 工具总 token：${usage.allTokens}；输入 ${usage.inputTokens}，输出 ${usage.outputTokens}，缓存读取 ${usage.cacheReadTokens}，缓存写入 ${usage.cacheCreationTokens}；${toolDetail}`
  }
  const source = usage.source === 'openai' ? 'OpenAI 实际用量' : '本地估算用量'
  const model = usage.model ? `，模型：${usage.model}` : ''
  return `${source}${model}，输入 ${usage.promptTokens}，输出 ${usage.completionTokens}，合计 ${usage.totalTokens}`
}

function parseModules(markdown: string): ReportProjectSection['modules'] {
  const cleaned = stripLowSignalMarkdown(markdown)
  if (!cleaned.includes('### ')) {
    return cleaned ? [{ name: '项目更新', body: cleaned }] : []
  }

  return cleaned
    .split(/\n(?=###\s+)/)
    .map((section) => section.trim())
    .filter(Boolean)
    .map((section) => {
      const lines = section.split('\n')
      return {
        name: lines[0]?.replace(/^###\s+/, '').trim() || '模块',
        body: stripLowSignalMarkdown(lines.slice(1).join('\n').trim()),
      }
    })
    .filter((module) => module.body)
}

// 新格式日报是 `## project` -> `### requirement`（section.modules 里都是真实名字）；
// 旧格式日报（改版前生成的历史文件）是单层 `## requirement`，parseModules 会退化成一个合成的
// "项目更新" 占位模块，此时 project/module 得从"来源"行里按老规则拆，两种格式并存需要分开处理。
function flattenReportSections(sections: ReportProjectSection[]): ReportDisplayItem[] {
  return sections.flatMap((section) => {
    const isProjectGrouped = section.modules.some((module) => module.name !== '项目更新')
    return section.modules.flatMap((module) =>
      isProjectGrouped
        ? splitRequirementItems(module.name, section.project, module.body).length
          ? splitRequirementItems(module.name, section.project, module.body)
          : splitMarkdownItems(module.body).map((text) => ({
              requirement: module.name,
              project: section.project,
              module: module.name,
              text,
            }))
        : splitLegacyRequirementItems(section.project, module.body).length
          ? splitLegacyRequirementItems(section.project, module.body)
          : splitMarkdownItems(module.body).map((text) => ({
              requirement: section.project,
              text,
            })),
    )
  })
}

function toPanelDisplayItem(item: ReportDisplayItem): ReportDisplayItem | null {
  const text = compactPanelText(item.text)
  if (!text) {
    return null
  }
  return { ...item, text }
}

function isReportDisplayItem(item: ReportDisplayItem | null): item is ReportDisplayItem {
  return item !== null
}

function compactPanelText(text: string): string {
  const cleaned = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/我刚才说的.*$/, '')
    .replace(/也就是说不再尝试.*$/, '')
    .replace(/你回的.*$/, '')
    .replace(/先跑.*$/, '')
    .trim()

  if (!cleaned || /^(可以|好的|收到|现在|先|继续)[，,]/.test(cleaned)) {
    return ''
  }

  const sentence = cleaned.split(/[。；;]/).find((part) => part.trim().length >= 8)?.trim() || cleaned
  return truncateText(sentence, 86)
}

function truncateText(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength).trim()}...` : text
}

function splitRequirementItems(requirement: string, project: string, markdown: string): ReportDisplayItem[] {
  const items: ReportDisplayItem[] = []
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.replace(/^[-*]\s+/, '').trim()
    if (/^进度[：:]/.test(line)) {
      items.push({
        requirement,
        project,
        text: line.replace(/^进度[：:]\s*/, '').trim(),
      })
      continue
    }
    if (/^(涉及|来源)[：:]/.test(line) && items.length) {
      // 项目名已经是 `## project` 标题本身，来源行现在只剩模块 + 类型标签。
      const module = line.replace(/^(涉及|来源)[：:]\s*/, '').replace(/（[^）)]*）$/, '').trim()
      const last = items[items.length - 1]
      last.module = module || last.module
    }
  }
  return items
}

// 旧格式（`## requirement`，来源行是 "project / module" 组合）的解析规则，原样保留用于历史日报。
function splitLegacyRequirementItems(requirement: string, markdown: string): ReportDisplayItem[] {
  const items: ReportDisplayItem[] = []
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.replace(/^[-*]\s+/, '').trim()
    if (/^进度[：:]/.test(line)) {
      items.push({
        requirement,
        text: line.replace(/^进度[：:]\s*/, '').trim(),
      })
      continue
    }
    if (/^(涉及|来源)[：:]/.test(line) && items.length) {
      const source = line.replace(/^(涉及|来源)[：:]\s*/, '').replace(/（[^）)]*）$/, '').trim()
      const [project, module] = source.split('/').map((part) => part.trim())
      const last = items[items.length - 1]
      last.project = project || last.project
      last.module = module || last.module
    }
  }
  return items
}

function splitMarkdownItems(markdown: string): string[] {
  const bulletItems = markdown
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+/.test(line))
    .map((line) => line.replace(/^[-*]\s+/, '').trim())
    .filter(Boolean)

  if (bulletItems.length) {
    return bulletItems
  }

  return markdown.trim() ? [markdown.trim()] : []
}

function stripLowSignalMarkdown(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => {
      const text = line.replace(/^[-*]\s*/, '').trim().toLowerCase()
      return !(
        text === 'version' ||
        /^\d+(\.\d+)+(-\d+)?$/.test(text) ||
        /^update\s+.+\s+to\s+version\s+\d/i.test(text)
      )
    })
    .join('\n')
    .trim()
}
