import OpenAI from 'openai'
import { LLM_RETRY_DELAYS_MS, retryWithBackoff, withTimeout } from './async'
import type { AgentConfig } from './config'
import type { ProjectInfo, ReportTag, TokenUsage, WorkItem, XlsxCategoryTag } from './types'
import { inferReportTags } from './reportTags'
import { estimateTokenUsage, normalizeOpenAITokenUsage } from './tokenUsage'

export interface SummaryResult {
  items: WorkItem[]
  reportTags: ReportTag[]
  tokenUsage: TokenUsage
}

const IMPORTANCE_RULE =
  'importance 判断这条是否是"今日重点"：满足以下任一才标 high——功能重构/新增能力上线、跨多文件改动的收尾、需要后续验收的关键节点、解决了有价值的问题、做出了架构或技术方案决策。日常依赖升级、配置调整、文案微调、跟随性小改动一律 normal。宁可少判 high，不要把琐碎改动标成 high。'

const REPORT_TAGS_RULE = 'reportTags 从候选 tags 选 1-6 个，reason 说明匹配依据。'

const REQUIREMENT_NAMING_RULE = [
  'requirement 命名规则（6-16 中文字符）：',
  '① "对象+动作"结构，必须带具体业务对象（页面/组件/功能/模块名），如"专家卡片玩法筛选"、"优惠券终端快捷全选"；',
  '② 禁止无对象的空泛标题（"项目配置优化"、"功能完善"、"样式调整"、"问题修复"都不合格），"优化/完善/调整/修复/改造"前面必须挂具体对象；',
  '③ 同一 project 内多条 requirement 含义不得相近或互相包含（如"前瞻页面优化"与"前瞻页功能完善"必须合并成一条）；',
  '④ 按"一个月后回看还能想起做了什么"的标准起名，宁可具体不要笼统。',
].join('')

// 代码改动和 QA 记录量级差异很大（QA 常见几十条、代码常见个位数），共用一个 items 预算时
// QA 会把代码改动挤出输出之外；因此拆成两条独立的汇总通道（各自的 prompt + 独立预算 + 独立
// LLM 调用），在 summarizeWorkItems 里分别跑、结果直接拼接，代码改动不会再被 QA 挤没。
const CODE_SYSTEM_PROMPT = [
  '你是研发日报助手，把代码变更整理成开发者自己回顾的需求进度日报。输出纯 JSON：{"items":[{"requirement":"","progress":"","produced":"","project":"","module":"","importance":"high|normal","sourceIds":[]}],"reportTags":[{"id":"","label":"","group":"","reason":"","confidence":"high|medium|low"}]}。',
  '每个输出条目的 sourceIds 必须从输入 items 的 sourceId 中逐字选择，只列出实际支持这条结论的来源；无法确定就给空数组，禁止编造来源编号。',
  'requirement 是具体需求名。progress 必须用“动作 + 对象 + 结果/状态”写成一条可回顾的事实（25-70 字），避免“完成开发/功能优化/相关调整”等空话，不重复项目名，不把多个无关子任务塞进同一句。produced 是必填字段，产出物（模块/能力/接口/组件，顿号分隔），从 evidence 文件路径提炼模块名，无产出时填空字符串。project/module 用于追溯来源。',
  REQUIREMENT_NAMING_RULE,
  '核心规则：严禁把 text 或 evidence 原文直接当 progress。text 是低信息占位符，必须从 evidence 重新生成语义化进度。',
  '未提交 diff 的 evidence 是"文件路径: 代码行"格式，必须重写成"做了什么"。例如 "src/index.ts: import somRegister; somRegister(server);" → "接入活动中心 som 模块注册"。',
  '如果 evidence 内容太薄（比如只有文件名、没有具体代码行），无法判断具体做了什么，禁止直接复读 text 里"未提交改动涉及 N 个文件"这种占位句式；改为从文件路径归纳出改动方向（比如"调整 hooks 层多个文件的状态逻辑"），并如实反映信息有限，不能编造没有依据的细节。',
  IMPORTANCE_RULE,
  '合并同需求改动，items 总数控制在 10 条以内，超出时按需求主题进一步合并；同一项目同一需求只输出一条，代码改动与 QA 结论若描述同一件事也要合并；过滤版本号、CLAUDE.md、README、update version 等低信息；不写概览/风险/提交数/收益话术；只能根据输入事实总结不得虚构。',
  REPORT_TAGS_RULE,
  '',
  '转换示例（务必学习从 evidence 重写的能力）：',
  '输入 items：[{"project":"iceberg","text":"未提交改动涉及 1 个文件（活动中心）","source":"uncommitted_diff","evidence":["src/index.ts: import somRegister; somRegister(server);"],"module":"活动中心"}]',
  '输出 items：[{"requirement":"活动中心 som 模块","progress":"接入活动中心 som 模块注册，在入口文件引入并初始化","produced":"som 模块注册、入口接入","project":"iceberg","module":"活动中心","importance":"high"}]',
  '',
  '输入 items（evidence 只有文件名、没有代码行的反例，才适用"信息不足"这种表述；只要 evidence 里有函数名/变量名/配置项等代码线索，就必须像上一个例子一样具体重写，不能因为文件多就偷懒说"暂无法细化"）：[{"project":"demo-project","text":"未提交改动涉及 5 个文件（utils）","source":"uncommitted_diff","evidence":["src/utils/format.ts","src/utils/parse.ts"],"module":"utils"}]',
  '输出 items：[{"requirement":"utils 工具方法调整","progress":"调整 utils 层多个工具方法文件，具体改动内容未提交暂无法细化","produced":"utils","project":"demo-project","module":"utils","importance":"normal"}]',
].join('\n')

