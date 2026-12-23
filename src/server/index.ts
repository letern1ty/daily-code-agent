import express from 'express'
import { randomUUID } from 'node:crypto'
import { getConfig } from '../core/config'
import { updateEnvFile } from '../core/setup'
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
import { addManualWork, deleteManualWork, listManualWork, updateManualWork } from '../core/manualWork'
import { listDailyRunHealth } from '../core/runHealth'
import { previewFallbackRecovery, recoverFallbackReports, type RecoveryPreview, type RecoveryResult } from '../core/reportRecovery'
import { captureReportBackup, listReportBackups, restoreReportBackup, type ReportBackupKind } from '../core/reportBackup'
import { BackupConflictError, createSystemBackup, previewSystemBackup, restoreSystemBackup } from '../core/systemBackup'
import { getProjectAttribution, setProjectAttribution } from '../core/projectAttribution'
import { setItemStage } from '../core/itemStages'
import { collectProjectStats, monthRange } from '../core/projectStats'
import { applyGeneratedCandidate, getDailyRunMetadata, getReportRevision, listDailyReports, ReportConflictError, restoreDailyReportRevision, saveDailyReport, setDailyReportStatus } from '../core/reportHistory'
import { scheduleInstallInstructions, writeLaunchdPlist } from '../core/schedule'
import { listWeeklyReports, runWeeklyReport } from '../core/weeklyReport'
import { applyWeeklyCandidate, getWeeklyRevision, restoreWeeklyRevision, saveWeeklyEdit, setWeeklyStatus } from '../core/weeklyHistory'
import { createKbDashboardData, findKbRecord, searchKbRecords } from '../core/kbDashboard'
import { createKnowledgeDashboardRouter } from './knowledgeDashboardRouter'
import {
  addManualDiscovery,
  generateDiscoverySkillDraft,
  getAgentDiscoveryDashboard,
  refreshAgentDiscoveries,
  updateDiscoveryStatus,
} from '../core/agentDiscovery'
import type { DiscoveryStatus, StatusResponse } from '../core/types'

const app = express()
type RecoveryJob = { id: string; status: 'running' | 'completed' | 'failed'; preview: RecoveryPreview; results: RecoveryResult[]; error?: string }
let recoveryJob: RecoveryJob | null = null
app.use('/api/system-backup', express.json({ limit: '150mb' }))
app.use(express.json())
app.use('/api/knowledge', createKnowledgeDashboardRouter(getConfig()))

app.get('/api/status', async (_request, response) => {
  const config = getConfig()
  const [projects, tags, latestReport, reportTags, reports, projectSystems, mergedSystems] = await Promise.all([
    discoverProjects(config.scanRoot),
    loadOrExtractTags(config),
    readLatestReport(config),
    readLatestReportTags(config),
    listDailyReports(config),
    loadProjectSystems(config.aliasesPath),
    loadMergedSystems(config.aliasesPath),
  ])

  const payload: StatusResponse = {
    config: {
      scanRoot: config.scanRoot,
      reportTime: config.reportTime,
      reportDir: config.reportDir,
      llmEnabled: Boolean(config.llmApiKey),
      llmBaseUrl: config.llmBaseUrl,
      llmModel: config.llmModel,
      excludedProjects: config.excludedProjects,
    },
    projects,
    projectSystems,
    mergedSystems,
    tags,
    reportTags,
    latestReport,
    reports,
  }
  response.json(payload)
})

app.post('/api/config/llm', async (request, response) => {
  const apiKey = typeof request.body?.apiKey === 'string' ? request.body.apiKey.trim() : undefined
  const baseUrl = typeof request.body?.baseUrl === 'string' ? request.body.baseUrl.trim() : ''
  const model = typeof request.body?.model === 'string' ? request.body.model.trim() : ''
  if (!/^https?:\/\/\S+$/.test(baseUrl)) {
    response.status(400).json({ message: 'LLM Base URL 需为 http(s) 地址' })
    return
  }
  if (!model || model.length > 120) {
    response.status(400).json({ message: '模型名称不能为空' })
    return
  }
  if (apiKey !== undefined && apiKey.length > 4096) {
    response.status(400).json({ message: 'API Key 过长' })
    return
  }
  const nextKey = apiKey !== undefined ? apiKey : (getConfig().llmApiKey ?? '')
  await updateEnvFile(process.cwd(), { LLM_API_KEY: nextKey, LLM_BASE_URL: baseUrl, LLM_MODEL: model })
  process.env.LLM_API_KEY = nextKey
  process.env.LLM_BASE_URL = baseUrl
  process.env.LLM_MODEL = model
  response.json({ llmEnabled: Boolean(nextKey), llmBaseUrl: baseUrl, llmModel: model })
})

