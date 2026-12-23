import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { format } from 'date-fns'
import type { AgentConfig } from './config'
import type { ProjectInfo, WorkItem } from './types'

const execFileAsync = promisify(execFile)

export async function collectGitWork(project: ProjectInfo, date: string, config?: AgentConfig): Promise<WorkItem[]> {
  if (project.kind !== 'git') {
    return []
  }

  const [commits, uncommitted] = await Promise.all([
    collectCommits(project, date, config),
    shouldCollectUncommitted(date) ? collectUncommitted(project, date, config) : Promise.resolve([]),
  ])

  return [...commits, ...uncommitted]
}

export function shouldCollectUncommitted(date: string, today = format(new Date(), 'yyyy-MM-dd')): boolean {
  return date === today
}

async function collectCommits(project: ProjectInfo, date: string, config?: AgentConfig): Promise<WorkItem[]> {
  const since = `${date} 00:00:00`
  const until = `${date} 23:59:59`
  const allowedAuthorEmails = await resolveAuthorEmails(project.path, config)
  // --branches 扫全部本地分支：当天在 A 分支提交、晚上生成日报时已切到 B 分支的情况
  // 只走 HEAD 会漏掉整天的提交（作者过滤足以挡住协作分支上他人的提交）
  const { stdout } = await git(project.path, [
    'log',
    '--branches',
    `--since=${since}`,
    `--until=${until}`,
    '--pretty=format:%H%x1f%ae%x1f%s',
    '--no-merges',
  ])

  const commits = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash, authorEmail, message] = line.split('\x1f')
      return { hash, authorEmail: authorEmail?.toLowerCase(), message: message ?? '' }
    })
    .filter((commit) => !allowedAuthorEmails.length || allowedAuthorEmails.includes(commit.authorEmail))

  return Promise.all(
    commits.map(async (commit) => {
      const files = await commitFiles(project.path, commit.hash)
      return {
      project: project.name,
      text: normalizeCommitMessage(commit.message),
      source: 'commit' as const,
      confidence: 'high' as const,
        module: moduleName(files),
        files,
        evidence: [normalizeCommitMessage(commit.message), ...files.slice(0, 8)],
      }
    }),
  )
}

async function commitFiles(projectPath: string, hash: string): Promise<string[]> {
  const { stdout } = await git(projectPath, ['show', '--name-only', '--format=', hash])
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((file) => !isNoiseFile(file))
    .slice(0, 40)
}

async function collectUncommitted(project: ProjectInfo, date: string, config?: AgentConfig): Promise<WorkItem[]> {
  const [unstaged, staged, untracked] = await Promise.all([
    git(project.path, ['diff', '--name-only']),
    git(project.path, ['diff', '--cached', '--name-only']),
    git(project.path, ['ls-files', '--others', '--exclude-standard']),
  ])
  const parseFiles = (stdout: string): string[] => stdout.split('\n').map((line) => line.trim()).filter(Boolean).filter((file) => !isNoiseFile(file))
  const unstagedFiles = parseFiles(unstaged.stdout)
  const stagedFiles = parseFiles(staged.stdout)
  const untrackedFiles = parseFiles(untracked.stdout)
  const allFiles = [...new Set([...unstagedFiles, ...stagedFiles, ...untrackedFiles])]

  if (!allFiles.length) {
    return []
  }

  // 只保留「今天」真正动过的文件：未提交 diff 没有时间信息，可能是几天前留下的，
  // 用文件 mtime 落在当日时区区间来判定是不是当天的工作。
  const timezone = config?.timezone ?? 'Asia/Shanghai'
  const files = await filterFilesModifiedOn(project.path, allFiles, date, timezone)

  if (!files.length) {
    return []
  }

  const unstagedToday = files.filter((file) => unstagedFiles.includes(file))
  const stagedToday = files.filter((file) => stagedFiles.includes(file))
  const untrackedToday = files.filter((file) => untrackedFiles.includes(file))
  const [unstagedDiff, stagedDiff] = await Promise.all([
    unstagedToday.length ? git(project.path, ['diff', '--unified=0', '--', ...unstagedToday]) : Promise.resolve({ stdout: '' }),
    stagedToday.length ? git(project.path, ['diff', '--cached', '--unified=0', '--', ...stagedToday]) : Promise.resolve({ stdout: '' }),
  ])
  const module = moduleName(files, `${unstagedDiff.stdout}\n${stagedDiff.stdout}`)
  const diffSummary = [
    unstagedToday.length ? `未暂存：${summarizeDiffForEvidence(unstagedDiff.stdout)}` : '',
    stagedToday.length ? `已暂存：${summarizeDiffForEvidence(stagedDiff.stdout)}` : '',
    untrackedToday.length ? `新文件 ${untrackedToday.length} 个（仅记录路径，未读取内容）` : '',
  ].filter(Boolean).join(' | ')
  const text = `未提交改动涉及 ${files.length} 个文件（${module}）`
  return [
    {
      project: project.name,
      text,
      source: 'uncommitted_diff',
      confidence: 'medium',
      module,
      files,
      evidence: [diffSummary, ...files.slice(0, 8)].filter(Boolean),
    },
  ]
}

