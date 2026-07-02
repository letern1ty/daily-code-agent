import { describe, expect, test } from 'vitest'
import { describeTokenUsage, estimateTokenUsage, normalizeOpenAITokenUsage } from './tokenUsage'

describe('token usage', () => {
  test('estimates daily report token usage when no model usage is available', () => {
    const usage = estimateTokenUsage(
      {
        items: [
          {
            project: 'odyssey-reborn',
            text: '完成活动中心 AI 项目的接口接入和编辑器侧展示支持',
          },
        ],
      },
      {
        items: [
          {
            requirement: '活动中心 AI 项目接入',
            progress: '完成活动中心 AI 项目的接口接入和编辑器侧展示支持',
          },
        ],
      },
    )

    expect(usage.source).toBe('estimated')
    expect(usage.promptTokens).toBeGreaterThan(0)
    expect(usage.completionTokens).toBeGreaterThan(0)
    expect(usage.totalTokens).toBe(usage.promptTokens + usage.completionTokens)
    expect(describeTokenUsage(usage)).toMatch(/^约 token .+$/)
  })

  test('normalizes OpenAI response usage as actual token usage', () => {
    const usage = normalizeOpenAITokenUsage(
      {
        prompt_tokens: 1000,
        completion_tokens: 200,
        total_tokens: 1200,
      },
      'gpt-4.1-mini',
    )

    expect(usage).toEqual({
      source: 'openai',
      model: 'gpt-4.1-mini',
      promptTokens: 1000,
      completionTokens: 200,
      totalTokens: 1200,
    })
    expect(describeTokenUsage(usage)).toBe('token 1.2k')
  })
})
