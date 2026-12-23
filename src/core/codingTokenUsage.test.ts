import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'vitest'
import { collectCodingToolTokenUsage } from './codingTokenUsage'

describe('collectCodingToolTokenUsage', () => {
  test('aggregates Codex and Claude Code token usage for one local day', async () => {
    const root = join(tmpdir(), `coding-token-usage-${Date.now()}`)
    const codexDay = join(root, 'codex', 'sessions', '2026', '06', '11')
    const claudeProject = join(root, 'claude', 'projects', 'demo')
    await mkdir(codexDay, { recursive: true })
    await mkdir(claudeProject, { recursive: true })
    await writeFile(
      join(codexDay, 'rollout.jsonl'),
      [
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-06-11T02:00:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 40,
                output_tokens: 10,
                reasoning_output_tokens: 3,
                total_tokens: 110,
              },
              total_token_usage: { total_tokens: 110 },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-06-11T02:00:01.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 },
              total_token_usage: { total_tokens: 110 },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-06-11T17:00:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 999, output_tokens: 1, total_tokens: 1000 },
              total_token_usage: { total_tokens: 1110 },
            },
          },
        }),
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(claudeProject, 'session.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-06-11T08:00:00.000Z',
        message: {
          usage: {
            input_tokens: 7,
            cache_read_input_tokens: 50,
            cache_creation_input_tokens: 20,
            output_tokens: 5,
          },
        },
      }),
      'utf8',
    )

    const usage = await collectCodingToolTokenUsage('2026-06-11', {
      timezone: 'Asia/Shanghai',
      codexRoot: join(root, 'codex'),
      claudeRoot: join(root, 'claude'),
      cursorDbPath: join(root, 'missing.vscdb'),
      opencodeDbPath: join(root, 'missing-opencode.db'),
    })

    expect(usage.source).toBe('coding_tools')
    expect(usage.allTokens).toBe(192)
    expect(usage.reportedTotalTokens).toBe(122)
    expect(usage.tools.map((tool) => ({ tool: tool.tool, events: tool.events, allTokens: tool.allTokens }))).toEqual([
      { tool: 'codex', events: 1, allTokens: 110 },
      { tool: 'claude-code', events: 1, allTokens: 82 },
      { tool: 'cursor', events: 0, allTokens: 0 },
      { tool: 'opencode', events: 0, allTokens: 0 },
    ])
    expect(usage.tools[2].status).toBe('unavailable')
    expect(usage.tools[3].status).toBe('unavailable')
  })
})
