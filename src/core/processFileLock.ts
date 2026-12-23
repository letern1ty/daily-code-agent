import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

// 锁文件保持原 inode，不删除、不按 PID 回收。父进程退出会关闭 stdin，内核随 helper 退出释放 flock。
const LOCK_HELPER = `
import fcntl, os, select, sys, time
fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)
try:
    while True:
        if select.select([sys.stdin], [], [], 0)[0] and not sys.stdin.buffer.read(1):
            sys.exit(0)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            time.sleep(0.02)
    print("ready", flush=True)
    sys.stdin.buffer.read()
finally:
    os.close(fd)
`

/** 跨进程独占；超时只影响等待取锁，不限制 operation 的执行时长。 */
export async function withProcessFileLock<T>(lockPath: string, operation: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('文件锁等待时间必须为正数')
  await mkdir(dirname(lockPath), { recursive: true })
  const child = spawn('/usr/bin/python3', ['-u', '-c', LOCK_HELPER, lockPath], { stdio: ['pipe', 'pipe', 'pipe'] })
  let acquired = false
  let stopping = false
  let value: T
  let failure: Error | undefined
  let stderr = ''
  let output = ''
  let rejectReady: (error: Error) => void = () => undefined
  let resolveReady: () => void = () => undefined
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      if (!stopping || (acquired && code !== 0)) {
        failure ??= new Error(`文件锁进程提前退出（${signal ?? code}）${stderr ? `：${stderr.trim()}` : ''}`)
        if (!acquired) rejectReady(failure)
      }
      resolve()
    })
  })
  child.on('error', (error) => {
    failure = new Error(`无法启动文件锁进程：${error.message}`, { cause: error })
    if (!acquired) rejectReady(failure)
  })
  // 超时结束 helper 时，stdin 可能已由子进程关闭；必须消费管道错误，不能变成未处理异常。
  child.stdin.on('error', (error) => {
    if (!stopping) {
      failure = new Error(`文件锁通信失败：${error.message}`, { cause: error })
      if (!acquired) rejectReady(failure)
    }
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2_048) })
  child.stdout.on('data', (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-128)
    if (!acquired && output.includes('ready\n')) {
      acquired = true
      if (timer) clearTimeout(timer)
      resolveReady()
    }
  })
  const timer = setTimeout(() => rejectReady(new Error(`文件锁等待超时（${timeoutMs} 毫秒）：${lockPath}`)), timeoutMs)
  try {
    await ready
    if (failure) throw failure
    value = await operation()
    if (failure) throw failure
  } finally {
    stopping = true
    if (timer) clearTimeout(timer)
    child.stdin.end()
    // 未取锁时不等待其他持有者；退出清理必须有界，不能残留等待进程。
    if (!acquired) child.kill('SIGKILL')
    const stopTimer = setTimeout(() => child.kill('SIGKILL'), 1_000)
    try { await closed } finally {
      clearTimeout(stopTimer)
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
  }
  if (failure) throw failure
  return value
}
