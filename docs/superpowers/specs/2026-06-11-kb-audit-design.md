# 知识库体检报告设计

## 目标

为 `daily-code-agent` 增加一个只读的知识库体检能力。第一版的重点不是自动修改知识库，而是让用户清楚看到当前知识库哪里需要清洗。

体检报告需要回答五个直观问题：

- 哪些记录看起来重复？
- 哪些记录可能互相冲突？
- 哪些记录可能已经过时？
- 哪些记录质量偏弱或长期没用？
- 哪些记录缺少来源或必要元数据？

## 范围

体检脚本读取现有 Chroma collection：

- `bugs`
- `apis`
- `decisions`
- `todos`
- `notes`

第一版只读，不更新、不删除、不合并、不归档、不重写任何 Chroma 记录。

## 输入

每条 Chroma 记录都视为一条知识项。体检脚本会读取：

- 正文内容
- `project`
- `type`
- `tags`
- `date`
- 未来可能补充的元数据，例如 `status`、`confidence`、`sourceRef`、`sourceType`、`lastSeenAt`、`hitCount`

如果未来元数据暂时缺失，脚本应该在报告里说明，而不是报错退出。

## 输出

脚本生成一份易读的中文 Markdown 体检报告。JSON 输出可以作为后续增强。

推荐输出路径：

```text
.data/kb-audits/YYYY-MM-DD.md
```

报告结构建议如下：

```text
# 知识库体检报告

## 重复记录
...

## 冲突记录
...

## 可能过时
...

## 来源不完整
...

## 建议处理
...
```

## 体检项目

### 重复检查

找出可能描述同一件事的记录。

第一版可以使用简单信号：

- `project` 相同
- `type` 相同
- `tags` 有重叠
- 正文里出现相似关键词或短语

报告只提示“建议合并”，不自动合并。

### 冲突检查

找出讨论同一主题、但结论可能相反的记录。

第一版可以使用保守关键词信号，例如：

- “使用 A” 与 “不使用 A”
- “放数据库” 与 “放 Git”
- “已迁移到 X” 与 “仍使用 Y”

报告只标记为“需要确认”，不自动选择哪条是对的。

### 过时检查

找出可能已经过时的记录。

第一版可以标记：

- 日期较早的记录
- 提到旧工具、旧方案、旧决策的记录
- 未来如果存在 `supersededBy` 元数据，则标记被新记录替代的旧记录

报告只提示“可能过时”，不自动归档。

### 弱记录检查

找出质量偏弱、难以长期复用的记录。

典型情况：

- 内容太短，无法独立理解
- 缺少 `project`
- 缺少 `type`
- 缺少 `tags`
- 缺少 `date`
- 未来接入来源元数据后，缺少来源信息

### 来源可追溯检查

长期记忆必须能追溯来源。第一版体检需要区分“当前必填字段”和“未来建议字段”：

- 当前必填：`project`、`type`、`tags`、`date`
- 后续建议：`sourceType`、`sourceRef`、`confidence`、`status`

缺少必填字段的记录，需要列为元数据问题。
缺少未来建议字段的记录，只列为改进建议。

## CLI 形态

在现有 agent CLI 下增加命令：

```text
npm run agent kb:audit
```

预期行为：

- 默认只读读取 `~/.hupu-kb/chroma_db/chroma.sqlite3`
- 读取配置好的 Chroma collections
- 生成 Markdown 体检报告
- 在终端打印报告路径
- 不修改 Chroma

后续可选参数：

```text
npm run agent kb:audit --db /path/to/chroma.sqlite3
npm run agent kb:audit --out-dir .data/kb-audits
npm run agent kb:audit --collection decisions
```

## 架构

建议模块：

```text
src/core/kbAudit.ts
src/core/kbAudit.test.ts
src/core/chromaSqlite.ts
src/core/chromaSqlite.test.ts
src/cli.ts
```

`kbAudit.ts` 尽量暴露可测试的纯函数：

- 归一化知识记录
- 检查元数据缺口
- 检测重复候选
- 检测冲突候选
- 渲染 Markdown 报告

实际读取 Chroma 的逻辑放在 `chromaSqlite.ts` 这个只读 adapter 后面。它通过本机 `sqlite3 -json` 读取 Chroma 的元数据表，只查询 `collections`、`segments`、`embeddings`、`embedding_metadata`，不执行写入、更新或删除。

第一版检测策略保持保守：

- 重复检测要求 `project`、`type` 相同，并且 tags 相似度足够高。
- `project=通用` 的记录范围太宽，重复检测需要更高阈值，避免把同领域但不同主题的记录误判为重复。
- 冲突检测要求同项目、同类型、tags 有交集，并且两条记录分别指向不同方案，例如一条偏“数据库”，另一条偏 “Git”。
- 缺少 `sourceRef`、`sourceType`、`confidence`、`status` 这类未来建议字段时，不逐条刷屏，只作为后续增强方向。

## 非目标

第一版不做：

- 自动合并记录
- 删除记录
- 归档记录
- 重写元数据
- 后台守护运行
- 直接解析 Claude Code JSONL
- 直接导入 Codex 聊天记录
- 在第一版中对缺少未来来源字段的记录逐条报低优先级问题

这些能力等体检报告本身足够清晰后，再作为后续版本实现。

## 成功标准

第一版满足以下条件即算成功：

- 用户可以运行一个命令，看到一份中文知识库体检报告。
- 报告用人能看懂的话解释问题，而不是堆算法术语。
- 不修改任何 Chroma 记录。
- 核心检测逻辑有聚焦的测试。
- 遇到缺失元数据时能正常生成报告，而不是崩溃。
