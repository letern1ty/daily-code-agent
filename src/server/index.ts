import express from 'express'
import { getConfig } from '../core/config'
import { discoverProjects } from '../core/discoverProjects'
import { buildOkrBoard, loadOkr, setMilestoneDone } from '../core/okr'
import { loadMergedSystems, loadProjectSystems } from '../core/projectSystems'
import { createProjectProfiles } from '../core/profiles'
import { getTodayInTimezone } from '../core/codingTokenUsage'
import {
  extractAndSaveTags,
  loadOrExtractTags,
  readLatestReport,
  readLatestReportTags,
  runDailyReport,
  updateDailyCodingTokenUsage,
} from '../core/report'
import { getQaRecords, refreshQaRecords } from '../core/qaRecords'
import { getDailyRunMetadata, listDailyReports, saveDailyReport } from '../core/reportHistory'
import { writeLaunchdPlist } from '../core/schedule'
import { listWeeklyReports } from '../core/weeklyReport'
import { createKbDashboardData, findKbRecord } from '../core/kbDashboard'
import { answerDailyAgentChat } from '../core/chatAgent'
import {
  addManualDiscovery,
  generateDiscoverySkillDraft,
  getAgentDiscoveryDashboard,
  refreshAgentDiscoveries,
  updateDiscoveryStatus,
} from '../core/agentDiscovery'
import type { DiscoveryStatus, StatusResponse } from '../core/types'

const app = express()
app.use(express.json())

app.get('/api/status', async (_request, response) => {
  const config = getConfig()
  const today = getTodayInTimezone(config.timezone)
  const [projects, tags, latestReport, reportTags, reports, qaRecords, projectSystems, mergedSystems] = await Promise.all([
    discoverProjects(config.scanRoot),
    loadOrExtractTags(config),
    readLatestReport(config),
    readLatestReportTags(config),
    listDailyReports(config),
    getQaRecords(config, today),
    loadProjectSystems(config.aliasesPath),
    loadMergedSystems(config.aliasesPath),
  ])

  const payload: StatusResponse = {
    config: {
      scanRoot: config.scanRoot,
      reportTime: config.reportTime,
      reportDir: config.reportDir,
      llmEnabled: Boolean(config.llmApiKey),
    },
    projects,
    projectSystems,
    mergedSystems,
    tags,
    reportTags,
    latestReport,
    reports,
    qaRecordsSummary: qaRecords.summary,
  }
  response.json(payload)
})

app.get('/api/weekly', async (_request, response) => {
  response.json({ reports: await listWeeklyReports(getConfig()) })
})

app.get('/api/okr', async (_request, response) => {
  response.json({ okr: await loadOkr(getConfig()), board: await buildOkrBoard(getConfig()) })
})

app.post('/api/okr/milestone', async (request, response) => {
  const { krId, milestoneId, done } = request.body as { krId?: string; milestoneId?: string; done?: boolean }
  if (!krId || !milestoneId || typeof done !== 'boolean') {
    response.status(400).json({ error: 'krId/milestoneId/done 参数不合法' })
    return
  }
  await setMilestoneDone(getConfig(), krId, milestoneId, done)
  response.json({ board: await buildOkrBoard(getConfig()) })
})

app.get('/api/reports', async (_request, response) => {
  response.json({ reports: await listDailyReports(getConfig()) })
})

app.get('/api/reports/:date/run', async (request, response) => {
  response.json(await getDailyRunMetadata(getConfig(), request.params.date))
})

app.get('/api/kb/status', async (_request, response) => {
  response.json(await createKbDashboardData())
})

app.get('/api/kb/projects', async (_request, response) => {
  const dashboard = await createKbDashboardData()
  response.json({ projects: dashboard.projects })
})

app.get('/api/kb/operations', async (_request, response) => {
  const dashboard = await createKbDashboardData()
  response.json({ operations: dashboard.operations })
})

app.get('/api/kb/records/:id', async (request, response) => {
  const record = await findKbRecord(request.params.id)
  if (!record) {
    response.status(404).json({ message: 'Knowledge record not found' })
    return
  }
  response.json({ record })
})

app.get('/api/qa-records', async (request, response) => {
  const config = getConfig()
  const date = typeof request.query.date === 'string' ? request.query.date : getTodayInTimezone(config.timezone)
  response.json(await getQaRecords(config, date))
})

app.post('/api/qa-records/refresh', async (request, response) => {
  const config = getConfig()
  const date = request.body?.date ?? getTodayInTimezone(config.timezone)
  response.json(await refreshQaRecords(config, date))
})

app.post('/api/tags/extract', async (_request, response) => {
  const tags = await extractAndSaveTags(getConfig())
  response.json({ tags })
})

app.post('/api/profiles/init', async (_request, response) => {
  const config = getConfig()
  const projects = await discoverProjects(config.scanRoot)
  const tags = await loadOrExtractTags(config)
  response.json({ projects: await createProjectProfiles(projects, config.profileDir, tags) })
})

app.post('/api/report/generate', async (request, response) => {
  const result = await runDailyReport(getConfig(), request.body?.date)
  response.json(result)
})

app.post('/api/current/update', async (request, response) => {
  const result = await runDailyReport(getConfig(), request.body?.date)
  response.json(result)
})

app.post('/api/tokens/update', async (request, response) => {
  const result = await updateDailyCodingTokenUsage(getConfig(), request.body?.date)
  response.json(result)
})

app.post('/api/reports/:date', async (request, response) => {
  response.json({ report: await saveDailyReport(getConfig(), request.params.date, request.body?.markdown ?? '') })
})

app.post('/api/chat', async (request, response) => {
  response.json(
    await answerDailyAgentChat(getConfig(), String(request.body?.message ?? ''), request.body?.messages ?? []),
  )
})

app.get('/api/discoveries', async (_request, response) => {
  response.json(await getAgentDiscoveryDashboard(getConfig()))
})

app.post('/api/discoveries/refresh', async (_request, response) => {
  response.json(await refreshAgentDiscoveries(getConfig()))
})

app.post('/api/discoveries/manual', async (request, response) => {
  response.json(await addManualDiscovery(getConfig(), String(request.body?.url ?? '')))
})

app.post('/api/discoveries/:id/status', async (request, response) => {
  response.json(await updateDiscoveryStatus(getConfig(), request.params.id, request.body?.status as DiscoveryStatus))
})

app.post('/api/discoveries/:id/skill-draft', async (request, response) => {
  response.json(await generateDiscoverySkillDraft(getConfig(), request.params.id))
})

app.post('/api/schedule/write', async (_request, response) => {
  const path = await writeLaunchdPlist(getConfig())
  response.json({
    path,
    installCommands: [
      `cp "${path}" "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"`,
      'launchctl load "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"',
    ],
  })
})

app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  void _next
  const message = error instanceof Error ? error.message : 'Unexpected server error'
  response.status(500).json({ message })
})

app.listen(3921, '127.0.0.1', () => {
  console.log('Daily Code Agent API listening on http://127.0.0.1:3921')
})
