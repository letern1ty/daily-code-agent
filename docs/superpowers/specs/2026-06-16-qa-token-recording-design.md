# 问答级 token 记录与日报补全设计

## 背景

当前 daily-code-agent 已经能按天读取 Codex 与 Claude Code 的本地日志，并在日报卡片中展示当天 coding tools 的 token 总量。现有统计适合看总消耗，但不能回答“今天哪些问答真正推动了工作”“哪些结论应该进入日报或知识库”。用户希望日报系统继续优化：每次问答结束后都尝试记录，并且必须判断内容是否真实有用，同时计算 token。

UI 中出现的“代币”不代表虚拟货币或单独的计费概念，应统一改为 `token`。

## 目标

- 从 Codex 与 Claude Code 本地 JSONL 日志中提取问答级记录。
- 每条记录都保存工具来源、时间、摘要、有效性判断、判断原因与 token 明细。
- 采用混合判断：规则优先，边界情况再调用 LLM。
- 为日报生成提供更完整的输入，让真实有用的问答结论能补充到日报。
- 在前端新增实时组件，展示 Codex / Claude Code 的当日 token、有效问答数量和最近记录。
- 将 UI 文案里的“代币”统一为 `token`。

## 非目标

- 不直接上传或同步完整原始聊天内容到外部服务。
- 不把所有问答无差别写入日报。
- 不在第一版支持 Cursor 的真实 token，因为当前本地 Cursor 数据未发现可靠 token 字段。
- 不改变现有日报 Markdown 的主要结构，先作为补充输入接入。

## 数据来源

### Codex

来源目录：`~/.codex/sessions/**/*.jsonl`。

已观察到的关键事件：

- `response_item` + `payload.type = message`：可读取助手消息。
- `event_msg` + `payload.type = agent_message`：可读取助手阶段性消息。
- `event_msg` + `payload.type = token_count`：可读取 `last_token_usage`，包括 input、cached input、output、reasoning output、total。
- `event_msg` + `payload.type = task_complete`：可作为一次任务结束信号。

第一版以 `task_complete` 或相邻 token_count 作为一轮问答结束锚点；无法可靠还原完整用户问题时，保留来源文件、时间和助手结论摘要。

### Claude Code

来源目录：`~/.claude/projects/**/*.jsonl`。

已观察到的关键事件：

- `type = user`：用户消息。
- `type = assistant`：助手消息，`message.usage` 内包含 input、cache read、cache creation、output。
- `type = system`：会话统计或元信息。

第一版按用户消息后的连续 assistant 消息合并为一次问答，直到下一个 user 或会话结束。

## 记录模型

文件路径：`.data/qa-records/YYYY-MM-DD.json`。

记录结构：

```ts
interface QaRecord {
  id: string
  date: string
  tool: 'codex' | 'claude-code'
  sessionId: string
  sourcePath: string
  startedAt: string
  endedAt: string
  userSummary: string
  assistantSummary: string
  usefulness: 'useful' | 'maybe' | 'not_useful'
  usefulnessReason: string
  decisionMethod: 'rules' | 'llm'
  evidence: string[]
  tokenUsage: {
    inputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
    outputTokens: number
    reasoningOutputTokens: number
    reportedTotalTokens: number
    allTokens: number
  }
  includedInReport: boolean
}
```

`id` 使用稳定组合：`tool + sessionId + endedAt + source offset/hash`，重复刷新时更新同一条记录而不是重复追加。

## 有用性判断

### 规则直接保留

满足以下任一条件，优先判为 `useful`：

- 包含真实代码、测试、配置、文档改动结果。
- 明确修复 Bug、定位异常、解释错误原因。
- 记录 API 路径、参数、返回值、鉴权或调用约束。
- 形成技术决策、实现方案、架构权衡。
- 明确产生待办、后续检查点、风险项。
- 更新项目上下文、运行方式、依赖、部署或环境信息。

