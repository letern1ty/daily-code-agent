import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { BackupConflictError, createSystemBackup, previewSystemBackup, restoreSystemBackup } from './systemBackup'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'daily-system-backup-'))
  const config = {
    reportDir: join(root, 'reports'), dataDir: join(root, '.data'),
    profileDir: join(root, 'profiles'), tagDir: join(root, 'tags'),
    scanRoot: root, excludedProjects: [], reportTime: '22:05', weeklyReviewTime: '22:20',
    timezone: 'Asia/Shanghai', llmProvider: 'openai', llmModel: 'model', llmApiKey: 'secret-key',
    llmBaseUrl: 'https://example.invalid', llmTimeoutMs: 90_000, aliasesPath: join(root, 'aliases.json'), authorEmails: [],
  } satisfies AgentConfig
  await mkdir(config.reportDir, { recursive: true })
  await mkdir(join(config.dataDir, 'report-revisions'), { recursive: true })
  await mkdir(join(config.dataDir, 'project-attribution'), { recursive: true })
  await writeFile(join(config.reportDir, '2026-10-19.md'), '# 原稿')
  await writeFile(join(config.dataDir, 'report-revisions', '2026-10-19.json'), JSON.stringify({ date: '2026-10-19', version: 1, status: 'confirmed', history: [{ version: 1, markdown: '# 原稿', status: 'confirmed', source: 'status' }] }))
  await writeFile(join(config.dataDir, 'project-attribution', 'cwd-rules.json'), '{"rules":[]}')
  await writeFile(join(config.dataDir, 'okr.json'), '{"quarter":"2026Q4"}')
  await mkdir(join(config.dataDir, 'discoveries'), { recursive: true })
  await writeFile(join(config.dataDir, 'discoveries', 'agent-discoveries.json'), '{"items":[]}')
  await writeFile(join(root, '.env'), 'LLM_API_KEY=secret-key')
  await writeFile(join(config.reportDir, '.env.local'), 'LLM_API_KEY=secret-key')
  return { config, root }
}

