import { describe, expect, it } from 'vitest'
import { commonTags, lookupTag } from './tagLookup'

const tags = ['MCP', 'Skill', 'C#', 'C++', 'H5', 'H5监控', 'Claude Code', '问题排查'].map(value => ({ value, count: 1 }))

describe('知识列表标签输入', () => {
  it('只按前导井号识别标签，保留接口返回的大小写和原始关键词', () => {
    expect(lookupTag('C# 查询', tags)).toBeNull()
    expect(lookupTag(' ＃ｍＣｐ 分工 A+B ', tags)).toMatchObject({ unique: { value: 'MCP' }, keyword: '分工 A+B' })
    expect(lookupTag('#C#', tags)?.unique?.value).toBe('C#')
    expect(lookupTag('#C++', tags)?.unique?.value).toBe('C++')
    expect(lookupTag('#Claude   Code', tags)?.unique?.value).toBe('Claude Code')
  })
  it('只自动提交唯一的完整值，不把子串或歧义标签当成命中', () => {
    expect(lookupTag('#H5', tags)?.unique?.value).toBe('H5')
    expect(lookupTag('#H', tags)?.suggestions).toHaveLength(2)
    expect(lookupTag('#H', tags)?.unique).toBeUndefined()
    expect(lookupTag('#MCP', [...tags, { value: 'mcp', count: 1 }])?.unique).toBeUndefined()
    expect(lookupTag('#不存在', tags)?.suggestions).toEqual([])
    expect(lookupTag('#', tags)?.suggestions).toEqual(tags)
  })
  it('拒绝隐式忽略第二个标签或当成关键词', () => {
    expect(lookupTag('#mcp ＃Skill', tags)).toMatchObject({ multiple: true, suggestions: [], unique: undefined })
  })
  it('匹配最长完整标签，保留剩余关键词的大小写和空格', () => {
    const all = [...tags, { value: 'Claude', count: 2 }]
    expect(lookupTag('#Claude  Code 分工 A  B', all)).toMatchObject({ unique: { value: 'Claude Code' }, keyword: '分工 A  B' })
    expect(lookupTag('#Claude CodeX', all)).toMatchObject({ unique: { value: 'Claude' }, keyword: 'CodeX' })
  })
  it('常用词保留原有统计与顺序，结构词在完整列表仍可查找', () => {
    const all = [{ value: 'todo', count: 91 }, ...tags]
    expect(commonTags(all, 'Skill')).toEqual(tags.filter(tag => tag.value !== 'Skill').slice(0, 6))
    expect(lookupTag('#todo', all)?.unique?.count).toBe(91)
  })
})