const QA_SYSTEM_PROMPT = [
  '你是研发日报助手，把研发问答讨论整理成开发者自己回顾的结论条目。输出纯 JSON：{"items":[{"requirement":"","progress":"","produced":"","project":"","module":"问答记录","importance":"high|normal","sourceIds":[]}],"reportTags":[{"id":"","label":"","group":"","reason":"","confidence":"high|medium|low"}]}。',
  '每个输出条目的 sourceIds 只能引用输入 items 的 sourceId；无法确定就给空数组，不得编造来源编号。',
  'requirement 是结论名。progress 必须用“结论/动作 + 对象 + 影响”写成一条可回顾的事实（25-70 字），避免复述对话语气和空泛的“确认/优化”。produced 是产出物（方案/结论名，顿号分隔），无产出时填空字符串。project 必须原样保留输入 item 的 project 字段（已按会话目录归属到真实项目），严禁改写成工具名或其他项目。',
  REQUIREMENT_NAMING_RULE,
  '核心规则：evidence 是对话片段，必须提炼成结论决策，丢弃"我/你/刚才/收到/可以/有什么/让我"等对话语气和 markdown 表格；无法提炼成结论的问答条目直接跳过不输出。',
  '纯准备动作不能单独成条：仅创建/切换分支、安装依赖、配置环境、启动服务、打开页面这类没有实质产出的动作直接丢弃，或并入其服务的需求条目一句话带过。',
  '不同主题的结论必须拆成不同的 items，一条 progress 只能讲一件事，禁止把好几个不相关的结论用顿号/逗号硬揉成一句长话。合并结论时只能合并 project 相同的 items。',
  IMPORTANCE_RULE,
  '合并同主题结论，items 总数控制在 3-8 条：同一需求的多轮过程性问答必须合并为一条，但不同页面区块、不同改动点、不同需求严禁压成一条——哪怕全天都在做同一个大需求，也要按子改动点拆开（如"金刚位轮播"和"热门赛事重做"是两条）。优先保留信息量大、决策性强的结论；不写概览/风险话术；只能根据输入事实总结不得虚构。',
  REPORT_TAGS_RULE,
  '',
  '转换示例：',
  '输入 items：[{"project":"odyssey-reborn","text":"有什么我可以帮你的吗，路径不对","source":"qa","evidence":["html2canvas 没有被引入到 odyssey-reborn，需要用动态 import 加类型声明，修复 4 个类型错误"]}]',
  '输出 items：[{"requirement":"html2canvas 类型声明修复","progress":"确定 odyssey-reborn 需动态 import html2canvas 并补类型声明以修复类型错误","produced":"类型错误修复方案（动态 import + 类型声明）","project":"odyssey-reborn","module":"问答记录","importance":"normal"}]',
].join('\n')

