import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { applyGeneratedCandidate, getReportRevision, listDailyReports, restoreDailyReportRevision, saveDailyReport, saveDailyRunEvidence, saveGeneratedDailyReport, setDailyReportStatus } from './reportHistory'
import { captureReportBackup, restoreReportBackup } from './reportBackup'

describe('listDailyReports', () => {
  test('requires reconfirmation when confirmed content changes', async () => {
    const root = join(tmpdir(), `daily-reconfirm-${Date.now()}-${Math.random()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    const date = '2026-06-10'
    await mkdir(config.reportDir, { recursive: true })
    await saveGeneratedDailyReport(config, date, '# first')
    await setDailyReportStatus(config, date, 'confirmed', 1)
    const saved = await saveDailyReport(config, date, '# changed', '# first', 2)
    expect(saved.status).toBe('pending')
    expect((await getReportRevision(config, date))?.history.at(-1)?.status).toBe('pending')
  })

  test('restores the matching candidate run before adopting a backed-up candidate', async () => {
    const root = join(tmpdir(), `daily-candidate-backup-${Date.now()}-${Math.random()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    const date = '2026-06-11'
    await mkdir(config.reportDir, { recursive: true })
    await saveGeneratedDailyReport(config, date, '# original')
    await mkdir(join(config.dataDir, 'runs'), { recursive: true })
    await writeFile(join(config.dataDir, 'runs', `${date}.json`), '{"marker":"original"}')
    await saveDailyReport(config, date, '# manual', '# original', 1)
    await saveGeneratedDailyReport(config, date, '# candidate A')
    await writeFile(join(config.dataDir, 'runs', `${date}.candidate.json`), JSON.stringify({
      marker: 'A', reportMarkdownSha256: createHash('sha256').update('# candidate A').digest('hex'),
    }))
    const backup = await captureReportBackup(config, 'daily', date)
    await saveGeneratedDailyReport(config, date, '# candidate B')
    await writeFile(join(config.dataDir, 'runs', `${date}.candidate.json`), JSON.stringify({
      marker: 'B', reportMarkdownSha256: createHash('sha256').update('# candidate B').digest('hex'),
    }))
    await restoreReportBackup(config, 'daily', date, backup!.id)
    const revision = (await getReportRevision(config, date))!
    expect(revision.candidateMarkdown).toBe('# candidate A')
    const result = await applyGeneratedCandidate(config, date, revision.version)
    expect(result.markdown).toBe('# candidate A')
    expect(JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')).marker).toBe('A')
  })

  test('restoring a candidate-generation revision keeps its original body and run together', async () => {
    const root = join(tmpdir(), `daily-candidate-revision-${Date.now()}-${Math.random()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    const date = '2026-06-12'
    await mkdir(config.reportDir, { recursive: true })
    const original = await saveGeneratedDailyReport(config, date, '# original')
    await saveDailyRunEvidence(config, date, original, { date, reportMarkdownSha256: createHash('sha256').update('# original').digest('hex'), reportTags: [] })
    await saveDailyReport(config, date, '# manual', '# original', 1)
    const candidate = await saveGeneratedDailyReport(config, date, '# candidate')
    await saveDailyRunEvidence(config, date, candidate, { date, reportMarkdownSha256: createHash('sha256').update('# candidate').digest('hex'), reportTags: [] })
    const snapshot = JSON.parse(await readFile(join(config.dataDir, 'report-revisions', `${date}.v${candidate.revision.version}.run.json`), 'utf8'))
    expect(snapshot.reportMarkdownSha256).toBe(createHash('sha256').update('# original').digest('hex'))
    const applied = await applyGeneratedCandidate(config, date, candidate.revision.version)
    const restored = await restoreDailyReportRevision(config, date, candidate.revision.version, applied.version)
    expect(restored.markdown).toBe('# manual')
    const activeRun = JSON.parse(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8'))
    expect(activeRun.reportMarkdownSha256).toBe(createHash('sha256').update('# original').digest('hex'))
  })

  test('restoring a revision without run evidence clears stale current evidence', async () => {
    const root = join(tmpdir(), `daily-no-run-restore-${Date.now()}-${Math.random()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    const date = '2026-06-13'
    await mkdir(config.reportDir, { recursive: true })
    await saveGeneratedDailyReport(config, date, '# no evidence')
    await mkdir(join(config.dataDir, 'runs'), { recursive: true })
    await writeFile(join(config.dataDir, 'runs', `${date}.json`), '{"reportTags":[],"items":[{"text":"later"}]}')
    await saveDailyReport(config, date, '# later', '# no evidence', 1)
    const restored = await restoreDailyReportRevision(config, date, 1, 2)
    expect(restored.markdown).toBe('# no evidence')
    await expect(readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('adopting and restoring versions refreshes the saved monthly project statistics', async () => {
    const root = join(tmpdir(), `daily-monthly-stats-${Date.now()}-${Math.random()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    const date = '2026-06-14'
    await mkdir(config.reportDir, { recursive: true })
    const original = await saveGeneratedDailyReport(config, date, '# original')
    await saveDailyRunEvidence(config, date, original, {
      date, reportMarkdownSha256: createHash('sha256').update('# original').digest('hex'),
      projectTokenUsage: { alpha: { allTokens: 100, reportedTotalTokens: 100, events: 1, tools: { codex: 100 } } },
    })
    await saveDailyReport(config, date, '# manual', '# original', 1)
    const candidate = await saveGeneratedDailyReport(config, date, '# candidate')
    await saveDailyRunEvidence(config, date, candidate, {
      date, reportMarkdownSha256: createHash('sha256').update('# candidate').digest('hex'),
      projectTokenUsage: { beta: { allTokens: 200, reportedTotalTokens: 200, events: 1, tools: { codex: 200 } } },
    })
    const applied = await applyGeneratedCandidate(config, date, candidate.revision.version)
    const statsPath = join(config.reportDir, 'stats', '2026-06.md')
    expect(await readFile(statsPath, 'utf8')).toContain('| beta（待归类） |')
    await restoreDailyReportRevision(config, date, 2, applied.version)
    const restoredStats = await readFile(statsPath, 'utf8')
    expect(restoredStats).toContain('| alpha（待归类） |')
    expect(restoredStats).not.toContain('| beta（待归类） |')
  })

  test('preserves manual and confirmed markdown during regeneration and records a candidate', async () => {
    const root = join(tmpdir(), `daily-report-revision-${Date.now()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    await mkdir(config.reportDir, { recursive: true })
    const date = '2026-06-08'
    await saveGeneratedDailyReport(config, date, '# generated v1')
    const edited = await saveDailyReport(config, date, '# my edit', '# generated v1', 1)
    expect(edited.version).toBe(2)
    await setDailyReportStatus(config, date, 'confirmed', 2)
    const generated = await saveGeneratedDailyReport(config, date, '# generated v2')
    expect(generated.protected).toBe(true)
    expect(generated.markdown).toBe('# my edit')
    const [report] = await listDailyReports(config)
    expect(report).toMatchObject({ markdown: '# my edit', status: 'confirmed', candidateMarkdown: '# generated v2' })
    await expect(saveDailyReport(config, date, '# stale edit', '# generated v1', 1)).rejects.toThrow('更新')
    const applied = await applyGeneratedCandidate(config, date, report.version)
    expect(applied).toMatchObject({ markdown: '# generated v2', status: 'pending' })
    const restored = await restoreDailyReportRevision(config, date, 2, applied.version)
    expect(restored).toMatchObject({ markdown: '# my edit', status: 'pending' })
    expect((await getReportRevision(config, date))?.history.map((entry) => entry.source)).toEqual([
      'generated', 'manual', 'status', 'candidate', 'generated', 'manual',
    ])
  })

  test('protects legacy reports without revision metadata', async () => {
    const root = join(tmpdir(), `daily-report-legacy-${Date.now()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    await mkdir(config.reportDir, { recursive: true })
    await writeFile(join(config.reportDir, '2026-06-09.md'), '# existing content')
    const result = await saveGeneratedDailyReport(config, '2026-06-09', '# new content')
    expect(result.protected).toBe(true)
    expect((await listDailyReports(config))[0]).toMatchObject({ markdown: '# existing content', candidateMarkdown: '# new content' })
  })

  test('loads daily markdown cards with report tags sorted by date desc', async () => {
    const root = join(tmpdir(), `daily-report-history-${Date.now()}`)
    const reportDir = join(root, 'reports')
    const dataDir = join(root, '.data')
    await mkdir(join(dataDir, 'runs'), { recursive: true })
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(reportDir, '2026-06-03.md'), '# 2026-06-03\n\n## deeptalk\n- 调整深聊入口')
    await writeFile(join(reportDir, '2026-06-04.md'), '# 2026-06-04\n\n## bbs-pc-web\n- 调整列表')
    await writeFile(
      join(dataDir, 'runs', '2026-06-04.json'),
      JSON.stringify({
        tokenUsage: {
          source: 'estimated',
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
        },
        reportTags: [
          {
            id: 'project-investment-ai-deeptalk',
            label: 'AI DeepTalk',
            group: '项目投入',
            reason: 'AI 分析匹配',
            confidence: 'medium',
          },
        ],
      }),
    )

    const reports = await listDailyReports({ reportDir, dataDir } as AgentConfig)

    expect(reports).toEqual([
      {
        date: '2026-06-04',
        markdown: '# 2026-06-04\n\n## bbs-pc-web\n- 调整列表',
        reportTags: [
          {
            id: 'project-investment-ai-deeptalk',
            label: 'AI DeepTalk',
            group: '项目投入',
            reason: 'AI 分析匹配',
            confidence: 'medium',
          },
        ],
        tokenUsage: {
          source: 'estimated',
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
        },
      },
      {
        date: '2026-06-03',
        markdown: '# 2026-06-03\n\n## deeptalk\n- 调整深聊入口',
        reportTags: [],
      },
    ])
  })

  test('backfills project token usage for historical runs from qa records', async () => {
    const root = join(tmpdir(), `daily-report-history-token-${Date.now()}`)
    const reportDir = join(root, 'reports')
    const dataDir = join(root, '.data')
    await mkdir(join(dataDir, 'runs'), { recursive: true })
    await mkdir(join(dataDir, 'qa-records'), { recursive: true })
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(reportDir, '2026-06-05.md'), '# 2026-06-05\n\n## palette\n- 调整评测')
    await writeFile(
      join(dataDir, 'runs', '2026-06-05.json'),
      JSON.stringify({
        reportTags: [],
        projects: [{ name: 'palette', path: '/code/palette', kind: 'git', category: 'work' }],
      }),
    )
    await writeFile(
      join(dataDir, 'qa-records', '2026-06-05.json'),
      JSON.stringify({
        date: '2026-06-05',
        records: [
          {
            tool: 'codex',
            cwd: '/code/palette',
            modifiedPaths: [],
            tokenUsage: { allTokens: 1234, reportedTotalTokens: 1200, events: 1, tools: { codex: 1234 } },
          },
        ],
      }),
    )

    const reports = await listDailyReports({
      reportDir,
      dataDir,
      scanRoot: '/code',
    } as AgentConfig)

    expect(reports[0]?.projectTokenUsage).toEqual({
      palette: { allTokens: 1234, reportedTotalTokens: 1200, events: 1, tools: { codex: 1234 } },
    })
  })
})
