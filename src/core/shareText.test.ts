import { describe, expect, it } from 'vitest'
import { buildVerifiedShareDraft, buildVerifiedShareText } from './shareText'
import type { ReportRunMetadata } from './types'

const categories = new Map([['company', 'work'], ['personal', 'personal']] as const)

describe('buildVerifiedShareText', () => {
  it('uses the effective body, keeps full progress, and excludes personal content', () => {
    const run: ReportRunMetadata = {
      projectCategories: { company: 'work', personal: 'personal' },
      items: [
        { project: 'company', requirement: '同名需求', text: '原始未审细节', source: 'commit', confidence: 'high' },
        { project: 'personal', requirement: '同名需求', text: '个人私有进度', source: 'commit', confidence: 'high' },
      ],
      rawItems: [{ project: 'company', text: '原始未审细节', source: 'commit', confidence: 'high' }],
    }
    const markdown = '# 2026-10-19\n\n## company\n\n### 同名需求\n- 进度：已审后的公司进度；联调上线\n\n## personal（个人）\n\n### 同名需求\n- 进度：个人私有进度\n'
    const work = buildVerifiedShareText('2026-10-19', markdown, run, new Map(categories), 'work')
    expect(work).toContain('已审后的公司进度；联调上线')
    expect(work).not.toContain('原始未审细节')
    expect(work).not.toContain('个人私有进度')
    const personal = buildVerifiedShareText('2026-10-19', markdown, run, new Map(categories), 'personal')
    expect(personal).toContain('个人私有进度')
  })

  it('does not resurrect an item deleted from the body or share a mixed-category summary', () => {
    const run: ReportRunMetadata = {
      projectCategories: { company: 'work', personal: 'personal' },
      items: [
        { project: 'company', requirement: '已删除事项', text: '原始敏感进度', source: 'commit', confidence: 'high' },
        { project: 'company、personal', requirement: '混合事项', text: '混合敏感进度', source: 'commit', confidence: 'high' },
      ],
    }
    const markdown = '# 2026-10-19\n\n## company\n\n### 混合事项\n- 进度：混合敏感进度\n'
    const result = buildVerifiedShareText('2026-10-19', markdown, run, new Map(categories), 'work')
    expect(result).not.toContain('原始敏感进度')
    expect(result).not.toContain('混合敏感进度')
    expect(result).toContain('暂无可从当前正文与来源同时核验')
  })

  it('recovers the project from old-format source lines and redacts local paths', () => {
    const run: ReportRunMetadata = {
      items: [{ project: 'company', requirement: '旧版事项', text: '原文', source: 'commit', confidence: 'high' }],
    }
    const markdown = '# 2026-10-19\n\n## 旧版事项\n- 进度：调整 /Users/test/private/file.ts 并完成\n- 来源：company / 页面（代码改动）\n'
    const result = buildVerifiedShareText('2026-10-19', markdown, run, new Map(categories), 'work')
    expect(result).toContain('旧版事项')
    expect(result).toContain('[本地路径]')
    expect(result).not.toContain('/Users/test')
  })

  it('reports a renamed title as omitted instead of silently dropping it', () => {
    const run: ReportRunMetadata = {
      items: [{ project: 'company', requirement: '旧标题', text: '已完成', source: 'commit', confidence: 'high' }],
    }
    const markdown = '# 2026-10-19\n\n## company\n\n### 新标题\n- 进度：已完成并验证\n'
    const draft = buildVerifiedShareDraft('2026-10-19', markdown, run, new Map(categories), 'work')
    expect(draft.text).not.toContain('已完成并验证')
    expect(draft.omitted).toEqual(['2026-10-19 · company · 新标题'])
  })

  it('refuses a heading marked personal when the run classifies its project as company', () => {
    const run: ReportRunMetadata = {
      projectCategories: { company: 'work' },
      items: [{ project: 'company', requirement: '敏感事项', text: '进度', source: 'commit', confidence: 'high' }],
    }
    const markdown = '# 2026-10-19\n\n## company（个人）\n\n### 敏感事项\n- 进度：不应复制到公司稿\n'
    const work = buildVerifiedShareDraft('2026-10-19', markdown, run, new Map(categories), 'work')
    expect(work.text).not.toContain('不应复制到公司稿')
    expect(work.omitted).toEqual(['2026-10-19 · company · 敏感事项（分类冲突）'])
  })

  it('reports a section rewritten without a progress line as omitted', () => {
    const run: ReportRunMetadata = {
      items: [{ project: 'company', requirement: '自由改写事项', text: '进度', source: 'commit', confidence: 'high' }],
    }
    const markdown = '# 2026-10-19\n\n## company\n\n### 自由改写事项\n- 已完成本地核对\n'
    const draft = buildVerifiedShareDraft('2026-10-19', markdown, run, new Map(categories), 'work')
    expect(draft.omitted).toEqual(['2026-10-19 · company · 自由改写事项（未识别进度）'])
  })
})