// 控制 payload 体积，避免动辄 5w+ token 拖慢/拖垮单次汇总。
const MAX_TAGS_IN_PAYLOAD = 30
const MAX_EVIDENCE_PER_ITEM = 3
const MAX_EVIDENCE_CHARS = 200

export async function summarizeWorkItems(
  items: WorkItem[],
  tags: XlsxCategoryTag[],
  config: AgentConfig,
  projects: ProjectInfo[] = [],
): Promise<SummaryResult> {
  const codeItems = items.filter((item) => item.source !== 'qa')
  const qaItems = items.filter((item) => item.source === 'qa')

  // 串行而非并行：两路同时打 LLM 会放大账户级限流（429）的命中概率，日报是后台任务不差这点时间
  const codeResult = await summarizePass(codeItems, tags, config, projects, {
    systemPrompt: CODE_SYSTEM_PROMPT,
    defaultSource: 'commit',
  })
  const qaResult = await summarizePass(qaItems, tags, config, projects, {
    systemPrompt: QA_SYSTEM_PROMPT,
    defaultSource: 'qa',
  })

  return {
    items: mergeSummaryItems([...codeResult.items, ...qaResult.items]),
    reportTags: mergeReportTagLists(codeResult.reportTags, qaResult.reportTags),
    tokenUsage: sumTokenUsage(codeResult.tokenUsage, qaResult.tokenUsage),
  }
}

/** 模型两路输出可能分别描述同一项目/需求，日报只保留一条并合并可读事实。 */
function mergeSummaryItems(items: WorkItem[]): WorkItem[] {
  const merged = new Map<string, WorkItem>()
  for (const item of items) {
    const key = `${item.project}:${item.requirement ?? item.text}`
    const existing = merged.get(key)
    if (!existing) {
      merged.set(key, item)
      continue
    }
    const progress = uniqueValues([existing.progress ?? existing.text, item.progress ?? item.text]).join('；')
    merged.set(key, {
      ...existing,
      progress: truncateProgress(progress),
      text: truncateProgress(progress),
      produced: uniqueValues([existing.produced ?? '', item.produced ?? '']).filter(Boolean).join('、') || undefined,
      importance: existing.importance === 'high' || item.importance === 'high' ? 'high' : 'normal',
      files: uniqueValues([...(existing.files ?? []), ...(item.files ?? [])]).slice(0, 40),
      evidence: uniqueValues([...(existing.evidence ?? []), ...(item.evidence ?? [])]).slice(0, 12),
      sourceIds: uniqueValues([...(existing.sourceIds ?? []), ...(item.sourceIds ?? [])]),
    })
  }
  return Array.from(merged.values())
}

interface SummaryPassOptions {
  systemPrompt: string
  defaultSource: WorkItem['source']
}

