/**
 * 带超时的 Promise 竞速。settle 后一定清理计时器：否则残留的 setTimeout 会把
 * Node 进程挂到超时才退出（llmTimeoutMs=600s 时 CLI 每次空等 10 分钟）。
 */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
