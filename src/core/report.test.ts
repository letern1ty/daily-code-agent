import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { collectProjectTokenUsage, resolveQaProject } from './report'
import type { ProjectInfo, QaRecord } from './types'

const projects: ProjectInfo[] = [
  { name: 'va-lottery-fed', path: '/Users/litianyu/code/va-lottery-fed', kind: 'git', category: 'work' },
  { name: 'iceberg', path: '/Users/litianyu/code/iceberg', kind: 'git', category: 'work' },
  { name: 'daily-code-agent', path: '/Users/litianyu/personal/daily-code-agent', kind: 'git', category: 'personal' },
]

const scanRoots = ['/Users/litianyu/code', '/Users/litianyu/personal']

describe('resolveQaProject', () => {
  test('attributes by modified file paths with majority vote', () => {
    const record = {
      cwd: '/Users/litianyu/code/iceberg',
      modifiedPaths: [
        '/Users/litianyu/code/va-lottery-fed/src/pages/preview.tsx',
        '/Users/litianyu/code/va-lottery-fed/src/hooks/useExpert.ts',
        '/Users/litianyu/code/iceberg/src/index.ts',
      ],
    }
    // 会话开在 iceberg，但主要改的是 va-lottery-fed 的文件——按实改项目归属
    expect(resolveQaProject(record, projects, scanRoots)).toBe('va-lottery-fed')
  })

  test('attributes knowledge-base modifications to the hupu-kb personal project', () => {
    const record = {
      cwd: '/Users/litianyu/code/va-lottery-fed',
      modifiedPaths: [
        join(homedir(), '.hupu-kb/kb_agent.py'),
        join(homedir(), '.hupu-kb/kb_weekly_audit.py'),
        join(homedir(), 'Documents/Obsidian Vault/00 索引/📖 知识库索引.md'),
      ],
    }
    // 改的是知识库，不是 va-lottery-fed 的工作
    expect(resolveQaProject(record, projects, scanRoots)).toBe('hupu-kb')
  })

  test('attributes Obsidian docs by project-name filename prefix, longest name first', () => {
    const withHub: ProjectInfo[] = [
      ...projects,
      { name: 'colorbox-ai', path: '/Users/litianyu/code/colorbox-ai', kind: 'git', category: 'work' },
      { name: 'colorbox-ai-hub', path: '/Users/litianyu/code/colorbox-ai-hub', kind: 'git', category: 'work' },
    ]
    const record = {
      cwd: '/Users/litianyu/code/colorbox-ai-hub',
      modifiedPaths: [join(homedir(), 'Documents/Obsidian Vault/20 需求与方案/技术方案/colorbox-ai-hub-写码Agent核心规划与方案.md')],
    }
    expect(resolveQaProject(record, withHub, scanRoots)).toBe('colorbox-ai-hub')
  })

  test('does not blame the cwd project when modifications land outside known projects and kb roots', () => {
    const record = {
      cwd: '/Users/litianyu/code/va-lottery-fed',
      modifiedPaths: ['/Users/litianyu/tmp/pair-ai/20260703/01-需求分析.md'],
    }
    // 改的是临时工作区文件，不是 va-lottery-fed 的工作，返回 undefined 由调用方兜底工具名
    expect(resolveQaProject(record, projects, scanRoots)).toBeUndefined()
  })

  test('recognizes undiscovered projects under scan roots via path segment', () => {
    const record = {
      modifiedPaths: ['/Users/litianyu/code/colorbox-ai/src/index.ts'],
    }
    expect(resolveQaProject(record, projects, scanRoots)).toBe('colorbox-ai')
  })

  test('resolves relative modified paths against cwd', () => {
    const record = {
      cwd: '/Users/litianyu/code/iceberg',
      modifiedPaths: ['src/index.ts', 'src/utils/format.ts'],
    }
    expect(resolveQaProject(record, projects, scanRoots)).toBe('iceberg')
  })

  test('falls back to cwd attribution for discussion-only sessions', () => {
    expect(resolveQaProject({ cwd: '/Users/litianyu/code/va-lottery-fed/src/pages' }, projects, scanRoots)).toBe(
      'va-lottery-fed',
    )
    expect(resolveQaProject({ cwd: '/Users/litianyu/code/colorbox-ai' }, projects, scanRoots)).toBe('colorbox-ai')
  })

  test('rejects Codex Desktop temporary workspaces in cwd fallback', () => {
    expect(
      resolveQaProject({ cwd: join(homedir(), 'Documents/Codex/2026-06-29/zhe-g') }, projects, scanRoots),
    ).toBeUndefined()
  })

  test('maps knowledge-base cwd to hupu-kb instead of the directory basename', () => {
    expect(resolveQaProject({ cwd: join(homedir(), 'Documents/Obsidian Vault') }, projects, scanRoots)).toBe('hupu-kb')
    expect(resolveQaProject({ cwd: join(homedir(), '.hupu-kb/maintenance') }, projects, scanRoots)).toBe('hupu-kb')
  })

  test('rejects scan roots, home-level and hidden directories in cwd fallback', () => {
    expect(resolveQaProject({ cwd: '/Users/litianyu/code' }, projects, scanRoots)).toBeUndefined()
    expect(resolveQaProject({ cwd: '/Users/litianyu/personal' }, projects, scanRoots)).toBeUndefined()
    expect(resolveQaProject({ cwd: '/Users/litianyu/.claude' }, projects, scanRoots)).toBeUndefined()
    // 隐藏目录的子目录（如 ~/.claude/skills）basename 不可信，不能当项目名
    expect(resolveQaProject({ cwd: '/Users/litianyu/.claude/skills' }, projects, scanRoots)).toBeUndefined()
    expect(resolveQaProject({}, projects, scanRoots)).toBeUndefined()
  })

  test('does not treat loose files under scan roots as projects', () => {
    const record = { modifiedPaths: ['/Users/litianyu/code/project-directory.md'] }
    expect(resolveQaProject(record, projects, scanRoots)).toBeUndefined()
  })

  test('does not treat sibling name prefixes as path prefixes', () => {
    expect(resolveQaProject({ cwd: '/Users/litianyu/code/va-lottery-fed-v2' }, projects, scanRoots)).toBe(
      'va-lottery-fed-v2',
    )
  })
})

