import { useEffect, useMemo, useState } from 'react'
import Masonry from 'react-masonry-css'
import ReactMarkdown from 'react-markdown'
import {
  AlertCircle,
  BookOpen,
  CalendarClock,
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
  Send,
  ScanLine,
  Tags,
  X,
} from 'lucide-react'
import { describeActionResult, type ActionKey, type ActionResultView } from './core/actionResults'
import { splitMarkdownDate } from './core/markdownDisplay'
import { describeTokenUsage } from './core/tokenUsage'
import type {
  AgentDiscoveryDashboard,
  AgentDiscoveryItem,
  ChatAgentResult,
  ChatSource,
  DailyReportRecord,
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
  QaRecordsSummary,
  QaTool,
  ReportRunMetadata,
  ReportStatus,
  StatusResponse,
  WeeklyReportRecord,
  WeeklyWorkStatus,
} from './core/types'
import './App.css'

type ActiveTab = 'reports' | 'weekly' | 'agent' | 'discoveries' | 'knowledge' | 'settings'

type DiscoveryCapability = 'all' | 'tools' | 'workflow' | 'memory' | 'evals' | 'guardrails' | 'coding' | 'product'

/** 发现页双池视图：今日机选（活跃 candidate）、自选库（人工沉淀）、全部。 */
type DiscoveryPool = 'auto' | 'curated' | 'all'

/** 日报/项目展示范围：全部、公司（work）、个人（personal）。 */
type ProjectScope = 'all' | ProjectCategory

const PROJECT_SCOPE_LABELS: Record<ProjectScope, string> = { all: '全部', work: '公司', personal: '个人' }

/** QA 归属兜不到真实项目时的工具名桶；这类条目信息量低，不在日报卡片上展示。 */
const TOOL_FALLBACK_PROJECTS = new Set(['claude-code', 'codex', 'opencode'])

/** 周报确认弹窗「稍后再说」的记忆键；自动弹出、Esc、手动打开三处必须共用同一格式。 */
const weeklyDismissKey = (from: string) => `daily-code-agent.weekly-confirm-dismissed.${from}`

/** busy 动作运行时展示的过程说明，管理长任务预期（生成日报要跑全量采集 + 两次模型调用）。 */
const ACTION_RUNNING_HINTS: Record<string, string> = {
  report: '正在采集全量代码改动与问答记录，并调用模型汇总——全天数据通常需要 2~5 分钟，请勿重复点击',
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
  category: ProjectCategory
  items: ReportDisplayItem[]
}

interface ReportCardView {
  dailyReport: DailyReportRecord
  groups: ReportProjectGroup[]
  totalItems: number
}

interface AgentChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  sources?: ChatSource[]
}

