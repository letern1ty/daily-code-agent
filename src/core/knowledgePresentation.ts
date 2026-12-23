import { legacyCaptureConclusion, unknownOriginalQuestion } from './knowledgeCaptureExcerpt'
import type { KnowledgeContextItem } from './knowledgeContext'

export const KNOWLEDGE_CATEGORIES = ['bug', 'api', 'decision', 'guide', 'todo', 'note'] as const
export type KnowledgeCategory = typeof KNOWLEDGE_CATEGORIES[number]
export const KNOWLEDGE_CATEGORY_LABELS: Record<KnowledgeCategory, string> = {
  bug: '问题排查', api: '接口资料', decision: '技术方案', guide: '使用指南', todo: '待办事项', note: '知识笔记',
}
export interface KnowledgePresentation { title: string; summary: string; category: KnowledgeCategory; tags: string[] }
export interface KnowledgeDashboardItem extends KnowledgeContextItem { presentation: KnowledgePresentation }
interface Topic {
  when: (text: string) => boolean
  title: string
  category: KnowledgeCategory
  tags: string[]
}
const all = (text: string, ...patterns: RegExp[]) => patterns.every(pattern => pattern.test(text))
// 主题规则仅归纳正文已经出现的关系，不按记录ID或用户模糊追问生成标题。
const TOPICS: Topic[] = [
  { when: t => all(t, /Codex/i, /控制块|自动目标|自动续跑/, /哈希|sourceContentHash/), title: 'Codex 会话采集与观察计日', category: 'bug',
    tags: ['Codex', '会话采集', '来源核验'] },
  { when: t => all(t, /MCP/i, /Vault|obsidianVault/i, /隔离|同步/), title: 'MCP 隔离与知识视图同步', category: 'bug',
    tags: ['MCP', 'Vault', '运行隔离'] },
  { when: t => all(t, /来源/, /不可用|损坏|故障/, /唯一|残余/, /反馈|更正|撤出/), title: '知识来源故障时的纠错保护', category: 'bug',
    tags: ['自然语言纠错', '故障保护'] },
  { when: t => all(t, /注册表|registry/i, /旧配置|config.json|移除旧/, /跳过|采集/), title: '独立知识注册表的采集接入', category: 'bug',
    tags: ['会话采集', '注册表'] },
  { when: t => all(t, /统一入口/, /分域真源|统一记录链路/), title: '知识体系的统一入口与分域真源', category: 'decision',
    tags: ['统一入口', '分域真源'] },
  { when: t => all(t, /边界场景/, /顺畅|流畅|新聊天/), title: '知识体系的边界场景与使用流畅性', category: 'decision',
    tags: ['边界场景'] },
  { when: t => all(t, /自动分类/, /旧知识检索/, /自然语言纠错/), title: '新对话的分类、检索与纠错', category: 'decision',
    tags: ['自动分类', '旧知识检索', '自然语言纠错'] },
  { when: t => all(t, /新对话|新聊天/, /自动/, /试点|推广|接入/), title: '新对话自动记录的接入边界', category: 'decision',
    tags: ['新对话', '自动记录'] },
  { when: t => all(t, /知识库总览|知识库展示/, /Chroma/, /Markdown/), title: '知识库总览的展示与检索分工', category: 'note',
    tags: ['知识库总览', 'Chroma', 'Markdown'] },
  { when: t => all(t, /get_alert_info/, /MCP/), title: 'get_alert_info 的 MCP 接口说明', category: 'api',
    tags: ['MCP', '告警接口', 'mock'] },
  { when: t => all(t, /告警/, /Agent/, /模块分工|具体分工|协作过程/), title: '告警分析各模块的协作分工', category: 'decision',
    tags: ['模块分工', '告警分析'] },
  { when: t => all(t, /MCP/, /不再要求安装 Skill|不要求安装 Skill|统一做成 MCP/), title: 'MCP 统一接入的实现选择', category: 'decision',
    tags: ['MCP', 'Skill', '工具接入'] },
  { when: t => all(t, /MCP/, /Pi/, /Codex/, /选型|主要原因|查询能力/), title: 'Pi 与 Codex 共用 MCP 查询能力', category: 'decision',
    tags: ['MCP', 'Pi', 'Codex'] },
  { when: t => all(t, /Skill/, /MCP/, /排查方法|排查步骤|判断依据|方法标准化/, /工具|接口|查询/), title: 'Skill 与 MCP 的职责分工', category: 'decision',
    tags: ['Skill', 'MCP', '排查方法'] },
  { when: t => all(t, /Pi/, /选型|选择 Pi|选 Pi/, /框架|Agent|调查|基础能力/), title: 'Pi 框架的选型理由', category: 'decision',
    tags: ['Pi', '框架选型'] },
  { when: t => all(t, /严重程度|严重告警|优先级/, /调度|队列|通知/), title: '告警分级调度与通知优先级', category: 'decision',
    tags: ['告警分级', '任务调度'] },
  { when: t => all(t, /第四章|第四章：/, /第五章|第五章：/, /留存|存储/), title: '任务执行与通知规则的章节分工', category: 'note',
    tags: ['方案文档', '通知控制', '数据留存'] },
  { when: t => all(t, /告警/, /聚合|合并/, /通知|频控/), title: '告警聚合与通知控制', category: 'decision',
    tags: ['告警聚合', '通知控制'] },
  { when: t => all(t, /告警/, /队列|排队/, /并发|同时运行|并行/), title: '告警并发的队列与限流', category: 'decision',
    tags: ['任务队列', '并发控制'] },
  { when: t => all(t, /执行控制|状态跟踪|任务怎么运行/, /数据留存|数据保存|存储安排|日志与存储/), title: '任务执行与数据留存', category: 'decision',
    tags: ['执行控制', '数据留存'] },
  { when: t => all(t, /任务怎么管理|任务管理模块|跟踪处理状态/, /告警|调查/), title: '告警任务的状态与执行管理', category: 'decision',
    tags: ['任务管理', '执行控制'] },
  { when: t => /数据留存|首期留存范围/.test(t), title: '数据留存范围与保存安排', category: 'decision',
    tags: ['数据留存'] },
  { when: t => all(t, /RiG/, /钉钉/, /接收告警|告警通道/), title: 'RiG 告警接入与钉钉通知', category: 'decision',
    tags: ['RiG', '告警接入', '钉钉'] },
  { when: t => all(t, /配套共享材料|统一报告模板/, /证据引用|业务与仓库映射/), title: '报告模板与证据引用规范', category: 'guide',
    tags: ['报告模板', '证据引用', '仓库映射'] },
  { when: t => all(t, /告警/, /建设目标|第一项目标/, /Skill/, /分析/), title: '告警分析与排查经验沉淀', category: 'decision',
    tags: ['告警分析', 'Skill'] },
  { when: t => all(t, /领导|业务价值/, /方案|技术方案|交付/), title: '方案的汇报结构', category: 'note',
    tags: ['方案文档', '业务价值'] },
  { when: t => all(t, /知识库|知识体系/, /分域|新对话|对话记录|自动记录/), title: '知识库的对话记录与整理', category: 'decision',
    tags: ['知识整理', '对话记录'] },
  { when: t => /已补进|已同步|文档.*修订/.test(t) && /文档|本地 MD/.test(t), title: '方案文档的修订记录', category: 'note',
    tags: ['方案文档'] },
]
const CONCEPTS: Array<[RegExp, string]> = [
  [/MCP/i, 'MCP'], [/Skill/i, 'Skill'], [/\bPi\b/, 'Pi'], [/Codex/i, 'Codex'], [/GitLab/i, 'GitLab'],
  [/Chroma/i, 'Chroma'], [/Vault/i, 'Vault'], [/React/i, 'React'], [/TypeScript/i, 'TypeScript'],
  [/接口|\bAPI\b/i, '接口'], [/队列|排队/, '任务队列'], [/并发|限流/, '并发控制'], [/聚合|告警合并/, '告警聚合'],
  [/频控|通知控制|通知间隔/, '通知控制'], [/数据留存|数据保存/, '数据留存'], [/自然语言.*纠错|更正|撤出/, '自然语言纠错'],
  [/会话|对话记录|采集/, '会话采集'], [/知识库|知识体系/, '知识整理'], [/版本冲突|版本校验/, '版本校验'], [/文档|本地 MD|飞书/, '方案文档'],
  [/统一入口/, '统一入口'], [/分域/, '分域整理'], [/边界场景/, '边界场景'], [/流畅|顺畅/, '使用体验'],
  [/自动分类/, '自动分类'], [/旧知识检索/, '旧知识检索'], [/备份/, '备份'], [/试运行|试点/, '试运行'], [/Markdown/i, 'Markdown'],
]
const CANONICAL_TAGS: Record<string, string> = { mcp: 'MCP', skill: 'Skill', pi: 'Pi', codex: 'Codex', gitlab: 'GitLab',
  chroma: 'Chroma', vault: 'Vault', react: 'React', typescript: 'TypeScript' }
