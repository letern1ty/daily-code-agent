import { Command } from 'commander'
import dotenv from 'dotenv'
import { existsSync } from 'node:fs'
import { mkdir, readFile as readTextFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { runScheduledTasks } from './core/scheduledRun'
import { applyKnowledgeFeedback, getKnowledgeContext } from './core/knowledgeContext'
import { hasKnowledgeRuntimeConfiguration, initializeKnowledgeRegistry, readKnowledgeRegistry } from './core/knowledgeRegistry'
import { discoverKnowledgeSessions, enrollKnowledgeSession, getKnowledgeSourceEvidence, type KnowledgeSourceInput } from './core/knowledgeSessionDiscovery'
import { runKnowledgeBackground } from './core/knowledgeBackground'
import { recordKnowledgeBackgroundOutcome, writeKnowledgeBackgroundSchedule } from './core/knowledgeBackgroundSchedule'
import { hashLegacyKnowledgeRecord, readKnowledgeLegacyReviews, readLegacyKnowledgeRecords,
  reviewLegacyKnowledgeRecord, type ReviewLegacyKnowledgeInput } from './core/knowledgeLegacyReview'
import { readFile } from 'node:fs/promises'
import { classifyKnowledgePilotItem, getKnowledgePilotPending, getKnowledgePilotHandoff, getKnowledgePilotStatus, reviseKnowledgePilotItem, runKnowledgePilot, searchKnowledgePilot, type KnowledgePilotScope } from './core/knowledgePilot'
import { refreshAgentDiscoveries } from './core/agentDiscovery'
import { healMissingSessionArchives, runDailySessionArchive, runWeeklyKnowledgeReview, searchSessionFacts } from './core/sessionArchive'
import { createKbAuditReport, renderKbAuditMarkdown } from './core/kbAudit'
import { readChromaRecords } from './core/chromaSqlite'
import { expandHomePath, getConfig } from './core/config'
import { discoverProjects } from './core/discoverProjects'
import { monthRange, writeProjectStats } from './core/projectStats'
import { extractAndSaveTags, healDegradedReports, runDailyReport } from './core/report'
import { createSharePackage } from './core/sharePackage'
import { scheduleInstallInstructions, writeLaunchdPlist } from './core/schedule'
import { buildSetupValues, formatDoctorReport, runDoctor, writeSetupEnv, type SetupValues } from './core/setup'
import { runWeeklyReport } from './core/weeklyReport'
import { describeTokenUsage } from './core/tokenUsage'

const program = new Command()

program.name('daily-code-agent').description('Generate concise local code daily reports.')

program
  .command('setup')
  .description('交互式生成 .env：自动探测扫描目录、作者邮箱与可选 LLM 配置')
  .option('--yes', '使用自动检测的默认值，不进入交互提问')
  .option('--force', '覆盖已有 .env（会先备份原文件）')
  .option('--scan-root <paths>', '逗号分隔的项目扫描根目录')
  .option('--author-emails <emails>', '用于过滤 git 提交的作者邮箱，逗号分隔')
  .option('--llm-api-key <key>', 'OpenAI 兼容接口密钥（留空时使用规则摘要）')
  .option('--llm-base-url <url>', 'OpenAI 兼容接口地址')
  .option('--llm-model <model>', '模型名称')
  .option('--report-time <HH:mm>', '每日日报触发时间')
  .option('--timezone <tz>', '时区，例如 Asia/Shanghai')
  .option('--obsidian-vault <path>', '可选：Obsidian Vault 路径')
  .option('--api-port <port>', '本地 API 端口，默认 3921')
  .action(async (options: {
    yes?: boolean; force?: boolean; scanRoot?: string; authorEmails?: string; llmApiKey?: string
    llmBaseUrl?: string; llmModel?: string; reportTime?: string; timezone?: string; obsidianVault?: string; apiPort?: string
  }) => {
    const cwd = process.cwd()
    const envPath = join(cwd, '.env')
    const existing: Partial<SetupValues> = {}
    try {
      const parsed = dotenv.parse(await readTextFile(envPath, 'utf8'))
      if (parsed.SCAN_ROOT) existing.scanRoot = parsed.SCAN_ROOT
      if (parsed.AUTHOR_EMAILS) existing.authorEmails = parsed.AUTHOR_EMAILS
      if (parsed.LLM_API_KEY) existing.llmApiKey = parsed.LLM_API_KEY
      if (parsed.LLM_BASE_URL) existing.llmBaseUrl = parsed.LLM_BASE_URL
      if (parsed.LLM_MODEL) existing.llmModel = parsed.LLM_MODEL
      if (parsed.REPORT_TIME) existing.reportTime = parsed.REPORT_TIME
      if (parsed.TIMEZONE) existing.timezone = parsed.TIMEZONE
      if (parsed.OBSIDIAN_VAULT) existing.obsidianVault = parsed.OBSIDIAN_VAULT
      if (parsed.API_PORT) existing.apiPort = Number(parsed.API_PORT) || undefined
    } catch { /* 首次运行没有 .env */ }
    const flagValues: Partial<SetupValues> = {
      ...(options.scanRoot ? { scanRoot: options.scanRoot } : {}),
      ...(options.authorEmails !== undefined ? { authorEmails: options.authorEmails } : {}),
      ...(options.llmApiKey !== undefined ? { llmApiKey: options.llmApiKey } : {}),
      ...(options.llmBaseUrl ? { llmBaseUrl: options.llmBaseUrl } : {}),
      ...(options.llmModel ? { llmModel: options.llmModel } : {}),
      ...(options.reportTime ? { reportTime: options.reportTime } : {}),
      ...(options.timezone ? { timezone: options.timezone } : {}),
      ...(options.obsidianVault ? { obsidianVault: options.obsidianVault } : {}),
      ...(options.apiPort ? { apiPort: Number(options.apiPort) || undefined } : {}),
    }
    const defaults = await buildSetupValues({ ...existing, ...flagValues }, { cwd })
    let values = defaults
    let force = options.force === true
    if (!options.yes && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        if (await readFileSafe(envPath) && !force) {
          const overwrite = (await rl.question('.env 已存在，是否覆盖？(y/N): ')).trim().toLowerCase()
          if (overwrite !== 'y' && overwrite !== 'yes') {
            console.log('已取消，未修改 .env。')
            return
          }
          force = true
        }
        console.log('直接回车使用方括号内的默认值。')
        const ask = async (label: string, fallback: string) => {
          const answer = (await rl.question(`${label} [${fallback}]: `)).trim()
          return answer || fallback
        }
        values = {
          ...defaults,
          scanRoot: await ask('项目扫描根目录（逗号分隔）', defaults.scanRoot),
          authorEmails: await ask('Git 提交作者邮箱（逗号分隔，可留空）', defaults.authorEmails),
          llmApiKey: await ask('LLM API Key（留空则使用规则摘要）', defaults.llmApiKey),
          llmBaseUrl: await ask('LLM Base URL', defaults.llmBaseUrl),
          llmModel: await ask('LLM Model', defaults.llmModel),
          reportTime: await ask('每日日报生成时间 HH:mm', defaults.reportTime),
        }
      } finally {
        rl.close()
      }
    }
    const result = await writeSetupEnv({ cwd, values, force })
    console.log(`配置已写入 ${result.envPath}`)
    if (result.backupPath) console.log(`原配置已备份到 ${result.backupPath}`)
    if (!result.values.llmApiKey) console.log('提示：未配置 LLM_API_KEY，日报将使用规则摘要；可稍后编辑 .env 再运行。')
    console.log('下一步：')
    console.log('  npm run agent -- doctor         # 检查配置')
    console.log('  npm run agent -- report         # 生成今天的日报')
    console.log('  npm run dev                     # 启动 Web 工作台 http://127.0.0.1:5173/')
  })

