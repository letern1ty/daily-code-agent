import { describe, expect, it } from 'vitest'
import { decodeProgress, encodeProgress, isLessonComplete, learningLessons, learningPhases, mergeProgress, mergeProgressEdits, parseLesson } from './course'

describe('学习课程与进度', () => {
  it('所有课程都具备完整引导，验收项不会在第一行截断', () => {
    expect(learningLessons).toHaveLength(24)
    expect(new Set(learningLessons.map((lesson) => lesson.id)).size).toBe(24)
    for (const phase of learningPhases) expect(learningLessons.filter((lesson) => lesson.phaseId === phase.id)).toHaveLength(4)
    for (const lesson of learningLessons) {
      expect(lesson.checks).toHaveLength(4)
      expect(lesson.goal.length).toBeGreaterThan(10)
      for (const section of ['准备材料', '先理解什么', '动手步骤', '卡住时的三级提示', '常见误区', '提交什么作业', '复盘问题', '阅读入口']) {
        expect(lesson.body).toContain(`## ${section}`)
      }
      expect(lesson.body).not.toContain('## 验收清单')
      expect(lesson.body).not.toContain('## 本课目标')
    }
  })

  it('缺少目标与验收的课程不能静默进入页面', () => {
    expect(() => parseLesson('broken.md', '# 01 测试\n阶段：01 建立基础\n预计投入：1 小时')).toThrow('课程格式不完整')
  })

  it('损坏或未知版本备份不能被当作空进度覆盖', () => {
    expect(() => decodeProgress('{broken')).toThrow()
    expect(() => decodeProgress('{"version":2,"lessons":{}}')).toThrow()
    expect(() => decodeProgress('{"version":1,"lessons":{"01":{"note":12,"checked":[]}}}')).toThrow()
  })

  it('导入只接纳当前验收项，过期验收不维持已完成状态', () => {
    const lesson = learningLessons[0]
    const result = decodeProgress(JSON.stringify({ version: 1, lessons: {
      '01': { note: '学习笔记', checked: [lesson.checks[0], '已经删除的旧验收项'], completedAt: '2026-10-15T03:00:00Z' },
      '99': { note: '不存在的课', checked: [] },
    } }))
    expect(result['01'].checked).toEqual([lesson.checks[0]])
    expect(result['99']).toBeUndefined()
    expect(isLessonComplete(lesson, result['01'])).toBe(false)
    expect(result['01'].completedAt).toBeUndefined()
  })

  it('合并备份保留原有笔记并追加不同内容，可再次导出恢复', () => {
    const lesson = learningLessons[0]
    const current = { '01': { checked: [lesson.checks[0]], note: '原笔记' } }
    const incoming = { '01': { checked: [lesson.checks[1]], note: '另一台电脑的笔记' } }
    const merged = mergeProgress(current, incoming)
    expect(merged['01'].note).toContain('原笔记')
    expect(merged['01'].note).toContain('另一台电脑的笔记')
    expect(merged['01'].checked).toHaveLength(2)
    expect(decodeProgress(encodeProgress(merged))).toEqual(merged)
    expect(current['01'].note).toBe('原笔记')
  })

  it('只有完整验收和明确标记完成同时存在才计入完成课程', () => {
    const lesson = learningLessons[0]
    expect(isLessonComplete(lesson, { note: '', checked: lesson.checks })).toBe(false)
    const completed = { note: '', checked: lesson.checks, completedAt: '2026-10-15T03:00:00Z' }
    expect(isLessonComplete(lesson, decodeProgress(encodeProgress({ '01': completed }))['01'])).toBe(true)
  })

  it('旧页面编辑另一课时不会删除已保存的新笔记', () => {
    const stored = { '01': { checked: [], note: '页面 A 的笔记' } }
    const edited = { '02': { checked: [], note: '页面 B 的笔记' } }
    const result = mergeProgressEdits({}, edited, stored)
    expect(result.progress['01'].note).toBe('页面 A 的笔记')
    expect(result.progress['02'].note).toBe('页面 B 的笔记')
  })

  it('同课笔记冲突保留两份，勾选合并保留新增与主动撤销', () => {
    const [first, second, third] = learningLessons[0].checks
    const base = { '01': { checked: [first, second], note: '旧笔记' } }
    const edited = { '01': { checked: [second], note: '本页新增内容' } }
    const stored = { '01': { checked: [first, second, third], note: '另一页新增内容' } }
    const result = mergeProgressEdits(base, edited, stored)
    expect(result.noteConflict).toBe(true)
    expect(result.progress['01'].note).toContain('本页新增内容')
    expect(result.progress['01'].note).toContain('另一页新增内容')
    expect(result.progress['01'].checked).toEqual([second, third])
  })
})
