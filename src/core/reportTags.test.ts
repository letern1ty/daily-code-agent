import { describe, expect, test } from 'vitest'
import { inferReportTags } from './reportTags'

describe('inferReportTags', () => {
  test('assigns daily report tags from item text and tag details', () => {
    const tags = inferReportTags(
      [
        {
          project: 'deeptalk',
          text: '优化深聊回帖触发逻辑和引导问题',
          source: 'commit',
          confidence: 'high',
        },
      ],
      [
        {
          id: 'project-investment-ai-deeptalk',
          label: 'AI DeepTalk',
          group: '项目投入',
          detail: '深聊回帖的触发逻辑&引导问题优化',
          column: 22,
        },
      ],
    )

    expect(tags).toEqual([
      {
        id: 'project-investment-ai-deeptalk',
        label: 'AI DeepTalk',
        group: '项目投入',
        reason: '匹配日报内容',
        confidence: 'medium',
      },
    ])
  })

  test('uses narrow product aliases when text does not directly contain tag labels', () => {
    const tags = inferReportTags(
      [
        {
          project: 'hupu-post-detail',
          text: '修正内容标注文案',
          source: 'commit',
          confidence: 'high',
        },
      ],
      [
        {
          id: 'project-investment-bbs',
          label: '社区BBS（社区BBS综合，不包括下面站内投放和版主版务专用的功能）',
          group: '项目投入',
          column: 12,
        },
      ],
    )

    expect(tags[0]?.label).toContain('社区BBS')
  })
})