program
  .command('share')
  .description('打包可发给别人的干净副本（自动排除 .env、个人数据与依赖，并扫描密钥）')
  .option('--out <path>', '输出 zip 路径，默认 ./daily-code-agent-share.zip')
  .action(async (options: { out?: string }) => {
    const result = await createSharePackage({ root: process.cwd(), outPath: options.out })
    console.log(`分享包已生成：${result.outPath}`)
    console.log(`包含 ${result.fileCount} 个文件，压缩后 ${(result.bytes / 1024).toFixed(1)} KiB；已扫描本机 ${result.excludedSecretsChecked} 个密钥值，均未进入包内。`)
    console.log('对方解压后执行：npm install && npm start（或双击 start.command / start.bat）')
  })

program
  .command('doctor')
  .description('检查 Node 版本、扫描根目录、LLM 配置与可选集成是否就绪')
  .action(async () => {
    const result = await runDoctor(getConfig(), { cwd: process.cwd() })
    console.log(formatDoctorReport(result.checks))
    if (!result.ok) process.exitCode = 1
  })

program.command('scheduled')
  .description('按到期时间与阶段回执补偿日常任务，支持延迟和睡眠唤醒')
  .action(async () => {
    const result = await runScheduledTasks(getConfig())
    console.log(JSON.stringify(result, null, 2))
    if (result.failedCount > 0) process.exitCode = 1
  })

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
  .description('Regenerate missing reports and session archives from recent days')
  .option('--days <n>', 'How many past days to scan', '7')
  .action(async (options: { days?: string }) => {
    const config = getConfig()
    const [reportResults, archiveResults] = await Promise.all([
      healDegradedReports(config, Number(options.days) || 7),
      healMissingSessionArchives(config, Number(options.days) || 7),
    ])
    if (!reportResults.length && !archiveResults.length) {
      console.log('Nothing to heal.')
      return
    }
    for (const result of reportResults) {
      console.log(`${result.date} (${result.reason}): ${result.healed ? 'healed' : 'failed'}`)
    }
    for (const result of archiveResults) {
      console.log(`${result.date} (session archive): ${result.archived ? 'healed' : 'failed'}`)
    }
    if (reportResults.some((result) => !result.healed) || archiveResults.some((result) => !result.archived)) process.exitCode = 1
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
  .description('Generate the rolling weekly summary (default: current week Mon→today)')
  .option('--date <date>', 'Any date inside the target week (yyyy-MM-dd)')
  .action(async (options: { date?: string }) => {
    const result = await runWeeklyReport(getConfig(), options.date)
    console.log(result.markdown)
    console.log(`Weekly report written to ${result.path}`)
  })

program
  .command('archive')
  .description('归档本地会话并隔离待核验候选，不直接写入永久知识库')
  .option('--date <date>', 'Date in yyyy-MM-dd')
  .action(async (options: { date?: string }) => {
    const result = await runDailySessionArchive(getConfig(), options.date)
    console.log(`Session archive: ${result.notePath ?? result.manifestPath}`)
    console.log(`记录：${result.sessionCount}；候选：${result.candidateCount}；待核验：${result.deferredCount}；永久库写入：${result.syncedCount}`)
    console.log(`完整性回执：${result.manifestPath}`)
    if (result.sessionCount < 3) {
      console.warn(`Warning: only ${result.sessionCount} source sessions were found. Check local Codex/Claude/OpenCode logs and date attribution before trusting this archive as a complete daily record.`)
    }
    const summary = result.outputSummary
    console.log(`Summary: ${summary.summaryCount} conclusions; ${summary.activeFactCount} active facts; ${summary.blockedFactCount} blocked; ${summary.solutionCount} verified solutions.`)
    console.log(`Audit: ${summary.supersededFactCount} superseded facts; ${summary.candidateCount} cross-date candidates; ${summary.pendingClassificationCount} pending classifications.`)
    console.log(`Artifacts: ${(summary.artifactBytes / 1024).toFixed(1)} KiB written today; transient retention ${result.retention.retentionDays} days; cleaned ${result.retention.removedFiles.length} files / ${(result.retention.removedBytes / 1024).toFixed(1)} KiB.`)
  })

program
  .command('facts:search')
  .description('Search only active/blocked session facts; audit and superseded facts are excluded')
  .requiredOption('--query <text>', 'Natural-language query')
  .option('--project <name>', 'Restrict to one project')
  .option('--limit <number>', 'Maximum results (default: 3)', '3')
  .action(async (options: { query: string; project?: string; limit: string }) => {
    const results = await searchSessionFacts(getConfig().dataDir, options.query, options.project, Number(options.limit) || 3)
    console.log(JSON.stringify(results, null, 2))
  })

program.command('pilot:run')
  .description('采集已登记的 Codex 工作项目与个人主题试点')
  .option('--date <date>', '日期 YYYY-MM-DD')
  .option('--if-configured', '未配置时明确跳过')
  .action(async (options: { date?: string; ifConfigured?: boolean }) => {
    const config = getConfig()
    if (options.ifConfigured && !(await hasKnowledgeRuntimeConfiguration(config))) {
      console.log('知识试运行未配置，跳过。')
      return
    }
    console.log(JSON.stringify(await runKnowledgePilot(config, options.date), null, 2))
  })

program.command('pilot:search')
  .description('在明确的工作或个人范围内查找试点记录')
  .requiredOption('--scope <scope>', 'work 或 personal')
  .requiredOption('--query <text>', '检索文字')
  .option('--limit <n>', '最多条数', '5')
  .action(async (options: { scope: KnowledgePilotScope; query: string; limit: string }) => {
    console.log(JSON.stringify(await searchKnowledgePilot(getConfig(), { scope: options.scope, query: options.query, limit: Number(options.limit) }), null, 2))
  })

program.command('pilot:revise')
  .description('更正或撤出试点条目；原始工具历史单独保留')
  .requiredOption('--id <id>', '条目标识')
  .requiredOption('--revision <n>', '当前版本')
  .requiredOption('--action <action>', 'correct 或 forget')
  .option('--text <text>', '更正后的文字')
  .action(async (options: { id: string; revision: string; action: 'correct' | 'forget'; text?: string }) => {
    console.log(JSON.stringify(await reviseKnowledgePilotItem(getConfig(), { id: options.id, expectedRevision: Number(options.revision), action: options.action, text: options.text }), null, 2))
  })

program.command('pilot:handoff')
  .description('生成当前试点任务的来源与进度交接')
  .requiredOption('--scope <scope>', 'work 或 personal')
  .option('--project <name>', '项目或主题')
  .action(async (options: { scope: KnowledgePilotScope; project?: string }) => {
    console.log((await getKnowledgePilotHandoff(getConfig(), options)).markdown)
  })

program.command('pilot:status')
  .description('查看真实观察日期、范围计数、失败与延迟指标')
  .action(async () => { console.log(JSON.stringify(await getKnowledgePilotStatus(getConfig()), null, 2)) })

program.command('knowledge:context')
  .description('读取已登记范围的相关试点与旧知识，供独立聊天入口使用')
  .requiredOption('--scope <scope>', 'work 或 personal，由助手按当前任务决定')
  .requiredOption('--query <text>', '当前任务的检索主题')
  .option('--project <name>', '限定已登记项目')
  .option('--limit <n>', '最多1到20条', '5')
  .action(async (options: { scope: KnowledgePilotScope; query: string; project?: string; limit: string }) => {
    console.log(JSON.stringify(await getKnowledgeContext(getConfig(), { ...options, limit: Number(options.limit) }), null, 2))
  })

program.command('knowledge:init')
  .description('显式迁入已有项目与来源范围，建立独立知识运行注册表')
  .action(async () => { console.log(JSON.stringify(await initializeKnowledgeRegistry(getConfig()), null, 2)) })

program.command('knowledge:registry')
  .description('查看独立知识运行范围；不启用全局推广')
  .action(async () => { console.log(JSON.stringify(await readKnowledgeRegistry(getConfig()), null, 2)) })

program.command('knowledge:background')
  .description('独立处理两域试点后台分类，默认仅预览，不生成日报')
  .requiredOption('--prompt-path <path>', '受治理分类提示词绝对路径')
  .requiredOption('--prompt-sha256 <hash>', '经复审提示词完整哈希')
  .option('--date <date>', '本次采集日期，默认当前配置时区日期')
  .option('--limit <n>', '每批1到5条', '5')
  .option('--apply', '核验通过后实际登记/分类')
  .action(async (options: { promptPath: string; promptSha256: string; date?: string; limit: string; apply?: boolean }) => {
    const config = getConfig()
    try {
      const result = await runKnowledgeBackground(config, { ...options, limit: Number(options.limit), apply: options.apply === true })
      if (options.apply) await recordKnowledgeBackgroundOutcome(config, true)
      console.log(JSON.stringify(result, null, 2))
    } catch {
      if (options.apply) await recordKnowledgeBackgroundOutcome(config, false)
      console.error('后台分类未完成；保留待处理状态并将在后续唤醒中重试，详情见私有运行回执。')
      process.exitCode = 1
    }
  })

program.command('knowledge:background-schedule')
  .description('生成独立试点LaunchAgent配置；不自动加载或启用全局模式')
  .requiredOption('--prompt-path <path>', '受治理分类提示词绝对路径')
  .requiredOption('--prompt-sha256 <hash>', '经复审提示词完整哈希')
  .action(async (options: { promptPath: string; promptSha256: string }) => {
    console.log(JSON.stringify(await writeKnowledgeBackgroundSchedule(getConfig(), {
      ...options, projectRoot: process.cwd(), nodePath: process.execPath,
    }), null, 2))
  })

program.command('knowledge:legacy-reviews')
  .description('管理员查看旧知识补证侧表，普通对话MCP不暴露此入口')
  .action(async () => { console.log(JSON.stringify(await readKnowledgeLegacyReviews(getConfig()), null, 2)) })

program.command('knowledge:legacy-source')
  .description('管理员读取一条原始旧知识及完整typed metadata指纹以核验归属')
  .requiredOption('--collection <name>', '原集合')
  .requiredOption('--id <id>', '原记录标识')
  .action(async (options: { collection: string; id: string }) => {
    const matches = (await readLegacyKnowledgeRecords(getConfig())).filter(r => r.collection === options.collection && r.id === options.id)
    if (matches.length !== 1) throw new Error('旧知识源未能唯一定位。')
    console.log(JSON.stringify({ record: matches[0], sourceContentHash: hashLegacyKnowledgeRecord(matches[0]) }, null, 2))
  })

program.command('knowledge:review-legacy')
  .description('管理员依据本机证据为旧知识补范围，不修改原始Chroma或晋升事实')
  .requiredOption('--input <path>', '完整结构化补证JSON文件，由助手生成')
  .action(async (options: { input: string }) => {
    const input = JSON.parse(await readFile(options.input, 'utf8')) as ReviewLegacyKnowledgeInput
    console.log(JSON.stringify(await reviewLegacyKnowledgeRecord(getConfig(), input), null, 2))
  })

program.command('knowledge:discover-sessions')
  .description('发现已有选定项目或主题的新会话线索，仅生成私有待审建议')
  .requiredOption('--date <date>', '日期YYYY-MM-DD')
  .option('--limit <n>', '最多1到100个待审会话', '20')
  .action(async (options: { date: string; limit: string }) => {
    console.log(JSON.stringify(await discoverKnowledgeSessions(getConfig(), { date: options.date, limit: Number(options.limit) }), null, 2))
  })

program.command('knowledge:source')
  .description('按身份和完整哈希重读本地来源，供助手核验原文')
  .requiredOption('--date <date>', '来源快照日期')
  .requiredOption('--session-id <id>', '原生会话标识，由助手定位')
  .requiredOption('--turn-id <id>', '原生轮次标识')
  .requiredOption('--source-path <path>', '实际本地Codex日志路径')
  .requiredOption('--source-content-hash <sha256>', '完整净化正文哈希')
  .action(async (options: KnowledgeSourceInput) => {
    console.log(JSON.stringify(await getKnowledgeSourceEvidence(getConfig(), options), null, 2))
  })

program.command('knowledge:enroll-session')
  .description('核验本地原文后登记选定项目的新会话，正文仍逐轮待分类')
  .requiredOption('--date <date>', '来源快照日期')
  .requiredOption('--session-id <id>', '原生会话标识')
  .requiredOption('--turn-id <id>', '原生轮次标识')
  .requiredOption('--source-path <path>', '实际本地Codex日志路径')
  .requiredOption('--source-content-hash <sha256>', '完整净化正文哈希')
  .requiredOption('--project <name>', '已有登记项目或主题')
  .requiredOption('--reason <text>', '本轮完整原文的核验理由')
  .requiredOption('--expected-revision <n>', '注册表当前版本')
  .action(async (options: KnowledgeSourceInput & { project: string; reason: string; expectedRevision: string }) => {
    console.log(JSON.stringify(await enrollKnowledgeSession(getConfig(), { ...options, expectedRevision: Number(options.expectedRevision) }), null, 2))
  })

program.command('knowledge:feedback')
  .description('处理明确的自然语言知识更正或撤出，目标含混时保持原记录')
  .requiredOption('--scope <scope>', 'work 或 personal')
  .requiredOption('--utterance <text>', '用户明确的更正或撤出原话')
  .option('--query <text>', '助手从当前任务提取的目标主题')
  .option('--project <name>', '限定已登记项目')
  .option('--target-id <id>', '已检索到的稳定标识，由助手处理')
  .option('--expected-revision <revision>', '已检索到的当前版本，由助手处理')
  .action(async (options: { scope: KnowledgePilotScope; utterance: string; query?: string; project?: string; targetId?: string; expectedRevision?: string }) => {
    console.log(JSON.stringify(await applyKnowledgeFeedback(getConfig(), options), null, 2))
  })

program.command('pilot:pending')
  .description('查看已限定来源内的私有待分类轮次，不导出到工作视图')
  .action(async () => { console.log(JSON.stringify(await getKnowledgePilotPending(getConfig()), null, 2)) })

program.command('pilot:classify')
  .description('核验具体轮次后明确其范围；含混内容继续隔离')
  .requiredOption('--id <id>', '条目标识')
  .requiredOption('--revision <n>', '当前版本')
  .requiredOption('--scope <scope>', 'work 或 personal')
  .requiredOption('--project <name>', '已登记项目或主题')
  .requiredOption('--reason <text>', '本轮归属依据')
  .action(async (options: { id: string; revision: string; scope: KnowledgePilotScope; project: string; reason: string }) => {
    console.log(JSON.stringify(await classifyKnowledgePilotItem(getConfig(), { ...options, expectedRevision: Number(options.revision) }), null, 2))
  })

program
  .command('review')
  .description('Generate the weekly Obsidian knowledge review')
  .option('--date <date>', 'Any date inside the target week (yyyy-MM-dd)')
  .action(async (options: { date?: string }) => {
    const result = await runWeeklyKnowledgeReview(getConfig(), options.date)
    console.log(`Knowledge review written to ${result.path}`)
  })

program
  .command('install-schedule')
  .description('生成定时任务配置并按当前系统打印安装命令（macOS launchd / Linux cron / Windows schtasks）')
  .action(async () => {
    const config = getConfig()
    const dailyPath = await writeLaunchdPlist(config)
    console.log(`Launchd plist written to ${dailyPath}`)
    console.log('Install with:')
    for (const line of scheduleInstallInstructions(dailyPath, {
      projectRoot: process.cwd(),
      reportTime: config.reportTime,
      weeklyReviewTime: config.weeklyReviewTime,
    })) {
      console.log(line)
    }
  })

program
  .command('kb:audit')
  .description('Generate a read-only knowledge base health report')
  .option('--db <path>', 'Path to Chroma sqlite database')
  .option('--out-dir <path>', 'Directory for audit reports')
  .option('--collection <names>', 'Comma-separated Chroma collections')
  .action(async (options: { db?: string; outDir?: string; collection?: string }) => {
    const config = getConfig()
    const dbPath = options.db ? expandHomePath(options.db) : join(homedir(), '.hupu-kb/chroma_db/chroma.sqlite3')
    if (!existsSync(dbPath)) {
      console.error(`未找到 Chroma 数据库：${dbPath}。这是可选集成，可用 --db 指定路径。`)
      process.exitCode = 1
      return
    }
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

async function readFileSafe(path: string): Promise<string | undefined> {
  try { return await readTextFile(path, 'utf8') } catch { return undefined }
}
