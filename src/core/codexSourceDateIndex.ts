import { createHash } from 'node:crypto'
import { lstat, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { writeAtomicText } from './archiveStorage'

export type SourceTimeBounds = { min: number | null; max: number | null }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const stamp = (s: Awaited<ReturnType<typeof stat>>) => JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs])
const validBounds = (b: SourceTimeBounds) => b && ((b.min === null && b.max === null) ||
  (typeof b.min === 'number' && typeof b.max === 'number' && Number.isFinite(b.min) && Number.isFinite(b.max) && b.min <= b.max))

/** 日期范围只是扫描加速提示；显式全文证明读取不得调用。校验和防误损，不提供同OS恶意代码隔离。 */
export async function beginSourceDateIndex(path: string, directory: string, parser: number,
  window: { start: Date; end: Date }) {
  const before = stamp(await stat(path))
  const source = hash(resolve(path))
  // 固定65536个槽，碰撞只导致完整重读；不能让多年来源/移动路径使索引无界增长。
  const file = join(directory, `${source.slice(0, 4)}.json`)
  const payload = (bounds: SourceTimeBounds, nativeSessionId: string | null) => ({ version: 2, parser, source, stamp: before, bounds, nativeSessionId })
  let canSkip = false
  let nativeSessionId: string | null = null
  try {
    const info = await lstat(file)
    if (info.isFile() && info.size <= 8192) {
      const entry = JSON.parse(await readFile(file, 'utf8'))
      if (entry.version === 2 && entry.parser === parser && entry.source === source && entry.stamp === before &&
        validBounds(entry.bounds) && (entry.nativeSessionId === null ||
          (typeof entry.nativeSessionId === 'string' && entry.nativeSessionId.length <= 200)) &&
        entry.checksum === hash(JSON.stringify(payload(entry.bounds, entry.nativeSessionId)))) {
        canSkip = entry.bounds.min === null || entry.bounds.max < window.start.getTime() || entry.bounds.min >= window.end.getTime()
        nativeSessionId = entry.nativeSessionId
      }
    }
    // 防读取缓存期间的普通追加、替换和压缩；索引不参与范围权限或原文证明。
    if (canSkip && stamp(await stat(path)) !== before) canSkip = false
  } catch { /* 任何坏缓存或读取故障都退回完整解析。 */ }
  return { canSkip, nativeSessionId, complete: async (bounds: SourceTimeBounds, sessionId?: string) => {
    try {
      if (!validBounds(bounds) || (sessionId && sessionId.length > 200) || stamp(await stat(path)) !== before) return
      const entry = payload(bounds, sessionId ?? null)
      await writeAtomicText(file, JSON.stringify({ ...entry, checksum: hash(JSON.stringify(entry)) }) + '\n')
    } catch { /* 索引写失败只丢失优化；已完整解析的来源结果仍保持原语义。 */ }
  } }
}
