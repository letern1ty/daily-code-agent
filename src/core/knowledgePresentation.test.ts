import { expect, test } from 'vitest'
import type { KnowledgeContextItem } from './knowledgeContext'
import { knowledgeListExcerpt } from './knowledgeCaptureExcerpt'
import { presentKnowledgeItem } from './knowledgePresentation'

const item = (text: string, extra: Partial<KnowledgeContextItem> = {}): KnowledgeContextItem => ({
  id: 'pilot:test', revision: 'pilot:1', project: 'alert-agent', scope: 'work', text,
  verification: 'source_recorded', source: { kind: 'pilot', id: 'test' }, ...extra,
})
test('从有效回答归纳具体短主题，不把模糊goal或正文长截断当标题', () => {
  const samples = [
    ['你这个不是跟skill理由一样吗', 'MCP 负责工具接入标准化，Skill 负责排查方法标准化，分别说明该查什么与如何执行查询。', 'Skill 与 MCP 的职责分工'],
    ['这一块好像没有说明方案', '需要在接收告警和 Agent 分析之间加一层任务队列，再限制同时运行的调查数量。', '告警并发的队列与限流'],
    ['这个需要改吗', '选择 Pi 的主要原因：框架精简，适合首期单 Agent 告警调查，控制维护成本。', 'Pi 框架的选型理由'],
    ['继续', '需要增加告警聚合和通知频控，在首次发生、重要变化、阶段汇总和恢复时通知。', '告警聚合与通知控制'],
    ['补充这里', '执行控制：状态跟踪、并发与超时限制、去重、分环节重试。数据留存：告警、日志和报告的保存方式。', '任务执行与数据留存'],
  ]
  for (const [goal, text, title] of samples) {
    const result = presentKnowledgeItem(item(text, { goal }))
    expect(result.presentation.title).toBe(title)
    expect(result.presentation.title).not.toBe(goal)
    expect([...result.presentation.title].length).toBeLessThanOrEqual(32)
    expect([...result.presentation.summary].length).toBeLessThanOrEqual(100)
    expect(result.text).toBe(text)
    expect(result.scope).toBe('work')
    expect(result.project).toBe('alert-agent')
  }
})
test('复用合法旧metadata线索与标签，清洗重复/过长标签，不按分类改变shared身份', () => {
  const result = presentKnowledgeItem(item('记录了 API 返回异常及修复方式。', { scope: 'shared', project: '通用',
    presentationHints: { title: '告警接口返回异常排查', type: 'bug', tags: ['接口', 'MCP', 'mcp', 'x'.repeat(61), ' 自定义标签 '] } }))
  expect(result.presentation).toMatchObject({ title: '告警接口返回异常排查', category: 'bug' })
  expect(result.presentation.tags).toContain('自定义标签')
  expect(result.presentation.tags.filter(tag => tag.toLowerCase() === 'mcp')).toHaveLength(1)
  expect(result.presentation.tags).not.toContain('x'.repeat(61))
  expect(result).toMatchObject({ scope: 'shared', project: '通用' })
})
test('更正后忽略所有旧标题/类型/标签，原goal不用于新主题推导', () => {
  const result = presentKnowledgeItem(item('待办：下周完成备份恢复演练。', { verification: 'user_corrected', goal: '旧版告警并发',
    presentationHints: { title: '旧版问题排查', type: 'bug', tags: '旧事实,旧标签,MCP' } }))
  expect(result.presentation.category).toBe('todo')
  expect(JSON.stringify(result.presentation)).not.toMatch(/旧版|旧事实|旧标签|MCP/)
})
test('无匹配主题时回退仍短而明确，拒绝模糊问句title，摘要与Unicode字符有界', () => {
  const result = presentKnowledgeItem(item('这是当前保存的简要记录。'.repeat(30), {
    presentationHints: { title: '你这个为什么没有说明方案', tags: '记录,记录' } }))
  expect(result.presentation.title).not.toContain('为什么')
  expect([...result.presentation.title].length).toBeLessThanOrEqual(32)
  expect([...result.presentation.summary].length).toBeLessThanOrEqual(100)
  expect(result.presentation.tags).toEqual(['记录'])
  expect(result.text.length).toBeGreaterThan(result.presentation.summary.length)
})

