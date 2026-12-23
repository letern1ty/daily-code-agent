import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withProcessFileLock } from './processFileLock'

export async function writeAtomicText(path: string, content: string, encoding: BufferEncoding = 'utf8'): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { encoding, mode: 0o600, flag: 'wx' })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

const activeArchives = new Set<string>()

/** 同一日期的归档由内核文件锁互斥；同进程重复调用立即拒绝，避免嵌套死等。 */
export async function withArchiveLock<T>(dataDir: string, date: string, operation: () => Promise<T>): Promise<T> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date) throw new Error('归档日期无效')
  const lock = join(dataDir, 'agent-memory', 'locks', `${date}.flock`)
  if (activeArchives.has(lock)) throw new Error(`归档 ${date} 正在运行，请稍后重试`)
  activeArchives.add(lock)
  try {
    return await withProcessFileLock(lock, operation)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('文件锁等待超时')) {
      throw new Error(`归档 ${date} 正在运行，请稍后重试`, { cause: error })
    }
    throw error
  } finally {
    activeArchives.delete(lock)
  }
}