### 规则直接过滤

满足以下任一条件，优先判为 `not_useful`：

- 纯寒暄、确认、无实质信息。
- 仅为工具中间输出，没有结论。
- 与当天已有记录高度重复，且没有新事实。
- 失败尝试没有原因、结论或可复用经验。
- token 消耗为 0 或缺少可读内容。

### LLM 边界判断

规则无法确定时，调用现有 LLM 配置，让模型输出结构化结果：

- 是否有用。
- 一句话用户问题摘要。
- 一句话助手结果摘要。
- 判断理由。
- 证据要点。

如果未配置 LLM，边界项保守标为 `maybe`，只进入实时面板，不默认进入日报。

## token 计算

### Codex

以 `token_count.last_token_usage` 为准：

- `input_tokens` -> `inputTokens`
- `cached_input_tokens` -> `cacheReadTokens`
- `output_tokens` -> `outputTokens`
- `reasoning_output_tokens` -> `reasoningOutputTokens`
- `total_tokens` -> `reportedTotalTokens` 与 `allTokens` 的基础值

如果 total 缺失，`allTokens = input + cacheRead + output + reasoningOutput`。

### Claude Code

以 assistant message 的 `usage` 为准：

- `input_tokens` -> `inputTokens`
- `cache_read_input_tokens` -> `cacheReadTokens`
- `cache_creation_input_tokens` -> `cacheCreationTokens`
- `output_tokens` -> `outputTokens`
- `reportedTotalTokens = input + output`
- `allTokens = input + cacheRead + cacheCreation + output`

一次问答包含多条 assistant 时，对这些 usage 求和。

## API 设计

新增接口：

- `GET /api/qa-records?date=YYYY-MM-DD`：返回当天问答记录、聚合 token、有效记录数量。
- `POST /api/qa-records/refresh`：扫描 Codex / Claude Code 新日志，更新当天记录。

`/api/status` 增加 `qaRecordsSummary`，让首页无需额外请求也能展示核心状态。

## 前端组件

新增“实时问答记录”面板，放在左侧操作区或日报看板顶部，内容包括：

- 当日有效问答数。
- Codex token、Claude Code token。
- 最近 3-5 条有效记录：工具、时间、摘要、token。
- “刷新记录”按钮。

样式保持现有工作台的紧凑面板风格，不做营销式 hero 或大卡片。

## 日报接入

日报生成时，读取当天 `useful` 的问答记录，把摘要作为补充 work item 输入给 `summarizeWorkItems`。`maybe` 项默认只在实时面板显示，不进入日报，避免污染。

第一版只补充摘要，不把完整聊天内容写入日报。

## 错误处理

- 日志目录不存在：返回可用状态为 unavailable，并在 UI 中说明。
- 单行 JSON 解析失败：跳过该行，继续扫描。
- LLM 判断失败：记录降级为 `maybe`，写入失败原因。
- 重复刷新：按稳定 id 去重更新。
- token 字段缺失：记录内容可保留，但 token 标为 0 并注明原因。

## 测试

- 单元测试 Codex 问答记录解析：token_count 与 task_complete 能生成稳定记录。
- 单元测试 Claude Code 问答记录解析：user 后多条 assistant 可合并，并正确累加 token。
- 单元测试有用性规则：保留高价值内容、过滤寒暄和纯噪声。
- 单元测试刷新幂等：重复扫描不会重复追加。
- API 测试刷新与读取接口的基础返回结构。
- 前端构建验证，必要时用浏览器检查实时面板渲染。

## 实施顺序

1. 抽出共享 token 累加与日期窗口工具，避免复制现有统计逻辑。
2. 新增 `qaRecords` 核心模块和测试。
3. 新增 API：读取与刷新问答记录。
4. 将日报生成接入有效问答摘要。
5. 前端新增实时问答记录面板，并统一 token 文案。
6. 运行测试、构建和浏览器验证。
