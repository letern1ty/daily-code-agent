import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { AgentConfig } from './config'

const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
const MAX_FILES = 10_000

export interface SystemBackupArchive {
  format: 'daily-code-agent-backup'
  version: 1
  id: string
  createdAt: string
  configSummary: Record<string, unknown>
  files: Array<{ path: string; contentBase64: string; sha256: string }>
}

export interface SystemBackupPreview {
  fileCount: number
  changed: number
  newFiles: number
  totalBytes: number
  paths: string[]
  fingerprint: string
  consistency: 'verified' | 'unverified-safety-snapshot'
}

export class BackupConflictError extends Error {}

/** 只打包可恢复的用户成果与配置描述；不包含 .env、密钥、短期会话缓存或浏览器学习进度。 */
export async function createSystemBackup(config: AgentConfig, options: { allowInconsistent?: boolean } = {}): Promise<{ path: string; archive: SystemBackupArchive }> {
  let files: SystemBackupArchive['files'] = []
  let stable = false
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const first = await collectBackupFiles(config)
    const second = await collectBackupFiles(config)
    if (sameFiles(first, second) && (options.allowInconsistent || snapshotRelationsValid(second))) {
      files = second
      stable = true
      break
    }
  }
  if (!stable) throw new Error('备份期间数据正在变化或报告证据不一致，请稍后重试')
  const archive: SystemBackupArchive = {
    format: 'daily-code-agent-backup', version: 1, id: randomUUID(), createdAt: new Date().toISOString(),
    configSummary: {
      scanRoot: config.scanRoot, excludedProjects: config.excludedProjects, reportTime: config.reportTime,
      weeklyReviewTime: config.weeklyReviewTime, timezone: config.timezone,
      llmProvider: config.llmProvider, llmModel: config.llmModel,
      consistency: snapshotRelationsValid(files) ? 'verified' : 'unverified-safety-snapshot',
      note: '环境变量和常见密钥文件未打包；正文中已写入的秘密仍可能出现；浏览器内 Agent 学习进度需单独导出。',
    },
    files,
  }
  const path = join(config.dataDir, 'backups', 'system', `${archive.createdAt.replace(/[:.]/g, '-')}-${archive.id}.json`)
  await writeAtomic(path, Buffer.from(JSON.stringify(archive)))
  return { path, archive }
}

