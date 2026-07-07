/** LLM 调用的默认重试间隔：兜账户级 429（几十秒后通常恢复）与偶发网络超时。 */
export const LLM_RETRY_DELAYS_MS = [30_000, 90_000]

/**
 * 失败后按给定间隔重试（主要兜 LLM 的 429 限流与偶发超时）；全部失败抛最后一个错误。
 * delays 为空数组时等价于单次调用。
 */
export async function retryWithBackoff<T>(request: () => Promise<T>, delays: number[], label: string): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await request()
    } catch (error) {
      lastError = error
      if (attempt < delays.length) {
        console.warn(
          `[daily-code-agent] ${label} 第 ${attempt + 1} 次失败，${Math.round(delays[attempt] / 1000)}s 后重试:`,
          error instanceof Error ? error.message : error,
        )
        await sleep(delays[attempt])
      }
    }
  }
  throw lastError
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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