const TYPE_MAP: Record<string, KnowledgeCategory> = {
  bug: 'bug', bugs: 'bug', api: 'api', apis: 'api', decision: 'decision', decisions: 'decision',
  guide: 'guide', playbook: 'guide', todo: 'todo', todos: 'todo', note: 'note', notes: 'note',
}

/** 展示派生数据不落原库，不参与scope/project/有效性判断。 */
export function presentKnowledgeItem(item: KnowledgeContextItem): KnowledgeDashboardItem {
  const captured = item.source.kind === 'chroma' && item.verification !== 'user_corrected' ? legacyCaptureConclusion(item.text) : undefined
  const body = plainText(captured ?? item.text)
  if (!body && item.verification !== 'user_corrected' && item.goal?.trim()) return presentRequest(item)
  // 即使调用方错误地带来旧hint，已更正内容也必须从当前正文重新归纳。
  const hints = item.verification === 'user_corrected' ? undefined : item.presentationHints
  const topic = TOPICS.find(candidate => candidate.when(body))
  const hintedCategory = hints?.type ? TYPE_MAP[hints.type.trim().toLowerCase()] : undefined
  const category = hintedCategory ?? topic?.category ?? inferCategory(body)
  const contentTags = CONCEPTS.filter(([pattern]) => pattern.test(body)).map(([, label]) => label)
  const metadataTags = Array.isArray(hints?.tags) ? hints.tags : typeof hints?.tags === 'string' ? hints.tags.split(/[,，;；\n]/) : []
  const supportedTopicTags = (topic?.tags ?? []).filter(tag => body.toLocaleLowerCase().includes(tag.toLocaleLowerCase()))
  const tags = uniqueTags([...metadataTags, ...supportedTopicTags, ...contentTags]).slice(0, 8)
  if (!tags.length) tags.push(fallbackTag(item.project, category))
  const hintedTitle = hints?.title && plainText(hints.title)
  const title = hintedTitle && suitableTitle(hintedTitle) ? hintedTitle : topic?.title ?? fallbackTitle(body, item.project, category, tags)
  const boundary = topic?.title === '新对话自动记录的接入边界' ? body.split(/[；。]/).find(part => /还需要|试点后|推广/.test(part))?.trim() : undefined
  const summaryText = boundary ? `原记录提到：${boundary}` : summarize(body)
  const summary = clamp((captured === undefined ? '' : unknownOriginalQuestion) + summaryText, 100)
  return { ...item, ...(item.verification === 'user_corrected' ? { presentationHints: undefined } : {}), presentation: { title: clamp(title, 32), summary, category, tags } }
}