async function collectBackupFiles(config: AgentConfig): Promise<SystemBackupArchive['files']> {
  const files: SystemBackupArchive['files'] = []
  let totalBytes = 0
  for (const root of backupRoots(config)) {
    await assertNotSymlink(root.absolute)
    for (const path of await listRegularFiles(root.absolute)) {
      const bytes = await readFile(path)
      totalBytes += bytes.length
      if (files.length >= MAX_FILES || totalBytes > MAX_ARCHIVE_BYTES) throw new Error('备份规模超过上限，请先检查报告与运行数据目录')
      files.push({
        path: `${root.logical}/${relative(root.absolute, path).split(sep).join('/')}`,
        contentBase64: bytes.toString('base64'),
        sha256: sha256(bytes),
      })
    }
  }
  const okrPath = join(config.dataDir, 'okr.json')
  try {
    await assertNotSymlink(config.dataDir)
    await assertNotSymlink(okrPath)
    const bytes = await readFile(okrPath)
    totalBytes += bytes.length
    if (files.length >= MAX_FILES || totalBytes > MAX_ARCHIVE_BYTES) throw new Error('备份规模超过上限')
    files.push({ path: '.data/okr.json', contentBase64: bytes.toString('base64'), sha256: sha256(bytes) })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

export async function previewSystemBackup(config: AgentConfig, input: unknown): Promise<SystemBackupPreview> {
  const archive = validateArchive(config, input)
  let changed = 0
  let newFiles = 0
  let totalBytes = 0
  const targetStates: Array<[string, string, string | null]> = []
  for (const file of archive.files) {
    const bytes = Buffer.from(file.contentBase64, 'base64')
    totalBytes += bytes.length
    const target = resolveBackupPath(config, file.path)
    await assertNoSymlinkPath(config, file.path)
    try {
      const existing = await readFile(target)
      targetStates.push([file.path, file.sha256, sha256(existing)])
      if (!existing.equals(bytes)) changed += 1
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      targetStates.push([file.path, file.sha256, null])
      newFiles += 1
    }
  }
  return {
    fileCount: archive.files.length, changed, newFiles, totalBytes, paths: archive.files.map((file) => file.path),
    fingerprint: sha256(Buffer.from(JSON.stringify(targetStates))),
    consistency: snapshotRelationsValid(archive.files) ? 'verified' : 'unverified-safety-snapshot',
  }
}

/** 恢复前保存当前核心状态；只覆盖归档内文件，不删除归档外文件。 */
export async function restoreSystemBackup(config: AgentConfig, input: unknown, expectedFingerprint: string): Promise<{ preview: SystemBackupPreview; safetyBackupPath: string }> {
  const archive = validateArchive(config, input)
  const preview = await previewSystemBackup(config, archive)
  if (!expectedFingerprint || preview.fingerprint !== expectedFingerprint) throw new BackupConflictError('当前数据已变化，请重新选择备份文件并预览')
  const safetyBackup = await createSystemBackup(config, { allowInconsistent: true })
  if ((await previewSystemBackup(config, archive)).fingerprint !== expectedFingerprint) throw new BackupConflictError('安全快照期间数据发生变化，请重新预览后恢复')
  const createdPaths: string[] = []
  try {
    for (const file of archive.files) {
      const target = resolveBackupPath(config, file.path)
      await assertNoSymlinkPath(config, file.path)
      try { await stat(target) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        createdPaths.push(target)
      }
      await writeAtomic(target, Buffer.from(file.contentBase64, 'base64'))
    }
  } catch (error) {
    for (const path of createdPaths) await rm(path, { force: true })
    for (const file of safetyBackup.archive.files) {
      await writeAtomic(resolveBackupPath(config, file.path), Buffer.from(file.contentBase64, 'base64'))
    }
    throw error
  }
  return { preview, safetyBackupPath: safetyBackup.path }
}

function validateArchive(config: AgentConfig, input: unknown): SystemBackupArchive {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('备份格式不合法')
  const archive = input as Partial<SystemBackupArchive>
  if (archive.format !== 'daily-code-agent-backup' || archive.version !== 1 || !Array.isArray(archive.files)) throw new Error('不支持的备份格式或版本')
  if (archive.files.length > MAX_FILES) throw new Error('备份文件数量超过上限')
  let totalBytes = 0
  const seen = new Set<string>()
  for (const file of archive.files) {
    if (!file || typeof file.path !== 'string' || typeof file.contentBase64 !== 'string' || typeof file.sha256 !== 'string') throw new Error('备份文件记录不合法')
    if (seen.has(file.path)) throw new Error('备份中有重复路径')
    seen.add(file.path)
    resolveBackupPath(config, file.path)
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.contentBase64)) throw new Error('备份内容编码不合法')
    const bytes = Buffer.from(file.contentBase64, 'base64')
    totalBytes += bytes.length
    if (totalBytes > MAX_ARCHIVE_BYTES || sha256(bytes) !== file.sha256) throw new Error('备份内容超限或校验失败')
  }
  if (!snapshotRelationsValid(archive.files) && archive.configSummary?.consistency !== 'unverified-safety-snapshot') throw new Error('备份报告与版本证据不一致')
  return archive as SystemBackupArchive
}

function resolveBackupPath(config: AgentConfig, logical: string): string {
  if (logical === '.data/okr.json') return join(config.dataDir, 'okr.json')
  if (logical.includes('\\') || logical.split('/').some((part) => !part || part === '.' || part === '..' || isSensitiveFileName(part))) throw new Error('备份路径不合法')
  const root = backupRoots(config).find((candidate) => logical.startsWith(`${candidate.logical}/`))
  if (!root) throw new Error('备份路径不在可恢复范围内')
  const suffix = logical.slice(root.logical.length + 1)
  const target = resolve(root.absolute, suffix)
  if (!target.startsWith(`${resolve(root.absolute)}${sep}`)) throw new Error('备份路径越界')
  return target
}

