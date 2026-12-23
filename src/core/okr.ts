import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { format } from 'date-fns'
import type { AgentConfig } from './config'
import type { KrProgressNote, OkrBoard, OkrData, OkrKrView } from './types'

const OKR_FILE = 'okr.json'
const WEEKLY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.md$/
const MAX_NOTES_PER_KR = 6

/**
 * 读取季度 OKR（.data/okr.json）；未配置时返回 null，周报的 OKR 对齐与前端面板自动隐藏。
 * OKR 属个人工作数据，跟随 .data 目录不入库。
 */
export async function loadOkr(config: AgentConfig): Promise<OkrData | null> {
  try {
    const parsed = JSON.parse(await readFile(okrPath(config), 'utf8')) as OkrData
    return parsed.objectives?.length ? parsed : null
  } catch {
    return null
  }
}

/** OKR 看板：叠加里程碑进度 + 各周周报对齐到每个 KR 的进展摘要。 */
export async function buildOkrBoard(config: AgentConfig): Promise<OkrBoard | null> {
  const okr = await loadOkr(config)
  if (!okr) {
    return null
  }
  const notesByKr = await collectKrProgressNotes(config, okr.quarter)
  const allMilestones = okr.objectives.flatMap((objective) =>
    objective.keyResults.flatMap((kr) => kr.milestones ?? []),
  )
  const doneMilestones = allMilestones.filter((milestone) => milestone.done).length
  return {
    quarter: okr.quarter,
    generatedAt: format(new Date(), 'yyyy-MM-dd'),
    overallProgress: allMilestones.length ? Math.round((doneMilestones / allMilestones.length) * 100) : 0,
    doneMilestones,
    totalMilestones: allMilestones.length,
    objectives: okr.objectives.map((objective) => ({
      id: objective.id,
      title: objective.title,
      type: objective.type,
      keyResults: objective.keyResults.map((kr): OkrKrView => {
        const milestones = kr.milestones ?? []
        const doneCount = milestones.filter((milestone) => milestone.done).length
        return {
          ...kr,
          milestones,
          progress: milestones.length ? Math.round((doneCount / milestones.length) * 100) : null,
          notes: notesByKr.get(kr.id) ?? [],
        }
      }),
    })),
  }
}

/** 勾选/取消一个里程碑，写回 okr.json。 */
export async function setMilestoneDone(
  config: AgentConfig,
  krId: string,
  milestoneId: string,
  done: boolean,
): Promise<void> {
  const okr = JSON.parse(await readFile(okrPath(config), 'utf8')) as OkrData
  for (const objective of okr.objectives) {
    for (const kr of objective.keyResults) {
      if (kr.id !== krId) {
        continue
      }
      const milestone = kr.milestones?.find((entry) => entry.id === milestoneId)
      if (milestone) {
        milestone.done = done
      }
    }
  }
  await mkdir(config.dataDir, { recursive: true })
  await writeFile(okrPath(config), JSON.stringify(okr, null, 2), 'utf8')
}

/** 从 reports/weekly 各周周报的「## OKR 进展」小节，按 KR 编号抽取每周该 KR 的进展摘要。 */
async function collectKrProgressNotes(config: AgentConfig, quarter: string): Promise<Map<string, KrProgressNote[]>> {
  const weeklyDir = join(config.reportDir, 'weekly')
  const result = new Map<string, KrProgressNote[]>()
  let files: string[]
  try {
    files = await readdir(weeklyDir)
  } catch {
    return result
  }
  const weeks = files
    .map((file) => WEEKLY_FILE_PATTERN.exec(file))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .filter((match) => isWeekWithinQuarter(match[1], match[2], quarter))
    .sort((a, b) => b[1].localeCompare(a[1])) // 按周起始日倒序
  for (const match of weeks) {
    let markdown: string
    try {
      markdown = await readFile(join(weeklyDir, match[0]), 'utf8')
    } catch {
      continue
    }
    for (const [krId, note] of parseOkrSection(markdown)) {
      const list = result.get(krId) ?? []
      if (list.length < MAX_NOTES_PER_KR) {
        list.push({ week: `${match[1].slice(5)}~${match[2].slice(5)}`, note })
      }
      result.set(krId, list)
    }
  }
  return result
}

/** 周报没有逐日 KR 归属；只纳入完整落在该季度内的周，避免跨季度周混入其他季度进展。 */
export function isWeekWithinQuarter(from: string, to: string, quarter: string): boolean {
  const match = /^(\d{4})\s*Q([1-4])$/i.exec(quarter.trim())
  if (!match) return false
  const year = Number(match[1])
  const month = (Number(match[2]) - 1) * 3 + 1
  const start = `${year}-${String(month).padStart(2, '0')}-01`
  const end = format(new Date(year, month + 2, 0), 'yyyy-MM-dd')
  return from >= start && to <= end
}

/** 解析一份周报的「## OKR 进展」小节，返回 [KR编号, 进展文本] 列表。 */
export function parseOkrSection(markdown: string): Array<[string, string]> {
  const section = /^##\s*OKR\s*进展\s*$([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(markdown)
  if (!section) {
    return []
  }
  const result: Array<[string, string]> = []
  for (const line of section[1].split('\n')) {
    // 形如 `- **KR1.1**：完成 …`
    const item = /^-\s*\*\*(KR[\d.]+)\*\*\s*[:：]\s*(.+)$/.exec(line.trim())
    if (item) {
      result.push([item[1], item[2].trim()])
    }
  }
  return result
}

function okrPath(config: AgentConfig): string {
  return join(config.dataDir, OKR_FILE)
}
