import { describe, expect, test } from 'vitest'
import { tagsFromHeaderRows } from './xlsxTags'

describe('tagsFromHeaderRows', () => {
  test('extracts simple category tags from grouped spreadsheet headers', () => {
    const rows = [
      ['姓名', '项目投入', undefined, undefined, '品类支持'],
      [undefined, '导航/信息流', 'AI DeepTalk', '播客', '篮球'],
      [undefined, undefined, '深聊入口优化\n自由对话优化', '播客活动H5', 'NBA活动页'],
    ]

    const tags = tagsFromHeaderRows(rows)

    expect(tags).toEqual([
      {
        id: 'project-investment-navigation-feed',
        label: '导航/信息流',
        group: '项目投入',
        column: 2,
      },
      {
        id: 'project-investment-ai-deeptalk',
        label: 'AI DeepTalk',
        group: '项目投入',
        detail: '深聊入口优化；自由对话优化',
        column: 3,
      },
      {
        id: 'project-investment-podcast',
        label: '播客',
        group: '项目投入',
        detail: '播客活动H5',
        column: 4,
      },
      {
        id: 'category-support-basketball',
        label: '篮球',
        group: '品类支持',
        detail: 'NBA活动页',
        column: 5,
      },
    ])
  })
})
