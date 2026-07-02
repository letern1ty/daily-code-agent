import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface KbWeeklyAuditDimension {
  name: string
  got: number
  full: number
  note: string
}

export interface KbWeeklyAuditSummary {
  date: string
  healthScore: number | null
  dimensions: KbWeeklyAuditDimension[]
  totalRecords: number | null
  nearDuplicates: number | null
  coverage: { covered: number; classified: number; ratio: number } | null
  reportPath: string
}

const WEEKLY_AUDIT_FILE = /^(\d{4}-\d{2}-\d{2})-weekly-audit\.md$/

function matchNumber(markdown: string, pattern: RegExp): number | null {
  const match = markdown.match(pattern)
  return match ? Number(match[1]) : null
}

export function parseWeeklyAudit(markdown: string, date: string, reportPath: string): KbWeeklyAuditSummary {
  // 报告由本生态的 kb_weekly_audit.py 产出（同源可控），解析仍兼容轻微排版漂移：
  // 全角/半角冒号、可选 emoji、可选粗体、宽松空白
  const healthScore = matchNumber(markdown, /Health Score[：:][^\d*]*\*{0,2}(\d+)\s*\/\s*100/)

  const dimensions: KbWeeklyAuditDimension[] = []
  for (const row of markdown.matchAll(/^\|\s*([^|]+?)\s*\|\s*([\d.]+)\s*\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|$/gm)) {
    if (row[1] === '维度' || row[1].startsWith('-')) {
      continue
    }
    dimensions.push({ name: row[1], got: Number(row[2]), full: Number(row[3]), note: row[4] })
  }

  const coverageMatch = markdown.match(/图谱 4 层覆盖[^：:]*[：:]\s*\*{0,2}(\d+)\/(\d+)\*{0,2}/)
  const coverage = coverageMatch
    ? {
        covered: Number(coverageMatch[1]),
        classified: Number(coverageMatch[2]),
        ratio: Number(coverageMatch[2]) > 0 ? Number(coverageMatch[1]) / Number(coverageMatch[2]) : 0,
      }
    : null

  return {
    date,
    healthScore,
    dimensions,
    totalRecords: matchNumber(markdown, /记录总数[：:]\s*\*{0,2}(\d+)\*{0,2}/),
    nearDuplicates: matchNumber(markdown, /近重复候选[^：:]*[：:]\s*\*{0,2}(\d+)\*{0,2}\s*对/),
    coverage,
    reportPath,
  }
}

const MAX_AUDIT_FILES = 12

export async function readWeeklyAudits(auditsDir: string): Promise<KbWeeklyAuditSummary[]> {
  let files: string[]
  try {
    files = await readdir(auditsDir)
  } catch {
    return []
  }
  // 文件名以日期开头可直接排序；只解析最近 N 份，随周报累积读盘成本保持有界
  const weeklyFiles = files
    .filter((file) => WEEKLY_AUDIT_FILE.test(file))
    .sort()
    .slice(-MAX_AUDIT_FILES)
  const audits: KbWeeklyAuditSummary[] = []
  for (const file of weeklyFiles) {
    const date = file.match(WEEKLY_AUDIT_FILE)![1]
    const reportPath = join(auditsDir, file)
    try {
      audits.push(parseWeeklyAudit(await readFile(reportPath, 'utf-8'), date, reportPath))
    } catch {
      continue
    }
  }
  return audits
}
