import { Buffer } from 'node:buffer'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import type {
  AgentDiscoveryDashboard,
  AgentDiscoveryItem,
  DiscoveryAction,
  DiscoveryKind,
  DiscoveryRefreshEntry,
  DiscoverySkillDraft,
  DiscoveryStatus,
  DiscoveryValidity,
} from './types'

export type {
  AgentDiscoveryDashboard,
  AgentDiscoveryItem,
  DiscoveryAction,
  DiscoveryFilters,
  DiscoveryKind,
  DiscoveryRefreshEntry,
  DiscoverySkillDraft,
  DiscoveryStatus,
  DiscoveryValidity,
} from './types'

export interface AgentDiscoveryStore {
  updatedAt?: string
  items: AgentDiscoveryItem[]
  refreshHistory?: DiscoveryRefreshEntry[]
}

export interface GitHubRepo {
  id: number
  name: string
  full_name: string
  html_url: string
  description: string | null
  stargazers_count: number
  forks_count: number
  open_issues_count: number
  language: string | null
  topics?: string[]
  pushed_at: string | null
  license?: { spdx_id?: string | null } | null
}

interface RepoReadme {
  text: string
  source: 'readme' | 'none'
}

interface DiscoveryResearch {
  validity: DiscoveryValidity
  action: DiscoveryAction
  usefulness: string
  evidence: string[]
  readmeSignals: string[]
}

const DISCOVERY_QUERIES = [
  'topic:ai-agent topic:typescript stars:>100 pushed:>2026-03-01',
  'topic:agent topic:llm stars:>100 pushed:>2026-03-01',
  'topic:mcp topic:agent stars:>30 pushed:>2026-03-01',
  'topic:tool-use topic:llm stars:>30 pushed:>2026-03-01',
  'agent framework llm stars:>200 pushed:>2026-03-01',
  'codex skill agent stars:>20 pushed:>2026-03-01',
]

const STRONG_AGENT_RE = /\b(ai[- ]?agent|agentic|coding[- ]?agent|multi[- ]?agent|superagent|tool[- ]?use|function[- ]?calling|mcp|skill|workflow|orchestration|sandbox|memory|eval|observability)\b/i
const WEAK_DIRECTORY_RE = /\b(awesome|guide|interview|course|tutorial|roadmap|collection|list)\b/i
const DISCOVERY_RESEARCH_LIMIT = 24
/** candidate 进池超过该天数仍无人工操作即视为沉底（隐藏，不删除）。 */
export const CANDIDATE_STALE_DAYS = 14
const REFRESH_HISTORY_LIMIT = 30
/** 人工沉淀状态：刷新时只更新仓库元数据，不覆盖已有研究判断。 */
const CURATED_STATUSES: DiscoveryStatus[] = ['saved', 'portable', 'absorbed']

export function isCuratedDiscovery(item: AgentDiscoveryItem): boolean {
  return CURATED_STATUSES.includes(item.status)
}

export function isStaleCandidate(item: AgentDiscoveryItem, now: number): boolean {
  if (item.status !== 'candidate') {
    return false
  }
  return now - new Date(item.discoveredAt).getTime() > CANDIDATE_STALE_DAYS * 86_400_000
}

export function mergeCuratedDiscovery(existing: AgentDiscoveryItem, repo: GitHubRepo, updatedAt: string): AgentDiscoveryItem {
  return {
    ...existing,
    stars: repo.stargazers_count,
    forks: repo.forks_count,
    openIssues: repo.open_issues_count,
    language: repo.language ?? existing.language,
    license: repo.license?.spdx_id ?? existing.license,
    topics: repo.topics ?? existing.topics,
    pushedAt: repo.pushed_at ?? existing.pushedAt,
    updatedAt,
  }
}