const QUICK_QUESTIONS = ['昨天我做了什么', '16号 MasterGo 做了什么', '新闻热度配置', '把昨天标记已确认']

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
  /** busy 动作的起始时间戳，驱动按钮上的实时耗时显示。 */
  const [busyStartedAt, setBusyStartedAt] = useState<number | null>(null)
  const [busyElapsed, setBusyElapsed] = useState(0)
  const [toast, setToast] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [message, setMessage] = useState('准备就绪')
  const [editing, setEditing] = useState<DailyReportRecord | null>(null)
  const [actionResult, setActionResult] = useState<ActionResultView | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [chatInput, setChatInput] = useState('')
  const [chatMessages, setChatMessages] = useState<AgentChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content: '你可以直接问日报、知识库和项目上下文，也可以让我重生成某天日报、追加补充内容或标记日报状态。',
      sources: [],
    },
  ])
  const [showAllProjects, setShowAllProjects] = useState(false)
  const [projectScope, setProjectScope] = useState<ProjectScope>('all')
  const [reportStatuses, setReportStatuses] = useState<Record<string, ReportStatus>>(() => readStoredReportStatuses())
  const [editingRun, setEditingRun] = useState<ReportRunMetadata | null>(null)
  const [activeTab, setActiveTab] = useState<ActiveTab>('reports')
  const [weeklyReports, setWeeklyReports] = useState<WeeklyReportRecord[]>([])
  const [selectedWeeklyFrom, setSelectedWeeklyFrom] = useState<string | null>(null)
  /** 弹窗确认流锚定的周（from）；null 表示未打开。 */
  const [weeklyConfirmFrom, setWeeklyConfirmFrom] = useState<string | null>(null)
  /** 本次确认流中被「跳过」的条目，关闭弹窗后重置。 */
  const [weeklySkippedIds, setWeeklySkippedIds] = useState<Set<string>>(() => new Set())
  const [calendarYear, setCalendarYear] = useState(() => new Date().getFullYear())
  const [calendarMonth, setCalendarMonth] = useState(() => new Date().getMonth() + 1)
  const [selectedCalendarDate, setSelectedCalendarDate] = useState<string | null>(null)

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
  const reportCardViews = useMemo(() => {
    const views = buildReportCardViews(
      allReportRecords,
      projectScope,
      projectCategoryByName,
      status?.projectSystems ?? {},
      new Set(status?.mergedSystems ?? []),
    )
    // 公司/个人模式下隐藏当天没有对应事项的空卡片
    const scoped = projectScope === 'all' ? views : views.filter((view) => view.totalItems > 0)
    return selectedCalendarDate ? scoped.filter((view) => view.dailyReport.date === selectedCalendarDate) : scoped
  }, [allReportRecords, selectedCalendarDate, projectScope, projectCategoryByName, status?.projectSystems, status?.mergedSystems])
  const monthSummary = useMemo(
    () => buildMonthSummary(allReportRecords, calendarYear, calendarMonth),
    [allReportRecords, calendarYear, calendarMonth],
  )
  const activeProjects = useMemo(() => getActiveProjects(allReportRecords, scopedProjects), [allReportRecords, scopedProjects])
  const visibleProjects = showAllProjects ? scopedProjects : activeProjects.slice(0, 7)
  const discoveryItems = useMemo(() => discoveryDashboard?.items ?? [], [discoveryDashboard?.items])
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
    setStatus(await response.json())
  }

  async function loadKbDashboard() {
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
  }

  async function loadDiscoveryDashboard() {
    const response = await fetch('/api/discoveries')
    if (response.ok) {
      setDiscoveryDashboard((await response.json()) as AgentDiscoveryDashboard)
    }
  }

  async function refresh() {
    setBusy('refresh')
    await Promise.all([loadStatus(), loadKbDashboard(), loadDiscoveryDashboard()])
    setMessage('状态已刷新')
    setBusy(null)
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

  async function refreshQaRecords() {
    try {
      setBusy('qa-records')
      setActionError(null)
      const response = await fetch('/api/qa-records/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' } })
      const data = (await response.json()) as { summary: QaRecordsSummary }
      if (!response.ok) {
        throw new Error((data as { message?: string })?.message ?? `请求失败：${response.status}`)
      }
      setStatus((current) => (current ? { ...current, qaRecordsSummary: data.summary } : current))
      setMessage('问答记录已刷新')
      await loadStatus()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '刷新问答记录失败')
      setMessage('操作失败')
    } finally {
      setBusy(null)
    }
  }

  async function saveEditedReport() {
    if (!editing) {
      return
    }
    setBusy('save-report')
    const response = await fetch(`/api/reports/${editing.date}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: editing.markdown }),
    })
    const data = (await response.json()) as { report: DailyReportRecord }
    setStatus((current) =>
      current
        ? {
            ...current,
            latestReport: data.report.date === splitMarkdownDate(current.latestReport).date ? data.report.markdown : current.latestReport,
            reports: current.reports.map((report) => (report.date === data.report.date ? data.report : report)),
          }
        : current,
    )
    setEditing(null)
    setEditingRun(null)
    setMessage('日报已修改')
    setBusy(null)
  }

  async function openReportDetail(report: DailyReportRecord) {
    setEditing(report)
    setEditingRun(null)
    try {
      const response = await fetch(`/api/reports/${report.date}/run`)
      if (response.ok) {
        setEditingRun((await response.json()) as ReportRunMetadata)
      }
    } catch {
      setEditingRun(null)
    }
  }

  async function regenerateReport(date: string) {
    await runAction('report', '/api/report/generate', { date })
  }

  function updateReportStatus(date: string, nextStatus: ReportStatus) {
    setReportStatuses((current) => {
      const next = { ...current, [date]: nextStatus }
      window.localStorage.setItem('daily-code-agent.report-statuses', JSON.stringify(next))
      return next
    })
  }

  function mergeReportIntoStatus(report: DailyReportRecord) {
    setStatus((current) =>
      current
        ? {
            ...current,
            latestReport: report.date === splitMarkdownDate(current.latestReport).date ? report.markdown : current.latestReport,
            reports: current.reports.some((item) => item.date === report.date)
              ? current.reports.map((item) => (item.date === report.date ? report : item))
              : [report, ...current.reports].sort((left, right) => right.date.localeCompare(left.date)),
          }
        : current,
    )
  }

  async function sendChatMessage(nextMessage = chatInput.trim()) {
    const content = nextMessage.trim()
    if (!content || busy === 'chat') {
      return
    }
    const userMessage: AgentChatMessage = { id: createMessageId('user'), role: 'user', content }
    const history = [...chatMessages, userMessage]
    setChatMessages(history)
    setChatInput('')
    setBusy('chat')
    setActionError(null)
    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: content,
          messages: history
            .filter((message) => message.id !== 'welcome')
            .slice(-8)
            .map((message) => ({ role: message.role, content: message.content })),
        }),
      })
      const data = (await response.json()) as ChatAgentResult
      if (!response.ok) {
        throw new Error((data as { message?: string })?.message ?? `请求失败：${response.status}`)
      }
      if (data.action?.type === 'set_report_status' && data.action.date && data.action.status) {
        updateReportStatus(data.action.date, data.action.status)
      }
      if (data.report) {
        mergeReportIntoStatus(data.report)
      }
      setChatMessages((current) => [
        ...current,
        { id: createMessageId('assistant'), role: 'assistant', content: data.message, sources: data.sources },
      ])
      setMessage('Agent 已回复')
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Agent 回复失败'
      setActionError(detail)
      setChatMessages((current) => [
        ...current,
        { id: createMessageId('assistant-error'), role: 'assistant', content: `这次回答失败：${detail}`, sources: [] },
      ])
      setMessage('操作失败')
    } finally {
      setBusy(null)
    }
  }

  function askAgent(question: string) {
    setActiveTab('agent')
    void sendChatMessage(question)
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
    const startedAt = Date.now()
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
      setActionResult(describeActionResult(action, data))
      setMessage(actionText[action] ?? '操作完成')
      setToast({ kind: 'success', text: `${actionText[action] ?? '操作完成'} · 耗时 ${formatElapsed(Date.now() - startedAt)}` })
      await loadStatus()
    } catch (error) {
      const detail = error instanceof Error ? error.message : '操作失败'
      setActionError(detail)
      setMessage('操作失败')
      setToast({ kind: 'error', text: `操作失败：${detail}` })
    } finally {
      setBusy(null)
      setBusyStartedAt(null)
    }
  }

  function openWeeklyConfirm(from: string) {
    window.localStorage.removeItem(weeklyDismissKey(from))
    setWeeklySkippedIds(new Set())
    setWeeklyConfirmFrom(from)
  }

  function dismissWeeklyConfirm(markDismissed: boolean) {
    if (markDismissed && weeklyConfirmFrom) {
      window.localStorage.setItem(weeklyDismissKey(weeklyConfirmFrom), '1')
    }
    setWeeklyConfirmFrom(null)
  }

  async function updateWeeklyStatus(report: WeeklyReportRecord, id: string, status: WeeklyWorkStatus) {
    try {
      const response = await fetch('/api/weekly/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: report.from, to: report.to, id, status }),
      })
      if (!response.ok) {
        throw new Error(`status ${response.status}`)
      }
      setWeeklyReports((current) =>
        current.map((item) =>
          item.from === report.from
            ? { ...item, statusItems: item.statusItems.map((entry) => (entry.id === id ? { ...entry, status } : entry)) }
            : item,
        ),
      )
    } catch {
      setMessage('完成状态保存失败，请重试')
    }
  }

  const isWeeklyTab = activeTab === 'weekly'
  useEffect(() => {
    if (!isWeeklyTab) {
      return
    }
    let active = true
    void (async () => {
      try {
        const response = await fetch('/api/weekly')
        if (!response.ok) {
          return
        }
        const data = (await response.json()) as { reports: WeeklyReportRecord[] }
        if (active) {
          setWeeklyReports(data.reports)
          // 最新一周有未确认工作线且本周未被「稍后再说」过时，自动弹出确认流
          const latest = data.reports[0]
          if (
            latest?.statusItems.some((item) => !item.status) &&
            window.localStorage.getItem(weeklyDismissKey(latest.from)) !== '1'
          ) {
            setWeeklySkippedIds(new Set())
            setWeeklyConfirmFrom(latest.from)
          }
        }
      } catch {
        // 周报列表加载失败不影响其他页面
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
      setBusyElapsed(Math.floor((Date.now() - busyStartedAt) / 1000))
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

  useEffect(() => {
    if (!editing) {
      return
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setEditing(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editing])

  useEffect(() => {
    if (!weeklyConfirmFrom) {
      return
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        // Esc 等同「稍后再说」，标记后不会立刻被自动弹出逻辑重新打开
        if (weeklyConfirmFrom) {
          window.localStorage.setItem(weeklyDismissKey(weeklyConfirmFrom), '1')
        }
        setWeeklyConfirmFrom(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [weeklyConfirmFrom])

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
        await Promise.all([loadKbDashboard(), loadDiscoveryDashboard()])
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
    <main className="shell">
      <section className="topbar">
        <div>
          <p className="eyebrow">Daily Code Agent</p>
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
            className={activeTab === 'agent' ? 'active' : ''}
            type="button"
            onClick={() => setActiveTab('agent')}
          >
            Agent
          </button>
          <button
            className={activeTab === 'discoveries' ? 'active' : ''}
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
        </nav>
        <button className="iconButton" type="button" onClick={refresh} aria-label="刷新状态" title="刷新状态">
          <RefreshCw size={18} />
        </button>
      </section>

      {activeTab === 'reports' ? (
      <section className="workspace">
        <aside className="panel controls">
          <div className="panelHeader">
            <h2>操作</h2>
            <span>{message}</span>
          </div>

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
            <div className="dateDots" aria-label="日报日期">
              {monthSummary.days.map((day) => (
                <button
                  className={`dateDot ${day.hasReport ? 'hasReport' : ''} ${day.date === selectedCalendarDate ? 'selected' : ''}`}
                  type="button"
                  key={day.date}
                  onClick={() => day.hasReport && setSelectedCalendarDate(day.date === selectedCalendarDate ? null : day.date)}
                  title={day.hasReport ? `${day.date}：${day.itemCount} 项 / ${formatTokenCompact(day.tokenCount)} token` : day.date}
                  aria-label={`查看 ${day.date} 日报`}
                >
                  <span className="dateDotDay">{Number(day.date.slice(-2))}</span>
                  {day.hasReport ? (
                    <span className="dateDotStats">
                      <i>{formatTokenCompact(day.tokenCount)}</i>
                    </span>
                  ) : null}
                </button>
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
                    onClick={() => askAgent(`${project.name} 最近做了什么`)}
                    aria-label={`询问 ${project.name} 日报`}
                    title="询问项目"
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

          <section className="qaPanel" aria-label="实时问答记录">
            <div className="qaPanelHeader">
              <div>
                <h2>实时问答记录</h2>
                <span>{status?.qaRecordsSummary?.date ?? '今日'}</span>
              </div>
              <button type="button" onClick={refreshQaRecords} disabled={Boolean(busy)} title="刷新问答记录">
                <RefreshCw size={14} />
                {busy === 'qa-records' ? '刷新中' : '刷新'}
              </button>
            </div>
            <div className="qaStats">
              <div>
                <strong>{status?.qaRecordsSummary?.usefulRecords ?? 0}</strong>
                <span>有效问答</span>
              </div>
              <div>
                <strong>{formatQaToolTokens(status?.qaRecordsSummary, 'codex')}</strong>
                <span>Codex</span>
              </div>
              <div>
                <strong>{formatQaToolTokens(status?.qaRecordsSummary, 'claude-code')}</strong>
                <span>Claude</span>
              </div>
              <div>
                <strong>{formatQaToolTokens(status?.qaRecordsSummary, 'opencode')}</strong>
                <span>opencode</span>
              </div>
            </div>
            <div className="qaRecentList">
              {(status?.qaRecordsSummary?.recentUsefulRecords ?? []).slice(0, 4).map((record) => (
                <article className="qaRecentItem" key={record.id}>
                  <div>
                    <span>{record.tool}</span>
                    <time>{formatTime(record.endedAt)}</time>
                    <b>{formatTokenCompact(record.tokenUsage.allTokens)}</b>
                  </div>
                  <p>{record.assistantSummary}</p>
                </article>
              ))}
              {status?.qaRecordsSummary?.recentUsefulRecords.length ? null : (
                <div className="qaEmpty">
                  <MessageSquareText size={14} />
                  <span>暂无有效问答</span>
                </div>
              )}
            </div>
          </section>
          <button type="button" onClick={() => runAction('report', '/api/report/generate')} disabled={Boolean(busy)}>
            <Play size={17} className={busy === 'report' ? 'spinIcon' : ''} />
            {busy === 'report' ? `正在生成日报 · ${formatElapsed(busyElapsed * 1000)}` : '生成今日日报'}
          </button>
          <button type="button" onClick={() => runAction('current', '/api/current/update')} disabled={Boolean(busy)}>
            <ScanLine size={17} className={busy === 'current' ? 'spinIcon' : ''} />
            {busy === 'current' ? `正在更新当前任务 · ${formatElapsed(busyElapsed * 1000)}` : '更新当前任务'}
          </button>
          <button type="button" onClick={() => runAction('tokens', '/api/tokens/update')} disabled={Boolean(busy)}>
            <RefreshCw size={17} className={busy === 'tokens' ? 'spinIcon' : ''} />
            {busy === 'tokens' ? `正在更新 token · ${formatElapsed(busyElapsed * 1000)}` : '更新 token'}
          </button>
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

        </aside>

        <section className="reportBoard">
          <section className="answerStrip panel" aria-label="日报问答结果">
            <strong>日报 Agent</strong>
            <p>卡片保持稳定展示；需要追问、查知识库或修改日报时，进入独立 Agent 页面处理。</p>
            <div className="scopeSwitch" role="group" aria-label="日报展示范围">
              {(['all', 'work', 'personal'] as const).map((scope) => (
                <button
                  key={scope}
                  type="button"
                  className={projectScope === scope ? 'active' : ''}
                  aria-pressed={projectScope === scope}
                  onClick={() => setProjectScope(scope)}
                >
                  {PROJECT_SCOPE_LABELS[scope]}
                </button>
              ))}
            </div>
            <button type="button" onClick={() => setActiveTab('agent')}>
              <MessageSquareText size={14} />
              打开 Agent
            </button>
          </section>
          <Masonry
            breakpointCols={{ default: 3, 1100: 2, 720: 1 }}
            className="masonry"
            columnClassName="masonryColumn"
          >
            {reportCardViews.map(({ dailyReport, groups, totalItems }) => {
              return (
                <article
                  className="dayCard panel"
                  data-report-date={dailyReport.date}
                  key={dailyReport.date}
                  onClick={() => void openReportDetail(dailyReport)}
                  aria-label={`查看 ${dailyReport.date} 日报详情`}
                >
                  <header className="dayCardHeader">
                    <time>{dailyReport.date}</time>
                    {dailyReport.markdown.includes('规则兜底') ? (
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
                      {dailyReport.tokenUsage ? ` / ${formatDailyTokenCount(dailyReport.tokenUsage)}` : ''}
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
                          <span>{group.project}</span>
                          {status?.projectSystems?.[group.project] ? (
                            <i className="projectSystemTag">{status.projectSystems[group.project]}</i>
                          ) : null}
                          {group.category === 'personal' ? <i className="projectCategoryTag">个人</i> : null}
                          <span className="reportProjectCount">{group.items.length} 项</span>
                        </h3>
                        <ul className="reportRequirementList">
                          {group.items.map((item, index) => (
                            <li key={`${dailyReport.date}-${group.project}-${item.requirement}-${index}`}>
                              {stripImportanceMark(item.requirement)}
                            </li>
                          ))}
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
              <span>{weeklyReports.length} 份</span>
            </div>
            {weeklyReports.length ? (
              <ul>
                {weeklyReports.map((report) => {
                  const activeFrom = selectedWeeklyFrom ?? weeklyReports[0].from
                  return (
                    <li key={report.from}>
                      <button
                        type="button"
                        className={activeFrom === report.from ? 'active' : ''}
                        onClick={() => setSelectedWeeklyFrom(report.from)}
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
            const chartGroup = (category: 'work' | 'personal') => {
              const rows = (current?.systemStats ?? []).filter((stat) => stat.category === category)
              if (!rows.length) {
                return null
              }
              return (
                <div className="chartGroup" key={category}>
                  <h3>
                    {category === 'work' ? '公司' : '个人'}
                    <span>{current?.categoryDays[category]} 天</span>
                  </h3>
                  {rows.map((stat) => (
                    <div className="chartRow" key={stat.system}>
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
                    <ReactMarkdown>{stripDistributionSection(current.markdown)}</ReactMarkdown>
                  ) : (
                    <p className="weeklyEmpty">选择左侧一份周报查看。</p>
                  )}
                </article>
                <div className="weeklySide">
                  <aside className="panel weeklyChart" aria-label="投入分布图">
                    <div className="panelHeader">
                      <h2>投入分布</h2>
                      {current ? (
                        <span>
                          公司 {current.categoryDays.work} 天 · 个人 {current.categoryDays.personal} 天
                        </span>
                      ) : null}
                    </div>
                    {current?.systemStats.length ? (
                      <>
                        {chartGroup('work')}
                        {chartGroup('personal')}
                      </>
                    ) : (
                      <p className="weeklyEmpty">该周暂无统计数据。</p>
                    )}
                  </aside>
                  <aside className="panel weeklyStatus" aria-label="完成情况确认">
                    <div className="panelHeader">
                      <h2>完成情况</h2>
                      {current ? (
                        <span>
                          已确认 {current.statusItems.filter((item) => item.status).length}/{current.statusItems.length}
                        </span>
                      ) : null}
                      {current?.statusItems.length ? (
                        <button className="confirmOpenBtn" type="button" onClick={() => openWeeklyConfirm(current.from)}>
                          逐条确认
                        </button>
                      ) : null}
                    </div>
                    {current?.statusItems.length ? (
                      <div className="statusRows">
                        {current.statusItems.map((item) => {
                          const effective = item.status ?? item.aiGuess
                          const confirmed = Boolean(item.status)
                          return (
                            <div className="statusRow" key={item.id}>
                              <div className="statusInfo">
                                <strong>{item.title}</strong>
                                {item.project ? <span>{item.project}</span> : null}
                                {!confirmed ? <i className="statusGuessTag">AI预判</i> : null}
                              </div>
                              {!confirmed && item.aiReason ? <p className="statusReason">{item.aiReason}</p> : null}
                              <div className="statusButtons" role="group" aria-label={`${item.title} 完成状态`}>
                                {(
                                  [
                                    ['done', '已完成'],
                                    ['doing', '进行中'],
                                    ['undone', '未完成'],
                                  ] as const
                                ).map(([value, label]) => (
                                  <button
                                    key={value}
                                    type="button"
                                    className={[
                                      'statusBtn',
                                      value,
                                      effective === value ? 'active' : '',
                                      effective === value && !confirmed ? 'guessed' : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' ')}
                                    onClick={() => void updateWeeklyStatus(current, item.id, value)}
                                  >
                                    {label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    ) : (
                      <p className="weeklyEmpty">该周暂无工作线条目。</p>
                    )}
                  </aside>
                </div>
              </>
            )
          })()}
        </section>
      ) : null}

      {activeTab === 'agent' ? (
        <section className="agentPage">
          <section className="agentShell panel">
            <header className="agentHeader">
              <div>
                <p className="eyebrow">Daily Agent</p>
                <h2>日报 Agent</h2>
              </div>
              <p>持续对话、检索日报和知识库，并执行明确的日报修改动作。</p>
            </header>

            <div className="agentMessages">
              {chatMessages.map((message) => (
                <article className={`chatMessage ${message.role}`} key={message.id}>
                  <ReactMarkdown>{message.content}</ReactMarkdown>
                  {message.sources?.length ? (
                    <div className="chatSources">
                      {message.sources.slice(0, 6).map((source) => (
                        <span key={`${source.type}-${source.title}`}>{source.title}</span>
                      ))}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>

            <div className="agentComposer">
              <div className="quickQuestions">
                {QUICK_QUESTIONS.map((question) => (
                  <button type="button" key={question} onClick={() => void sendChatMessage(question)}>
                    {question}
                  </button>
                ))}
              </div>
              <div className="floatingQuestionInput agentInput">
                <MessageSquareText size={16} />
                <input
                  value={chatInput}
                  onChange={(event) => setChatInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      void sendChatMessage()
                    }
                  }}
                  placeholder="问日报 Agent：昨天我做了什么 / 16号 MasterGo / 给昨天日报追加..."
                  aria-label="输入日报 Agent 问题"
                />
                {chatInput ? (
                  <button type="button" onClick={() => setChatInput('')}>
                    清空
                  </button>
                ) : null}
                <button className="sendQuestionButton" type="button" onClick={() => void sendChatMessage()} disabled={busy === 'chat'} aria-label="发送给日报 Agent">
                  <Send size={16} />
                </button>
              </div>
            </div>
          </section>
        </section>
      ) : null}

      {activeTab === 'discoveries' ? (
        <section className="discoveryPage">
          <section className="discoveryHero panel">
            <div>
              <p className="eyebrow">GitHub Radar</p>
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
                <strong>{discoveryItems.filter((item) => item.validity === 'high').length}</strong>
                <span>高有效</span>
              </div>
              <div>
                <strong>{discoveryDashboard?.stats.portable ?? 0}</strong>
                <span>可迁移</span>
              </div>
              <div>
                <strong>{discoveryItems.filter((item) => item.readmeSignals?.includes('README 不可用')).length}</strong>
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
                <p className="eyebrow">Daily Picks</p>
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
            </footer>
          </section>
        </div>
      ) : null}

      {activeTab === 'knowledge' ? (
        <section className="knowledgePage">
          <KbDashboardPanel dashboard={kbDashboard} error={kbDashboardError} />
          <KbGovernanceQueue dashboard={kbDashboard} />
          <KbPipelineRuns dashboard={kbDashboard} />
          <KbApplyGuardPanel dashboard={kbDashboard} />
          <KbHierarchyBrowser dashboard={kbDashboard} />
        </section>
      ) : null}

      {activeTab === 'settings' ? (
        <section className="settingsPage">
          <section className="settingsHero panel">
            <div>
              <p className="eyebrow">Automation</p>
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
                  <span>日报目录</span>
                  <code>{status?.config.reportDir ?? 'reports'}</code>
                </div>
                <div>
                  <span>OpenAI</span>
                  <strong>{status?.config.llmEnabled ? '已配置' : '未配置，使用规则总结'}</strong>
                </div>
                <div>
                  <span>自动生成</span>
                  <strong>{status?.config.reportTime ?? '21:00'}</strong>
                </div>
              </div>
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
                <button type="button" onClick={() => runAction('current', '/api/current/update')} disabled={Boolean(busy)}>
                  <ScanLine size={16} />
                  {busy === 'current' ? '正在更新当前任务' : '更新当前任务'}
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

      {weeklyConfirmFrom ? (() => {
        const target = weeklyReports.find((report) => report.from === weeklyConfirmFrom)
        if (!target) {
          return null
        }
        const total = target.statusItems.length
        const confirmedCount = target.statusItems.filter((item) => item.status).length
        const pending = target.statusItems.filter((item) => !item.status && !weeklySkippedIds.has(item.id))
        const item = pending[0]
        return (
          <div className="modalBackdrop" role="presentation">
            <section className="panel weeklyConfirmModal" role="dialog" aria-label="周报完成情况确认">
              <header className="confirmHeader">
                <div>
                  <h2>完成情况确认</h2>
                  <span className="confirmRange">
                    {target.from} ~ {target.to}
                  </span>
                </div>
                <span className="confirmProgress">
                  已确认 {confirmedCount}/{total}
                </span>
              </header>
              {item ? (
                <>
                  <div className="confirmItem">
                    <div className="statusInfo">
                      <strong>{item.title}</strong>
                      {item.project ? <span>{item.project}</span> : null}
                      <i className="confirmSectionTag">{item.section === 'highlight' ? '本周重点' : '其他进展'}</i>
                    </div>
                    <p className="confirmGuess">
                      AI 预判：
                      <em className={`guess ${item.aiGuess}`}>
                        {item.aiGuess === 'done' ? '已完成' : item.aiGuess === 'undone' ? '未完成' : '进行中'}
                      </em>
                    </p>
                    <p className="statusReason">{item.aiReason}</p>
                    {item.evidence?.length ? (
                      <ul className="confirmEvidence">
                        {item.evidence.map((entry) => (
                          <li key={entry}>{entry}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  <div className="confirmActions" role="group" aria-label="选择完成状态">
                    {(
                      [
                        ['done', '已完成'],
                        ['doing', '进行中'],
                        ['undone', '未完成'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={`statusBtn big ${value} ${item.aiGuess === value ? 'suggested' : ''}`}
                        onClick={() => void updateWeeklyStatus(target, item.id, value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <footer className="confirmFooter">
                    <button
                      type="button"
                      onClick={() => setWeeklySkippedIds((current) => new Set([...current, item.id]))}
                    >
                      跳过这条
                    </button>
                    <button type="button" onClick={() => dismissWeeklyConfirm(true)}>
                      稍后再说
                    </button>
                  </footer>
                </>
              ) : (
                <>
                  <p className="confirmDone">
                    本周工作线已全部处理：已确认 {confirmedCount}/{total}
                    {weeklySkippedIds.size ? `，跳过 ${weeklySkippedIds.size} 条（可在右侧面板随时补标）` : ''}。
                  </p>
                  <footer className="confirmFooter">
                    <button type="button" onClick={() => dismissWeeklyConfirm(true)}>
                      完成
                    </button>
                  </footer>
                </>
              )}
            </section>
          </div>
        )
      })() : null}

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
                    className={reportStatuses[editing.date] === statusValue || (!reportStatuses[editing.date] && statusValue === 'pending') ? 'active' : ''}
                    type="button"
                    key={statusValue}
                    onClick={() => updateReportStatus(editing.date, statusValue)}
                  >
                    {formatReportStatus(statusValue)}
                  </button>
                ))}
                <button type="button" onClick={() => void regenerateReport(editing.date)} disabled={Boolean(busy)}>
                  <RefreshCw size={14} />
                  重生成
                </button>
              </div>
              <button className="iconButton" type="button" onClick={() => setEditing(null)} aria-label="关闭编辑框">
                <X size={18} />
              </button>
            </header>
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
                  onChange={(event) => setEditing({ ...editing, markdown: event.target.value })}
                  spellCheck={false}
                />
              </section>
              <section className="detailPane evidencePane" aria-label="来源证据">
                <div className="detailPaneTitle">
                  <Clipboard size={14} />
                  来源证据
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
              <button type="button" onClick={() => setEditing(null)}>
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

const actionText: Record<string, string> = {
  report: '日报已生成',
  current: '当前任务已更新',
  tokens: 'token 已更新',
  profiles: '项目画像已初始化',
  tags: '标签已提取',
  schedule: '定时任务文件已生成',
}

export default App

function createMessageId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`
}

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
        <p className="eyebrow">Directory</p>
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
          <p className="eyebrow">Index</p>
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
        <p className="eyebrow">Detail</p>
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
          <p className="eyebrow">Review queue</p>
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
        <p className="eyebrow">{item.source}</p>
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
          <p className="eyebrow">Pipeline runs</p>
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
            <p className="eyebrow">Current focus</p>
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
          <p className="eyebrow">Apply guard</p>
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
          <p className="eyebrow">hupu-kb</p>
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
                <p>{record.document}</p>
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
          <p className="eyebrow">Drilldown</p>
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
    excerpt: record.document,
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
): ReportCardView[] {
  return reports.map((dailyReport) => {
    // 新日报的分类来自「（个人）」标题后缀；老日报无标记，用项目列表的分类兜底，未知项目按公司处理。
    const sections = parseDailyReport(dailyReport.markdown).filter(
      (section) => scope === 'all' || (section.category ?? categoryByName.get(section.project) ?? 'work') === scope,
    )
    const displayItems = flattenReportSections(sections)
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
      const category = categoryBySection.get(project) ?? categoryByName.get(project) ?? 'work'
      let group = groups.find((candidate) => candidate.project === groupKey)
      if (!group) {
        group = { project: groupKey, category, items: [] }
        groups.push(group)
      } else if (category === 'work' && group.category === 'personal') {
        // 合并组只要有公司项目成员就按公司展示
        group.category = 'work'
      }
      group.items.push(item)
    }
    return {
      dailyReport,
      groups,
      totalItems: displayItems.length,
    }
  })
}


