export interface LearningPhase {
  id: string
  title: string
  outcome: string
}

export interface LearningLesson {
  id: string
  title: string
  phaseId: string
  duration: string
  goal: string
  body: string
  checks: string[]
  sourcePath: string
}

export const learningPhases: LearningPhase[] = [
  { id: '01', title: '建立基础', outcome: '定义问题，跑通模型调用，理解消息与结构化输出。' },
  { id: '02', title: '实现工具循环', outcome: '查询样本与仓库，亲手实现有停止条件的 Agent。' },
  { id: '03', title: '连接四类故障证据', outcome: '建立证据格式，完成 JS、源码映射与资源调查。' },
  { id: '04', title: '形成可验证诊断', outcome: '调查接口与 FCP，关联变更，生成有依据的报告。' },
  { id: '05', title: '评测与过程追踪', outcome: '控制上下文与失败，建立评测，研究同类项目。' },
  { id: '06', title: '接入页面并完成交付', outcome: '接通服务、页面和真实数据，独立演示与复盘。' },
]

export function parseLesson(sourcePath: string, markdown: string): LearningLesson {
  const heading = markdown.match(/^# (\d{2}) (.+)$/m)
  const phase = markdown.match(/^阶段：(\d{2}) /m)
  const duration = markdown.match(/^预计投入：(.+)$/m)
  const goal = markdown.match(/\n## 本课目标[ \t]*\n([\s\S]*?)(?=\n## |$)/)?.[1].trim()
  const checkSection = markdown.match(/\n## 验收清单[ \t]*\n([\s\S]*?)(?=\n## |$)/)
  const checks = (checkSection?.[1] ?? '').split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2).trim())
  if (!heading || !phase || !duration || !goal || checks.length === 0 || !learningPhases.some((item) => item.id === phase[1])) {
    throw new Error(`课程格式不完整：${sourcePath}`)
  }
  // 页面单独呈现目标与验收操作，其余内容直接使用课程文档。
  const body = markdown
    .replace(/^# .+\n/, '')
    .replace(/^阶段：.+\n/m, '')
    .replace(/^预计投入：.+\n/m, '')
    .replace(/\n## 本课目标[ \t]*\n[\s\S]*?(?=\n## |$)/, '')
    .replace(/\n## 验收清单[ \t]*\n[\s\S]*?(?=\n## |$)/, '')
    .trim()
  return { id: heading[1], title: heading[2], phaseId: phase[1], duration: duration[1], goal, body, checks, sourcePath }
}

const lessonFiles = import.meta.glob<string>('../../../docs/agent-learning/lessons/*.md', {
  query: '?raw', import: 'default', eager: true,
})

export const learningLessons = Object.entries(lessonFiles)
  .map(([path, markdown]) => parseLesson(path.replace('../../../', ''), markdown))
  .sort((left, right) => left.id.localeCompare(right.id))

export interface LessonProgress {
  checked: string[]
  note: string
  completedAt?: string
}

export type LearningProgress = Record<string, LessonProgress>

export const LEARNING_STORAGE_KEY = 'daily-code-agent.agent-learning.v1'

export function isLessonComplete(lesson: LearningLesson, progress?: LessonProgress): boolean {
  return Boolean(progress?.completedAt && lesson.checks.every((check) => progress.checked.includes(check)))
}

export function decodeProgress(raw: string, lessons: LearningLesson[] = learningLessons): LearningProgress {
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || !('version' in parsed) || parsed.version !== 1 || !('lessons' in parsed)) {
    throw new Error('备份格式不支持，请选择从学习页面导出的进度文件。')
  }
  const records = parsed.lessons
  if (!records || typeof records !== 'object' || Array.isArray(records)) {
    throw new Error('学习记录格式不正确。')
  }
  const result: LearningProgress = {}
  for (const lesson of lessons) {
    const value: unknown = Object.hasOwn(records, lesson.id) ? (records as Record<string, unknown>)[lesson.id] : undefined
    if (value === undefined) continue
    if (!value || typeof value !== 'object' || !('checked' in value) || !Array.isArray(value.checked) ||
        !value.checked.every((item) => typeof item === 'string') || !('note' in value) || typeof value.note !== 'string') {
      throw new Error(`第 ${lesson.id} 课记录不完整，未导入任何内容。`)
    }
    const completedAt = 'completedAt' in value && typeof value.completedAt === 'string' && Number.isFinite(Date.parse(value.completedAt))
      ? value.completedAt : undefined
    const checked = [...new Set(value.checked.filter((check) => lesson.checks.includes(check)))]
    result[lesson.id] = {
      checked, note: value.note,
      ...(completedAt && lesson.checks.every((check) => checked.includes(check)) ? { completedAt } : {}),
    }
  }
  return result
}

export function encodeProgress(progress: LearningProgress): string {
  return JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), lessons: progress }, null, 2)
}

export function mergeProgress(current: LearningProgress, imported: LearningProgress): LearningProgress {
  const merged = { ...current }
  for (const lesson of learningLessons) {
    const incoming = imported[lesson.id]
    if (!incoming) continue
    const existing = current[lesson.id]
    if (!existing) { merged[lesson.id] = incoming; continue }
    const checked = [...new Set([...existing.checked, ...incoming.checked])]
    const note = !incoming.note || incoming.note === existing.note ? existing.note
      : !existing.note ? incoming.note : `${existing.note}\n\n—— 导入笔记 ——\n${incoming.note}`
    merged[lesson.id] = { checked, note, completedAt: existing.completedAt ?? incoming.completedAt }
  }
  return merged
}

/** 只应用本页面相对上次所见状态的编辑，保留其他页面的新记录和撤销操作。 */
export function mergeProgressEdits(base: LearningProgress, edited: LearningProgress, stored: LearningProgress): { progress: LearningProgress; noteConflict: boolean } {
  const progress = { ...stored }
  let noteConflict = false
  for (const lesson of learningLessons) {
    const next = edited[lesson.id]
    const previous = base[lesson.id] ?? { checked: [], note: '' }
    if (!next || JSON.stringify(next) === JSON.stringify(previous)) continue
    const remote = stored[lesson.id] ?? { checked: [], note: '' }
    const removed = previous.checked.filter((check) => !next.checked.includes(check))
    const added = next.checked.filter((check) => !previous.checked.includes(check))
    const checked = [...new Set([...remote.checked.filter((check) => !removed.includes(check)), ...added])]
    let note = remote.note
    if (next.note !== previous.note) {
      if (remote.note === previous.note || remote.note === next.note) note = next.note
      else {
        noteConflict = true
        note = `${remote.note}\n\n—— 另一页面的编辑 ——\n${next.note}`
      }
    }
    const completedAt = next.completedAt !== previous.completedAt ? next.completedAt : remote.completedAt
    progress[lesson.id] = {
      checked, note,
      ...(completedAt && lesson.checks.every((check) => checked.includes(check)) ? { completedAt } : {}),
    }
  }
  return { progress, noteConflict }
}
