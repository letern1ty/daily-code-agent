import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { classifyQaUsefulness, getQaRecords, pruneQaRecords, refreshQaRecords } from './qaRecords'

describe('qaRecords', () => {
  test('refreshes Codex task records with token_count and useful summary', async () => {
    const root = join(tmpdir(), `qa-codex-${Date.now()}`)
    const codexDay = join(root, 'codex', 'sessions', '2026', '06', '16')
    await mkdir(codexDay, { recursive: true })
    await writeFile(
      join(codexDay, 'rollout.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-06-16T02:00:00.000Z',
          payload: { cwd: '/Users/litianyu/code/demo' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-06-16T02:00:00.500Z',
          payload: {
            type: 'patch_apply_end',
            success: true,
            changes: { '/Users/litianyu/code/demo/src/login.ts': { type: 'update' } },
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-06-16T02:00:01.000Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '已修复登录接口 token 透传问题，并补充回归测试。' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-06-16T02:00:02.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 40,
                output_tokens: 20,
                reasoning_output_tokens: 5,
                total_tokens: 125,
              },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-06-16T02:00:03.000Z',
          payload: { type: 'task_complete' },
        }),
      ].join('\n'),
      'utf8',
    )

    const config = makeConfig(root)
    const result = await refreshQaRecords(config, '2026-06-16', {
      codexRoot: join(root, 'codex'),
      claudeRoot: join(root, 'claude'),
    })

    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({
      tool: 'codex',
      cwd: '/Users/litianyu/code/demo',
      modifiedPaths: ['/Users/litianyu/code/demo/src/login.ts'],
      usefulness: 'useful',
      decisionMethod: 'rules',
      assistantSummary: '已修复登录接口 token 透传问题，并补充回归测试。',
      includedInReport: true,
      tokenUsage: {
        inputTokens: 100,
        cacheReadTokens: 40,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        reportedTotalTokens: 125,
        allTokens: 125,
      },
    })

    const saved = JSON.parse(await readFile(join(root, '.data', 'qa-records', '2026-06-16.json'), 'utf8')) as {
      records: unknown[]
    }
    expect(saved.records).toHaveLength(1)
  })

  test('backfills session-level modified paths to discussion-only Claude turns', async () => {
    const root = join(tmpdir(), `qa-claude-backfill-${Date.now()}`)
    const claudeProject = join(root, 'claude', 'projects', '-Users-litianyu-code-demo')
    await mkdir(claudeProject, { recursive: true })
    await writeFile(
      join(claudeProject, 'session.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-06-16T03:00:00.000Z',
          sessionId: 'claude-session',
          cwd: '/Users/litianyu/code/other-project',
          message: { content: '修复优惠券组件的类型错误' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-06-16T03:00:10.000Z',
          sessionId: 'claude-session',
          message: {
            content: [
              { type: 'text', text: '已修复优惠券组件类型错误并补充测试。' },
              { type: 'tool_use', name: 'Write', input: { file_path: '/Users/litianyu/code/demo/src/coupon.ts' } },
            ],
            usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-06-16T03:01:00.000Z',
          sessionId: 'claude-session',
          cwd: '/Users/litianyu/code/other-project',
          message: { content: '这个方案的架构权衡是什么' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-06-16T03:01:10.000Z',
          sessionId: 'claude-session',
          message: {
            content: [{ type: 'text', text: '技术决策：优惠券校验收敛到 hooks 层，避免重复实现。' }],
            usage: { input_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 6 },
          },
        }),
      ].join('\n'),
      'utf8',
    )

    const result = await refreshQaRecords(makeConfig(root), '2026-06-16', {
      codexRoot: join(root, 'codex'),
      claudeRoot: join(root, 'claude'),
    })

    expect(result.records).toHaveLength(2)
    // 纯讨论轮次（无自身修改）继承会话级修改路径，归属仍基于会话实际改了什么
    for (const record of result.records) {
      expect(record.modifiedPaths).toEqual(['/Users/litianyu/code/demo/src/coupon.ts'])
    }
  })

  test('refreshes Claude user question with multiple assistant messages as one record', async () => {
    const root = join(tmpdir(), `qa-claude-${Date.now()}`)
    const claudeProject = join(root, 'claude', 'projects', '-Users-litianyu-code-demo')
    await mkdir(claudeProject, { recursive: true })
    await writeFile(
      join(claudeProject, 'session.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-06-16T03:00:00.000Z',
          sessionId: 'claude-session',
          cwd: '/Users/litianyu/code/demo',
          message: { content: '帮我优化日报 token 记录功能' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-06-16T03:00:10.000Z',
          sessionId: 'claude-session',
          message: {
            content: [
              { type: 'text', text: '已设计问答级 token 记录方案。' },
              { type: 'tool_use', name: 'Edit', input: { file_path: '/Users/litianyu/code/demo/src/token.ts' } },
              { type: 'tool_use', name: 'Read', input: { file_path: '/Users/litianyu/code/other/readme.md' } },
            ],
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 20,
              cache_creation_input_tokens: 30,
              output_tokens: 5,
            },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-06-16T03:00:20.000Z',
          sessionId: 'claude-session',
          message: {
            content: [{ type: 'text', text: '已补充 API、测试和前端面板。' }],
            usage: {
              input_tokens: 11,
              cache_read_input_tokens: 21,
              cache_creation_input_tokens: 31,
              output_tokens: 6,
            },
          },
        }),
      ].join('\n'),
      'utf8',
    )

    const result = await refreshQaRecords(makeConfig(root), '2026-06-16', {
      codexRoot: join(root, 'codex'),
      claudeRoot: join(root, 'claude'),
    })

    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({
      tool: 'claude-code',
      cwd: '/Users/litianyu/code/demo',
      // Read 不算修改，只采集 Edit/Write 类工具的路径
      modifiedPaths: ['/Users/litianyu/code/demo/src/token.ts'],
      userSummary: '帮我优化日报 token 记录功能',
      assistantSummary: '已设计问答级 token 记录方案。 已补充 API、测试和前端面板。',
      tokenUsage: {
        inputTokens: 21,
        cacheReadTokens: 41,
        cacheCreationTokens: 61,
        outputTokens: 11,
        reportedTotalTokens: 32,
        allTokens: 134,
      },
    })
  })

  test('classifies useful and not useful records by rules', () => {
    expect(classifyQaUsefulness('怎么改登录接口', '已修复登录接口鉴权并补充测试', 10)).toMatchObject({
      usefulness: 'useful',
      decisionMethod: 'rules',
    })
    expect(classifyQaUsefulness('好的', '收到', 10)).toMatchObject({
      usefulness: 'not_useful',
      decisionMethod: 'rules',
    })
    expect(classifyQaUsefulness('', '', 0)).toMatchObject({
      usefulness: 'not_useful',
      decisionMethod: 'rules',
    })
  })

  test('refresh is idempotent and getQaRecords returns summary', async () => {
    const root = join(tmpdir(), `qa-idempotent-${Date.now()}`)
    const claudeProject = join(root, 'claude', 'projects', 'demo')
    await mkdir(claudeProject, { recursive: true })
    await writeFile(
      join(claudeProject, 'session.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-06-16T04:00:00.000Z',
          sessionId: 'stable',
          message: { content: '记录 API 路径' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-06-16T04:00:10.000Z',
          sessionId: 'stable',
          message: {
            content: '接口路径为 GET /api/qa-records，返回问答记录。',
            usage: { input_tokens: 5, output_tokens: 7 },
          },
        }),
      ].join('\n'),
      'utf8',
    )
    const config = makeConfig(root)

    await refreshQaRecords(config, '2026-06-16', {
      codexRoot: join(root, 'codex'),
      claudeRoot: join(root, 'claude'),
    })
    await refreshQaRecords(config, '2026-06-16', {
      codexRoot: join(root, 'codex'),
      claudeRoot: join(root, 'claude'),
    })
    const result = await getQaRecords(config, '2026-06-16')

    expect(result.records).toHaveLength(1)
    expect(result.summary).toMatchObject({
      date: '2026-06-16',
      totalRecords: 1,
      usefulRecords: 1,
      maybeRecords: 0,
      notUsefulRecords: 0,
      tokenUsage: { allTokens: 12 },
    })
  })

  test('prunes qa-records older than default 90-day retention without touching runs', async () => {
    const root = join(tmpdir(), `qa-prune-${Date.now()}`)
    const qaDir = join(root, '.data', 'qa-records')
    const runsDir = join(root, '.data', 'runs')
    await mkdir(qaDir, { recursive: true })
    await mkdir(runsDir, { recursive: true })
    await writeFile(join(qaDir, '2026-03-17.json'), '{"records":[]}', 'utf8')
    await writeFile(join(qaDir, '2026-03-18.json'), '{"records":[]}', 'utf8')
    await writeFile(join(qaDir, '2026-06-16.json'), '{"records":[]}', 'utf8')
    await writeFile(join(qaDir, 'notes.txt'), 'keep', 'utf8')
    await writeFile(join(runsDir, '2026-03-17.json'), '{}', 'utf8')

    // 2026-06-16 往前 90 天是 2026-03-18：更早的删，刚好在保留期边界上的留
    const removed = await pruneQaRecords(makeConfig(root), '2026-06-16')

    expect(removed).toEqual(['2026-03-17.json'])
    expect(existsSync(join(qaDir, '2026-03-17.json'))).toBe(false)
    expect(existsSync(join(qaDir, '2026-03-18.json'))).toBe(true)
    expect(existsSync(join(qaDir, '2026-06-16.json'))).toBe(true)
    // 非日期命名文件与 .data/runs（统计表依赖）都不能被清理
    expect(existsSync(join(qaDir, 'notes.txt'))).toBe(true)
    expect(existsSync(join(runsDir, '2026-03-17.json'))).toBe(true)
  })

  test('prunes qa-records with configured retention days', async () => {
    const root = join(tmpdir(), `qa-prune-custom-${Date.now()}`)
    const qaDir = join(root, '.data', 'qa-records')
    await mkdir(qaDir, { recursive: true })
    await writeFile(join(qaDir, '2026-06-08.json'), '{"records":[]}', 'utf8')
    await writeFile(join(qaDir, '2026-06-09.json'), '{"records":[]}', 'utf8')

    const removed = await pruneQaRecords({ ...makeConfig(root), qaRecordsRetentionDays: 7 }, '2026-06-16')

    expect(removed).toEqual(['2026-06-08.json'])
    expect(existsSync(join(qaDir, '2026-06-09.json'))).toBe(true)
  })

  test('prune is a no-op when qa-records directory does not exist', async () => {
    const root = join(tmpdir(), `qa-prune-missing-${Date.now()}`)
    await expect(pruneQaRecords(makeConfig(root), '2026-06-16')).resolves.toEqual([])
  })
})

function makeConfig(root: string): AgentConfig {
  return {
    scanRoot: root,
    reportDir: join(root, 'reports'),
    reportTime: '21:00',
    weeklyReportTime: '09:00',
    timezone: 'Asia/Shanghai',
    llmProvider: 'openai',
    llmBaseUrl: 'https://api.openai.com/v1',
    llmModel: 'gpt-4.1-mini',
    llmTimeoutMs: 90_000,
    aliasesPath: join(root, 'project-aliases.json'),
    authorEmails: [],
    dataDir: join(root, '.data'),
    profileDir: join(root, 'profiles'),
    tagDir: join(root, 'tags'),
    excludedProjects: [],
  }
}
