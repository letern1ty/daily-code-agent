import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { getConfig } from './config'
import { buildSetupValues, detectLlmEnv, formatDoctorReport, renderEnvFile, runDoctor, updateEnvFile, writeSetupEnv } from './setup'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

describe('setup', () => {
  test('builds portable defaults and renders a .env without personal paths', async () => {
    const home = await tempDir('setup-home-')
    const cwd = await tempDir('setup-cwd-')
    await mkdir(join(home, 'code', 'demo'), { recursive: true })
    const values = await buildSetupValues({ authorEmails: 'dev@example.com' }, { cwd, home, env: {} })
    expect(values.scanRoot).toBe(join(home, 'code'))
    expect(values.authorEmails).toBe('dev@example.com')
    expect(values.llmApiKey).toBe('')
    expect(values.llmBaseUrl).toBe('https://api.openai.com/v1')
    expect(values.obsidianVault).toBeUndefined()
    const content = renderEnvFile(values)
    expect(content).toContain(`SCAN_ROOT=${join(home, 'code')}`)
    expect(content).toContain('LLM_API_KEY=\n')
    expect(content).not.toContain('/Users/litianyu')
    expect(content).toContain('# OBSIDIAN_VAULT=')
  })

  test('writes .env with 0600 permission and backs up an existing file with force', async () => {
    const home = await tempDir('setup-home2-')
    const cwd = await tempDir('setup-cwd2-')
    await mkdir(join(home, 'code', 'demo'), { recursive: true })
    const first = await writeSetupEnv({ cwd, home, values: { authorEmails: 'a@example.com' }, env: {} })
    expect(first.backupPath).toBeUndefined()
    expect((await stat(first.envPath)).mode & 0o777).toBe(0o600)
    expect(await readFile(first.envPath, 'utf8')).toContain('AUTHOR_EMAILS=a@example.com')
    await expect(writeSetupEnv({ cwd, home, values: { authorEmails: 'b@example.com' }, env: {} })).rejects.toThrow('已存在')
    const second = await writeSetupEnv({ cwd, home, force: true, values: { authorEmails: 'b@example.com' }, env: {} })
    expect(second.backupPath).toBeDefined()
    expect(await readFile(second.backupPath!, 'utf8')).toContain('AUTHOR_EMAILS=a@example.com')
    expect(await readFile(second.envPath, 'utf8')).toContain('AUTHOR_EMAILS=b@example.com')
  })

  test('rejects multiline values and invalid time or base url', async () => {
    const home = await tempDir('setup-home3-')
    const cwd = await tempDir('setup-cwd3-')
    await expect(writeSetupEnv({ cwd, home, values: { authorEmails: 'a@example.com\nINJECTED=1' }, env: {} })).rejects.toThrow('换行')
    await expect(writeSetupEnv({ cwd, home, values: { reportTime: '25:99' }, env: {} })).rejects.toThrow('HH:mm')
    await expect(writeSetupEnv({ cwd, home, values: { llmBaseUrl: 'not-a-url' }, env: {} })).rejects.toThrow('http')
  })

  test('doctor passes with clean environment and warns on missing optional integrations', async () => {
    const home = await tempDir('doctor-home-')
    const cwd = await tempDir('doctor-cwd-')
    await mkdir(join(home, 'code', 'demo'), { recursive: true })
    const config = getConfig({ AUTHOR_EMAILS: 'dev@example.com' }, home, cwd)
    const report = await runDoctor(config, { cwd })
    expect(report.ok).toBe(true)
    expect(report.checks.find((check) => check.name === '扫描根目录')?.status).toBe('pass')
    expect(report.checks.find((check) => check.name === 'LLM')?.status).toBe('warn')
    expect(report.checks.find((check) => check.name === 'Obsidian 知识归档（可选）')?.status).toBe('warn')
    expect(report.checks.find((check) => check.name === '项目别名/体系映射（可选）')?.status).toBe('warn')
    expect(formatDoctorReport(report.checks)).toContain('扫描根目录')
  })

  test('detects common provider environment variables automatically', () => {
    expect(detectLlmEnv({ OPENAI_API_KEY: 'sk-test' })).toMatchObject({ apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1' })
    expect(detectLlmEnv({ DEEPSEEK_API_KEY: 'ds-test' })).toMatchObject({ apiKey: 'ds-test', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' })
    expect(detectLlmEnv({ LLM_API_KEY: 'k', LLM_BASE_URL: 'https://x.test/v1', LLM_MODEL: 'm' })).toEqual({ apiKey: 'k', baseUrl: 'https://x.test/v1', model: 'm' })
    expect(detectLlmEnv({})).toBeUndefined()
  })

  test('updates existing env keys in place without losing other settings', async () => {
    const cwd = await tempDir('env-update-')
    await writeFile(join(cwd, '.env'), '# comment\nSCAN_ROOT=/tmp/p\nLLM_MODEL=old\n')
    const path = await updateEnvFile(cwd, { LLM_MODEL: 'new-model', LLM_API_KEY: 'k-123' })
    const content = await readFile(path, 'utf8')
    expect(content).toContain('# comment')
    expect(content).toContain('SCAN_ROOT=/tmp/p')
    expect(content).toContain('LLM_MODEL=new-model')
    expect(content).toContain('LLM_API_KEY=k-123')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    await expect(updateEnvFile(cwd, { LLM_API_KEY: 'bad\nINJECT=1' })).rejects.toThrow('换行')
  })

  test('doctor fails when no scan root is readable', async () => {
    const home = await tempDir('doctor-home2-')
    const cwd = await tempDir('doctor-cwd2-')
    const config = getConfig({ SCAN_ROOT: join(home, 'missing-a'), AUTHOR_EMAILS: 'dev@example.com' }, home, cwd)
    const report = await runDoctor(config, { cwd })
    expect(report.ok).toBe(false)
    expect(report.checks.find((check) => check.name === '扫描根目录')?.status).toBe('fail')
    await writeFile(join(cwd, 'placeholder.txt'), '')
  })
})