export async function getAgentDiscoveryDashboard(config: AgentConfig): Promise<AgentDiscoveryDashboard> {
  const store = await readStore(config)
  const now = Date.now()
  const items = sortItems(store.items).map((item) => ({ ...item, stale: isStaleCandidate(item, now) }))
  return {
    updatedAt: store.updatedAt,
    items,
    filters: {
      statuses: ['candidate', 'saved', 'researching', 'portable', 'absorbed', 'ignored'],
      kinds: ['agent-framework', 'skill-workflow', 'tool-use', 'agent-product', 'infra', 'learning'],
    },
    refreshHistory: (store.refreshHistory ?? []).slice(-10),
    stats: {
      total: store.items.length,
      candidate: items.filter((item) => item.status === 'candidate' && !item.stale).length,
      saved: store.items.filter((item) => item.status === 'saved').length,
      portable: store.items.filter((item) => item.status === 'portable').length,
      absorbed: store.items.filter((item) => item.status === 'absorbed').length,
      ignored: store.items.filter((item) => item.status === 'ignored').length,
    },
  }
}

export async function refreshAgentDiscoveries(config: AgentConfig): Promise<AgentDiscoveryDashboard> {
  const store = await readStore(config)
  const repos = await searchGitHubRepos(config)
  const existing = new Map(store.items.map((item) => [item.fullName.toLowerCase(), item]))
  const discoveredAt = new Date().toISOString()

  let added = 0
  let updated = 0
  for (const repo of repos) {
    if (existing.has(repo.full_name.toLowerCase())) {
      updated += 1
    } else {
      added += 1
    }
  }

  const researchedItems = await Promise.all(
    repos.slice(0, DISCOVERY_RESEARCH_LIMIT).map(async (repo) => {
      const previous = existing.get(repo.full_name.toLowerCase())
      if (previous && isCuratedDiscovery(previous)) {
        return mergeCuratedDiscovery(previous, repo, discoveredAt)
      }
      const readme = await fetchGitHubReadme(config, repo.full_name)
      return toDiscoveryItem(repo, previous, discoveredAt, 'github-search', readme)
    }),
  )

  for (const next of researchedItems) {
    existing.set(next.fullName.toLowerCase(), next)
  }

  for (const repo of repos.slice(DISCOVERY_RESEARCH_LIMIT)) {
    const previous = existing.get(repo.full_name.toLowerCase())
    const next =
      previous && isCuratedDiscovery(previous)
        ? mergeCuratedDiscovery(previous, repo, discoveredAt)
        : toDiscoveryItem(repo, previous, discoveredAt, 'github-search', { text: '', source: 'none' })
    existing.set(next.fullName.toLowerCase(), next)
  }

  const refreshHistory = [...(store.refreshHistory ?? []), { at: discoveredAt, added, updated }].slice(-REFRESH_HISTORY_LIMIT)
  await writeStore(config, { updatedAt: discoveredAt, items: sortItems(Array.from(existing.values())), refreshHistory })
  return getAgentDiscoveryDashboard(config)
}

export async function addManualDiscovery(config: AgentConfig, url: string): Promise<AgentDiscoveryDashboard> {
  const store = await readStore(config)
  const repoPath = parseGitHubRepoPath(url)
  if (!repoPath) {
    throw new Error('请输入有效的 GitHub 仓库 URL，例如 https://github.com/owner/repo')
  }
  const repo = await fetchGitHubRepo(config, repoPath)
  const existing = new Map(store.items.map((item) => [item.fullName.toLowerCase(), item]))
  const discoveredAt = new Date().toISOString()
  const previous = existing.get(repo.full_name.toLowerCase())
  let item: AgentDiscoveryItem
  if (previous && isCuratedDiscovery(previous)) {
    item = mergeCuratedDiscovery(previous, repo, discoveredAt)
  } else {
    const readme = await fetchGitHubReadme(config, repo.full_name)
    const built = toDiscoveryItem(repo, previous, discoveredAt, 'manual', readme)
    item = { ...built, status: built.status === 'candidate' ? 'saved' : built.status }
  }
  existing.set(item.fullName.toLowerCase(), item)
  await writeStore(config, { ...store, updatedAt: discoveredAt, items: sortItems(Array.from(existing.values())) })
  return getAgentDiscoveryDashboard(config)
}

