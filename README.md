# Daily Code Agent

本地代码日报 Agent：扫描 `~/code` 下的项目，收集当日 git 活动与快照变化，结合 LLM 生成简洁的每日工作日报，并附带 hupu-kb 知识库健康巡检与可视化 Dashboard。

## 功能

- **项目发现**：扫描 `SCAN_ROOT` 下所有代码项目，维护项目画像（`profiles/*.md`）。
- **日报生成**：聚合当日 git 提交、非 git 快照 diff、xlsx 分类标签，经 LLM 总结为 Markdown 日报（`reports/YYYY-MM-DD.md`）。
- **知识库巡检**：只读读取 `~/.hupu-kb/chroma_db`（Chroma SQLite），生成元数据缺失、重复/冲突/过期候选的健康报告。
- **Dashboard**：Vite + React 前端，展示日报历史、KB 总览、项目画像、token 用量、问答记录。
- **定时任务**：生成 launchd plist，每日 21:00 自动跑日报。

## 架构

```
src/
├── core/        # 共享核心：扫描、画像、采集、渲染、总结、KB 巡检（全部带 Vitest 单测）
├── server/      # Express API（127.0.0.1:3921），暴露核心能力给前端
├── cli.ts       # Commander CLI，自动化入口
├── App.tsx      # Dashboard UI（Vite dev server，API 走 3921）
└── main.tsx
```

同一套 `core` 被 CLI、API、UI 三端复用。

## 常用命令

```bash
npm run dev        # 同时启动 API(3921) 与前端 dev server
npm test           # Vitest 全量单测
npm run lint       # ESLint
npm run build      # tsc + vite build

npm run agent -- projects           # 列出 SCAN_ROOT 下的项目
npm run agent -- report             # 生成当日日报
npm run agent -- tags               # 提取 xlsx 分类标签
npm run agent -- kb:audit           # 生成只读 KB 健康报告
npm run agent -- install-schedule   # 安装每日 21:00 launchd 定时任务
```

## 环境变量（`.env`，参考 `.env.example`）

| 变量 | 说明 |
|------|------|
| `SCAN_ROOT` | 项目扫描根目录（如 `~/code`） |
| `REPORT_DIR` | 日报输出目录 |
| `REPORT_TIME` / `TIMEZONE` | 定时生成时间与时区 |
| `LLM_PROVIDER` / `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` | LLM 接入配置（OpenAI 兼容） |
| `AUTHOR_EMAILS` | 过滤 git 提交的作者邮箱（逗号分隔） |
| `EXCLUDED_PROJECTS` | 排除的项目目录名 |
| `XLSX_TAG_SOURCE` | 分类标签 xlsx 来源路径 |

## 数据目录（不入库）

- `reports/`：生成的日报
- `profiles/`：项目画像
- `.data/`：快照与运行数据
- `tags/`：标签快照

## 相关文档

- [docs/product-prototype.md](docs/product-prototype.md) — 产品原型
- [docs/implementation-plan.md](docs/implementation-plan.md) — 实现计划
- `docs/superpowers/` — 各功能的设计与实施记录（kb-audit、kb-hierarchy-browser、agent-discovery 等）
