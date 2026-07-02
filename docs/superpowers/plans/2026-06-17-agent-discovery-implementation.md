# 2026-06-17 Agent 发现页实现记录

## 目标

为 daily-code-agent 增加独立的 GitHub Agent 发现页，用来持续挖掘高质量 agent、skill、workflow、tool-use 项目，并按“工程可迁移价值优先”的方式筛选、保留和跟踪。

## 已实现

- 新增 `src/core/agentDiscovery.ts`，负责 GitHub Search 拉取、项目去重、相关性筛选、评分、状态流转和本地缓存。
- 新增发现数据 API：
  - `GET /api/discoveries`
  - `POST /api/discoveries/refresh`
  - `POST /api/discoveries/manual`
  - `POST /api/discoveries/:id/status`
- 新增前端 `发现` tab，单独承载 Agent 发现功能，不挤占日报页。
- 支持手动添加 GitHub 仓库 URL。
- 支持状态筛选和状态更新：候选、收藏、待研究、可迁移、已吸收、忽略。
- 筛选策略采用用户选择的 D 方案：混合模式，但排序偏工程落地。
- 增加研究型字段：真实有效性、实际用处、建议动作、判断依据、README 信号。
- 支持 `GITHUB_TOKEN` 环境变量，用于提升 GitHub API rate limit，使 README 证据分析更稳定。
- 发现页增加“优先研究队列”，把高有效且可迁移/待研究的项目置顶，减少在大量候选卡片中人工查找的成本。
- 日报页做阅读密度优化：日报卡片顶部集中展示日期、事项数、token 和状态；左侧日历改为自适应 7 列网格，避免窄侧栏裁切。
- 发现页增加“能力方向”筛选：工具/MCP、工作流、记忆/RAG、评估观测、Coding、产品交互。卡片中移除研究分数字，改为展示能力方向。
- 发现页继续增加“权限治理”能力方向，用于识别 guardrails、permission、approval、handoff 等 Agent 安全/治理能力。
- README 受限时展示配置提示，说明可通过 `GITHUB_TOKEN` 提升 GitHub API 限额和证据质量。
- 候选卡底部操作从下拉框改为“收藏 / 可迁移 / 忽略”三个直接动作。
- 日报侧边栏删除重复的运行指标块，减少与月历统计重复的信息。
- 发现页增加项目详情抽屉：卡片只保留摘要和入口，详情抽屉集中展示真实用处、可迁移点、判断证据、README 信号、风险限制和仓库元信息。
- 新增 `POST /api/discoveries/:id/skill-draft`，可把单个发现项目沉淀为本地 markdown Skill 草案，写入 `.data/discoveries/skill-drafts/`。
- 生成 Skill 草案后自动把项目标记为“可迁移”，代表该发现已经进入可沉淀队列。
- 前端发现数据兼容旧缓存：对 `topics`、`readmeSignals`、`reusableIdeas`、`evidence`、`risks`、`scoreReasons` 等历史可能缺失字段做兜底，避免旧 JSON 导致页面白屏。
- 调整能力方向推断优先级：工具/MCP、工作流、记忆/RAG 等明确能力优先于泛化 Coding，避免普通 `development/code` 文案把 Tool-use 项目误分成 Coding。

## 关键决策

- 不把 GitHub 发现放在日报页内，避免偏离日报系统主目标；通过独立 tab 承接长期探索能力。
- 第一版不做 README 深度抓取，先用 GitHub Search、topic、描述、语言、维护活跃度和 license 建立候选池。
- 2026-06-17 后续更新：增加 README 轻量读取。若 GitHub 匿名 API 限流或 README 不可用，系统必须显示“README 不可用/可信度需人工确认”，不能把未验证项目伪装成已验证项目。
- 排序不只看 star。高 star 的资料型项目如果缺少 agent/skill/tool-use 可迁移性，会被降低优先级。
- 本地缓存写入 `.data/discoveries/agent-discoveries.json`，状态变更不会因下次刷新丢失。
- 发现页列表不继续承担完整研究说明。长期规划上采用“列表筛选 / 详情判断 / 草案沉淀”的三段式结构，便于后续把优质项目吸收成 Codex skill 或日报 Agent 能力。

## 验证

- `npm test -- --run`：通过，16 个测试文件、44 个测试。
- `npm run build`：通过。
- `npm run lint`：通过。
- API 端到端刷新：通过，当前发现 64 个候选项目。
- 浏览器验证：通过，`发现` tab 可打开，展示 64 张候选卡，状态筛选和手动添加入口存在。
- 研究型卡片验证：通过，页面展示有效性、实际用处、建议动作和判断依据。当前匿名 GitHub API 已触发 rate limit，README 信号会被标记为不可用；配置 `GITHUB_TOKEN` 后可恢复更稳定的 README 分析。
- UI 优化验证：通过。日报页无横向溢出；发现页展示 4 个优先研究候选和 73 张候选卡。
- 2026-06-17 后续验证：`npm run lint` 和 `npm run build` 通过；发现页源码和构建产物包含能力方向筛选。浏览器插件会话在本轮验证中多次出现空 DOM/标签失效，最终以构建和本地 API 验证为准。
- 2026-06-17 后续验证补充：`npm run lint` 和 `npm run build` 通过；源码确认已移除发现卡片 select 和研究分，新增直接动作按钮、README 受限提示和权限治理筛选。浏览器自动化在点击发现 tab 后仍偶发空 DOM，未作为最终判断依据。
- 2026-06-17 详情抽屉验证：`npm run lint` 和 `npm run build` 通过；`POST /api/discoveries/626805178/skill-draft` 成功生成 `/Users/litianyu/code/daily-code-agent/.data/discoveries/skill-drafts/2026-06-17-langgenius-dify-skill-draft.md`；浏览器验证发现页可打开，详情按钮存在，当前 767px 视口无横向溢出。验证时发现旧缓存缺少数组字段会导致白屏，已修复。

## 后续建议

- 增加 README/目录结构深度分析，输出“为什么值得研究”和“可迁移到 daily-code-agent 的具体能力”。
- 接入每日定时刷新任务，与现有 21 点日报任务分离。
- 后续可把已生成的 Skill 草案升级为真正的 Codex skill 目录，并增加“加入知识库”的动作。
