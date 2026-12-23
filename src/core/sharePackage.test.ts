import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { unzipSync } from 'fflate'
import { createSharePackage, isShareExcludedFile } from './sharePackage'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

describe('sharePackage', () => {
  test('packs source files while excluding env, personal data and dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'share-pkg-'))
    roots.push(root)
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, '.data'), { recursive: true })
    await mkdir(join(root, 'reports'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(root, '.env'), 'LLM_API_KEY=sk-real-secret-123456\n')
    await writeFile(join(root, '.env.example'), 'LLM_API_KEY=\n')
    await writeFile(join(root, 'src', 'main.ts'), 'console.log("hi")\n')
    await writeFile(join(root, '.data', 'state.json'), '{}')
    await writeFile(join(root, 'reports', 'day.md'), '# day')
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), '')
    await writeFile(join(root, 'start.command'), '#!/bin/zsh\n')
    const out = join(root, 'out', 'share.zip')
    const result = await createSharePackage({ root, outPath: out })
    expect(result.fileCount).toBe(3)
    expect(result.excludedSecretsChecked).toBe(1)
    const archive = unzipSync(new Uint8Array(await readFile(out)))
    const names = Object.keys(archive).sort()
    expect(names).toEqual(['.env.example', 'src/main.ts', 'start.command'])
    expect(Buffer.from(archive['src/main.ts']).toString('utf8')).toContain('console.log')
  })

  test('aborts when a local secret appears in a file being shared', async () => {
    const root = await mkdtemp(join(tmpdir(), 'share-leak-'))
    roots.push(root)
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, '.env'), 'LLM_API_KEY=sk-real-secret-123456\n')
    await writeFile(join(root, 'src', 'leak.txt'), 'token=sk-real-secret-123456')
    await expect(createSharePackage({ root, outPath: join(root, 'share.zip') })).rejects.toThrow('敏感值')
  })

  test('classifies excluded file names', () => {
    expect(isShareExcludedFile('.env')).toBe(true)
    expect(isShareExcludedFile('.env.bak-zhipu')).toBe(true)
    expect(isShareExcludedFile('.env.example')).toBe(false)
    expect(isShareExcludedFile('settings.local.json')).toBe(true)
    expect(isShareExcludedFile('README.md')).toBe(false)
  })
})
