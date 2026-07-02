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
})