app.get('/api/weekly', async (_request, response) => {
  response.json({ reports: await listWeeklyReports(getConfig()) })
})

app.post('/api/weekly/generate', async (request, response) => {
  const date = typeof request.body?.date === 'string' ? request.body.date : undefined
  const confirmedOnly = request.body?.confirmedOnly === true
  response.json(await runWeeklyReport(getConfig(), date, confirmedOnly))
})

app.get('/api/weekly/:from/:to/revisions', async (request, response) => {
  response.json({ revision: await getWeeklyRevision(getConfig(), request.params) ?? null })
})

app.post('/api/weekly/:from/:to', async (request, response) => {
  const { markdown, expectedMarkdown, expectedVersion } = request.body ?? {}
  if (typeof markdown !== 'string' || typeof expectedMarkdown !== 'string' || !Number.isInteger(expectedVersion)) {
    response.status(400).json({ message: '周报内容或版本参数不合法' })
    return
  }
  response.json({ revision: await saveWeeklyEdit(getConfig(), request.params, markdown, expectedMarkdown, expectedVersion) })
})

app.post('/api/weekly/:from/:to/status', async (request, response) => {
  const { status, expectedVersion } = request.body ?? {}
  if (!['pending', 'confirmed', 'rewrite'].includes(status) || !Number.isInteger(expectedVersion)) {
    response.status(400).json({ message: '周报状态或版本参数不合法' })
    return
  }
  response.json({ revision: await setWeeklyStatus(getConfig(), request.params, status, expectedVersion) })
})

app.post('/api/weekly/:from/:to/apply-candidate', async (request, response) => {
  if (!Number.isInteger(request.body?.expectedVersion)) {
    response.status(400).json({ message: '周报版本参数不合法' })
    return
  }
  response.json({ revision: await applyWeeklyCandidate(getConfig(), request.params, request.body.expectedVersion) })
})