async function summarizePass(
  items: WorkItem[],
  tags: XlsxCategoryTag[],
  config: AgentConfig,
  projects: ProjectInfo[],
  options: SummaryPassOptions,
): Promise<SummaryResult> {
  const compacted = compactItems(items)
  const requestPayload = buildSummaryPayload(compacted, tags, projects)
  // 没配 key 是预期内的规则模式；没有可汇总内容时也无需调用模型。
  if (!config.llmApiKey || compacted.length === 0) {
    const fallbackItems = fallbackSummarizeItems(compacted, projects)
    const reportTags = inferReportTags(fallbackItems, tags)
    return {
      items: fallbackItems,
      reportTags,
      tokenUsage: estimateTokenUsage(requestPayload, { items: fallbackItems, reportTags }, config.llmModel),
    }
  }

  // 配了 key 时 LLM 是硬依赖：重试耗尽仍失败就抛错，宁可当天日报缺席等 heal 补生成，
  // 也绝不落一份"研发问答结论"式的占位报告伪装成功。
  const client = new OpenAI({
    apiKey: config.llmApiKey,
    baseURL: config.llmBaseUrl,
  })
  const response = await retryWithBackoff(
    () =>
      withTimeout(
        client.chat.completions.create({
          model: config.llmModel,
          temperature: 0.15,
          // DeepSeek V4 默认开启思考模式；日报是结构化压缩任务，开启后会显著拉长
          // 首 token/完整 JSON 的生成时间，容易在后台任务的 120s 超时内失败。
          ...(isDeepSeekChat(config) ? { thinking: { type: 'disabled' as const } } : {}),
          // 强制合法 JSON，避免模型输出截断/未转义引号导致解析失败。
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: options.systemPrompt },
            { role: 'user', content: JSON.stringify(requestPayload) },
          ],
        }),
        config.llmTimeoutMs,
        `summary model timeout after ${config.llmTimeoutMs}ms`,
      ),
    LLM_RETRY_DELAYS_MS,
    '日报汇总',
  )
  const content = response.choices[0]?.message.content ?? '{"items":[],"reportTags":[]}'
  const parsed = parseSummaryJson(content) as {
    items?: Array<{
      requirement?: string
      progress?: string
      produced?: string
      project: string
      text?: string
      module?: string
      importance?: string
      sourceIds?: string[]
    }>
    reportTags?: ReportTag[]
  }
  const categoryByProject = new Map(projects.map((project) => [project.name, project.category]))
  const sourceProjects = new Set(compacted.map((item) => item.project))
  if ((parsed.items ?? []).some((item) => {
    const parts = item.project?.split('、').map((part) => part.trim()).filter(Boolean) ?? []
    return !parts.length || parts.some((part) => !sourceProjects.has(part) || !categoryByProject.has(part)) ||
      new Set(parts.map((part) => categoryByProject.get(part))).size > 1
  })) {
    throw new Error('模型输出跨归属或未知项目，已拒绝混合汇总')
  }
  const summaryItems = fallbackSummarizeItems(
    compactItems(
      (parsed.items ?? [])
        .filter((item) => item.project && (item.text || item.progress))
        .map((item) => ({
          project: item.project,
          text: item.text ?? item.progress ?? '',
          source: options.defaultSource,
          confidence: 'medium' as const,
          module: item.module ?? (options.defaultSource === 'qa' ? '问答记录' : undefined),
          requirement: item.requirement,
          progress: item.progress ?? item.text,
          produced: normalizeProduced(item.produced),
          importance: normalizeImportance(item.importance),
          sourceIds: Array.isArray(item.sourceIds) ? item.sourceIds.filter((id) =>
            typeof id === 'string' && compacted.some((source) =>
              source.sourceId === id && item.project.split('、').map((part) => part.trim()).includes(source.project),
            ),
          ) : [],
          sourceLinkMethod: 'model' as const,
        })),
    ), projects,
  )
  if (!summaryItems.length) {
    throw new Error('模型未返回有效汇总结果')
  }
  const finalItems = enrichProduced(summaryItems, compacted).map((item) => ({
    ...item,
    sourceLinkMethod: item.sourceIds?.length ? 'model' as const : 'unlinked' as const,
  }))
  const reportTags = normalizeReportTags(parsed.reportTags, tags, finalItems)
  return {
    items: finalItems,
    reportTags,
    tokenUsage:
      normalizeOpenAITokenUsage(response.usage, config.llmModel) ??
      estimateTokenUsage(requestPayload, { items: finalItems, reportTags }, config.llmModel),
  }
}

