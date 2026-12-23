import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { BookOpen, CheckCircle2, ChevronLeft, ChevronRight, Download, Upload } from 'lucide-react'
import {
  decodeProgress, encodeProgress, isLessonComplete, learningLessons, learningPhases,
  LEARNING_STORAGE_KEY, mergeProgress, mergeProgressEdits, type LearningProgress, type LessonProgress,
} from './course'
import './agent-learning.css'

function loadProgress(): { progress: LearningProgress; warning: string } {
  try {
    const raw = localStorage.getItem(LEARNING_STORAGE_KEY)
    return { progress: raw ? decodeProgress(raw) : {}, warning: '' }
  } catch {
    return { progress: {}, warning: '无法读取已有学习记录，原记录尚未覆盖。请先导出浏览器中的旧记录或检查存储权限。' }
  }
}

function selectedFromHash(): string | undefined {
  const match = window.location.hash.match(/^#agent-learning\/(\d{2})$/)
  return learningLessons.some((lesson) => lesson.id === match?.[1]) ? match?.[1] : undefined
}

export function AgentLearning({ onPromoteOutcome }: { onPromoteOutcome?: (input: { id: string; title: string; note: string }) => void }) {
  const [initial] = useState(loadProgress)
  const [progress, setProgress] = useState(initial.progress)
  const latestProgress = useRef(progress)
  const savedBase = useRef(progress)
  const hasUnsavedProgress = useRef(false)
  const [warning, setWarning] = useState(initial.warning)
  const [notice, setNotice] = useState('')
  const [selectedId, setSelectedId] = useState(() => selectedFromHash() ?? learningLessons.find((lesson) => !isLessonComplete(lesson, initial.progress[lesson.id]))?.id ?? '01')
  const [overview, setOverview] = useState(false)
  const importRef = useRef<HTMLInputElement>(null)
  const lessonHeading = useRef<HTMLHeadingElement>(null)
  const lesson = learningLessons.find((item) => item.id === selectedId) ?? learningLessons[0]
  const current: LessonProgress = progress[lesson.id] ?? { checked: [], note: '' }
  const selectedIndex = learningLessons.indexOf(lesson)
  const completeCount = learningLessons.filter((item) => isLessonComplete(item, progress[item.id])).length
  const nextLesson = learningLessons.find((item) => !isLessonComplete(item, progress[item.id]))
  const allChecked = lesson.checks.every((check) => current.checked.includes(check))
  const completed = isLessonComplete(lesson, current)

  useEffect(() => {
    const onHashChange = () => {
      const id = selectedFromHash()
      if (id) { setSelectedId(id); setOverview(false) }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage || event.key !== LEARNING_STORAGE_KEY) return
      if (hasUnsavedProgress.current || initial.warning) {
        setWarning('其他页面更新了学习记录；本页有尚未保存的修改，请先导出本页备份。')
        return
      }
      try {
        const raw = localStorage.getItem(LEARNING_STORAGE_KEY)
        const next = raw ? decodeProgress(raw) : {}
        latestProgress.current = next
        savedBase.current = next
        setProgress(next)
      } catch {
        setWarning('其他页面的学习记录无法读取，本页记录已保留。请先导出备份。')
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [initial.warning])

  function select(id: string) {
    setSelectedId(id)
    setOverview(false)
    setNotice('')
    window.history.replaceState(null, '', `#agent-learning/${id}`)
    requestAnimationFrame(() => lessonHeading.current?.focus())
  }

  function persist(next: LearningProgress) {
    const base = savedBase.current
    try {
      // 读取失败时不静默覆盖原始数据；当前记录仍可通过导出备份。
      if (initial.warning) {
        latestProgress.current = next
        setProgress(next)
        hasUnsavedProgress.current = true
        setWarning('原有存储无法读取，当前修改仅在本页保留。请导出进度备份后再处理浏览器存储。')
        return
      }
      const raw = localStorage.getItem(LEARNING_STORAGE_KEY)
      const stored = raw ? decodeProgress(raw) : {}
      const merged = mergeProgressEdits(base, next, stored)
      localStorage.setItem(LEARNING_STORAGE_KEY, encodeProgress(merged.progress))
      latestProgress.current = merged.progress
      savedBase.current = merged.progress
      setProgress(merged.progress)
      hasUnsavedProgress.current = false
      if (merged.noteConflict) setNotice('另一页面也编辑了本课笔记，已保留两份内容，请在笔记中整理。')
      setWarning('')
    } catch {
      latestProgress.current = next
      setProgress(next)
      hasUnsavedProgress.current = true
      setWarning('保存失败，当前修改仅在本页保留。离开前请导出进度备份。')
    }
  }

  function updateLesson(change: Partial<LessonProgress>) {
    persist({ ...progress, [lesson.id]: { ...current, ...change } })
  }

  function exportProgress() {
    const url = URL.createObjectURL(new Blob([encodeProgress(progress)], { type: 'application/json' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `agent-learning-${new Date().toLocaleDateString('sv-SE')}.json`
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    setNotice('已导出当前学习记录。备份包含笔记，请妥善保存。')
  }

  async function importProgress(file?: File) {
    if (!file) return
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('备份超过 2 MB，请检查是否选错文件。')
      const incoming = decodeProgress(await file.text())
      persist(mergeProgress(latestProgress.current, incoming))
      setNotice('已合并备份；原有笔记保留，不同笔记追加在后。')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '导入失败，已有记录未改变。')
    }
    if (importRef.current) importRef.current.value = ''
  }

  return (
    <section className="agentLearning" aria-label="Agent 学习">
      <header className="learningHero panel">
        <div className="learningHeroIntro">
          <span className="learningKicker"><BookOpen size={15} /> 亲手实现 · 逐课练习</span>
          <h2>前端故障查询 Agent</h2>
          <p>从一条能解释的错误开始，学会查询运行证据、探索代码、验证根因。你来实现，助手负责引导与评审。</p>
          <div className="learningSignals" aria-label="四类业务信号">
            {['FCP', 'JS 错误', '资源加载', '接口'].map((signal) => <span key={signal}>{signal}</span>)}
          </div>
        </div>
        <div className="learningSummary">
          <strong>{completeCount}<small> / {learningLessons.length} 课</small></strong>
          <progress value={completeCount} max={learningLessons.length} aria-label="已完成课程" />
          <p>按实际作业自检完成，以掌握为准。</p>
          <button className="learningPrimary" type="button" onClick={() => select(nextLesson?.id ?? '01')}>
            {nextLesson ? `继续第 ${nextLesson.id} 课` : '回顾第 01 课'} <ChevronRight size={15} />
          </button>
        </div>
      </header>

      <div className="learningToolbar">
        <div role="group" aria-label="学习视图">
          <button type="button" aria-pressed={!overview} onClick={() => setOverview(false)}>逐课引导</button>
          <button type="button" aria-pressed={overview} onClick={() => setOverview(true)}>路线总览</button>
        </div>
        <div>
          <button type="button" onClick={exportProgress}><Download size={14} /> 导出进度</button>
          <button type="button" onClick={() => importRef.current?.click()}><Upload size={14} /> 合并备份</button>
          <input ref={importRef} type="file" accept=".json,application/json" aria-label="导入学习进度备份" hidden onChange={(event) => void importProgress(event.target.files?.[0])} />
        </div>
      </div>
      <p className="learningStorageHint">进度与笔记保存在当前浏览器和站点；换浏览器或清理数据前，请导出备份。不要在笔记中填写密钥。</p>
      {warning ? <p className="learningWarning" role="alert">{warning}</p> : null}
      {notice ? <p className="learningNotice" role="status">{notice}</p> : null}

      {overview ? (
        <div className="learningOverview">
          <section className="panel learningOverviewIntro">
            <h3>一条完整路线，先把最小调查做对</h3>
            <p>一个 Agent 加受控工具，先用本地样本，再接真实监控。每课都有目标、操作步骤、三级提示、验收与复盘；可预览后续课程，完成状态以实际练习为准。</p>
            <p>第一版先做只读查询。自动改代码、多 Agent、向量记忆和通用画布留到有明确需求之后。</p>
          </section>
          {learningPhases.map((phase) => {
            const lessons = learningLessons.filter((item) => item.phaseId === phase.id)
            return <section className="panel learningPhaseCard" key={phase.id}>
              <span className="learningKicker">阶段 {phase.id}</span><h3>{phase.title}</h3><p>{phase.outcome}</p>
              <ul>{lessons.map((item) => <li key={item.id}><button type="button" onClick={() => select(item.id)}><span>{item.id} · {item.title}</span>{isLessonComplete(item, progress[item.id]) ? <CheckCircle2 size={16} aria-label="已完成" /> : <ChevronRight size={15} />}</button></li>)}</ul>
            </section>
          })}
        </div>
      ) : (
        <div className="learningWorkspace">
          <aside className="panel learningSyllabus" aria-label="课程目录">
            <div className="learningSyllabusTitle"><h3>学习路线</h3><span>6 阶段 · 24 课</span></div>
            {learningPhases.map((phase) => <section key={phase.id}>
              <h4>{phase.id} {phase.title}</h4>
              <ol>{learningLessons.filter((item) => item.phaseId === phase.id).map((item) => <li key={item.id}>
                <button type="button" aria-current={item.id === lesson.id ? 'step' : undefined} onClick={() => select(item.id)}>
                  <span className="learningLessonNumber">{isLessonComplete(item, progress[item.id]) ? <CheckCircle2 size={15} aria-label="已完成" /> : item.id}</span>
                  <span>{item.title}</span>
                </button>
              </li>)}</ol>
            </section>)}
          </aside>

          <article className="panel learningLesson">
            <header className="learningLessonHeader">
              <span className="learningKicker">第 {lesson.id} 课 · {learningPhases.find((phase) => phase.id === lesson.phaseId)?.title}</span>
              <h2 ref={lessonHeading} tabIndex={-1}>{lesson.title}</h2>
              <p className="learningDuration">预计投入：{lesson.duration}</p>
              <div className="learningGoal"><strong>这一课做到什么</strong><p>{lesson.goal}</p></div>
            </header>
            <div className="learningMarkdown"><ReactMarkdown components={{
              a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
            }}>{lesson.body}</ReactMarkdown></div>

            <section className="learningAcceptance" aria-label="本课验收清单">
              <h3>做完再检查</h3>
              <p>按实际产物勾选；这份自检不代替代码评审。</p>
              {lesson.checks.map((check) => <label key={check}>
                <input type="checkbox" checked={current.checked.includes(check)} onChange={(event) => updateLesson({
                  checked: event.target.checked ? [...current.checked, check] : current.checked.filter((item) => item !== check),
                  completedAt: undefined,
                })} />
                <span>{check}</span>
              </label>)}
            </section>

            <section className="learningNotes">
              <label htmlFor="learning-note">我的练习与复盘</label>
              <p>记录作业位置、实际结果、卡住的问题和下一次要做的事。笔记自动保存到当前浏览器。</p>
              <textarea id="learning-note" value={current.note} placeholder="今天完成了什么？证据或作业放在哪里？哪个问题需要助手解释？" rows={6} onChange={(event) => updateLesson({ note: event.target.value })} />
            </section>
            <footer className="learningLessonFooter">
              <button type="button" disabled={selectedIndex === 0} onClick={() => select(learningLessons[selectedIndex - 1].id)}><ChevronLeft size={15} /> 上一课</button>
              <button className="learningPrimary" type="button" disabled={!allChecked || completed} onClick={() => {
                updateLesson({ completedAt: new Date().toISOString() })
                setNotice(`第 ${lesson.id} 课已按你的自检标记完成。`)
              }}>{completed ? '本课已完成' : '标记本课完成'}</button>
              <button type="button" disabled={selectedIndex === learningLessons.length - 1} onClick={() => select(learningLessons[selectedIndex + 1].id)}>下一课 <ChevronRight size={15} /></button>
              {completed && current.note.trim() && onPromoteOutcome ? <button type="button" onClick={() => onPromoteOutcome({ id: lesson.id, title: lesson.title, note: current.note.trim() })}>整理到日报</button> : null}
            </footer>
            {!allChecked ? <p className="learningCompletionHint">完成全部验收项后，可以标记本课完成。</p> : null}
            <p className="learningSource">课程文档：{lesson.sourcePath}</p>
          </article>
        </div>
      )}
    </section>
  )
}
