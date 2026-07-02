import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ProjectInfo } from './types'

const IGNORED_DIRS = new Set([
  '.git',
  '.cache',
  '.next',
  '.nuxt',
  'build',
  'coverage',
  'dist',
  'node_modules',
])

export async function discoverProjects(root: string): Promise<ProjectInfo[]> {
  const entries = await readdir(root, { withFileTypes: true })
  const projects: ProjectInfo[] = []

  for (const entry of entries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) {
      continue
    }

    const projectPath = join(root, entry.name)
    projects.push({
      name: basename(projectPath),
      path: projectPath,
      kind: (await exists(join(projectPath, '.git'))) ? 'git' : 'folder',
    })
  }

  return projects.sort((a, b) => a.name.localeCompare(b.name))
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
