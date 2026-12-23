import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { expandHomePath, firstScanRoot, getConfig, resolveScanRoot } from './config'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

describe('config portability', () => {
  test('expands ~ paths and resolves configured SCAN_ROOT', () => {
    expect(expandHomePath('~/code', '/home/alice')).toBe('/home/alice/code')
    expect(expandHomePath('~', '/home/alice')).toBe('/home/alice')
    expect(expandHomePath('/abs/path', '/home/alice')).toBe('/abs/path')
    expect(resolveScanRoot('~/code,~/personal', '/home/alice')).toBe('/home/alice/code,/home/alice/personal')
    expect(firstScanRoot('/home/alice/code,/home/alice/personal')).toBe('/home/alice/code')
  })

  test('auto-detects existing project roots for a new user', async () => {
    const home = await tempDir('daily-config-home-')
    await mkdir(join(home, 'projects'), { recursive: true })
    await mkdir(join(home, 'workspace'), { recursive: true })
    expect(resolveScanRoot(undefined, home)).toBe(`${join(home, 'projects')},${join(home, 'workspace')}`)
    expect(resolveScanRoot(undefined, join(home, 'empty-user'))).toBe(`${join(home, 'empty-user', 'code')},${join(home, 'empty-user', 'personal')}`)
  })

  test('new user config has no personal absolute paths or legacy integrations', async () => {
    const home = await tempDir('daily-config-empty-')
    const cwd = await tempDir('daily-config-cwd-')
    await mkdir(join(home, 'code', 'demo'), { recursive: true })
    const config = getConfig({}, home, cwd)
    expect(config.scanRoot).toBe(join(home, 'code'))
    expect(config.aliasesPath).toBe(join(cwd, '.data', 'project-aliases.json'))
    expect(config.obsidianVault).toBeUndefined()
    expect(config.knowledgeArchiveEnabled).toBe(false)
    expect(config.hupuKbPython).toBeUndefined()
    expect(config.hupuKbAgentPath).toBeUndefined()
    expect(config.llmApiKey).toBeUndefined()
    expect(config.apiPort).toBe(3921)
    expect(JSON.stringify(config)).not.toContain('/Users/litianyu')
  })

  test('keeps legacy integrations when they exist and honors explicit env overrides', async () => {
    const home = await tempDir('daily-config-legacy-')
    const cwd = await tempDir('daily-config-cwd2-')
    await mkdir(join(home, '.hupu-kb', '.venv', 'bin'), { recursive: true })
    await mkdir(join(home, 'Documents', 'Obsidian Vault'), { recursive: true })
    await writeFile(join(home, '.hupu-kb', 'project-aliases.json'), '{}')
    await writeFile(join(home, '.hupu-kb', '.venv', 'bin', 'python'), '')
    const config = getConfig({}, home, cwd)
    expect(config.aliasesPath).toBe(join(home, '.hupu-kb', 'project-aliases.json'))
    expect(config.obsidianVault).toBe(join(home, 'Documents', 'Obsidian Vault'))
    expect(config.knowledgeArchiveEnabled).toBe(true)
    expect(config.hupuKbPython).toBe(join(home, '.hupu-kb', '.venv', 'bin', 'python'))
    const overridden = getConfig({
      SCAN_ROOT: '~/projects,~/code',
      OBSIDIAN_VAULT: '~/notes/Vault',
      KNOWLEDGE_ARCHIVE_ENABLED: 'false',
      API_PORT: '4123',
      TIMEZONE: 'UTC',
      LLM_API_KEY: '',
    }, home, cwd)
    expect(overridden.scanRoot).toBe(`${join(home, 'projects')},${join(home, 'code')}`)
    expect(overridden.obsidianVault).toBe(join(home, 'notes', 'Vault'))
    expect(overridden.knowledgeArchiveEnabled).toBe(false)
    expect(overridden.apiPort).toBe(4123)
    expect(overridden.timezone).toBe('UTC')
    expect(overridden.llmApiKey).toBeUndefined()
  })
})