test('保留接口标识中的下划线，优先识别模块分工，清理被截断的Markdown链接', () => {
  const api = presentKnowledgeItem(item('alert-agent本地MCP提供只读工具get_alert_info，输入参数alertId，未知编号返回错误码。'))
  expect(api.presentation).toMatchObject({ title: 'get_alert_info 的 MCP 接口说明', category: 'api' })
  const modules = presentKnowledgeItem(item('上面解释为什么选 Pi，下面说明项目模块分工：由 Pi 驱动 Agent 开展分析，配套查询工具、排查方法和服务程序，共同完成告警处理。'))
  expect(modules.presentation.title).toBe('告警分析各模块的协作分工')
  const truncated = presentKnowledgeItem(item('已补进[原飞书文档](https://example.test/doc) 3.2 节，并同步到[本地 MD](/Users/user/project/docs/方案'))
  expect(truncated.presentation).toMatchObject({ title: '方案文档的修订记录', tags: expect.arrayContaining(['方案文档']) })
  expect(truncated.presentation.summary).not.toMatch(/\[|\]\(|\/Users|https:/)
})

test('个人知识体系主题有明确标题和标签，自动接入摘要保持原记录与试点边界', () => {
  const samples = [
    ['建议更新为统一入口、分域真源、统一记录链路，优先解决记录质量和知识更新机制。', '知识体系的统一入口与分域真源'],
    ['上一版对每天用起来是否顺畅考虑不够，新增20类边界场景：开始新聊天自动判断范围，换工具或中断。', '知识体系的边界场景与使用流畅性'],
    ['以后你可以正常开 Codex 新对话，日常归档已自动化；所有新聊天的自动分类和旧知识检索还需要经过试点后推广。', '新对话自动记录的接入边界'],
  ]
  for (const [text, title] of samples) {
    const result = presentKnowledgeItem(item(text, { project: '个人知识体系', scope: 'personal' }))
    expect(result.presentation.title).toBe(title)
    expect(result.presentation.tags.length).toBeGreaterThan(0)
    if (text.includes('以后')) {
      expect(result.presentation.summary).toContain('原记录提到')
      expect(result.presentation.summary).toContain('试点后推广')
    }
  }
})
test('只有空回答且未更正可用goal归纳请求待办；已更正绝不继承旧goal', () => {
  const goal = '先做好备份、修复新增 Codex 记录链路，再选工作项目和个人主题试运行，验证稳定后继续。'
  const request = presentKnowledgeItem(item('', { goal, project: '个人知识体系', scope: 'personal' }))
  expect(request.presentation).toMatchObject({ title: '知识体系试运行安排', category: 'todo',
    tags: expect.arrayContaining(['备份', 'Codex', '试运行']) })
  expect(request.presentation.summary).toMatch(/^用户要求/)
  expect(request.presentation.summary).toContain('尚无回答记录')
  expect(request.text).toBe('')
  const corrected = presentKnowledgeItem(item('', { goal, verification: 'user_corrected' }))
  expect(JSON.stringify(corrected.presentation)).not.toMatch(/Codex|备份|试运行/)
  expect(corrected.presentation.tags.length).toBeGreaterThan(0)
})
test('明确note类型不被API词覆盖；同主题更正不补回已删除的mock和错误码', () => {
  const note = presentKnowledgeItem(item('知识库总览中Chroma作为检索层，Markdown作本地总览，语雀在取得API token后可作为展示层。', {
    presentationHints: { type: 'note' }, verification: 'historical_reference' }))
  expect(note.presentation).toMatchObject({ title: '知识库总览的展示与检索分工', category: 'note' })
  const current = 'get_alert_info 的 MCP 接口尚未发布，具体参数与返回结构均待确认。'
  const corrected = presentKnowledgeItem(item(current, { verification: 'user_corrected',
    presentationHints: { title: 'mock告警工具', tags: 'mock,错误码', type: 'api' } }))
  expect(corrected.presentation.summary).toBe(current)
  expect(JSON.stringify(corrected.presentation)).not.toMatch(/mock|错误码/)
})

test('具体采集故障主题优先于末尾新对话接入免责声明，shared两域标题一致', () => {
  const text = '已修复Codex采集与试点观察的问题：自动目标续跑控制块被当成人类问题，160字摘要哈希遗漏正文后部变化。使用完整正文sourceContentHash，并将当天live捕获样本计回原观察日。此修复不代表真实七日验收或全新对话全局接入已经完成。'
  for (const project of ['通用', 'alert-agent']) {
    const result = presentKnowledgeItem(item(text, { project, scope: 'shared', verification: 'legacy_active_unverified',
      presentationHints: { type: 'bug' } }))
    expect(result.presentation.title).toBe('Codex 会话采集与观察计日')
    expect(result.presentation.category).toBe('bug')
  }
})

test('只压缩旧采集器的完整待核表头，卡片按结论取题、详情保留原文，普通引用不变', () => {
  const header = '2026-08-05 codex 会话沉淀。用户诉求：Codex 本地日志未可靠还原用户问题。结论：'
  const conclusion = '导出结果出现颜色偏差。校色后复核。'
  const original = header + conclusion
  const source = { kind: 'chroma' as const, id: 'legacy', collection: 'notes' }
  const record = presentKnowledgeItem(item(original, { source, verification: 'legacy_active_unverified' }))
  expect(record.presentation.summary).toBe('【原问题待核】导出结果出现颜色偏差。 校色后复核。')
  expect(record.presentation.title).toBe('导出结果出现颜色偏差')
  expect(record.text).toBe(original)
  expect(knowledgeListExcerpt(original)).toBe('【原问题待核】' + conclusion)
  for (const quoted of ['导入规范曾引用“用户诉求：Codex 本地日志未可靠还原用户问题”。', '历史格式示例：' + original]) {
    expect(knowledgeListExcerpt(quoted)).toBe(quoted)
    expect(presentKnowledgeItem(item(quoted, { source })).presentation.summary).not.toContain('【原问题待核】')
  }
  expect(presentKnowledgeItem(item(original, { source, verification: 'user_corrected' })).presentation.summary).not.toContain('【原问题待核】')
})
