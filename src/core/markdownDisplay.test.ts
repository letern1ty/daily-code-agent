import { describe, expect, test } from 'vitest'
import { splitMarkdownDate } from './markdownDisplay'

describe('splitMarkdownDate', () => {
  test('separates date heading from markdown content', () => {
    expect(splitMarkdownDate('# 2026-06-04\n\n## bbs-pc-web\n- 调整列表')).toEqual({
      date: '2026-06-04',
      content: '## bbs-pc-web\n- 调整列表',
    })
  })
})
