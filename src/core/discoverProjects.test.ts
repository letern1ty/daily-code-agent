import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import { discoverProjects } from './discoverProjects'

describe('discoverProjects', () => {
  test('discovers direct project folders and marks git projects', async () => {
    const root = join(tmpdir(), `daily-code-agent-${Date.now()}`)
    await mkdir(join(root, 'git-app', '.git'), { recursive: true })
    await mkdir(join(root, 'plain-app'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'ignored'), { recursive: true })
    await writeFile(join(root, 'git-app', 'package.json'), '{"name":"git-app"}')
    await writeFile(join(root, 'plain-app', 'README.md'), '# Plain app')

    const projects = await discoverProjects(root)

    expect(projects.map((project) => project.name)).toEqual(['git-app', 'plain-app'])
    expect(projects.find((project) => project.name === 'git-app')?.kind).toBe('git')
    expect(projects.find((project) => project.name === 'plain-app')?.kind).toBe('folder')
  })

  test('skips hidden directories like .claude', async () => {
    const root = join(tmpdir(), `daily-code-agent-hidden-${Date.now()}`)
    await mkdir(join(root, '.claude'), { recursive: true })
    await mkdir(join(root, 'real-app'), { recursive: true })

    const projects = await discoverProjects(root)

    expect(projects.map((project) => project.name)).toEqual(['real-app'])
  })

  test('skips missing roots instead of failing and expands ~', async () => {
    const base = join(tmpdir(), `daily-code-agent-missing-${Date.now()}`)
    const workRoot = join(base, 'code')
    await mkdir(join(workRoot, 'demo'), { recursive: true })
    const projects = await discoverProjects(`${join(base, 'does-not-exist')},${workRoot}`)
    expect(projects.map((project) => project.name)).toEqual(['demo'])
    const empty = await discoverProjects(join(base, 'nope'))
    expect(empty).toEqual([])
  })

  test('supports comma-separated roots and categorizes by root name', async () => {
    const base = join(tmpdir(), `daily-code-agent-roots-${Date.now()}`)
    const workRoot = join(base, 'code')
    const personalRoot = join(base, 'personal')
    await mkdir(join(workRoot, 'company-app'), { recursive: true })
    await mkdir(join(personalRoot, 'side-app'), { recursive: true })

    const projects = await discoverProjects(`${workRoot},${personalRoot}`)

    expect(projects.map((project) => project.name)).toEqual(['company-app', 'side-app'])
    expect(projects.find((project) => project.name === 'company-app')?.category).toBe('work')
    expect(projects.find((project) => project.name === 'side-app')?.category).toBe('personal')
  })
})
