import { describe, expect, test } from 'vitest'
import { describeActionResult } from './actionResults'

describe('describeActionResult', () => {
  test('distinguishes a skipped or partially completed report from full success', () => {
    expect(describeActionResult('report', { skipped: { reason: '周末跳过日报生成' } })).toMatchObject({
      title: '日报生成已跳过', detail: '周末跳过日报生成',
    })
    expect(describeActionResult('report', {
      date: '2026-06-14', items: [{}], reportTags: [], degraded: true,
      warnings: ['月度项目统计刷新失败，可稍后重试统计刷新'],
    })).toMatchObject({
      title: '日报部分完成',
      detail: expect.stringContaining('月度项目统计刷新失败'),
    })
  })

  test('describes generated report output', () => {
    expect(
      describeActionResult('report', {
        date: '2026-06-04',
        reportPath: '/tmp/reports/2026-06-04.md',
        items: [{}, {}],
        reportTags: [{}],
        tokenUsage: {
          source: 'estimated',
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
        },
        projectTokenUsage: {
          iceberg: { allTokens: 900, reportedTotalTokens: 700, events: 3, tools: { codex: 900 } },
        },
      }),
    ).toEqual({
      title: '日报已生成',
      detail: '2026-06-04，2 条事项，1 个标签，项目 token：iceberg 900',
      copyText: '/tmp/reports/2026-06-04.md',
      copyLabel: '复制日报路径',
    })
  })

  test('describes current task update output', () => {
    expect(
      describeActionResult('current', {
        date: '2026-06-11',
        items: [{}, {}, {}],
        tokenUsage: {
          source: 'coding_tools',
          date: '2026-06-11',
          timezone: 'Asia/Shanghai',
          generatedAt: '2026-06-11T08:00:00.000Z',
          tools: [],
          inputTokens: 1000,
          cacheReadTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 50,
          reasoningOutputTokens: 10,
          reportedTotalTokens: 1050,
          allTokens: 1050,
        },
        projectTokenUsage: {
          iceberg: { allTokens: 1050, reportedTotalTokens: 1050, events: 1, tools: { codex: 1050 } },
        },
      }),
    ).toMatchObject({
      title: '当前任务已更新',
      detail: '2026-06-11，3 条事项，项目 token：iceberg 1050',
    })
  })

  test('describes coding token update output', () => {
    expect(
      describeActionResult('tokens', {
        date: '2026-06-11',
        tokenUsage: {
          source: 'coding_tools',
          date: '2026-06-11',
          timezone: 'Asia/Shanghai',
          generatedAt: '2026-06-11T08:00:00.000Z',
          tools: [],
          inputTokens: 1000,
          cacheReadTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 50,
          reasoningOutputTokens: 10,
          reportedTotalTokens: 1050,
          allTokens: 1050,
        },
        projectTokenUsage: {
          iceberg: { allTokens: 1050, reportedTotalTokens: 1050, events: 1, tools: { codex: 1050 } },
        },
      }),
    ).toMatchObject({
      title: 'token 已更新',
      detail: '2026-06-11，项目 token：iceberg 1050',
    })
  })

  test('describes schedule output with install command', () => {
    expect(
      describeActionResult('schedule', {
        path: '/tmp/com.local.daily-code-agent.plist',
        installCommands: ['cp "/tmp/com.local.daily-code-agent.plist" "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"'],
      }),
    ).toEqual({
      title: '定时任务已生成',
      detail: '/tmp/com.local.daily-code-agent.plist',
      copyText: 'cp "/tmp/com.local.daily-code-agent.plist" "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"',
      copyLabel: '复制安装命令',
    })
  })
})