export async function updateDiscoveryStatus(
  config: AgentConfig,
  id: string,
  status: DiscoveryStatus,
): Promise<AgentDiscoveryDashboard> {
  const store = await readStore(config)
  await writeStore(config, {
    ...store,
    updatedAt: new Date().toISOString(),
    items: store.items.map((item) => (item.id === id ? { ...item, status, updatedAt: new Date().toISOString() } : item)),
  })
  return getAgentDiscoveryDashboard(config)
}

export async function generateDiscoverySkillDraft(config: AgentConfig, id: string): Promise<DiscoverySkillDraft> {
  const store = await readStore(config)
  const item = store.items.find((candidate) => candidate.id === id)
  if (!item) {
    throw new Error('未找到对应的发现项目')
  }

  const generatedAt = new Date().toISOString()
  const markdown = buildSkillDraftMarkdown(item, generatedAt)
  const outputDir = join(config.dataDir, 'discoveries', 'skill-drafts')
  const outputPath = join(outputDir, `${generatedAt.slice(0, 10)}-${safeFileName(item.fullName)}-skill-draft.md`)
  await mkdir(outputDir, { recursive: true })
  await writeFile(outputPath, markdown, 'utf8')

  await writeStore(config, {
    ...store,
    updatedAt: generatedAt,
    items: store.items.map((candidate) =>
      candidate.id === id
        ? { ...candidate, status: candidate.status === 'ignored' ? 'ignored' : 'portable', updatedAt: generatedAt }
        : candidate,
    ),
  })

  return { path: outputPath, markdown }
}