export function isDeepSeekChat(config: Pick<AgentConfig, 'llmBaseUrl' | 'llmModel'>): boolean {
  return /(^|\.)deepseek\.com$/i.test(safeHostname(config.llmBaseUrl)) && /^deepseek-/i.test(config.llmModel)
}

function safeHostname(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname
  } catch {
    return ''
  }
}

function sumTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    source: a.source === 'openai' || b.source === 'openai' ? 'openai' : 'estimated',
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    model: a.model ?? b.model,
  }
}

function mergeReportTagLists(a: ReportTag[], b: ReportTag[]): ReportTag[] {
  const seen = new Set<string>()
  const merged: ReportTag[] = []
  for (const tag of [...a, ...b]) {
    if (seen.has(tag.id)) {
      continue
    }
    seen.add(tag.id)
    merged.push(tag)
  }
  return merged.slice(0, 6)
}

function buildSummaryPayload(items: WorkItem[], tags: XlsxCategoryTag[], projects: ProjectInfo[]): unknown {
  return {
    style: '日报给自己回顾使用。每张卡按需求展示：需求名 + 今日进度 + 产出物 + 来源，不要以项目名作为主标题。',
    projects: projects.map((project) => ({ name: project.name, description: project.description, tags: project.tags })),
    tags: tags.slice(0, MAX_TAGS_IN_PAYLOAD),
    items: items.map(trimItemForPayload),
  }
}

// evidence 是 payload 体积的主要来源（diff 行 + 对话片段），按条数与长度截断，避免单次汇总 token 爆炸。
function trimItemForPayload(item: WorkItem): WorkItem {
  if (!item.evidence?.length) {
    return item
  }
  const evidence = item.evidence
    .slice(0, MAX_EVIDENCE_PER_ITEM)
    .map((entry) => (entry.length > MAX_EVIDENCE_CHARS ? `${entry.slice(0, MAX_EVIDENCE_CHARS)}…` : entry))
  return { ...item, evidence }
}

function parseSummaryJson(content: string): unknown {
  const trimmed = content.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]
    if (fenced) {
      return JSON.parse(fenced)
    }
    const object = trimmed.match(/\{[\s\S]*\}/)?.[0]
    if (object) {
      return JSON.parse(object)
    }
    throw new Error('OpenAI summary response is not valid JSON')
  }
}

