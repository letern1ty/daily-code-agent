import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AgentConfig } from './config'
import { refreshMonthlyProjectStats } from './projectStats'

export type ReportBackupKind = 'daily' | 'weekly'

export interface ReportBackupRecord {
  id: string
  kind: ReportBackupKind
  key: string
  createdAt: string
  files: Record<string, string>
}

export async function captureReportBackup(config: AgentConfig, kind: ReportBackupKind, key: string): Promise<ReportBackupRecord | null> {
  const targets = backupTargets(config, kind, key)
  const files: Record<string, string> = {}
  for (const [name, path] of Object.entries(targets)) {
    try { files[name] = await readFile(path, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (!Object.keys(files).length) return null
  const backup: ReportBackupRecord = {
    id: `${Date.now()}-${randomUUID()}`, kind, key, createdAt: new Date().toISOString(), files,
  }
  await writeAtomic(backupPath(config, backup), JSON.stringify(backup, null, 2))
  return backup
}

export async function listReportBackups(config: AgentConfig, kind: ReportBackupKind, key: string): Promise<Array<Omit<ReportBackupRecord, 'files'> & { fileCount: number }>> {
  assertKey(kind, key)
  const dir = join(config.dataDir, 'backups', kind, key)
  let files: string[]
  try { files = await readdir(dir) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const records = await Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file) => {
    try {
      const { files: contents, ...meta } = JSON.parse(await readFile(join(dir, file), 'utf8')) as ReportBackupRecord
      return { ...meta, fileCount: Object.keys(contents).length }
    } catch { return null }
  }))
  return records.filter((record): record is NonNullable<typeof record> => record !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function restoreReportBackup(config: AgentConfig, kind: ReportBackupKind, key: string, id: string): Promise<ReportBackupRecord> {
  assertKey(kind, key)
  if (!/^\d{13}-[0-9a-f-]{36}$/.test(id)) throw new Error('备份编号不合法')
  const backup = JSON.parse(await readFile(join(config.dataDir, 'backups', kind, key, `${id}.json`), 'utf8')) as ReportBackupRecord
  if (backup.kind !== kind || backup.key !== key || backup.id !== id) throw new Error('备份内容与目标不匹配')
  await captureReportBackup(config, kind, key)
  const targets = backupTargets(config, kind, key)
  for (const [name, path] of Object.entries(targets)) {
    const content = backup.files[name]
    if (typeof content === 'string') await writeAtomic(path, content)
    else await rm(path, { force: true })
  }
  if (kind === 'daily') {
    try {
      await refreshMonthlyProjectStats(config, key)
    } catch (error) {
      console.warn('[daily-code-agent] refreshMonthlyProjectStats after backup restore failed:', error instanceof Error ? error.message : error)
    }
  }
  return backup
}

function backupTargets(config: AgentConfig, kind: ReportBackupKind, key: string): Record<string, string> {
  assertKey(kind, key)
  if (kind === 'daily') return {
    markdown: join(config.reportDir, `${key}.md`),
    revision: join(config.dataDir, 'report-revisions', `${key}.json`),
    run: join(config.dataDir, 'runs', `${key}.json`),
    candidateRun: join(config.dataDir, 'runs', `${key}.candidate.json`),
    manual: join(config.dataDir, 'manual-work', `${key}.json`),
    attribution: join(config.dataDir, 'project-attribution', `${key}.json`),
    itemStages: join(config.dataDir, 'item-stages', `${key}.json`),
  }
  return {
    markdown: join(config.reportDir, 'weekly', `${key}.md`),
    revision: join(config.dataDir, 'weekly-revisions', `${key}.json`),
  }
}

function assertKey(kind: ReportBackupKind, key: string): void {
  const valid = kind === 'daily' ? /^\d{4}-\d{2}-\d{2}$/.test(key) : /^\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}$/.test(key)
  if (!valid) throw new Error('备份日期不合法')
}

function backupPath(config: AgentConfig, backup: ReportBackupRecord): string {
  return join(config.dataDir, 'backups', backup.kind, backup.key, `${backup.id}.json`)
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tempPath = `${path}.${randomUUID()}.tmp`
  await writeFile(tempPath, content, 'utf8')
  await rename(tempPath, path)
}