function readStoredReportStatuses(): Record<string, ReportStatus> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem('daily-code-agent.report-statuses') ?? '{}') as Record<string, ReportStatus>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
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
  days: Array<{ date: string; hasReport: boolean; isMatched: boolean; itemCount: number; tokenCount: number }>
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
    return { date, hasReport, isMatched: hasReport, itemCount, tokenCount }
  })
  return {
    label: `${year}/${monthStr}`,
    reportCount: days.filter((day) => day.hasReport).length,
    days,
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

/** 周报正文不再展示「投入分布」小节（右侧图表已承载），markdown 文件本身保留完整内容。 */
function stripDistributionSection(markdown: string): string {
  return `${markdown.replace(/\n## 投入分布[\s\S]*?(?=\n## |$)/, '').trimEnd()}\n`
}

/** 卡片列表只显示干净标题；重点标记 🔴 保留在 markdown 与详情弹窗中。 */
function stripImportanceMark(requirement: string): string {
  return requirement.replace(/^🔴\s*/, '').trim()
}

function displayTagLabel(label: string): string {
  return label.replace(/[（(].*?[）)]/g, '').replace(/\s+/g, ' ').trim()
}

function formatQaToolTokens(summary: QaRecordsSummary | undefined, tool: QaTool): string {
  const value = summary?.tools.find((item) => item.tool === tool)?.tokenUsage.allTokens ?? 0
  return formatTokenCompact(value)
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
  return formatTokenCompact(usage.source === 'coding_tools' ? usage.allTokens : usage.totalTokens)
}

function formatTime(value: string): string {
  if (!value) {
    return '--:--'
  }
  return new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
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