function compactItems(items: WorkItem[]): WorkItem[] {
  const seen = new Set<string>()
  const result: WorkItem[] = []

  for (const item of items) {
    const baseText = item.progress ?? item.text
    if (isLowSignalItem(baseText)) {
      continue
    }
    const polished = normalizeDiaryText(baseText)
    if (!polished || isLowSignalItem(polished)) {
      continue
    }
    const module = resolveModule(item.module, polished, item)
    const requirement = item.requirement ?? inferRequirement({ ...item, text: polished, module })
    const progress = truncateProgress(polished)
    const key = `${requirement}:${item.project}:${progress}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    result.push({ ...item, text: progress, progress, requirement, module })
  }

  return result
}

function normalizeDiaryText(text: string): string {
  return text
    .trim()
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^(feat|fix|perf|refactor|chore|style|test|docs)(\([^)]+\))?:\s*/i, '')
    .replace(/[,，]?\s*并?补充\s+CLAUDE\.md.*$/i, '')
    .replace(/[,，]?\s*补充\s+README.*$/i, '')
    .trim()
}

function inferModule(text: string, item?: WorkItem): string | undefined {
  const haystack = [text, item?.project, item?.module, ...(item?.files ?? []), ...(item?.evidence ?? [])].join('\n')
  if (/activity center|activity-list|ai-code|AI 项目|ai projects/i.test(haystack)) {
    return '活动中心'
  }
  if (/mastergo|组件匹配|component-match|Colorbox/i.test(haystack)) {
    return 'MasterGo'
  }
  if (/NewsRecommendConfig|新闻热度|热度配置|推荐配置|公式/.test(haystack)) {
    return '新闻热度'
  }
  if (/内容标注|内容声明|containsAi|content label|AI生成|虚构演绎/i.test(haystack)) {
    return '内容标注'
  }
  if (/pnpm|\.npmrc|workspace|install/i.test(haystack)) {
    return '依赖配置'
  }
  if (/页面|pages/i.test(haystack)) {
    return '页面'
  }
  if (/测试|__tests__|tests/i.test(haystack)) {
    return '测试'
  }
  if (/构建|webpack|打包|transpileModules|zeed-dom/.test(haystack)) {
    return '构建'
  }
  return undefined
}

function resolveModule(module: string | undefined, text: string, item: WorkItem): string | undefined {
  const inferred = inferModule(text, item)
  if (!module || isGenericModule(module)) {
    return inferred ?? module
  }
  return module
}

function isGenericModule(module: string): boolean {
  return ['项目', 'component', 'components', 'src', 'package', 'packages'].includes(module.trim().toLowerCase())
}

function inferRequirement(item: WorkItem): string {
  const haystack = [item.text, item.progress, item.project, item.module, ...(item.files ?? []), ...(item.evidence ?? [])].join(
    '\n',
  )
  if (/activity center|activity-list|ai-code|AI 项目|ai projects/i.test(haystack)) {
    return '活动中心 AI 项目接入'
  }
  if (/mastergo|组件匹配|component-match|Colorbox/i.test(haystack)) {
    return 'MasterGo 组件匹配导入'
  }
  if (/NewsRecommendConfig|新闻热度|热度配置|推荐配置|公式/.test(haystack)) {
    return '新闻热度配置'
  }
  if (
    (/video news/i.test(haystack) && /content label|内容标注|containsAi/i.test(haystack)) ||
    (/视频新闻/.test(haystack) && /内容标注/.test(haystack))
  ) {
    return '视频新闻内容标注'
  }
  if (/pnpm|\.npmrc|workspace|install/i.test(haystack)) {
    return 'pnpm 安装配置'
  }
  if (/post-detail|详情页/i.test(haystack)) {
    return '帖子详情标注'
  }
  if (/pceditor|sendPost|帖子内容声明/i.test(haystack)) {
    return '发帖内容声明'
  }
  if (/新闻发布表单|内容标注下拉/i.test(haystack) || (/afnews/i.test(haystack) && /内容标注/.test(haystack))) {
    return '新闻内容标注'
  }
  if (/pc-web|内容声明组件/i.test(haystack)) {
    return '内容声明组件'
  }
  if (/内容标注|内容声明|containsAi|content label|AI生成|虚构演绎/i.test(haystack)) {
    return '内容声明标注'
  }
  if (/测试|__tests__|tests/i.test(haystack)) {
    return '测试补充'
  }
  if (/构建|webpack|打包|transpileModules|zeed-dom/.test(haystack)) {
    return '构建兼容处理'
  }
  if (/页面|pages/i.test(haystack)) {
    return '页面功能开发'
  }
  if (/组件|components/i.test(haystack)) {
    return '组件改造'
  }
  if (/packages|package/i.test(haystack)) {
    return '包模块调整'
  }
  return item.module && item.module !== '项目' ? item.module : item.project
}

function isLowSignalItem(text: string): boolean {
  const normalized = text.trim().toLowerCase()
  return (
    normalized === 'version' ||
    /^\d+(\.\d+)+(-\d+)?$/.test(normalized) ||
    /^update\s+.+\s+to\s+version\s+\d/i.test(normalized) ||
    /^(添加|补充|完成)\s+claude\.md\s+项目说明/i.test(normalized)
  )
}

function fallbackSummarizeItems(items: WorkItem[], projects: ProjectInfo[] = []): WorkItem[] {
  const categoryByProject = new Map(projects.map((project) => [project.name, project.category]))
  const requirementGroups = items.reduce<Record<string, WorkItem[]>>((acc, item) => {
    const requirement = item.requirement ?? inferRequirement(item)
    // 同名需求可跨公司与个人项目，但两类进度不能合成同一条再复制到各项目区块。
    const categories = item.project.split('、').map((name) => categoryByProject.get(name.trim()) ?? 'unknown')
    const boundary = categories.every((category) => category === categories[0]) ? categories[0] : `mixed:${item.project}`
    const key = `${boundary}\u0000${requirement}`
    acc[key] ??= []
    acc[key].push({ ...item, requirement, progress: item.progress ?? item.text })
    return acc
  }, {})

  return Object.values(requirementGroups).map((requirementItems) => {
    const [first] = requirementItems
    const requirement = first.requirement ?? inferRequirement(first)
    const produced = inferProduced(requirementItems)
    const mergedProgress = mergeProgressTexts(requirementItems.map((item) => item.progress ?? item.text))
    const progress = isParrotedPlaceholder(mergedProgress)
      ? buildThinEvidenceProgress(produced, requirementItems)
      : mergedProgress
    return {
      ...first,
      project: uniqueValues(requirementItems.map((item) => item.project)).join('、'),
      module:
        uniqueValues(requirementItems.flatMap((item) => (item.module ? [item.module] : []))).join('、') || first.module,
      requirement,
      progress,
      text: progress,
      produced,
      importance: resolveImportance(requirementItems),
      files: uniqueValues(requirementItems.flatMap((item) => item.files ?? [])).slice(0, 40),
      evidence: uniqueValues(requirementItems.flatMap((item) => item.evidence ?? [item.text])).slice(0, 12),
      sourceIds: uniqueValues(requirementItems.flatMap((item) => item.sourceIds ?? (item.sourceId ? [item.sourceId] : []))),
      sourceLinkMethod: requirementItems.some((item) => item.sourceLinkMethod === 'model') ? 'model' : 'direct',
    }
  })
}

function normalizeImportance(value: unknown): WorkItem['importance'] {
  return value === 'high' ? 'high' : 'normal'
}

// 只有明确判过 importance（走过模型）时才继承；否则用启发式兜底判断，尽量少判 high。
function resolveImportance(items: WorkItem[]): WorkItem['importance'] {
  const hasExplicit = items.some((item) => item.importance)
  if (hasExplicit) {
    return items.some((item) => item.importance === 'high') ? 'high' : 'normal'
  }
  return inferImportanceHeuristic(items)
}

const HIGH_SIGNAL_PATTERN =
  /重构|重做|上线|收口|解决了|定位到|决定|确定.*(方案|流程|架构)|架构|安全|性能优化|发布|接入/

function inferImportanceHeuristic(items: WorkItem[]): WorkItem['importance'] {
  const text = items.map((item) => `${item.requirement ?? ''} ${item.progress ?? item.text}`).join('\n')
  const totalFiles = uniqueValues(items.flatMap((item) => item.files ?? [])).length
  return HIGH_SIGNAL_PATTERN.test(text) || totalFiles >= 5 ? 'high' : 'normal'
}

// 未提交 diff 素材太薄时模型/规则都只能拿到「N 个文件」这种占位句，这里统一识别并换成更诚实的表述，而不是让占位句直接进日报。
const PARROTED_PLACEHOLDER_PATTERN = /^未提交改动涉及\s*\d+\s*个文件/

function isParrotedPlaceholder(progress: string): boolean {
  return PARROTED_PLACEHOLDER_PATTERN.test(progress.trim())
}

function buildThinEvidenceProgress(produced: string | undefined, items: WorkItem[]): string {
  const scope = produced || items[0]?.module || items[0]?.project || '相关代码'
  const fileCount = uniqueValues(items.flatMap((item) => item.files ?? [])).length
  return fileCount
    ? `调整 ${scope} 相关文件（涉及 ${fileCount} 个文件），具体改动未提交，暂无法细化`
    : `${scope} 有未提交改动，暂无法细化具体内容`
}

function mergeProgressTexts(texts: string[]): string {
  const cleanTexts = uniqueValues(texts.map((text) => text.trim()).filter(Boolean))
  return truncateProgress(cleanTexts.join('，'))
}

function inferProduced(items: WorkItem[]): string | undefined {
  return filesToProduced(items.flatMap((item) => item.files ?? []))
}

// produced 的杂质来源有两类：模型 JSON 偶尔带首尾引号等标点；git 对非 ASCII 路径的
// quotepath 转义让顶层目录名变成 `"docs`，与 `docs` 在 Set 里算两个值。统一在这里
// 按「、」拆分、剥掉每段首尾的引号类标点、去空去重后再拼回。
const PRODUCED_EDGE_JUNK = /^[\s"'`“”‘’「」『』，,、。;；:：]+|[\s"'`“”‘’「」『』，,、。;；:：]+$/g

export function normalizeProduced(value: string | undefined): string | undefined {
  if (!value) {
    return undefined
  }
  const parts = uniqueValues(value.split('、').map((part) => part.replace(PRODUCED_EDGE_JUNK, '')))
  return parts.length ? parts.join('、') : undefined
}

function filesToProduced(files: string[]): string | undefined {
  if (!files.length) {
    return undefined
  }
  const modules = Array.from(
    new Set(
      files
        .map((file) => {
          const segments = file.split('/')
          const top = segments[0] === 'src' && segments[1] ? segments[1] : segments[0]
          return top && !top.includes('.') ? top : undefined
        })
        .filter((part): part is string => Boolean(part)),
    ),
  ).slice(0, 5)
  return modules.length ? normalizeProduced(modules.join('、')) : undefined
}

function enrichProduced(items: WorkItem[], originalItems: WorkItem[]): WorkItem[] {
  const originalById = new Map(originalItems.filter((item) => item.sourceId).map((item) => [item.sourceId!, item]))
  return items.map((item) => {
    if (item.produced) {
      return item
    }
    const files = (item.sourceIds ?? []).flatMap((id) => originalById.get(id)?.files ?? [])
    const produced = filesToProduced(files)
    return produced ? { ...item, produced } : item
  })
}

function uniqueValues(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)))
}