async function searchGitHubRepos(config: AgentConfig): Promise<GitHubRepo[]> {
  const results = await Promise.all(
    DISCOVERY_QUERIES.map(async (query) => {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=12`
      const response = await fetch(url, { headers: githubHeaders(config, 'application/vnd.github+json') })
      if (!response.ok) {
        return []
      }
      const data = (await response.json()) as { items?: GitHubRepo[] }
      return data.items ?? []
    }),
  )
  const byFullName = new Map<string, GitHubRepo>()
  for (const repo of results.flat()) {
    if (isRelevantRepo(repo)) {
      byFullName.set(repo.full_name.toLowerCase(), repo)
    }
  }
  return Array.from(byFullName.values())
}

async function fetchGitHubRepo(config: AgentConfig, path: string): Promise<GitHubRepo> {
  const response = await fetch(`https://api.github.com/repos/${path}`, {
    headers: githubHeaders(config, 'application/vnd.github+json'),
  })
  if (!response.ok) {
    throw new Error(`GitHub 仓库读取失败：${response.status}`)
  }
  return (await response.json()) as GitHubRepo
}

async function fetchGitHubReadme(config: AgentConfig, path: string): Promise<RepoReadme> {
  const response = await fetch(`https://api.github.com/repos/${path}/readme`, {
    headers: githubHeaders(config, 'application/vnd.github.raw'),
  })
  if (response.ok) {
    return { text: trimForAnalysis(await response.text()), source: 'readme' }
  }

  const jsonResponse = await fetch(`https://api.github.com/repos/${path}/readme`, {
    headers: githubHeaders(config, 'application/vnd.github+json'),
  })
  if (jsonResponse.ok) {
    const data = (await jsonResponse.json()) as { content?: string; encoding?: string }
    if (data.content && data.encoding === 'base64') {
      return { text: trimForAnalysis(Buffer.from(data.content, 'base64').toString('utf8')), source: 'readme' }
    }
  }
  return { text: '', source: 'none' }
}

function githubHeaders(config: AgentConfig, accept: string): Record<string, string> {
  return {
    Accept: accept,
    ...(config.githubToken ? { Authorization: `Bearer ${config.githubToken}` } : {}),
  }
}

function toDiscoveryItem(
  repo: GitHubRepo,
  existing: AgentDiscoveryItem | undefined,
  discoveredAt: string,
  source: AgentDiscoveryItem['source'],
  readme: RepoReadme,
): AgentDiscoveryItem {
  const topics = repo.topics ?? []
  const kind = inferKind(repo)
  const scoreResult = scoreRepo(repo, kind)
  const research = buildResearch(repo, kind, scoreResult.score, scoreResult.reasons, readme)
  return {
    id: String(repo.id),
    name: repo.name,
    fullName: repo.full_name,
    url: repo.html_url,
    description: repo.description ?? '',
    kind,
    status: existing?.status ?? 'candidate',
    stars: repo.stargazers_count,
    forks: repo.forks_count,
    openIssues: repo.open_issues_count,
    language: repo.language ?? undefined,
    license: repo.license?.spdx_id ?? undefined,
    topics,
    pushedAt: repo.pushed_at ?? undefined,
    discoveredAt: existing?.discoveredAt ?? discoveredAt,
    updatedAt: discoveredAt,
    score: scoreResult.score,
    scoreReasons: scoreResult.reasons,
    summary: buildSummary(repo, kind),
    reusableIdeas: buildReusableIdeas(repo, kind, research),
    risks: buildRisks(repo, research),
    validity: research.validity,
    action: research.action,
    usefulness: research.usefulness,
    evidence: research.evidence,
    readmeSignals: research.readmeSignals,
    analyzedAt: readme.source === 'readme' ? discoveredAt : existing?.analyzedAt,
    source,
  }
}

function inferKind(repo: GitHubRepo): DiscoveryKind {
  const text = `${repo.full_name} ${repo.description ?? ''} ${(repo.topics ?? []).join(' ')}`.toLowerCase()
  if (/tutorial|awesome|examples|learn|course|guide|interview|roadmap/.test(text)) {
    return 'learning'
  }
  if (/mcp|tool-use|tools|function-calling|browser/.test(text)) {
    return 'tool-use'
  }
  if (/skill|prompt|workflow|recipe|template/.test(text)) {
    return 'skill-workflow'
  }
  if (/memory|eval|observability|runtime|orchestration|sandbox/.test(text)) {
    return 'infra'
  }
  if (/app|ui|product|workspace|desktop/.test(text)) {
    return 'agent-product'
  }
  return 'agent-framework'
}

function scoreRepo(repo: GitHubRepo, kind: DiscoveryKind): { score: number; reasons: string[] } {
  const reasons: string[] = []
  let score = 40
  const text = buildSearchText(repo)
  if (hasStrongAgentSignal(repo)) {
    score += 18
    reasons.push('与 agent/skill/tool-use 目标高度匹配')
  }
  if (repo.stargazers_count >= 5000) {
    score += 12
    reasons.push('社区关注度高')
  } else if (repo.stargazers_count >= 1000) {
    score += 9
    reasons.push('star 基础较好')
  } else if (repo.stargazers_count >= 100) {
    score += 6
    reasons.push('达到候选 star 门槛')
  }
  if (isRecent(repo.pushed_at)) {
    score += 16
    reasons.push('近期仍在维护')
  }
  if ((repo.topics ?? []).some((topic) => /agent|mcp|llm|workflow|tool-use|skill|orchestration/.test(topic))) {
    score += 12
    reasons.push('topic 与 agent/skill 强相关')
  }
  if (['tool-use', 'skill-workflow', 'infra'].includes(kind)) {
    score += 10
    reasons.push('更容易迁移到本地 Agent 能力')
  }
  if (repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION') {
    score += 5
    reasons.push('license 可识别')
  }
  if (!repo.description || repo.description.length < 20) {
    score -= 8
    reasons.push('描述信息偏弱')
  }
  if (kind === 'learning') {
    score -= 22
    reasons.push('偏资料/列表型，落地价值需二次判断')
  }
  if (WEAK_DIRECTORY_RE.test(repo.name) || WEAK_DIRECTORY_RE.test(repo.description ?? '')) {
    score -= 18
    reasons.push('更像资料型项目，工程迁移优先级降低')
  }
  if (!/typescript|javascript|python|rust|go/i.test(repo.language ?? '') && !/typescript|nodejs|python|codex|mcp/.test(text)) {
    score -= 6
    reasons.push('技术栈迁移成本待确认')
  }
  return { score: Math.max(0, Math.min(100, score)), reasons }
}

function buildSummary(repo: GitHubRepo, kind: DiscoveryKind): string {
  const kindLabel = formatKind(kind)
  const description = repo.description ?? '暂无描述'
  return `${kindLabel}候选：${description}`
}

function buildReusableIdeas(repo: GitHubRepo, kind: DiscoveryKind, research: DiscoveryResearch): string[] {
  const ideas = [research.usefulness]
  if (kind === 'tool-use') {
    ideas.push('拆解工具调用、权限控制和执行结果呈现方式，判断能否复用到日报 Agent 的操作链路')
  }
  if (kind === 'skill-workflow') {
    ideas.push('评估是否可改写为 Codex skill 或日报 Agent 的固定工作流')
  }
  if (kind === 'infra') {
    ideas.push('评估 memory、eval、observability 是否能增强日报质量追踪和知识库维护')
  }
  if (/coding|code|terminal|cli/i.test(buildSearchText(repo))) {
    ideas.push('重点看命令行交互、代码编辑保护和上下文压缩方式，可能能改善当前 coding 工具统计与日报补全')
  }
  return Array.from(new Set(ideas)).slice(0, 4)
}

function buildRisks(repo: GitHubRepo, research: DiscoveryResearch): string[] {
  const risks: string[] = []
  if (research.validity === 'low') {
    risks.push('当前证据不足，不建议优先投入阅读')
  }
  if (!isRecent(repo.pushed_at)) {
    risks.push('近期维护活跃度不足')
  }
  if (!repo.license?.spdx_id || repo.license.spdx_id === 'NOASSERTION') {
    risks.push('license 不明确')
  }
  if (WEAK_DIRECTORY_RE.test(repo.name) || WEAK_DIRECTORY_RE.test(repo.description ?? '')) {
    risks.push('列表型项目可能缺少可直接迁移的实现')
  }
  return risks.length ? risks : ['需要阅读 README 后确认真实落地价值']
}

function buildResearch(
  repo: GitHubRepo,
  kind: DiscoveryKind,
  score: number,
  scoreReasons: string[],
  readme: RepoReadme,
): DiscoveryResearch {
  const text = `${buildSearchText(repo)} ${readme.text}`.toLowerCase()
  const evidence = buildEvidence(repo, scoreReasons, readme)
  const readmeSignals = buildReadmeSignals(text, readme)
  const isDirectory = kind === 'learning' || WEAK_DIRECTORY_RE.test(repo.name) || WEAK_DIRECTORY_RE.test(repo.description ?? '')
  const hasRuntimeSignal = /install|quickstart|usage|cli|api|sdk|docker|npm|pnpm|pip|uv|mcp|tool|agent|workflow|example/.test(text)
  const hasRepoEvidence = readme.source === 'readme' && readme.text.length > 600 && hasRuntimeSignal
  const validity: DiscoveryValidity = isDirectory || score < 58 ? 'low' : hasRepoEvidence || score >= 78 ? 'high' : 'medium'
  const action = inferAction(validity, kind, text)
  return {
    validity,
    action,
    usefulness: buildUsefulness(kind, validity, text),
    evidence,
    readmeSignals,
  }
}

function buildEvidence(repo: GitHubRepo, scoreReasons: string[], readme: RepoReadme): string[] {
  const evidence = [...scoreReasons.slice(0, 2)]
  evidence.push(`${repo.stargazers_count.toLocaleString()} stars，最近更新 ${repo.pushed_at ? repo.pushed_at.slice(0, 10) : '未知'}`)
  if (repo.language) {
    evidence.push(`主语言 ${repo.language}`)
  }
  if (repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION') {
    evidence.push(`license ${repo.license.spdx_id}`)
  }
  evidence.push(readme.source === 'readme' ? '已读取 README 做轻量分析' : '未读取到 README，可信度需人工确认')
  return evidence.slice(0, 5)
}

function buildReadmeSignals(text: string, readme: RepoReadme): string[] {
  if (readme.source !== 'readme') {
    return ['README 不可用']
  }
  const signals: Array<[RegExp, string]> = [
    [/quickstart|getting started|installation|install/, '有安装或快速开始说明'],
    [/tool call|tool-use|function calling|mcp|tools/, '涉及工具调用或 MCP'],
    [/workflow|orchestration|multi-agent|subagent/, '涉及工作流或多 Agent 编排'],
    [/memory|rag|vector|knowledge/, '涉及记忆、RAG 或知识库'],
    [/eval|benchmark|observability|trace|monitor/, '涉及评估、观测或质量追踪'],
    [/cli|terminal|command line|tui/, '包含 CLI/终端使用方式'],
    [/typescript|node|react|vite|python/, '技术栈对当前项目有参考价值'],
  ]
  return signals.filter(([pattern]) => pattern.test(text)).map(([, label]) => label).slice(0, 4)
}

function inferAction(validity: DiscoveryValidity, kind: DiscoveryKind, text: string): DiscoveryAction {
  if (validity === 'low') {
    return 'ignore'
  }
  if (/codex|skill|mcp|tool-use|tool call|function calling|coding agent|terminal|cli/.test(text)) {
    return 'portable'
  }
  if (['tool-use', 'skill-workflow', 'infra'].includes(kind)) {
    return 'research'
  }
  return 'save'
}

function buildUsefulness(kind: DiscoveryKind, validity: DiscoveryValidity, text: string): string {
  if (validity === 'low') {
    return '当前更像资料、包装或弱相关项目，对日报系统的直接价值不高，可先放低优先级。'
  }
  if (/coding agent|terminal|cli|code agent|developer tool/.test(text)) {
    return '可用于研究 coding agent 的终端交互、任务执行、上下文管理和代码修改保护，帮助后续增强当前研发日报对真实开发过程的理解。'
  }
  if (/mcp|tool-use|tool call|function calling|tools/.test(text)) {
    return '可用于研究工具调用链路，把“查询日报、改日报、写知识库、跑定时任务”等能力做成更可靠的 Agent 动作。'
  }
  if (/memory|rag|knowledge|vector/.test(text)) {
    return '可用于研究长期记忆和知识检索，帮助 daily-code-agent 更好地从历史日报、项目画像和聊天记录里回答问题。'
  }
  if (/workflow|orchestration|multi-agent|subagent/.test(text)) {
    return '可用于研究多步骤任务编排，帮助日报系统把生成、补全、审核、确认拆成更稳定的工作流。'
  }
  if (kind === 'agent-product') {
    return '可用于观察成熟 Agent 产品的信息架构和交互方式，反哺当前工作台的 Agent 页面与发现页设计。'
  }
  return `可作为 ${formatKind(kind)} 的研究对象，重点判断其中是否有能沉淀为 Codex skill 或 daily-code-agent 自动化能力的部分。`
}

function trimForAnalysis(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*]\([^)]+\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 12_000)
}

