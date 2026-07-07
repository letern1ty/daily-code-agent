import { describe, expect, test } from 'vitest'
import { retryWithBackoff, withTimeout } from './async'

describe('retryWithBackoff', () => {
  test('retries per delay entry and returns the first success', async () => {
    let calls = 0
    const result = await retryWithBackoff(
      async () => {
        calls += 1
        if (calls < 3) {
          throw new Error('429 rate limited')
        }
        return 'ok'
      },
      [10, 10],
      'test',
    )
    expect(result).toBe('ok')
    expect(calls).toBe(3)
  })

  test('throws the last error after exhausting retries', async () => {
    let calls = 0
    await expect(
      retryWithBackoff(
        async () => {
          calls += 1
          throw new Error(`fail ${calls}`)
        },
        [10],
        'test',
      ),
    ).rejects.toThrow('fail 2')
  })

  test('empty delays means a single attempt', async () => {
    let calls = 0
    await expect(
      retryWithBackoff(
        async () => {
          calls += 1
          throw new Error('boom')
        },
        [],
        'test',
      ),
    ).rejects.toThrow('boom')
    expect(calls).toBe(1)
  })
})

describe('withTimeout', () => {
  test('resolves with the promise value and clears the timer immediately', async () => {
    const start = Date.now()
    const value = await withTimeout(Promise.resolve('ok'), 60_000, 'timeout')
    expect(value).toBe('ok')
    // 若计时器未清理，vitest 进程会被挂住；这里只断言即时返回
    expect(Date.now() - start).toBeLessThan(1000)
  })

  test('rejects with the timeout message when the promise is slower', async () => {
    const slow = new Promise((resolve) => setTimeout(resolve, 5_000))
    await expect(withTimeout(slow, 20, 'summary model timeout after 20ms')).rejects.toThrow(
      'summary model timeout after 20ms',
    )
  })

  test('propagates the promise rejection', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 60_000, 'timeout')).rejects.toThrow('boom')
  })
})
