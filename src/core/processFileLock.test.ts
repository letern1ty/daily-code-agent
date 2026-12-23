import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, test } from 'vitest'
import { withProcessFileLock } from './processFileLock'

const workerSource = `
import { appendFile } from 'node:fs/promises'
import { withProcessFileLock } from ${JSON.stringify(pathToFileURL(resolve('src/core/processFileLock.ts')).href)}
const [lock, journal, name, mode] = process.argv.slice(2)
console.log('attempting')
await withProcessFileLock(lock, async () => {
  await appendFile(journal, name + ':start\\n')
  console.log('acquired')
  if (mode === 'hold') await new Promise((resolve) => { process.stdin.resume(); process.stdin.once('end', resolve) })
  await appendFile(journal, name + ':end\\n')
})
console.log('done')
`

function worker(path: string, lock: string, journal: string, name: string, mode: string): {
  child: ChildProcessWithoutNullStreams; waitFor: (line: string) => Promise<void>; exit: Promise<number | null>
} {
  const child = spawn(process.execPath, ['--import', 'tsx', path, lock, journal, name, mode], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  const waiters: Array<{ line: string; resolve: () => void; reject: (error: Error) => void }> = []
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
    for (const waiter of waiters) if (stdout.split('\n').includes(waiter.line)) waiter.resolve()
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const exit = new Promise<number | null>((resolve) => child.once('close', (code) => {
    for (const waiter of waiters) if (!stdout.split('\n').includes(waiter.line)) waiter.reject(new Error(`worker exited: ${code}: ${stderr}`))
    resolve(code)
  }))
  return { child, exit, waitFor: (line) => stdout.split('\n').includes(line)
    ? Promise.resolve() : new Promise<void>((resolve, reject) => waiters.push({ line, resolve, reject })) }
}

describe('processFileLock', () => {
  test('两个真实 Node 进程严格互斥，释放后等待者可以继续', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-lock-concurrency-'))
    const source = join(root, 'worker.mts')
    const lock = join(root, 'state.flock')
    const journal = join(root, 'journal.txt')
    await writeFile(source, workerSource)
    const first = worker(source, lock, journal, 'first', 'hold')
    let second: ReturnType<typeof worker> | undefined
    try {
      await first.waitFor('acquired')
      second = worker(source, lock, journal, 'second', 'auto')
      await second.waitFor('attempting')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(await readFile(journal, 'utf8')).toBe('first:start\n')
      first.child.stdin.end()
      expect(await first.exit).toBe(0)
      await second.waitFor('done')
      expect(await second.exit).toBe(0)
      expect(await readFile(journal, 'utf8')).toBe('first:start\nfirst:end\nsecond:start\nsecond:end\n')
    } finally { first.child.kill('SIGKILL'); second?.child.kill('SIGKILL') }
  })

  test('持锁 Node 被强制中断后，stdin EOF 使内核锁自动释放', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-lock-interrupt-'))
    const source = join(root, 'worker.mts')
    const lock = join(root, 'state.flock')
    await writeFile(source, workerSource)
    const holder = worker(source, lock, join(root, 'journal.txt'), 'holder', 'hold')
    try {
      await holder.waitFor('acquired')
      holder.child.kill('SIGKILL')
      await holder.exit
      await expect(withProcessFileLock(lock, async () => 'recovered', 1_000)).resolves.toBe('recovered')
    } finally { holder.child.kill('SIGKILL') }
  })

  test('等待超时明确失败且不会运行回调，退出后不遗留持锁者', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-lock-timeout-'))
    const lock = join(root, 'state.flock')
    let release: () => void = () => undefined
    let entered: () => void = () => undefined
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve })
    const holder = withProcessFileLock(lock, async () => {
      entered()
      await new Promise<void>((resolve) => { release = resolve })
    })
    await enteredPromise
    let invoked = false
    try {
      await expect(withProcessFileLock(lock, async () => { invoked = true }, 80)).rejects.toThrow('文件锁等待超时')
      expect(invoked).toBe(false)
    } finally { release(); await holder }
    await expect(withProcessFileLock(lock, async () => 'next', 1_000)).resolves.toBe('next')
  })

  test('回调抛错仍释放锁，并保留原始异常', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-lock-error-'))
    const lock = join(root, 'state.flock')
    await expect(withProcessFileLock(lock, async () => { throw new Error('operation failed') })).rejects.toThrow('operation failed')
    await expect(withProcessFileLock(lock, async () => 42)).resolves.toBe(42)
  })
})