describe('system backup', () => {
  test('exports only allowlisted recoverable data and restores after a preview and safety snapshot', async () => {
    const { config } = await fixture()
    const { path, archive } = await createSystemBackup(config)
    expect((await readFile(path, 'utf8'))).toContain('daily-code-agent-backup')
    expect(archive.files.map((file) => file.path)).toEqual([
      '.data/discoveries/agent-discoveries.json', '.data/okr.json', '.data/project-attribution/cwd-rules.json',
      '.data/report-revisions/2026-10-19.json', 'reports/2026-10-19.md',
    ])
    expect(JSON.stringify(archive)).not.toContain('secret-key')

    await writeFile(join(config.reportDir, '2026-10-19.md'), '# 新稿')
    await writeFile(join(config.dataDir, 'report-revisions', '2026-10-19.json'), JSON.stringify({ date: '2026-10-19', version: 2, status: 'pending', history: [{ version: 2, markdown: '# 新稿', status: 'pending', source: 'manual' }] }))
    await writeFile(join(config.dataDir, 'okr.json'), '{"quarter":"2027Q1"}')
    const preview = await previewSystemBackup(config, archive)
    expect(preview).toMatchObject({ fileCount: 5, changed: 3, newFiles: 0 })
    const restored = await restoreSystemBackup(config, archive, preview.fingerprint)
    expect(restored.preview).toMatchObject({ changed: 3, newFiles: 0 })
    expect(await readFile(join(config.reportDir, '2026-10-19.md'), 'utf8')).toBe('# 原稿')
    expect(await readFile(join(config.dataDir, 'okr.json'), 'utf8')).toBe('{"quarter":"2026Q4"}')
    const safety = JSON.parse(await readFile(restored.safetyBackupPath, 'utf8')) as typeof archive
    expect(Buffer.from(safety.files.find((file) => file.path === 'reports/2026-10-19.md')!.contentBase64, 'base64').toString()).toBe('# 新稿')
    expect(await readdir(join(config.dataDir, 'backups', 'system'))).toHaveLength(2)
  })

  test('rejects traversal and invalid content before writing files', async () => {
    const { config } = await fixture()
    const { archive } = await createSystemBackup(config)
    const traversal = structuredClone(archive)
    traversal.files[0].path = 'reports/../escape.md'
    await expect(previewSystemBackup(config, traversal)).rejects.toThrow('路径')
    const secretPath = structuredClone(archive)
    secretPath.files[0].path = '.data/discoveries/.env'
    await expect(previewSystemBackup(config, secretPath)).rejects.toThrow('路径')
    const corrupted = structuredClone(archive)
    corrupted.files[0].contentBase64 = Buffer.from('changed').toString('base64')
    await expect(restoreSystemBackup(config, corrupted, 'unused')).rejects.toThrow('校验失败')
    const inconsistent = structuredClone(archive)
    const report = inconsistent.files.find((file) => file.path === 'reports/2026-10-19.md')!
    report.contentBase64 = Buffer.from('# 伪造稿').toString('base64')
    report.sha256 = createHash('sha256').update('# 伪造稿').digest('hex')
    await expect(previewSystemBackup(config, inconsistent)).rejects.toThrow('版本证据不一致')
    expect(await readFile(join(config.reportDir, '2026-10-19.md'), 'utf8')).toBe('# 原稿')
  })

  test('rejects a symlinked restore destination', async () => {
    const { config, root } = await fixture()
    const { archive } = await createSystemBackup(config)
    await mkdir(join(root, 'outside'))
    await symlink(join(root, 'outside'), join(config.dataDir, 'discoveries', 'linked'))
    const linked = structuredClone(archive)
    linked.files[0].path = '.data/discoveries/linked/agent-discoveries.json'
    await expect(previewSystemBackup(config, linked)).rejects.toThrow('符号链接')
    await rm(join(config.reportDir, '2026-10-19.md'))
    await symlink(join(root, 'outside', 'report.md'), join(config.reportDir, '2026-10-19.md'))
    await expect(previewSystemBackup(config, archive)).rejects.toThrow('符号链接')
  })

  test('refuses to export when the OKR file links to a secret or report revision is inconsistent', async () => {
    const { config, root } = await fixture()
    await writeFile(join(config.reportDir, '2026-10-19.md'), '# 中途更新')
    await expect(createSystemBackup(config)).rejects.toThrow('证据不一致')
    await writeFile(join(config.reportDir, '2026-10-19.md'), '# 原稿')
    await writeFile(join(config.dataDir, 'okr.json'), 'temporary')
    await rm(join(config.dataDir, 'okr.json'))
    await symlink(join(root, '.env'), join(config.dataDir, 'okr.json'))
    await expect(createSystemBackup(config)).rejects.toThrow('符号链接')
  })

  test('refuses to follow a symlinked backup root', async () => {
    const { config, root } = await fixture()
    const linkedRoot = join(root, 'linked-reports')
    await symlink(config.reportDir, linkedRoot)
    await expect(createSystemBackup({ ...config, reportDir: linkedRoot })).rejects.toThrow('符号链接')
  })

  test('restores a valid archive even when the current report and revision disagree', async () => {
    const { config } = await fixture()
    const { archive } = await createSystemBackup(config)
    await writeFile(join(config.reportDir, '2026-10-19.md'), '# 中断中的正文')
    const preview = await previewSystemBackup(config, archive)
    const restored = await restoreSystemBackup(config, archive, preview.fingerprint)
    expect(await readFile(join(config.reportDir, '2026-10-19.md'), 'utf8')).toBe('# 原稿')
    const safety = JSON.parse(await readFile(restored.safetyBackupPath, 'utf8')) as typeof archive
    expect(safety.configSummary.consistency).toBe('unverified-safety-snapshot')
    const rollbackPreview = await previewSystemBackup(config, safety)
    expect(rollbackPreview.consistency).toBe('unverified-safety-snapshot')
    await restoreSystemBackup(config, safety, rollbackPreview.fingerprint)
    expect(await readFile(join(config.reportDir, '2026-10-19.md'), 'utf8')).toBe('# 中断中的正文')
  })

  test('requires a new preview if a target changes after confirmation', async () => {
    const { config } = await fixture()
    const { archive } = await createSystemBackup(config)
    const preview = await previewSystemBackup(config, archive)
    await writeFile(join(config.reportDir, '2026-10-19.md'), '# 刚被定时任务改写')
    await expect(restoreSystemBackup(config, archive, preview.fingerprint)).rejects.toBeInstanceOf(BackupConflictError)
    expect(await readFile(join(config.reportDir, '2026-10-19.md'), 'utf8')).toBe('# 刚被定时任务改写')
  })

  test('does not export a freshly generated report before its run evidence is written', async () => {
    const { config } = await fixture()
    await writeFile(join(config.dataDir, 'report-revisions', '2026-10-19.json'), JSON.stringify({
      date: '2026-10-19', version: 2, status: 'pending', history: [{ version: 2, markdown: '# 原稿', source: 'generated', updatedAt: '2026-01-01T00:00:00.000Z' }],
    }))
    await expect(createSystemBackup(config)).rejects.toThrow('证据不一致')
  })
})
