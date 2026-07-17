<div align="center">

# 📋 Daily Code Agent

**本地优先的研发日报/周报工作台** —— 自动采集你一天写过的代码和 AI 会话，按真实项目归属，用 LLM 写成人能读的日报；每周一早上自动浓缩成周报，并帮你逐条确认完成情况。

![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![Vitest](https://img.shields.io/badge/tests-vitest-6E9F18?logo=vitest&logoColor=white)
![Platform](https://img.shields.io/badge/platform-macOS%20launchd-000000?logo=apple)

*所有数据留在本机：日报、会话日志、API key 均不出本地（`.env` 与产物目录全部 gitignore）。*

</div>

<!-- TODO: 在 docs/screenshots/ 放一张日报页与周报页截图后取消注释
![日报工作台](docs/screenshots/reports.png)
-->

---

## ✨ 它能做什么

- **🔍 全源采集**：当日 git 提交、未提交 diff、非 git 目录快照，以及 **Claude Code / Codex / opencode 的会话记录**（问答结论也算工作产出）
- **🎯 真实项目归属**：按「这次会话实际修改了哪个项目的文件」多数投票归属，而不是看会话开在哪个目录——长会话纯讨论轮次继承会话级修改路径，知识库/Obsidian 改动归入虚拟项目
- **🗂 业务体系分组**：项目 → 体系（BBS社区 / Colorbox / 游戏与竞彩…）两级视图，公司与个人项目分开统计，可配置体系在卡片上合并展示
- **📝 LLM 日报**：LLM 按「对象+动作」规范生成需求标题与进度（限流退避重试，降级兜底在卡片上有明确标记）
- **📅 自动周报**：每周一 09:00 launchd 生成上周周报（本周重点合并跨天工作线 / 其他进展 / 投入分布分公司与个人）
- **✅ 完成情况确认**：周报生成时 LLM 基于全周日报证据预判每条工作线状态（附分析理由与日报原文引用），弹窗逐条确认，统计只信人工确认过的
- **📊 投入统计**：项目×天数、体系小计、公司/个人合计，月度自动刷新，`stats` 命令任意区间可查
- **🖥 Web 工作台**：日报卡片（项目分组）、周报三栏（列表/正文/投入分布图）、知识库巡检 Dashboard

## 🚀 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 配置环境（填 LLM key，其余默认即可）
cp .env.example .env && vim .env

# 3. 生成今天的日报 + 打开工作台
npm run agent -- report
npm run dev        # 前端 5173 / API 3921
```

装成每日自动任务：

```bash
npm run agent -- install-schedule   # 生成 plist 并按提示 cp + launchctl load
# 每天 21:00 自动生成日报，每周一 09:00 自动生成上周周报
```

## 🧠 工作原理

```mermaid
flowchart LR
    subgraph 采集
        G[git 提交/未提交 diff]
        S[目录快照 diff]
        Q[Claude/Codex/opencode<br/>会话日志]
    end
    G & S & Q --> A[归属引擎<br/>实修文件投票 → 会话级聚合 → cwd 兜底]
    A --> L[LLM 汇总<br/>标题规范 + 退避重试]
    L --> D[日报 reports/*.md<br/>+ 运行数据 .data/runs/*.json]
    D --> W[周报 LLM 浓缩<br/>每周一 09:00]
    W --> C[完成状态证据式预判<br/>sidecar 结构化真源]
    D --> T[投入统计<br/>项目×体系×公司/个人]
    T & W & C --> UI[Web 工作台]
```

- **归属优先级**：已发现项目路径前缀 → 扫描根一级子目录 → `~/.hupu-kb` / Obsidian（按「项目名-」文件名前缀）→ 工具名兜底；隐藏目录、散落文件、Codex 临时工作区不作项目
- **项目元数据真源**：`~/.hupu-kb/project-aliases.json`（体系归属 `system`、卡片合并 `mergedInDaily`）
- **周报状态真源**：`.data/weekly-status/*.json` sidecar（工作线快照 + AI 预判 + 用户确认），Markdown 仅作展示产物

## ⌨️ 命令参考

| 命令 | 说明 |
|------|------|
| `npm run agent -- report [--date yyyy-MM-dd]` | 生成/重生成某日日报（默认今天，周末跳过） |
| `npm run agent -- weekly [--date yyyy-MM-dd]` | 生成周报（默认上一自然周，--date 指定目标周内任一天） |
| `npm run agent -- stats --month yyyy-MM` | 项目投入统计（或 `--from/--to` 任意区间） |
| `npm run agent -- projects` | 列出扫描到的项目 |
| `npm run agent -- kb:audit` | 只读生成知识库健康报告 |
| `npm run agent -- install-schedule` | 生成日报（每日 21:00）与周报（周一 09:00）launchd 配置 |
| `npm run dev` / `npm test` / `npm run lint` / `npm run build` | 开发 / 112+ 单测 / ESLint / 构建 |

## ⚙️ 配置（`.env`，模板见 `.env.example`）

| 变量 | 默认 | 说明 |
|------|------|------|
| `SCAN_ROOT` | `~/code,~/personal` | 逗号分隔的扫描根；含 `personal` 的根下项目计为个人项目 |
| `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` | — / DeepSeek / `deepseek-chat` | OpenAI 兼容接口；推理模型需配合更长超时 |
| `LLM_TIMEOUT_MS` | `120000` | 单次汇总超时；非推理模型 2 分钟足够，推理模型建议 10 分钟 |
| `REPORT_TIME` / `WEEKLY_REPORT_TIME` | `21:00` / `09:00` | 日报（每日）与周报（周一）的定时时间 |
| `AUTHOR_EMAILS` | — | 过滤 git 提交作者（逗号分隔） |
| `EXCLUDED_PROJECTS` | `daily-code-agent` | 不采集 git 改动的项目（仍参与归属与分类） |
| `QA_RECORDS_RETENTION_DAYS` | `90` | 会话记录缓存保留天数，日报成功后自动清理 |
| `PROJECT_ALIASES_PATH` | `~/.hupu-kb/project-aliases.json` | 项目→体系映射真源 |
| `XLSX_TAG_SOURCE` | — | 可选：分类标签 xlsx 来源 |

## 📁 目录结构

```
src/
├── core/        # 核心逻辑（采集/归属/汇总/统计/周报/状态，全部带 Vitest 单测）
├── server/      # Express API（127.0.0.1:3921）
├── cli.ts       # Commander CLI
└── App.tsx      # Web 工作台（Vite，/api 代理到 3921）

# 以下均为本地数据，不入库：
reports/         # 日报、周报（weekly/）、统计（stats/）
.data/           # 运行数据、会话记录缓存、周报状态 sidecar、launchd 日志
profiles/ tags/  # 项目画像、标签快照
```

## ❓ FAQ

**日报卡片上出现「兜底」标记？**
LLM 汇总失败（限流/超时）后落了规则占位版。已内置 30s/90s 退避重试，极少发生；出现时点开该日重新生成即可。

**某条工作被归错项目？**
归属只认「实际修改的文件」。检查该目录是否在 `SCAN_ROOT` 下、或补充 `project-aliases.json`；纯讨论会话建议在对应项目目录里开。

**换 LLM 模型？**
改 `LLM_BASE_URL` + `LLM_MODEL` 即可（任何 OpenAI 兼容供应商）。实测：deepseek-chat（当前默认）质量好且单次仅 ~7 秒；glm-5-turbo / glm-4.6 质量相当但为推理模型（2-5 分钟）；轻量档标题空泛；免费档限流严不可用。

**数据安全？**
`.env`（含 key）、全部产物目录都在 `.gitignore`（`.env*` 全家族仅放行空模板），仓库历史经过全量密钥扫描确认干净。

## 📄 说明

个人工具项目，按需 fork。设计文档见 [docs/](docs/)。
