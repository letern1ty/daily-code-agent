import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { classifyQaUsefulness, getQaRecords, pruneQaRecords, refreshQaRecords } from './qaRecords'
import { collectCodingToolTokenUsage } from './codingTokenUsage'
import { collectCodexQaRecords } from './codexQaParser'
import { resolveQaProject } from './report'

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

  test('累加同一 Codex 任务的增量 token，且不继承前一天已结束任务的用量', async () => {
    const root = join(tmpdir(), `qa-codex-multi-token-${Date.now()}`)
    const codexRoot = join(root, 'codex')
    const codexDay = join(codexRoot, 'sessions', '2026', '10', '18')
    await mkdir(codexDay, { recursive: true })
    const tokenEvent = (timestamp: string, total: number) => JSON.stringify({
      type: 'event_msg', timestamp,
      payload: { type: 'token_count', info: { last_token_usage: {
        input_tokens: total - 1, output_tokens: 1, total_tokens: total,
      } } },
    })
    await writeFile(join(codexDay, 'rollout.jsonl'), [
      tokenEvent('2026-10-18T10:00:00.000Z', 90),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T10:01:00.000Z', payload: { type: 'task_complete' } }),
      tokenEvent('2026-10-18T18:00:00.000Z', 10),
      tokenEvent('2026-10-18T18:01:00.000Z', 20),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T18:02:00.000Z', payload: { type: 'task_complete' } }),
    ].join('\n'), 'utf8')

    const records = await refreshQaRecords(makeConfig(root), '2026-10-19', {
      codexRoot, claudeRoot: join(root, 'missing-claude'), opencodeDbPath: join(root, 'missing-opencode.db'),
    })
    const usage = await collectCodingToolTokenUsage('2026-10-19', {
      codexRoot, claudeRoot: join(root, 'missing-claude'),
      cursorDbPath: join(root, 'missing-cursor.db'), opencodeDbPath: join(root, 'missing-opencode.db'),
    })
    expect(records.records).toHaveLength(1)
    expect(records.records[0].tokenUsage.allTokens).toBe(30)
    expect(records.records[0].tokenUsage.reportedTotalTokens).toBe(30)
    expect(usage.tools[0].allTokens).toBe(30)
  })

  test('重复刷新时用同一来源的新快照替换旧的未完成任务', async () => {
    const root = join(tmpdir(), `qa-codex-refresh-${Date.now()}`)
    const codexRoot = join(root, 'codex')
    const codexDay = join(codexRoot, 'sessions', '2026', '10', '19')
    const sourcePath = join(codexDay, 'rollout.jsonl')
    await mkdir(codexDay, { recursive: true })
    const tokenEvent = (timestamp: string, total: number, cumulativeTotal: number) => JSON.stringify({
      type: 'event_msg', timestamp,
      payload: { type: 'token_count', info: { last_token_usage: {
        input_tokens: total - 1, output_tokens: 1, total_tokens: total,
      }, total_token_usage: { total_tokens: cumulativeTotal } } },
    })
    await writeFile(sourcePath, tokenEvent('2026-10-19T10:00:00.000Z', 100, 100), 'utf8')
    const config = makeConfig(root)
    const options = { codexRoot, claudeRoot: join(root, 'missing-claude'), opencodeDbPath: join(root, 'missing-opencode.db') }
    const first = await refreshQaRecords(config, '2026-10-19', options)
    expect(first.records).toHaveLength(1)
    expect(first.records[0].tokenUsage.allTokens).toBe(100)

    await appendFile(sourcePath, `\n${tokenEvent('2026-10-19T10:01:00.000Z', 10, 110)}\n${tokenEvent('2026-10-19T10:01:01.000Z', 10, 110)}`, 'utf8')
    const second = await refreshQaRecords(config, '2026-10-19', options)
    expect(second.records).toHaveLength(1)
    expect(second.records[0].tokenUsage.allTokens).toBe(110)

    await appendFile(sourcePath, `\n${JSON.stringify({ type: 'event_msg', timestamp: '2026-10-19T10:02:00.000Z', payload: { type: 'task_complete' } })}`, 'utf8')
    const completed = await refreshQaRecords(config, '2026-10-19', options)
    expect(completed.records).toHaveLength(1)
    expect(completed.records[0].tokenUsage.allTokens).toBe(110)
  })

  test('跨午夜任务按 token 事件日期拆分且不重复保留前一天快照', async () => {
    const root = join(tmpdir(), `qa-codex-midnight-${Date.now()}`)
    const codexRoot = join(root, 'codex')
    const codexDay = join(codexRoot, 'sessions', '2026', '10', '18')
    const sourcePath = join(codexDay, 'rollout.jsonl')
    await mkdir(codexDay, { recursive: true })
    const tokenEvent = (timestamp: string, total: number, cumulativeTotal: number) => JSON.stringify({
      type: 'event_msg', timestamp,
      payload: { type: 'token_count', info: { last_token_usage: {
        input_tokens: total - 1, output_tokens: 1, total_tokens: total,
      }, total_token_usage: { total_tokens: cumulativeTotal } } },
    })
    await writeFile(sourcePath, tokenEvent('2026-10-18T15:55:00.000Z', 100, 100), 'utf8')
    const config = makeConfig(root)
    const options = { codexRoot, claudeRoot: join(root, 'missing-claude'), opencodeDbPath: join(root, 'missing-opencode.db') }
    const firstSnapshot = await refreshQaRecords(config, '2026-10-18', options)
    expect(firstSnapshot.records.map((record) => record.tokenUsage.allTokens)).toEqual([100])

    await appendFile(sourcePath, `\n${tokenEvent('2026-10-18T16:01:00.000Z', 100, 100)}\n${tokenEvent('2026-10-18T16:05:00.000Z', 20, 120)}\n${JSON.stringify({
      type: 'event_msg', timestamp: '2026-10-18T16:06:00.000Z', payload: { type: 'task_complete' },
    })}`, 'utf8')
    const previousDay = await refreshQaRecords(config, '2026-10-18', options)
    const completionDay = await refreshQaRecords(config, '2026-10-19', options)
    const previousUsage = await collectCodingToolTokenUsage('2026-10-18', {
      ...options, cursorDbPath: join(root, 'missing-cursor.db'),
    })
    const completionUsage = await collectCodingToolTokenUsage('2026-10-19', {
      ...options, cursorDbPath: join(root, 'missing-cursor.db'),
    })
    expect(previousDay.records.map((record) => record.tokenUsage.allTokens)).toEqual([100])
    expect(completionDay.records.map((record) => record.tokenUsage.allTokens)).toEqual([20])
    expect(previousUsage.tools[0].allTokens).toBe(100)
    expect(completionUsage.tools[0].allTokens).toBe(20)
  })

  test('重新扫描后清除旧版错误落在完成日的跨日缓存', async () => {
    const root = join(tmpdir(), `qa-codex-old-cache-${Date.now()}`)
    const codexRoot = join(root, 'codex')
    const sourcePath = join(codexRoot, 'sessions', '2026', '10', '18', 'rollout.jsonl')
    await mkdir(join(codexRoot, 'sessions', '2026', '10', '18'), { recursive: true })
    await writeFile(sourcePath, [
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T15:55:00.000Z', payload: {
        type: 'token_count', info: { last_token_usage: { input_tokens: 99, output_tokens: 1, total_tokens: 100 } },
      } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T16:05:00.000Z', payload: { type: 'task_complete' } }),
    ].join('\n'), 'utf8')
    const config = makeConfig(root)
    const options = { codexRoot, claudeRoot: join(root, 'missing-claude'), opencodeDbPath: join(root, 'missing-opencode.db') }
    const previousDay = await refreshQaRecords(config, '2026-10-18', options)
    const staleRecord = { ...previousDay.records[0], id: 'legacy-completion-day', date: '2026-10-19', endedAt: '2026-10-18T16:05:00.000Z' }
    const cachePath = join(root, '.data', 'qa-records', '2026-10-19.json')
    await writeFile(cachePath, JSON.stringify({ date: '2026-10-19', records: [staleRecord] }), 'utf8')
    const refreshed = await refreshQaRecords(config, '2026-10-19', options)
    expect(refreshed.records).toEqual([])
  })

  test('同一 Codex 日志次日修改其他项目，不回填到前一日的讨论任务', async () => {
    const root = join(tmpdir(), `qa-codex-project-day-${Date.now()}`)
    const codexRoot = join(root, 'codex')
    const codexDay = join(codexRoot, 'sessions', '2026', '10', '18')
    await mkdir(codexDay, { recursive: true })
    await writeFile(join(codexDay, 'rollout.jsonl'), [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-10-18T15:50:00.000Z', payload: { cwd: '/work/project-a' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T15:55:00.000Z', payload: {
        type: 'token_count', info: { last_token_usage: { input_tokens: 99, output_tokens: 1, total_tokens: 100 } },
      } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T15:56:00.000Z', payload: { type: 'task_complete' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T16:05:00.000Z', payload: {
        type: 'patch_apply_end', success: true, changes: { '/work/project-b/src/index.ts': { type: 'update' } },
      } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T16:06:00.000Z', payload: {
        type: 'token_count', info: { last_token_usage: { input_tokens: 19, output_tokens: 1, total_tokens: 20 } },
      } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-18T16:07:00.000Z', payload: { type: 'task_complete' } }),
    ].join('\n'), 'utf8')
    const config = makeConfig(root)
    const options = { codexRoot, claudeRoot: join(root, 'missing-claude'), opencodeDbPath: join(root, 'missing-opencode.db') }
    const previousDay = await refreshQaRecords(config, '2026-10-18', options)
    const nextDay = await refreshQaRecords(config, '2026-10-19', options)
    const projects = [
      { name: 'project-a', path: '/work/project-a', kind: 'git' as const, category: 'work' as const },
      { name: 'project-b', path: '/work/project-b', kind: 'git' as const, category: 'personal' as const },
    ]
    expect(previousDay.records).toHaveLength(1)
    expect(previousDay.records[0].modifiedPaths).toEqual([])
    expect(resolveQaProject(previousDay.records[0], projects, ['/work'])).toBe('project-a')
    expect(nextDay.records).toHaveLength(1)
    expect(nextDay.records[0].modifiedPaths).toEqual(['/work/project-b/src/index.ts'])
    expect(resolveQaProject(nextDay.records[0], projects, ['/work'])).toBe('project-b')
  })

  test('新 schema 提取真实正文与最终回答，过滤注入、评论及重复事件，零 token 仍记录', async () => {
    const root = join(tmpdir(), `qa-codex-new-${Date.now()}`)
    const source = join(root, 'codex', 'sessions', 'rollout.jsonl')
    await mkdir(join(root, 'codex', 'sessions'), { recursive: true })
    const events = [
      event('session_meta', { id: 'native-session', cwd: '/work/demo' }),
      event('event_msg', { type: 'task_started', turn_id: 'turn-a' }),
      event('response_item', { type: 'message', role: 'user', id: 'u1', content: [
        { type: 'input_text', text: '# AGENTS.md instructions\n必须遵守的注入' },
        { type: 'input_text', text: '<environment_context>环境注入</environment_context>' },
        { type: 'input_text', text: '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>' },
        { type: 'input_text', text: '帮我修复登录接口' },
      ] }),
      event('response_item', { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '正在查看' }] }),
      event('response_item', { type: 'agent_message', author: '/root/reviewer', recipient: '/root', content: [{ type: 'input_text', text: '代理审查正文不应冒充最终答复' }] }),
      event('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '已修复接口并验证' }] }),
      event('event_msg', { type: 'task_complete', turn_id: 'turn-a' }),
      event('event_msg', { type: 'task_complete', turn_id: 'turn-a' }),
      event('event_msg', { type: 'task_started', turn_id: 'turn-b' }),
      event('response_item', { type: 'message', role: 'user', id: 'u2', content: [{ type: 'input_text', text: '继续优化下一轮方案' }] }),
      event('response_item', { type: 'message', role: 'user', id: 'u2', content: [{ type: 'input_text', text: '继续优化下一轮方案' }] }),
      event('response_item', { type: 'agent_message', role: 'assistant', phase: 'final', content: [{ type: 'output_text', text: '已完成第二轮方案' }] }),
      event('event_msg', { type: 'task_complete', turn_id: 'turn-b' }),
    ]
    await writeFile(source, events.join('\n'))
    const options = { codexRoot: join(root, 'codex'), claudeRoot: join(root, 'missing'), opencodeDbPath: join(root, 'missing.db') }
    const result = await refreshQaRecords(makeConfig(root), '2026-10-23', options)
    expect(result.records).toHaveLength(2)
    expect(result.records.find((record) => record.turnId === 'turn-a')).toMatchObject({
      sessionId: 'native-session', nativeSessionId: 'native-session', userSummary: '帮我修复登录接口',
      assistantSummary: '已修复接口并验证', taskState: 'completed', userTextStatus: 'captured',
      sourceKind: 'user', parserVersion: 5, tokenUsage: { allTokens: 0 }, usefulness: 'useful',
    })
    expect(result.records.find((record) => record.turnId === 'turn-b')?.userSummary).toBe('继续优化下一轮方案')
    // 新旧两处短暂共存及移动到归档后，记录身份与数量保持不变。
    const archived = join(root, 'codex', 'archived_sessions')
    await mkdir(archived)
    await writeFile(join(archived, 'rollout.jsonl'), events.join('\n'))
    const copied = await refreshQaRecords(makeConfig(root), '2026-10-23', options)
    expect(copied.records.map((record) => record.id).sort()).toEqual(result.records.map((record) => record.id).sort())
    await rename(source, join(archived, 'moved.jsonl'))
    const moved = await refreshQaRecords(makeConfig(root), '2026-10-23', options)
    expect(moved.records).toHaveLength(2)
    expect(moved.records.map((record) => record.id).sort()).toEqual(result.records.map((record) => record.id).sort())
  })

  test('客户端浏览器环境与附件前导不占用真实用户摘要，附件单独保留来源标记', async () => {
    const root = join(tmpdir(), `qa-codex-ambient-${Date.now()}`)
    const source = join(root, 'codex', 'sessions', 'fixture.jsonl')
    await mkdir(join(root, 'codex', 'sessions'), { recursive: true })
    const ambient = '<in-app-browser-context source="ambient-ui-state">\nThis block contains ambient UI state, not the user request.\nOpen browser tabs:\n- internal document\n</in-app-browser-context>'
    const attachments = '# Files mentioned by the user:\n\n## attachment.png: /private/tmp/attachment.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user\'s request.\n'
    const user = (id: string, texts: string[]) => event('response_item', {
      type: 'message', role: 'user', id, content: texts.map((text) => ({ type: 'input_text', text })),
    })
    await writeFile(source, [
      event('session_meta', { id: 'ambient-session' }),
      event('event_msg', { type: 'task_started', turn_id: 'attached-question' }),
      user('u1', [attachments + '\n' + ambient + '\n\n## My request:\n请修复截图中的接口错误', '<image name=[Image #1] path="/private/tmp/attachment.png">', '[Image #1]']),
      event('event_msg', { type: 'task_complete', turn_id: 'attached-question', last_agent_message: '已修复截图中的接口错误' }),
      event('event_msg', { type: 'task_started', turn_id: 'multiple-blocks' }),
      user('u2', [ambient, attachments, '继续验证恢复方案 </image>']),
      event('event_msg', { type: 'task_complete', turn_id: 'multiple-blocks', last_agent_message: '已验证恢复方案' }),
      event('event_msg', { type: 'task_started', turn_id: 'inline-text' }),
      user('u3', [ambient + '\n## My request:\n检查当前部署状态', attachments + '\n请补充回滚方案']),
      event('event_msg', { type: 'task_complete', turn_id: 'inline-text', last_agent_message: '已检查部署并补充回滚方案' }),
      event('event_msg', { type: 'task_started', turn_id: 'attachment-only' }),
      user('u4', [attachments + '\n' + ambient, '<image name=[Image #1] path="/private/tmp/attachment.png">', '[Image #1]']),
      event('event_msg', { type: 'task_complete', turn_id: 'attachment-only' }),
    ].join('\n'))
    const result = await refreshQaRecords(makeConfig(root), '2026-10-23', {
      codexRoot: join(root, 'codex'), claudeRoot: join(root, 'missing'), opencodeDbPath: join(root, 'missing.db'),
    })
    expect(result.records).toHaveLength(4)
    expect(result.records.find((r) => r.turnId === 'attached-question')?.userSummary).toBe('请修复截图中的接口错误')
    expect(result.records.find((r) => r.turnId === 'multiple-blocks')?.userSummary).toBe('继续验证恢复方案')
    expect(result.records.find((r) => r.turnId === 'inline-text')?.userSummary).toBe('检查当前部署状态 请补充回滚方案')
    expect(result.records.find((r) => r.turnId === 'attachment-only')).toMatchObject({
      userSummary: '', userTextStatus: 'missing', sourcePath: source,
      evidence: ['用户提供附件，未识别到用户正文'], parserVersion: 5,
    })
    expect(result.records.every((r) => !/ambient-ui-state|Files mentioned|Image #|Distinguish instructions/.test(r.userSummary))).toBe(true)
  })

  test('自动 goal 续跑只保留任务引用，不把预算和循环控制转成人类发言', async () => {
    const root = join(tmpdir(), `qa-codex-goal-${Date.now()}`)
    const source = join(root, 'codex', 'sessions', 'goal.jsonl')
    await mkdir(join(root, 'codex', 'sessions'), { recursive: true })
    const goal = '<codex_internal_context source="goal">\nThe active goal continues automatically.\n<objective>修复知识库采集链路并验证</objective>\nBudget: 10000 tokens\nKeep running until the goal completes.\n</codex_internal_context>'
    const user = (content: string[]) => event('response_item', { type: 'message', role: 'user', content: content.map((text) => ({ type: 'input_text', text })) })
    await writeFile(source, [
      event('session_meta', { id: 'goal-session' }),
      event('event_msg', { type: 'task_started', turn_id: 'auto-1' }), user([goal]),
      event('event_msg', { type: 'task_complete', turn_id: 'auto-1', last_agent_message: '继续核验采集链路' }),
      event('event_msg', { type: 'task_started', turn_id: 'auto-2' }), user([goal]),
      event('event_msg', { type: 'task_complete', turn_id: 'auto-2', last_agent_message: '继续排查日志' }),
      event('event_msg', { type: 'task_started', turn_id: 'human-steering' }), user([goal + '\n请优先核对去重结果', '并保留测试回执']),
      event('event_msg', { type: 'task_complete', turn_id: 'human-steering', last_agent_message: '已核对去重结果并保留回执' }),
    ].join('\n'))
    const result = await refreshQaRecords(makeConfig(root), '2026-10-23', {
      codexRoot: join(root, 'codex'), claudeRoot: join(root, 'missing'), opencodeDbPath: join(root, 'missing.db'),
    })
    expect(result.records).toHaveLength(3)
    for (const id of ['auto-1', 'auto-2']) {
      expect(result.records.find((record) => record.turnId === id)).toMatchObject({
        userSummary: '', userTextStatus: 'missing', sourcePath: source, parserVersion: 5,
        evidence: expect.arrayContaining(['自动目标续跑的任务引用（非用户新发言）：修复知识库采集链路并验证']),
      })
    }
    expect(result.records.find((record) => record.turnId === 'human-steering')?.userSummary).toBe('请优先核对去重结果 并保留测试回执')
    expect(result.records.every((record) => !/Budget|tokens|Keep running|active goal/.test(JSON.stringify(record)))).toBe(true)
  })

  test('顶层机器 heartbeat 缺少用户正文，只保留审计；标签外补充与完整净化哈希保持正确', async () => {
    const root = join(tmpdir(), `qa-codex-heartbeat-${Date.now()}`)
    const codexRoot = join(root, 'codex')
    const source = join(codexRoot, 'sessions', 'heartbeat.jsonl')
    await mkdir(join(codexRoot, 'sessions'), { recursive: true })
    const heartbeat = (instructions: string) => `<heartbeat>\n  <automation_id>automation-fixture</automation_id>\n  <current_time_iso>2026-10-23T04:00:00.000Z</current_time_iso>\n  <instructions>\n${instructions}\n  </instructions>\n</heartbeat>`
    const machine = heartbeat('按自动化策略继续修复知识库，不作为新增用户发言。')
    const assistant = '已完成接口修复并保留测试回执'
    const goal = '<codex_internal_context source="goal"><objective>只作机器任务引用</objective></codex_internal_context>'
    const ambient = '<in-app-browser-context source="ambient-ui-state">机器浏览器状态</in-app-browser-context>'
    const attachment = '# Files mentioned by the user:\n\n## fixture.png: /private/tmp/fixture.png\nImage attachment: true\n\n'
    const fixtures = [
      { id: 'machine', texts: [machine], user: '' },
      { id: 'changed-control', texts: [heartbeat('另一份控制说明与不同的内部策略。')], user: '' },
      { id: 'unclosed-outer', texts: [machine.replace('</heartbeat>', '')], user: '' },
      { id: 'unclosed-instructions', texts: [machine.split('</instructions>')[0]], user: '' },
      { id: 'human-around', texts: ['请检查真实来源\n' + machine + '\n请优先保留修订', '并给出完整回执'], user: '请检查真实来源\n\n请优先保留修订\n并给出完整回执' },
      { id: 'compatible', texts: [goal + '\n' + ambient + '\n' + attachment + machine + '\n## My request:\n检查截图中的接口错误'], user: '检查截图中的接口错误' },
      { id: 'control-only', texts: [machine], user: '', noAssistant: true },
    ]
    await writeFile(source, [event('session_meta', { id: 'heartbeat-session' }), ...fixtures.flatMap((fixture, i) => [
      event('event_msg', { type: 'task_started', turn_id: fixture.id }),
      event('response_item', { type: 'message', role: 'user', content: fixture.texts.map((text) => ({ type: 'input_text', text })) }),
      ...(!fixture.noAssistant ? [event('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 }, total_token_usage: { total_tokens: (i + 1) * 25 } } })] : []),
      event('event_msg', { type: 'task_complete', turn_id: fixture.id, ...(!fixture.noAssistant ? { last_agent_message: assistant } : {}) }),
    ])].join('\n'))
    const result = await collectCodexQaRecords(codexRoot, '2026-10-23', {
      start: new Date('2026-10-23T00:00:00Z'), end: new Date('2026-10-24T00:00:00Z'),
    }, classifyQaUsefulness)
    expect(result.records).toHaveLength(fixtures.length)
    for (const fixture of fixtures) {
      const record = result.records.find((item) => item.turnId === fixture.id)!
      expect(record).toMatchObject({ parserVersion: 5, nativeSessionId: 'heartbeat-session', sourceKind: 'user',
        sourcePath: source, taskState: 'completed', userTextStatus: fixture.user ? 'captured' : 'missing',
        userSummary: fixture.user.replace(/\s+/g, ' ').trim(), includedInReport: Boolean(fixture.user),
        tokenUsage: { allTokens: fixture.noAssistant ? 0 : 25 },
        usefulness: fixture.user ? 'useful' : 'not_useful',
      })
      expect(record.sourceContentHash).toBe(createHash('sha256').update(JSON.stringify([fixture.user, fixture.noAssistant ? '' : assistant])).digest('hex'))
      expect(record.userSummary).not.toMatch(/automation|current_time_iso|instructions|控制说明|机器浏览器/)
    }
    expect(result.records.find((item) => item.turnId === 'machine')?.sourceContentHash)
      .toBe(result.records.find((item) => item.turnId === 'changed-control')?.sourceContentHash)
  })

  test('正常提及 heartbeat、引号与代码围栏中的机器形状引用不会被剥除', async () => {
    const root = join(tmpdir(), `qa-codex-heartbeat-quotes-${Date.now()}`)
    const codexRoot = join(root, 'codex')
    const source = join(codexRoot, 'sessions', 'quotes.jsonl')
    await mkdir(join(codexRoot, 'sessions'), { recursive: true })
    const example = '<heartbeat>\n<automation_id>automation-example</automation_id>\n<current_time_iso>2026-10-23T04:00:00Z</current_time_iso>\n<instructions>检查接口</instructions>\n</heartbeat>'
    const fixtures = [
      '请解释 heartbeat 机制，以及 <heartbeat> 标记的作用',
      '<heartbeat>这是我希望讨论的普通心跳消息</heartbeat>',
      '请检查下面的 XML：\n```xml\n' + example + '\n```\n这只是引用',
      '~~~xml\n' + example + '\n~~~',
      '"' + example + '"',
      '“引用示例\n' + example + '\n”',
      example.split('\n').map((line) => '> ' + line).join('\n'),
      example.split('\n').map((line) => '    ' + line).join('\n'),
      '<example>\n' + example + '\n</example>',
    ]
    await writeFile(source, [event('session_meta', { id: 'quoted-heartbeat' }), ...fixtures.flatMap((value, i) => [
      event('event_msg', { type: 'task_started', turn_id: `quote-${i}` }),
      event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: value }] }),
      event('event_msg', { type: 'task_complete', turn_id: `quote-${i}`, last_agent_message: '已解释引用中的接口机制' }),
    ])].join('\n'))
    const result = await collectCodexQaRecords(codexRoot, '2026-10-23', {
      start: new Date('2026-10-23T00:00:00Z'), end: new Date('2026-10-24T00:00:00Z'),
    }, classifyQaUsefulness)
    expect(result.records).toHaveLength(fixtures.length)
    for (let i = 0; i < fixtures.length; i += 1) {
      expect(result.records.find((item) => item.turnId === `quote-${i}`)).toMatchObject({
        userTextStatus: 'captured', userSummary: fixtures[i].replace(/\s+/g, ' ').trim().slice(0, 160),
        sourceKind: 'user', usefulness: 'useful', includedInReport: true,
        sourceContentHash: createHash('sha256').update(JSON.stringify([fixtures[i].trim(), '已解释引用中的接口机制'])).digest('hex'),
      })
    }
  })

  test('子代理排除继承历史且保留自身元信息，中断与缺正文可区分', async () => {
    const root = join(tmpdir(), `qa-codex-subagent-${Date.now()}`)
    const directory = join(root, 'codex', 'sessions')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'child.jsonl'), [
      event('session_meta', { id: 'child', parent_thread_id: 'parent', subagent_history_start_ordinal: 5,
        source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } }, 0),
      event('session_meta', { id: 'parent', cwd: '/work/parent' }, 1),
      event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '父会话用户偏好不应继承' }] }, 2),
      event('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '父会话结论' }] }, 3),
      event('event_msg', { type: 'task_complete', turn_id: 'parent-turn' }, 4),
      event('event_msg', { type: 'task_started', turn_id: 'child-turn' }, 5),
      event('response_item', { type: 'agent_message', author: '/root', content: [{ type: 'input_text', text: '代理任务指令不当真实用户正文' }] }, 6),
      event('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '已完成代理任务测试' }] }, 7),
      event('event_msg', { type: 'turn_aborted', turn_id: 'child-turn' }, 8),
    ].join('\n'))
    const result = await refreshQaRecords(makeConfig(root), '2026-10-23', {
      codexRoot: join(root, 'codex'), claudeRoot: join(root, 'missing'), opencodeDbPath: join(root, 'missing.db'),
    })
    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({ nativeSessionId: 'child', parentSessionId: 'parent',
      sourceKind: 'subagent', userSummary: '', userTextStatus: 'missing', taskState: 'interrupted',
      assistantSummary: '已完成代理任务测试', includedInReport: false })
  })

  test('未完成快照升级完成时ID不变，损坏源不覆盖已有缓存', async () => {
    const root = join(tmpdir(), `qa-codex-state-${Date.now()}`)
    const directory = join(root, 'codex', 'sessions')
    await mkdir(directory, { recursive: true })
    const source = join(directory, 'rollout.jsonl')
    await writeFile(source, [
      event('session_meta', { session_id: 'native' }),
      event('event_msg', { type: 'task_started', turn_id: 'stable-turn' }),
      event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '记录当前优化方案' }] }),
    ].join('\n'))
    const config = makeConfig(root)
    const options = { codexRoot: join(root, 'codex'), claudeRoot: join(root, 'missing'), opencodeDbPath: join(root, 'missing.db') }
    const first = await refreshQaRecords(config, '2026-10-23', options)
    expect(first.records[0].taskState).toBe('in_progress')
    await appendFile(source, '\n' + event('event_msg', { type: 'task_complete', turn_id: 'stable-turn', last_agent_message: '优化方案已完成' }))
    const complete = await refreshQaRecords(config, '2026-10-23', options)
    expect(complete.records[0].id).toBe(first.records[0].id)
    expect(complete.records[0].taskState).toBe('completed')
    await appendFile(source, '\n{bad}\n')
    await expect(refreshQaRecords(config, '2026-10-23', options)).rejects.toThrow('损坏行')
    expect((await getQaRecords(config, '2026-10-23')).records).toEqual(complete.records)
    const cacheFiles = await import('node:fs/promises').then((fs) => fs.readdir(join(root, '.data', 'qa-records')))
    expect(cacheFiles).toEqual(['2026-10-23.json'])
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

function event(type: string, payload: Record<string, unknown>, ordinal?: number): string {
  return JSON.stringify({ type, timestamp: '2026-10-23T04:00:00.000Z', ordinal, payload })
}
