import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { captureReportBackup, listReportBackups, restoreReportBackup } from './reportBackup'
import { refreshMonthlyProjectStats } from './projectStats'

describe('report backup', () => {
  test('restoring a daily run refreshes the saved monthly statistics', async () => {
    const root = join(tmpdir(), `report-backup-stats-${Date.now()}-${Math.random()}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    const date = '2026-06-09'
    await mkdir(join(config.dataDir, 'runs'), { recursive: true })
    const runPath = join(config.dataDir, 'runs', `${date}.json`)
    const run = (project: string) => JSON.stringify({
      projectTokenUsage: { [project]: { allTokens: 10, reportedTotalTokens: 10, events: 1, tools: { codex: 10 } } },
    })
    await writeFile(runPath, run('alpha'))
    const backup = await captureReportBackup(config, 'daily', date)
    await writeFile(runPath, run('beta'))
    await refreshMonthlyProjectStats(config, date)
    const statsPath = join(config.reportDir, 'stats', '2026-06.md')
    expect(await readFile(statsPath, 'utf8')).toContain('| beta（待归类） |')
    await restoreReportBackup(config, 'daily', date, backup!.id)
    const restoredStats = await readFile(statsPath, 'utf8')
    expect(restoredStats).toContain('| alpha（待归类） |')
    expect(restoredStats).not.toContain('| beta（待归类） |')
  })

  test('restores report, revision, and run evidence while preserving the pre-restore state', async () => {
    const root = join(tmpdir(), `report-backup-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const config = { reportDir: join(root, 'reports'), dataDir: join(root, '.data') } as AgentConfig
    await mkdir(join(config.dataDir, 'report-revisions'), { recursive: true })
    await mkdir(join(config.dataDir, 'runs'), { recursive: true })
    await mkdir(config.reportDir, { recursive: true })
    const date = '2026-06-08'
    await writeFile(join(config.reportDir, `${date}.md`), '# old')
    await writeFile(join(config.dataDir, 'report-revisions', `${date}.json`), '{"version":1}')
    await writeFile(join(config.dataDir, 'runs', `${date}.json`), '{"items":[1]}')
    const first = await captureReportBackup(config, 'daily', date)
    expect(first).not.toBeNull()
    await writeFile(join(config.reportDir, `${date}.md`), '# new')
    await writeFile(join(config.dataDir, 'report-revisions', `${date}.json`), '{"version":2}')
    await restoreReportBackup(config, 'daily', date, first!.id)
    expect(await readFile(join(config.reportDir, `${date}.md`), 'utf8')).toBe('# old')
    expect(await readFile(join(config.dataDir, 'runs', `${date}.json`), 'utf8')).toBe('{"items":[1]}')
    const backups = await listReportBackups(config, 'daily', date)
    expect(backups).toHaveLength(2)
    expect(backups.find((item) => item.id !== first!.id)?.fileCount).toBe(3)
  })
})
