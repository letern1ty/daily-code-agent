import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ProjectCategory, ProjectInfo } from './types'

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

// root 支持逗号分隔的多个根目录（如公司 ~/code 与个人 ~/personal 两个顶层目录）
export async function discoverProjects(root: string): Promise<ProjectInfo[]> {
  const roots = root
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  const projects: ProjectInfo[] = []

  for (const scanRoot of roots) {
    const category = categorizeRoot(scanRoot)
    const entries = await readdir(scanRoot, { withFileTypes: true })
    for (const entry of entries) {
      // 隐藏目录（.claude/.git 等）是配置不是项目
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue
      }

      const projectPath = join(scanRoot, entry.name)
      projects.push({
        name: basename(projectPath),
        path: projectPath,
        kind: (await exists(join(projectPath, '.git'))) ? 'git' : 'folder',
        category,
      })
    }
  }

  return projects.sort((a, b) => a.name.localeCompare(b.name))
}

// 根目录名含 personal 的视为个人项目根（~/personal），其余（~/code）为公司项目根。
function categorizeRoot(root: string): ProjectCategory {
  return /personal/i.test(basename(root)) ? 'personal' : 'work'
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