async function assertNoSymlinkPath(config: AgentConfig, logical: string): Promise<void> {
  const root = logical === '.data/okr.json'
    ? config.dataDir
    : backupRoots(config).find((candidate) => logical.startsWith(`${candidate.logical}/`))!.absolute
  const target = resolveBackupPath(config, logical)
  if (logical.startsWith('.data/')) await assertNotSymlink(config.dataDir)
  await assertNotSymlink(root)
  let current = root
  for (const part of relative(root, target).split(sep)) {
    current = join(current, part)
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error('备份目标路径包含符号链接')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
  }
}

async function assertNotSymlink(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new Error('备份路径包含符号链接')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function backupRoots(config: AgentConfig): Array<{ logical: string; absolute: string }> {
  return [
    { logical: 'reports', absolute: config.reportDir },
    ...['report-revisions', 'weekly-revisions', 'runs', 'manual-work', 'project-attribution', 'item-stages', 'run-health', 'discoveries', 'agent-memory'].map((name) => ({ logical: `.data/${name}`, absolute: join(config.dataDir, name) })),
    { logical: 'profiles', absolute: config.profileDir },
    { logical: 'tags', absolute: config.tagDir },
  ].filter((entry) => typeof entry.absolute === 'string')
}

async function listRegularFiles(root: string): Promise<string[]> {
  const files: string[] = []
  async function walk(dir: string): Promise<void> {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (isSensitiveFileName(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  await walk(root)
  return files.sort()
}

function isSensitiveFileName(name: string): boolean {
  return /^\.env(?:\.|$)/i.test(name) || /^\.(?:git|ssh)$/.test(name) || /^(?:id_rsa|id_ed25519)(?:\.|$)/i.test(name)
    || /(?:^|[._-])(?:secret|credential|private[-_]?key)(?:[._-]|$)/i.test(name)
    || /\.(?:pem|p12|pfx|key|keystore|jks|tmp)$/i.test(name)
}

function sameFiles(left: SystemBackupArchive['files'], right: SystemBackupArchive['files']): boolean {
  return left.length === right.length && left.every((file, index) => file.path === right[index].path && file.sha256 === right[index].sha256)
}

function snapshotRelationsValid(files: SystemBackupArchive['files']): boolean {
  const byPath = new Map(files.map((file) => [file.path, file]))
  for (const file of files) {
    const match = /^\.data\/(report-revisions|weekly-revisions)\/(\d{4}-\d{2}-\d{2}(?:_\d{4}-\d{2}-\d{2})?)\.json$/.exec(file.path)
    if (!match) continue
    const reportPath = match[1] === 'report-revisions' ? `reports/${match[2]}.md` : `reports/weekly/${match[2]}.md`
    const report = byPath.get(reportPath)
    if (!report) return false
    let revision: { history?: Array<{ markdown?: string; source?: string }>; candidateMarkdown?: string }
    try { revision = JSON.parse(Buffer.from(file.contentBase64, 'base64').toString('utf8')) } catch { return false }
    const latest = revision.history?.at(-1)
    if (typeof latest?.markdown !== 'string' || sha256(Buffer.from(latest.markdown)) !== report.sha256) return false
    if (match[1] === 'report-revisions') {
      const run = byPath.get(`.data/runs/${match[2]}.json`)
      const candidateRun = byPath.get(`.data/runs/${match[2]}.candidate.json`)
      if (latest.source === 'generated' && !run) return false
      if (latest.source === 'generated' && run && !runMatchesMarkdown(run, latest.markdown)) return false
      if (revision.candidateMarkdown && candidateRun && !runMatchesMarkdown(candidateRun, revision.candidateMarkdown)) return false
    }
  }
  return true
}

function runMatchesMarkdown(file: SystemBackupArchive['files'][number], markdown: string): boolean {
  try {
    const run = JSON.parse(Buffer.from(file.contentBase64, 'base64').toString('utf8')) as { reportMarkdownSha256?: string }
    return !run.reportMarkdownSha256 || run.reportMarkdownSha256 === sha256(Buffer.from(markdown))
  } catch { return false }
}

async function writeAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  await writeFile(temp, bytes)
  await rename(temp, path)
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}