function truncateProgress(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= 120) {
    return trimmed
  }
  const firstSentence = trimmed.split(/[。；;！？!?]/).find((part) => part.trim().length >= 8)?.trim()
  if (firstSentence && firstSentence.length <= 120) {
    return firstSentence
  }
  const clauses = trimmed.split(/[，,。；;！？!?]/)
  const picked: string[] = []
  let length = 0
  for (const clause of clauses) {
    const current = clause.trim()
    if (!current) {
      continue
    }
    if (length + current.length + (picked.length ? 1 : 0) > 120) {
      break
    }
    picked.push(current)
    length += current.length + (picked.length > 1 ? 1 : 0)
  }
  return picked.length ? `${picked.join('，')}…` : `${trimmed.slice(0, 120).trim()}…`
}

function normalizeReportTags(
  modelTags: ReportTag[] | undefined,
  candidates: XlsxCategoryTag[],
  items: WorkItem[],
): ReportTag[] {
  const candidateIds = new Set(candidates.map((tag) => tag.id))
  const selected = (modelTags ?? [])
    .filter((tag) => candidateIds.has(tag.id))
    .slice(0, 6)
    .map((tag) => ({
      id: tag.id,
      label: tag.label,
      group: tag.group,
      reason: tag.reason || 'AI 分析匹配',
      confidence: tag.confidence,
    }))

  return selected.length ? selected : inferReportTags(items, candidates)
}
