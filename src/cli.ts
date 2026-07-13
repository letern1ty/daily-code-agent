import { Command } from 'commander'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { refreshAgentDiscoveries } from './core/agentDiscovery'
import { createKbAuditReport, renderKbAuditMarkdown } from './core/kbAudit'
import { readChromaRecords } from './core/chromaSqlite'
import { getConfig } from './core/config'
import { discoverProjects } from './core/discoverProjects'
import { monthRange, writeProjectStats } from './core/projectStats'
import { extractAndSaveTags, healDegradedReports, runDailyReport } from './core/report'
import { writeLaunchdPlist, writeWeeklyLaunchdPlist } from './core/schedule'
import { runWeeklyReport } from './core/weeklyReport'
import { describeTokenUsage } from './core/tokenUsage'

const program = new Command()

program.name('daily-code-agent').description('Generate concise local code daily reports.')

program
  .command('projects')
  .description('List projects under SCAN_ROOT')
  .action(async () => {
    const config = getConfig()
    const projects = await discoverProjects(config.scanRoot)
    console.log(JSON.stringify(projects, null, 2))
  })

program
  .command('tags')
  .description('Extract xlsx category tags')
  .action(async () => {
    const tags = await extractAndSaveTags(getConfig())
    console.log(JSON.stringify(tags, null, 2))
  })

program
  .command('report')
  .description('Generate a daily report')
  .option('--date <date>', 'Date in yyyy-MM-dd')
  .action(async (options: { date?: string }) => {
    const result = await runDailyReport(getConfig(), options.date)
    if (result.skipped) {
      console.log(`Skipped: ${result.skipped.reason} (${result.date})`)
      return
    }
    console.log(result.markdown)
    console.log(`Token usage: ${describeTokenUsage(result.tokenUsage)}`)
    console.log(`Report written to ${result.reportPath}`)
  })

program
  .command('discover')
  .description('Refresh GitHub agent discoveries')
  .action(async () => {
    const dashboard = await refreshAgentDiscoveries(getConfig())
    const lastRefresh = dashboard.refreshHistory[dashboard.refreshHistory.length - 1]
    console.log(
      `Discoveries refreshed: +${lastRefresh?.added ?? 0} new, ${lastRefresh?.updated ?? 0} updated, ${dashboard.stats.total} total`,
    )
  })

program
  .command('heal')
  .description('Regenerate recent rule-fallback (degraded) daily reports')
  .option('--days <n>', 'How many past days to scan', '7')
  .action(async (options: { days?: string }) => {
    const results = await healDegradedReports(getConfig(), Number(options.days) || 7)
    if (!results.length) {
      console.log('No degraded reports found.')
      return
    }
    for (const result of results) {
      console.log(`${result.date}: ${result.healed ? 'healed' : 'still degraded'}`)
    }
  })

program
  .command('stats')
  .description('Aggregate project effort days from daily run data')
  .option('--month <yyyy-MM>', 'Aggregate a calendar month (default: current month)')
  .option('--from <yyyy-MM-dd>', 'Range start (overrides --month, requires --to)')
  .option('--to <yyyy-MM-dd>', 'Range end')
  .action(async (options: { month?: string; from?: string; to?: string }) => {
    const config = getConfig()
    const useCustomRange = Boolean(options.from && options.to)
    const month = options.month ?? new Date().toISOString().slice(0, 7)
    const range = useCustomRange ? { from: options.from!, to: options.to! } : monthRange(month)
    const label = useCustomRange ? undefined : month
    const { path, markdown } = await writeProjectStats(config, range, label)
    console.log(markdown)
    console.log(`Stats written to ${path}`)
  })

program
  .command('weekly')
  .description('Generate a weekly summary from daily reports (default: last week)')
  .option('--date <date>', 'Any date inside the target week (yyyy-MM-dd)')
  .action(async (options: { date?: string }) => {
    const result = await runWeeklyReport(getConfig(), options.date)
    console.log(result.markdown)
    if (result.degraded) {
      console.log(`Degraded: ${result.degradedReason ?? 'LLM 浓缩未生效'}`)
    }
    console.log(`Weekly report written to ${result.path}`)
  })

program
  .command('install-schedule')
  .description('Write launchd plists for daily report and Monday weekly summary')
  .action(async () => {
    const config = getConfig()
    const dailyPath = await writeLaunchdPlist(config)
    const weeklyPath = await writeWeeklyLaunchdPlist(config)
    console.log(`Launchd plists written to:\n- ${dailyPath}\n- ${weeklyPath}`)
    console.log('Install with:')
    console.log(`cp "${dailyPath}" "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"`)
    console.log('launchctl load "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"')
    console.log(`cp "${weeklyPath}" "$HOME/Library/LaunchAgents/com.local.daily-code-agent.weekly.plist"`)
    console.log('launchctl load "$HOME/Library/LaunchAgents/com.local.daily-code-agent.weekly.plist"')
  })

program
  .command('kb:audit')
  .description('Generate a read-only knowledge base health report')
  .option('--db <path>', 'Path to Chroma sqlite database')
  .option('--out-dir <path>', 'Directory for audit reports')
  .option('--collection <names>', 'Comma-separated Chroma collections')
  .action(async (options: { db?: string; outDir?: string; collection?: string }) => {
    const config = getConfig()
    const dbPath = options.db ?? join(homedir(), '.hupu-kb/chroma_db/chroma.sqlite3')
    const outDir = options.outDir ?? join(config.dataDir, 'kb-audits')
    const collections = splitOption(options.collection) ?? ['bugs', 'apis', 'decisions', 'todos', 'notes']
    const date = new Date().toISOString().slice(0, 10)

    const records = await readChromaRecords({ dbPath, collections })
    const report = createKbAuditReport(records, date)
    const markdown = renderKbAuditMarkdown(report)
    await mkdir(outDir, { recursive: true })
    const reportPath = join(outDir, `${date}.md`)
    await writeFile(reportPath, markdown, 'utf8')

    console.log(`Knowledge base audit written to ${reportPath}`)
    console.log(`Scanned ${records.length} records from ${collections.join(', ')}`)
  })

await program.parseAsync()

function splitOption(value?: string): string[] | undefined {
  if (!value) {
    return undefined
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}
