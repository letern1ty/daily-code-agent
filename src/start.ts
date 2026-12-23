import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import dotenv from 'dotenv'
import { getConfig } from './core/config'
import { getTodayInTimezone } from './core/codingTokenUsage'
import { listDailyReports } from './core/reportHistory'
import { runDailyReport } from './core/report'
import { listWeeklyReports, runWeeklyReport } from './core/weeklyReport'
import { buildSetupValues, writeSetupEnv } from './core/setup'

const args = new Set(process.argv.slice(2))
const noGenerate = args.has('--no-generate')
const noOpen = args.has('--no-open')

async function main(): Promise<void> {
  const cwd = process.cwd()
  const envPath = join(cwd, '.env')

  if (!existsSync(envPath)) {
    console.log('首次运行：自动检测项目目录、git 邮箱与本机时区，生成配置…')
    const values = await buildSetupValues({}, { cwd, env: process.env })
    const result = await writeSetupEnv({ cwd, values, force: false, env: process.env })
    dotenv.config({ path: result.envPath, override: true, quiet: true })
    console.log(`已生成 ${result.envPath}（扫描目录：${values.scanRoot}）`)
    if (!values.llmApiKey) {
      console.log('未检测到 LLM API Key：先用规则摘要生成，稍后可在页面「设置 → 运行配置」里填写模型配置。')
    }
  }

  const config = getConfig()
  const apiUrl = `http://127.0.0.1:${config.apiPort}/api/status`

  if (!noGenerate && !(await apiIsUp(apiUrl))) {
    const today = getTodayInTimezone(config.timezone)
    try {
      const reports = await listDailyReports(config)
      if (!reports.some((report) => report.date === today)) {
        console.log(`自动检测今天（${today}）的工作记录并生成日报…`)
        const result = await runDailyReport(config, today)
        if (result.skipped) console.log(`今日日报跳过：${result.skipped.reason}`)
        else console.log(`今日日报已生成：${result.reportPath}`)
      } else {
        console.log(`今天（${today}）的日报已存在，直接打开工作台。`)
      }
      const weekly = await listWeeklyReports(config)
      if (weekly.length === 0) {
        console.log('生成首份本周周报…')
        const result = await runWeeklyReport(config)
        console.log(`本周周报已生成：${result.path}`)
      }
    } catch (error) {
      console.warn(`自动生成失败（不影响打开工作台，可在页面里手动重试）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (await apiIsUp(apiUrl)) {
    console.log(`检测到服务已在运行：http://127.0.0.1:5173/`)
    if (!noOpen) openBrowser('http://127.0.0.1:5173/')
    return
  }

  console.log('启动 Web 工作台：http://127.0.0.1:5173/ （按 Ctrl+C 停止）')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const child = spawn(npm, ['run', 'dev'], { cwd, stdio: 'inherit', env: process.env })
  if (!noOpen) {
    void waitForWeb('http://127.0.0.1:5173/').then((ready) => {
      if (ready) openBrowser('http://127.0.0.1:5173/')
    })
  }
  const stop = () => {
    if (!child.killed) child.kill('SIGTERM')
  }
  process.on('SIGINT', () => { stop(); process.exit(0) })
  process.on('SIGTERM', () => { stop(); process.exit(0) })
  child.on('exit', (code) => { process.exitCode = code ?? 0 })
}

async function apiIsUp(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1200) })
    return response.ok
  } catch {
    return false
  }
}

async function waitForWeb(url: string, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1200) })
      if (response.ok) return true
    } catch { /* 等待 vite 启动 */ }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const commandArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(command, commandArgs, { detached: true, stdio: 'ignore' }).unref()
  } catch {
    console.log(`请手动在浏览器打开：${url}`)
  }
}

void main()