async function filterFilesModifiedOn(
  projectPath: string,
  files: string[],
  date: string,
  timezone: string,
): Promise<string[]> {
  const results = await Promise.all(
    files.map(async (file) => {
      try {
        const { mtime } = await stat(join(projectPath, file))
        return formatDateInTimezone(mtime, timezone) === date ? file : ''
      } catch {
        return ''
      }
    }),
  )
  return results.filter(Boolean)
}

function formatDateInTimezone(at: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at)
  const year = parts.find((part) => part.type === 'year')?.value
  const month = parts.find((part) => part.type === 'month')?.value
  const day = parts.find((part) => part.type === 'day')?.value
  return year && month && day ? `${year}-${month}-${day}` : format(at, 'yyyy-MM-dd')
}

function normalizeCommitMessage(message: string): string {
  return message
    .replace(/^(feat|fix|perf|refactor|chore|style|test|docs)(\([^)]+\))?:\s*/i, '')
    .trim()
}

async function resolveAuthorEmails(projectPath: string, config?: AgentConfig): Promise<string[]> {
  if (config?.authorEmails.length) {
    return config.authorEmails.map((email) => email.toLowerCase())
  }

  const { stdout } = await git(projectPath, ['config', 'user.email'])
  return stdout
    .split('\n')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
}

export function summarizeDiffForEvidence(diff: string): string {
  const lines = diff.split('\n')
  const changes: string[] = []
  let currentFile = ''
  let fileChanges: string[] = []
  const flush = (): void => {
    if (currentFile && fileChanges.length) {
      changes.push(`${currentFile}: ${fileChanges.join('；')}`)
    }
    fileChanges = []
  }
  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      flush()
      currentFile = line.slice(6)
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      const content = line.slice(1).trim()
      if (content && fileChanges.length < 3) {
        fileChanges.push(content)
      }
    }
  }
  flush()
  return changes.slice(0, 8).join(' | ')
}

function moduleName(files: string[], diff = ''): string {
  const text = `${files.join('\n')}\n${diff}`
  if (/activity center|activity-list|ai-code|AI 项目|ai projects/i.test(text)) {
    return '活动中心'
  }
  if (/mastergo|组件匹配|component-match/i.test(text)) {
    return 'MasterGo'
  }
  if (/contentDeclaration|containsAi|AI生成内容|内容声明/i.test(text)) {
    return '内容声明'
  }
  if (/sendPost/i.test(text)) {
    return '发帖'
  }
  const firstParts = files
    .map((file) => {
      const parts = file.split('/')
      return parts[0] === 'src' && parts[1] ? parts[1] : parts[0]
    })
    .filter(Boolean)
    .filter((part) => !part.includes('.'))

  return firstParts[0] ?? '项目'
}

function isNoiseFile(file: string): boolean {
  return /(^|\/)\.DS_Store$/.test(file)
}

async function git(cwd: string, args: string[]): Promise<{ stdout: string }> {
  try {
    // core.quotepath=false：git 默认会把含非 ASCII 字符（如中文文件名）的路径输出成
    // 带双引号的八进制转义（"docs/\346\226\207..."），这样的路径无法直接用于
    // fs.stat、diff 传参和 +++ b/ 头解析，统一关掉让 git 输出原始 UTF-8 路径。
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      maxBuffer: 1024 * 1024 * 8,
    })
    return { stdout }
  } catch {
    return { stdout: '' }
  }
}
