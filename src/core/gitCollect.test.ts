import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, test } from 'vitest'
import { collectGitWork, shouldCollectUncommitted, summarizeDiffForEvidence } from './gitCollect'
import type { AgentConfig } from './config'

const execFileAsync = promisify(execFile)

describe('collectGitWork', () => {
  test('filters commits to configured author emails', async () => {
    const root = join(tmpdir(), `daily-code-agent-git-${Date.now()}`)
    await mkdir(root, { recursive: true })
    await execFileAsync('git', ['init'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'litianyu@hupu.com'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', '李天宇'], { cwd: root })

    await commit(root, 'mine.txt', 'mine', 'feat: 完成内容标注入口', 'litianyu@hupu.com', '李天宇')
    await commit(root, 'other.txt', 'other', 'feat: 鸿蒙', 'fanbangwu@hupu.com', 'fanbangwu')

    const items = await collectGitWork(
      { name: 'demo', path: root, kind: 'git' },
      '2026-06-04',
      { authorEmails: ['litianyu@hupu.com'] } as AgentConfig,
    )

    expect(items.map((item) => item.text)).toEqual(['完成内容标注入口'])
  })

  test('only includes uncommitted work for the current day', () => {
    expect(shouldCollectUncommitted('2026-06-04', '2026-06-04')).toBe(true)
    expect(shouldCollectUncommitted('2026-06-03', '2026-06-04')).toBe(false)
  })

  test('summarizes diff into evidence with file paths and change lines', () => {
    const diff = `diff --git a/src/foo.ts b/src/foo.ts
+++ b/src/foo.ts
+import { foo } from './foo'
+export const bar = 1
diff --git a/src/baz.ts b/src/baz.ts
+++ b/src/baz.ts
+export const baz = 2`
    expect(summarizeDiffForEvidence(diff)).toBe(
      "src/foo.ts: import { foo } from './foo'；export const bar = 1 | src/baz.ts: export const baz = 2",
    )
  })

  test('returns empty string when diff has no additions', () => {
    expect(summarizeDiffForEvidence('diff --git a/x b/x\n+++ b/x\ncontext line')).toBe('')
  })
})

async function commit(
  cwd: string,
  file: string,
  content: string,
  message: string,
  email: string,
  name: string,
): Promise<void> {
  await writeFile(join(cwd, file), content)
  await execFileAsync('git', ['add', file], { cwd })
  await execFileAsync('git', ['commit', '-m', message], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: email,
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_DATE: '2026-06-04T12:00:00+08:00',
      GIT_COMMITTER_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_DATE: '2026-06-04T12:00:00+08:00',
    },
  })
}