function isRelevantRepo(repo: GitHubRepo): boolean {
  if (hasStrongAgentSignal(repo)) {
    return true
  }
  const text = buildSearchText(repo)
  return /codex|claude|openai|gemini|deepseek|llm/.test(text) && /workflow|skill|tool|mcp|agent/.test(text)
}

function hasStrongAgentSignal(repo: GitHubRepo): boolean {
  return STRONG_AGENT_RE.test(buildSearchText(repo))
}

function buildSearchText(repo: GitHubRepo): string {
  return `${repo.full_name} ${repo.description ?? ''} ${(repo.topics ?? []).join(' ')}`.toLowerCase()
}

function parseGitHubRepoPath(url: string): string | null {
  const match = url.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/?#].*)?$/i)
  return match ? `${match[1]}/${match[2]}` : null
}

function isRecent(value: string | null): boolean {
  if (!value) {
    return false
  }
  return Date.now() - new Date(value).getTime() <= 90 * 86_400_000
}

function sortItems(items: AgentDiscoveryItem[]): AgentDiscoveryItem[] {
  return [...items].sort((left, right) => right.score - left.score || right.stars - left.stars)
}

function formatKind(kind: DiscoveryKind): string {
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

function buildSkillDraftMarkdown(item: AgentDiscoveryItem, generatedAt: string): string {
  const reusableIdeas = item.reusableIdeas.length ? item.reusableIdeas : ['先阅读 README，确认是否存在可迁移的 Agent 能力。']
  const evidence = item.evidence.length ? item.evidence : item.scoreReasons
  const risks = item.risks.length ? item.risks : ['需要进一步验证真实工程价值。']
  const signals = item.readmeSignals.length ? item.readmeSignals : ['暂无 README 信号。']

  return [
    `# ${item.fullName} Skill 草案`,
    '',
    `- GitHub：${item.url}`,
    `- 类型：${formatKind(item.kind)}`,
    `- 建议动作：${formatAction(item.action)}`,
    `- 有效性：${formatValidity(item.validity)}`,
    `- 生成时间：${generatedAt}`,
    '',
    '## 为什么值得研究',
    '',
    item.usefulness,
    '',
    '## 可迁移能力',
    '',
    ...reusableIdeas.map((idea) => `- ${idea}`),
    '',
    '## 建议 Skill 雏形',
    '',
    `这个 Skill 可以围绕「${item.name}」提供的 ${formatKind(item.kind)} 能力，沉淀成 daily-code-agent 的研究或执行流程。`,
    '',
    '- 触发场景：当需要评估、复用或对比相似 Agent 能力时使用。',
    '- 输入：GitHub URL、README 摘要、当前日报系统的目标能力。',
    '- 输出：可迁移点、风险、验证步骤、是否值得进入实现。',
    '- 成功标准：能明确回答这个项目是否能改善日报生成、知识检索、工具调用、权限治理或工作流编排。',
    '',
    '## 已有证据',
    '',
    ...evidence.map((itemEvidence) => `- ${itemEvidence}`),
    '',
    '## README 信号',
    '',
    ...signals.map((signal) => `- ${signal}`),
    '',
    '## 风险与限制',
    '',
    ...risks.map((risk) => `- ${risk}`),
    '',
    '## 下一步',
    '',
    '- 阅读 README 和 examples，确认是否有可运行入口。',
    '- 判断能力是否能独立抽成 daily-code-agent 的模块或 Codex skill。',
    '- 若可迁移，补一份小型验证记录，避免只收藏不吸收。',
    '',
  ].join('\n')
}

function formatAction(action: DiscoveryAction): string {
  const labels: Record<DiscoveryAction, string> = {
    ignore: '先忽略',
    save: '先收藏',
    research: '继续研究',
    portable: '可迁移',
  }
  return labels[action]
}

function formatValidity(validity: DiscoveryValidity): string {
  const labels: Record<DiscoveryValidity, string> = {
    high: '高有效',
    medium: '需验证',
    low: '低优先',
  }
  return labels[validity]
}

function safeFileName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
}

async function readStore(config: AgentConfig): Promise<AgentDiscoveryStore> {
  try {
    return JSON.parse(await readFile(storePath(config), 'utf8')) as AgentDiscoveryStore
  } catch {
    return { items: [] }
  }
}

async function writeStore(config: AgentConfig, store: AgentDiscoveryStore): Promise<void> {
  await mkdir(join(config.dataDir, 'discoveries'), { recursive: true })
  await writeFile(storePath(config), JSON.stringify(store, null, 2), 'utf8')
}

function storePath(config: AgentConfig): string {
  return join(config.dataDir, 'discoveries', 'agent-discoveries.json')
}