describe('collectProjectTokenUsage', () => {
  test('aggregates session tokens by actual project and keeps unknown work transparent', () => {
    const record = (overrides: Partial<QaRecord>): QaRecord => ({
      id: 'r1', date: '2026-09-02', tool: 'codex', sessionId: 's1', sourcePath: '/tmp/s1',
      startedAt: '2026-09-02T01:00:00.000Z', endedAt: '2026-09-02T02:00:00.000Z', cwd: '/Users/litianyu/code/iceberg',
      userSummary: '', assistantSummary: '', usefulness: 'useful', usefulnessReason: '', decisionMethod: 'rules', evidence: [],
      tokenUsage: { inputTokens: 10, cacheReadTokens: 2, cacheCreationTokens: 0, outputTokens: 4, reasoningOutputTokens: 0, reportedTotalTokens: 14, allTokens: 16 },
      includedInReport: true, modifiedPaths: ['/Users/litianyu/code/va-lottery-fed/src/index.ts'], ...overrides,
    })
    const usage = collectProjectTokenUsage([
      record({}),
      record({ id: 'r2', tool: 'claude-code', modifiedPaths: [], cwd: '/Users/litianyu/code/iceberg', tokenUsage: { inputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 3, reasoningOutputTokens: 0, reportedTotalTokens: 8, allTokens: 8 } }),
      record({ id: 'r3', cwd: '/Users/litianyu/.claude', modifiedPaths: [], tokenUsage: { inputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, reportedTotalTokens: 2, allTokens: 2 } }),
    ], projects, scanRoots)
    expect(usage['va-lottery-fed']).toMatchObject({ allTokens: 16, events: 1, tools: { codex: 16 } })
    expect(usage.iceberg).toMatchObject({ allTokens: 8, events: 1, tools: { 'claude-code': 8 } })
    expect(usage['未归类']).toMatchObject({ allTokens: 2, events: 1 })
    const corrected = collectProjectTokenUsage([
      record({ id: 'r3', cwd: '/Users/litianyu/.claude', modifiedPaths: [], tokenUsage: { inputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, reportedTotalTokens: 2, allTokens: 2 } }),
    ], projects, scanRoots, { r3: 'iceberg' })
    expect(corrected.iceberg?.allTokens).toBe(2)
    expect(corrected['未归类']).toBeUndefined()
  })
})