/** 仅空回答且未更正时，可把有效用户请求归纳成待办，不捏造助手结论。 */
function presentRequest(item: KnowledgeContextItem): KnowledgeDashboardItem {
  const request = plainText(item.goal!)
  const isPilotPlan = all(request, /备份/, /Codex/, /记录/, /工作/, /个人/, /试运行/)
  const tags = uniqueTags(CONCEPTS.filter(([pattern]) => pattern.test(request)).map(([, label]) => label)).slice(0, 8)
  if (!tags.length) tags.push(fallbackTag(item.project, 'todo'))
  const title = isPilotPlan ? '知识体系试运行安排' : `${fallbackTag(item.project, 'todo')}的后续任务`
  return { ...item, presentation: { title: clamp(title, 32), category: 'todo', tags,
    summary: clamp(`用户要求（尚无回答记录）：${request}`, 100) } }
}
function fallbackTag(project: string, category: KnowledgeCategory) {
  return project && project !== '通用' && [...project].length <= 60 ? project : KNOWLEDGE_CATEGORY_LABELS[category]
}

function inferCategory(body: string): KnowledgeCategory {
  if (/^(?:待办|后续任务|下一步|TODO)[:：\s]|(?:需要|请)完成.{0,20}(?:之后|后续)/i.test(body)) return 'todo'
  if (/修复|报错|异常|故障|白屏|漏采|卡住|\b(?:error|bug)\b|\b(?:404|500|502|503)\b/i.test(body)) return 'bug'
  if (/接口|参数|返回值|错误码|请求路径|\b(?:GET|POST|PUT|DELETE|API)\b/i.test(body)) return 'api'
  if (/选型|技术方案|采用|决策|权衡|实现方式|架构/.test(body)) return 'decision'
  if (/步骤|使用方法|使用方式|操作指南|如何配置|安装|使用教程/.test(body)) return 'guide'
  return 'note'
}
function uniqueTags(values: string[]) {
  const tags: string[] = []; const seen = new Set<string>()
  for (const value of values) {
    const cleaned = value.trim().replace(/^#+/, '').trim()
    const key = cleaned.toLocaleLowerCase()
    const tag = CANONICAL_TAGS[key] ?? cleaned
    if (!tag || [...tag].length > 60 || /[\r\n\0]/.test(tag) || seen.has(key)) continue
    seen.add(key); tags.push(tag)
  }
  return tags
}
function plainText(value: string) {
  return value.replace(/\[([^\]]+)\]\([^)]*(?:\)|$)/g, '$1').replace(/https?:\/\/[^\s)]+/g, '')
    .replace(/\/Users\/[^\s)]+/g, '').replace(/[`*#>|]/g, '').replace(/\s+/g, ' ').trim()
}
function suitableTitle(value: string) {
  return [...value].length >= 4 && [...value].length <= 32 && !/[？?]|怎么|如何|为什么|怎样|能否|是否|好像|[a-f0-9]{16,}/i.test(value) &&
    !/^(?:\d{4}[-年]\d{1,2}|请|帮我|怎么|如何|能不能|是否|这一块|这个|那个|你这个)/.test(value)
}
function fallbackTitle(body: string, project: string, category: KnowledgeCategory, tags: string[]) {
  if (/飞书|文档|本地 MD|章节|修订/.test(body)) return '方案文档的修订记录'
  const heading = body.split(/[。！？；\n]/).map(sentence => sentence.trim()).find(sentence => suitableTitle(sentence) &&
    !/^(?:我|已|是|对[，,]|可以|需要|建议|这里|有关系|上一版|这部分)/.test(sentence))
  if (heading) return heading
  const focus = tags.find(tag => [...tag].length <= 16)
  if (focus) return `${focus}的${KNOWLEDGE_CATEGORY_LABELS[category]}`
  const label = project !== '通用' && [...project].length <= 18 ? project : '通用知识'
  return `${label}的${KNOWLEDGE_CATEGORY_LABELS[category]}`
}
function summarize(body: string) {
  if (!body) return '当前记录没有可阅读的正文。'
  const sentences = body.split(/(?<=[。！？；])\s*/).map(sentence => sentence.trim()).filter(Boolean)
  const useful = sentences.filter(sentence => !/^(?:我看了|我查了|是[，,]|对[，,]|有关系|可以[，,])/.test(sentence))
  return (useful.length ? useful : sentences).slice(0, 2).join(' ')
}
function clamp(value: string, limit: number) {
  const chars = [...value]
  return chars.length <= limit ? value : chars.slice(0, limit - 1).join('') + '…'
}
