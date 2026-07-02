import { Command } from 'commander'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createKbAuditReport, renderKbAuditMarkdown } from './core/kbAudit'
import { readChromaRecords } from './core/chromaSqlite'
import { getConfig } from './core/config'
import { discoverProjects } from './core/discoverProjects'
import { extractAndSaveTags } from './core/report'
import { runDailyReport } from './core/report'
import { writeLaunchdPlist } from './core/schedule'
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
  .command('install-schedule')
  .description('Write a launchd plist for daily 21:00 generation')
  .action(async () => {
    const path = await writeLaunchdPlist(getConfig())
    console.log(`Launchd plist written to ${path}`)
    console.log('Install with:')
    console.log(`cp "${path}" "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"`)
    console.log('launchctl load "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"')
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