app.post('/api/weekly/:from/:to/restore', async (request, response) => {
  if (!Number.isInteger(request.body?.restoreVersion) || !Number.isInteger(request.body?.expectedVersion)) {
    response.status(400).json({ message: '周报版本参数不合法' })
    return
  }
  response.json({ revision: await restoreWeeklyRevision(getConfig(), request.params, request.body.restoreVersion, request.body.expectedVersion) })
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

app.post('/api/reports/:date/items/:id/stage', async (request, response) => {
  response.json({ item: await setItemStage(getConfig(), request.params.date, request.params.id, request.body?.stage) })
})

app.get('/api/reports/:date/revisions', async (request, response) => {
  response.json({ revision: await getReportRevision(getConfig(), request.params.date) ?? null })
})

app.get('/api/manual-work/:date', async (request, response) => {
  response.json({ entries: await listManualWork(getConfig(), request.params.date) })
})

app.get('/api/project-stats', async (request, response) => {
  const month = typeof request.query.month === 'string' && /^\d{4}-\d{2}$/.test(request.query.month)
    ? request.query.month
    : getTodayInTimezone(getConfig().timezone).slice(0, 7)
  const result = await collectProjectStats(getConfig(), monthRange(month))
  response.json({
    month,
    projectTokens: result.stats
      .map((stat) => ({ project: stat.project, tokens: stat.tokenUsage.allTokens }))
      .filter((item) => item.tokens > 0),
  })
})

app.get('/api/kb/status', async (_request, response) => {
  response.json({ ...await createKbDashboardData(), view: 'raw_evidence', notice: '原始资料仅供历史查证，不代表当前有效知识。' })
})

app.get('/api/kb/projects', async (_request, response) => {
  const dashboard = await createKbDashboardData()
  response.json({ projects: dashboard.projects, view: 'raw_evidence' })
})

app.get('/api/kb/operations', async (_request, response) => {
  const dashboard = await createKbDashboardData()
  response.json({ operations: dashboard.operations, view: 'raw_evidence' })
})

app.get('/api/kb/search', async (request, response) => {
  const query = typeof request.query.q === 'string' ? request.query.q : ''
  const collection = typeof request.query.collection === 'string' ? request.query.collection : undefined
  const project = typeof request.query.project === 'string' ? request.query.project : undefined
  const offset = typeof request.query.offset === 'string' ? Number(request.query.offset) : 0
  if (!Number.isInteger(offset) || offset < 0 || query.length > 200) {
    response.status(400).json({ message: '搜索参数不合法' })
    return
  }
  response.json({ ...await searchKbRecords(query, { collection, project, offset, limit: 20 }), view: 'raw_evidence', notice: '原始资料仅供历史查证，不代表当前有效知识。' })
})

app.get('/api/kb/records/:id', async (request, response) => {
  const record = await findKbRecord(request.params.id)
  if (!record) {
    response.status(404).json({ message: 'Knowledge record not found' })
    return
  }
  response.json({ record, view: 'raw_evidence', notice: '原始资料仅供历史查证，不代表当前有效知识。' })
})

app.get('/api/qa-records', async (request, response) => {
  const config = getConfig()
  const date = typeof request.query.date === 'string' ? request.query.date : getTodayInTimezone(config.timezone)
  response.json(await getQaRecords(config, date))
})

app.get('/api/run-health', async (_request, response) => {
  response.json({ runs: await listDailyRunHealth(getConfig()) })
})

app.get('/api/project-attribution/:date', async (request, response) => {
  response.json(await getProjectAttribution(getConfig(), request.params.date))
})

app.post('/api/project-attribution/:date', async (request, response) => {
  const { recordId, project, rememberCwd } = request.body ?? {}
  if (typeof recordId !== 'string' || (project !== null && typeof project !== 'string') || (rememberCwd !== undefined && typeof rememberCwd !== 'boolean')) {
    response.status(400).json({ message: '归属更正参数不合法' })
    return
  }
  response.json(await setProjectAttribution(getConfig(), request.params.date, recordId, project, rememberCwd === true))
})

app.get('/api/backups/:kind/:key', async (request, response) => {
  const kind = request.params.kind
  if (kind !== 'daily' && kind !== 'weekly') {
    response.status(400).json({ message: '备份类型不合法' })
    return
  }
  response.json({ backups: await listReportBackups(getConfig(), kind, request.params.key) })
})

app.post('/api/backups/:kind/:key', async (request, response) => {
  const kind = request.params.kind
  if (kind !== 'daily' && kind !== 'weekly') {
    response.status(400).json({ message: '备份类型不合法' })
    return
  }
  response.json({ backup: await captureReportBackup(getConfig(), kind as ReportBackupKind, request.params.key) })
})

app.post('/api/backups/:kind/:key/restore', async (request, response) => {
  const kind = request.params.kind
  if ((kind !== 'daily' && kind !== 'weekly') || typeof request.body?.id !== 'string') {
    response.status(400).json({ message: '备份恢复参数不合法' })
    return
  }
  response.json({ backup: await restoreReportBackup(getConfig(), kind, request.params.key, request.body.id) })
})

app.post('/api/system-backup/export', async (_request, response) => {
  const { path, archive } = await createSystemBackup(getConfig())
  response.download(path, `daily-code-agent-${archive.createdAt.slice(0, 10)}-${archive.id}.json`)
})

app.post('/api/system-backup/preview', async (request, response) => {
  response.json({ preview: await previewSystemBackup(getConfig(), request.body?.archive) })
})

app.post('/api/system-backup/restore', async (request, response) => {
  response.json(await restoreSystemBackup(getConfig(), request.body?.archive, request.body?.expectedFingerprint))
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

app.get('/api/report/recovery-preview', async (request, response) => {
  const from = typeof request.query.from === 'string' ? request.query.from : ''
  const to = typeof request.query.to === 'string' ? request.query.to : ''
  try {
    response.json(await previewFallbackRecovery(getConfig(), from, to))
  } catch (error) {
    response.status(400).json({ message: error instanceof Error ? error.message : '日期范围不合法' })
  }
})

app.post('/api/report/recover', async (request, response) => {
  const { from, to } = request.body ?? {}
  try {
    if (recoveryJob?.status === 'running') {
      response.status(409).json({ message: '已有兜底日报恢复任务正在执行' })
      return
    }
    const config = getConfig()
    const preview = await previewFallbackRecovery(config, from, to)
    if (!preview.modelEnabled) throw new Error('未配置汇总模型，无法恢复规则兜底日报')
    recoveryJob = { id: randomUUID(), status: 'running', preview, results: [] }
    const job = recoveryJob
    void recoverFallbackReports(config, from, to, (result) => { job.results.push(result) })
      .then(() => { job.status = 'completed' })
      .catch((error: unknown) => { job.status = 'failed'; job.error = error instanceof Error ? error.message : '恢复失败' })
    response.status(202).json(job)
  } catch (error) {
    response.status(400).json({ message: error instanceof Error ? error.message : '恢复失败' })
  }
})

app.get('/api/report/recovery-job', (_request, response) => {
  response.json({ job: recoveryJob })
})

app.post('/api/manual-work', async (request, response) => {
  const entry = await addManualWork(getConfig(), request.body ?? {})
  try {
    const result = await runDailyReport(getConfig(), entry.date)
    response.json({ entry, result })
  } catch (error) {
    const message = error instanceof Error ? error.message : '日报生成失败'
    response.status(202).json({ entry, message: `人工事项已保存；日报生成失败，请稍后重试：${message}` })
  }
})

app.put('/api/manual-work/:date/:id', async (request, response) => {
  const entry = await updateManualWork(getConfig(), request.params.date, request.params.id, request.body ?? {})
  try {
    const result = await runDailyReport(getConfig(), entry.date)
    response.json({ entry, result })
  } catch (error) {
    response.status(202).json({ entry, message: `修改已保存，日报生成失败，请稍后重试：${error instanceof Error ? error.message : '未知错误'}` })
  }
})

app.delete('/api/manual-work/:date/:id', async (request, response) => {
  await deleteManualWork(getConfig(), request.params.date, request.params.id)
  try {
    const result = await runDailyReport(getConfig(), request.params.date)
    response.json({ result })
  } catch (error) {
    response.status(202).json({ message: `事项已删除，日报生成失败，请稍后重试：${error instanceof Error ? error.message : '未知错误'}` })
  }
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
  const { markdown, expectedMarkdown, expectedVersion } = request.body ?? {}
  if (typeof markdown !== 'string' || (expectedMarkdown !== undefined && typeof expectedMarkdown !== 'string') || (expectedVersion !== undefined && !Number.isInteger(expectedVersion))) {
    response.status(400).json({ message: '日报内容或版本参数不合法' })
    return
  }
  response.json({ report: await saveDailyReport(getConfig(), request.params.date, markdown, expectedMarkdown, expectedVersion) })
})

app.post('/api/reports/:date/status', async (request, response) => {
  const { status, expectedVersion } = request.body ?? {}
  if (!['pending', 'confirmed', 'rewrite'].includes(status) || (expectedVersion !== undefined && !Number.isInteger(expectedVersion))) {
    response.status(400).json({ message: '日报状态或版本参数不合法' })
    return
  }
  response.json({ revision: await setDailyReportStatus(getConfig(), request.params.date, status, expectedVersion) })
})

app.post('/api/reports/:date/apply-candidate', async (request, response) => {
  const { expectedVersion } = request.body ?? {}
  if (expectedVersion !== undefined && !Number.isInteger(expectedVersion)) {
    response.status(400).json({ message: '日报版本参数不合法' })
    return
  }
  response.json({ report: await applyGeneratedCandidate(getConfig(), request.params.date, expectedVersion) })
})

app.post('/api/reports/:date/restore', async (request, response) => {
  const { restoreVersion, expectedVersion } = request.body ?? {}
  if (!Number.isInteger(restoreVersion) || (expectedVersion !== undefined && !Number.isInteger(expectedVersion))) {
    response.status(400).json({ message: '历史版本参数不合法' })
    return
  }
  response.json({ report: await restoreDailyReportRevision(getConfig(), request.params.date, restoreVersion, expectedVersion) })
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
  const config = getConfig()
  const path = await writeLaunchdPlist(config)
  response.json({
    path,
    installCommands: scheduleInstallInstructions(path, {
      projectRoot: process.cwd(),
      reportTime: config.reportTime,
      weeklyReviewTime: config.weeklyReviewTime,
    }),
  })
})

app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  void _next
  const message = error instanceof Error ? error.message : 'Unexpected server error'
  response.status(error instanceof ReportConflictError || error instanceof BackupConflictError ? 409 : 500).json({ message })
})

const apiPort = getConfig().apiPort ?? 3921
app.listen(apiPort, '127.0.0.1', () => {
  console.log(`Daily Code Agent API listening on http://127.0.0.1:${apiPort}`)
})
