import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { format } from 'date-fns'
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
      { name: 'demo', path: root, kind: 'git', category: 'work' },
      '2026-06-04',
      { authorEmails: ['litianyu@hupu.com'] } as AgentConfig,
    )

    expect(items.map((item) => item.text)).toEqual(['完成内容标注入口'])
  })

  test('collects commits from non-checked-out local branches', async () => {
    const root = join(tmpdir(), `daily-code-agent-git-branches-${Date.now()}`)
    await mkdir(root, { recursive: true })
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'litianyu@hupu.com'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', '李天宇'], { cwd: root })

    await commit(root, 'base.txt', 'base', 'chore: 初始化', 'litianyu@hupu.com', '李天宇')
    // 白天在 feature 分支提交，晚上生成日报时已切到另一条新分支（复现 7-09 漏采场景）
    await execFileAsync('git', ['checkout', '-b', 'feat-home-revamp'], { cwd: root })
    await commit(root, 'home.txt', 'home', 'feat: 首页四大板块改版', 'litianyu@hupu.com', '李天宇')
    await execFileAsync('git', ['checkout', '-b', 'feat-liveroom', 'main'], { cwd: root })

    const items = await collectGitWork(
      { name: 'demo', path: root, kind: 'git', category: 'work' },
      '2026-06-04',
      { authorEmails: ['litianyu@hupu.com'] } as AgentConfig,
    )

    expect(items.map((item) => item.text)).toContain('首页四大板块改版')
  })

  test('keeps non-ascii commit file paths unescaped despite core.quotepath', async () => {
    const root = join(tmpdir(), `daily-code-agent-git-quotepath-${Date.now()}`)
    await mkdir(join(root, 'docs'), { recursive: true })
    await execFileAsync('git', ['init'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'litianyu@hupu.com'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', '李天宇'], { cwd: root })
    await execFileAsync('git', ['config', 'core.quotepath', 'true'], { cwd: root })

    await commit(root, 'docs/文档.md', 'doc', 'docs: 补充中文文档', 'litianyu@hupu.com', '李天宇')

    const items = await collectGitWork(
      { name: 'demo', path: root, kind: 'git', category: 'work' },
      '2026-06-04',
      { authorEmails: ['litianyu@hupu.com'] } as AgentConfig,
    )

    expect(items).toHaveLength(1)
    expect(items[0].files).toEqual(['docs/文档.md'])
    expect(items[0].module).toBe('docs')
  })

  test('keeps non-ascii uncommitted file paths unescaped despite core.quotepath', async () => {
    const root = join(tmpdir(), `daily-code-agent-git-quotepath-diff-${Date.now()}`)
    await mkdir(join(root, 'docs'), { recursive: true })
    await execFileAsync('git', ['init'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'litianyu@hupu.com'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', '李天宇'], { cwd: root })
    await execFileAsync('git', ['config', 'core.quotepath', 'true'], { cwd: root })

    await commit(root, 'docs/文档.md', 'v1', 'docs: 初始文档', 'litianyu@hupu.com', '李天宇')
    await writeFile(join(root, 'docs/文档.md'), 'v2 新增一行')

    const today = format(new Date(), 'yyyy-MM-dd')
    const items = await collectGitWork(
      { name: 'demo', path: root, kind: 'git', category: 'work' },
      today,
      {
        authorEmails: ['litianyu@hupu.com'],
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      } as AgentConfig,
    )

    const uncommitted = items.filter((item) => item.source === 'uncommitted_diff')
    expect(uncommitted).toHaveLength(1)
    expect(uncommitted[0].files).toEqual(['docs/文档.md'])
    expect(uncommitted[0].module).toBe('docs')
    expect(uncommitted[0].evidence?.[0]).toContain('docs/文档.md')
  })

  test('includes staged and untracked work once, with source labels', async () => {
    const root = join(tmpdir(), `daily-code-agent-git-staged-${Date.now()}`)
    await mkdir(root, { recursive: true })
    await execFileAsync('git', ['init'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'litianyu@hupu.com'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', '李天宇'], { cwd: root })
    await commit(root, 'tracked.txt', 'v1', 'chore: initial', 'litianyu@hupu.com', '李天宇')
    await writeFile(join(root, 'tracked.txt'), 'v2 staged')
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: root })
    await writeFile(join(root, 'new.txt'), 'new file')
    const today = format(new Date(), 'yyyy-MM-dd')
    const items = await collectGitWork(
      { name: 'demo', path: root, kind: 'git', category: 'work' },
      today,
      { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, authorEmails: ['litianyu@hupu.com'] } as AgentConfig,
    )
    const uncommitted = items.filter((item) => item.source === 'uncommitted_diff')
    expect(uncommitted).toHaveLength(1)
    expect(uncommitted[0].files?.sort()).toEqual(['new.txt', 'tracked.txt'])
    expect(uncommitted[0].evidence?.[0]).toContain('已暂存')
    expect(uncommitted[0].evidence?.[0]).toContain('新文件 1 个')
    expect(uncommitted[0].evidence?.[0]).not.toContain('new file')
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
