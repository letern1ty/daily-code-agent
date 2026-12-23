# Daily Code Agent

每天自动看看你写了什么代码、和 AI 做了什么，然后生成一份日报，再汇总成本周周报。

## 安装

需要 Node.js 20.19+。

在项目目录运行：

```bash
npm install
npm start
```

也可以双击 `start.command`（macOS）或 `start.bat`（Windows）。

第一次启动会自动探测你电脑上的项目目录，生成今天的日报和本周周报，并打开：

```
http://127.0.0.1:5173/
```

## 或者交给 AI 助手

把下面这段发给 Claude Code / Codex / Cursor，它会帮你装好、启动并确认能访问：

```text
帮我在当前目录安装并启动 daily-code-agent。

1. 检查 Node.js >= 20.19 和 npm，没有就告诉我怎么装。
2. 运行 npm install。
3. 运行 npm run agent -- setup --yes 生成配置（自动探测项目目录、git 邮箱和时区）。
4. 问我是否需要 AI 写日报：需要的话让我自己的 API Key 保存到本地 .env（支持 DeepSeek / OpenAI / Ollama 等），不要打印或提交 Key；不需要就继续用规则摘要。
5. 运行 npm run agent -- doctor 确认环境正常。
6. 后台启动 npm run dev，确认 http://127.0.0.1:3921/api/status 返回 200，然后打开 http://127.0.0.1:5173/。
7. 确认今天的日报和本周周报已生成；没有就运行 npm run agent -- report 排查。
8. 告诉我访问地址、扫描到的项目、日报是否生成，以及怎么开启每天自动生成。
```

## API Key

不填也能用，日报会先用规则摘要。

想让它写得更好：打开页面 → **设置** → **运行配置** → 粘贴你自己的 API Key → 保存，立即生效。

- DeepSeek：Base URL `https://api.deepseek.com`，Model `deepseek-chat`
- OpenAI：Base URL `https://api.openai.com/v1`，Model `gpt-4.1-mini`
- 本地 Ollama：Base URL `http://127.0.0.1:11434/v1`，Model 填你本地模型名

API Key 只保存在这台电脑的 `.env` 里。

## 每天自动生成

页面 → **设置** → **生成定时任务**，按提示确认即可。或者运行：

```bash
npm run agent -- install-schedule
```

## 常用命令

```bash
npm run agent -- report    # 重新生成今天的日报
npm run agent -- weekly    # 刷新本周周报
npm run agent -- doctor    # 检查配置有没有问题
npm run agent -- setup     # 重新生成 .env
```

日报、缓存和配置都在本机；只有配置了模型接口后，日报素材才会发送到你自己配置的模型服务。
