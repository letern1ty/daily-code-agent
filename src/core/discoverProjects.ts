import { readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { ProjectCategory, ProjectInfo } from './types'
import { expandHomePath } from './config'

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

// root 支持逗号分隔的多个根目录（如公司 ~/code 与个人 ~/personal 两个顶层目录）。
// 不存在的根目录会被跳过，避免新用户首次运行或某个目录被删除时整个命令崩溃。
export async function discoverProjects(root: string): Promise<ProjectInfo[]> {
  const roots = root
    .split(',')
    .map((item) => expandHomePath(item))
    .filter(Boolean)
  const projects: ProjectInfo[] = []
  const seenPaths = new Set<string>()

  for (const scanRoot of roots) {
    if (!await isReadableDirectory(scanRoot)) continue
    const category = categorizeRoot(scanRoot)
    const entries = await readdir(scanRoot, { withFileTypes: true })
    for (const entry of entries) {
      // 隐藏目录（.claude/.git 等）是配置不是项目
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue
      }

      const projectPath = resolve(scanRoot, entry.name)
      if (seenPaths.has(projectPath)) continue
      seenPaths.add(projectPath)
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

async function isReadableDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
