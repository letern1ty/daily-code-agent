import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { format } from 'date-fns'
import type { ProjectInfo, WorkItem } from './types'
import { listProjectFiles, type FileSnapshotEntry } from './files'

type Snapshot = Record<string, FileSnapshotEntry>

export async function collectSnapshotWork(
  project: ProjectInfo,
  dataDir: string,
  date: string,
): Promise<WorkItem[]> {
  if (project.kind === 'git') {
    return []
  }

  const snapshotDir = join(dataDir, 'snapshots')
  await mkdir(snapshotDir, { recursive: true })
  const snapshotPath = join(snapshotDir, `${project.name}.json`)
  const previous = await readSnapshot(snapshotPath)
  const currentEntries = (await listProjectFiles(project.path)).filter(
    (entry) => !isInternalAgentFile(project.name, entry.path),
  )
  const current = Object.fromEntries(currentEntries.map((entry) => [entry.path, entry]))
  const changed = currentEntries.filter((entry) => {
    const old = previous[entry.path]
    return !old || old.mtimeMs !== entry.mtimeMs || old.size !== entry.size
  })

  if (date === format(new Date(), 'yyyy-MM-dd')) {
    await writeFile(snapshotPath, JSON.stringify(current, null, 2), 'utf8')
  }

  const changedOnDate = changed.filter((entry) => isChangedOnDate(entry.mtimeMs, date))
  if (!changedOnDate.length) {
    return []
  }

  const changedPaths = changedOnDate.map((entry) => entry.path)
  const module = moduleName(changedPaths)
  return [
    {
      project: project.name,
      text: `更新 ${module} 的 ${changedPaths.length} 个文件`,
      source: 'snapshot_diff',
      confidence: previous ? 'medium' : 'low',
      module,
      files: changedPaths.slice(0, 40),
      evidence: changedPaths.slice(0, 8),
    },
  ]
}

export function isChangedOnDate(mtimeMs: number, date: string): boolean {
  const start = new Date(`${date}T00:00:00+08:00`).getTime()
  const end = start + 24 * 60 * 60 * 1000
  return mtimeMs >= start && mtimeMs < end
}

async function readSnapshot(path: string): Promise<Snapshot> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Snapshot
  } catch {
    return {}
  }
}

function moduleName(files: string[]): string {
  const parts = files
    .map((file) => {
      const segments = file.split('/')
      return normalizeModuleName(segments[0] === 'src' && segments[1] ? segments[1] : segments[0])
    })
    .filter((part) => part && !part.includes('.'))
  return parts[0] ?? '项目'
}

function normalizeModuleName(name: string): string {
  if (name === '__tests__' || name === 'tests' || name === 'test') {
    return '测试'
  }
  if (name === 'pages' || name === 'page') {
    return '页面'
  }
  if (name === 'components') {
    return '组件'
  }
  return name
}

function isInternalAgentFile(projectName: string, path: string): boolean {
  return (
    projectName === 'daily-code-agent' &&
    (/^(\.data|profiles|reports)\//.test(path) || path === 'tags/xlsx-categories.json')
  )
}
