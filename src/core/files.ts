import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative } from 'node:path'

const IGNORED_NAMES = new Set([
  '.DS_Store',
  '.cache',
  '.data',
  '.git',
  '.next',
  '.nuxt',
  'build',
  'coverage',
  'dist',
  'node_modules',
])

const IGNORED_EXTENSIONS = new Set(['.log', '.lock'])

export interface FileSnapshotEntry {
  path: string
  mtimeMs: number
  size: number
}

export async function listProjectFiles(projectPath: string, limit = 240): Promise<FileSnapshotEntry[]> {
  const files: FileSnapshotEntry[] = []

  async function walk(current: string): Promise<void> {
    if (files.length >= limit) {
      return
    }

    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name) || IGNORED_EXTENSIONS.has(extname(entry.name))) {
        continue
      }

      const absolutePath = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(absolutePath)
        continue
      }

      if (!entry.isFile()) {
        continue
      }

      const info = await stat(absolutePath)
      if (info.size > 1_000_000) {
        continue
      }

      files.push({
        path: relative(projectPath, absolutePath),
        mtimeMs: info.mtimeMs,
        size: info.size,
      })
    }
  }

  await walk(projectPath)
  return files
}

export async function readOptionalText(path: string, maxChars = 3000): Promise<string | undefined> {
  try {
    return (await readFile(path, 'utf8')).slice(0, maxChars)
  } catch {
    return undefined
  }
}
