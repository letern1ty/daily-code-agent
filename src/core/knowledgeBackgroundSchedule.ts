import { execFile } from 'node:child_process'
import { mkdir, open, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentConfig } from './config'
import { withProcessFileLock } from './processFileLock'
import { writeAtomicText } from './archiveStorage'

const execFileAsync = promisify(execFile)
export const KNOWLEDGE_BACKGROUND_LABEL = 'com.local.knowledge-background-pilot'
export interface BackgroundScheduleInput {
  projectRoot: string
  nodePath: string
  promptPath: string
  promptSha256: string
  intervalSeconds?: number
}
/** 只生成两域试点独立唤醒配置；加载由通过验收的安装步骤负责。 */
export async function writeKnowledgeBackgroundSchedule(config: AgentConfig, input: BackgroundScheduleInput) {
  for (const path of [config.dataDir, input.projectRoot, input.nodePath, input.promptPath]) {
    if (!isAbsolute(path) || path === '/' || /[\0\r\n]/.test(path)) throw new Error('后台任务必须使用具体绝对路径。')
  }
  if (!/^[a-f0-9]{64}$/.test(input.promptSha256)) throw new Error('后台分类提示词哈希无效。')
  const interval = input.intervalSeconds ?? 900
  if (!Number.isInteger(interval) || interval < 900 || interval > 86400) throw new Error('后台间隔须为900至86400秒。')
  const directory = join(config.dataDir, 'knowledge-runtime')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  for (const name of ['background.out.log', 'background.err.log']) {
    const handle = await open(join(directory, name), 'a', 0o600)
    await handle.close()
  }
  const args = [input.nodePath, '--import', join(input.projectRoot, 'node_modules/tsx/dist/loader.mjs'),
    join(input.projectRoot, 'src/cli.ts'), 'knowledge:background', '--prompt-path', input.promptPath,
    '--prompt-sha256', input.promptSha256, '--limit', '5', '--apply']
  const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;')
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${KNOWLEDGE_BACKGROUND_LABEL}</string>
<key>WorkingDirectory</key><string>${xml(input.projectRoot)}</string>
<key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(`${dirname(input.nodePath)}:${process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'}`)}</string></dict>
<key>StartInterval</key><integer>${interval}</integer>
<key>RunAtLoad</key><false/>
<key>StandardOutPath</key><string>${xml(join(directory, 'background.out.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(directory, 'background.err.log'))}</string>
</dict></plist>
`
  const path = join(directory, `${KNOWLEDGE_BACKGROUND_LABEL}.plist`)
  await writeAtomicText(path, content)
  return { path, label: KNOWLEDGE_BACKGROUND_LABEL, intervalSeconds: interval, loaded: false }
}

interface LauncherHealth { version: 1; consecutiveFailures: number; notified: boolean; lastOutcomeAt: string; notificationFailed?: boolean }
/** 连续失败达到三次才提醒，同一故障期只提醒一次；恢复后重置。 */
export async function recordKnowledgeBackgroundOutcome(config: AgentConfig, succeeded: boolean,
  notify: () => Promise<unknown> = () => execFileAsync('/usr/bin/osascript', ['-e',
    'display notification "后台知识分类连续失败，已保留待处理记录并将自动重试。" with title "知识体系"'], { timeout: 5000 }),
) {
  const root = join(config.dataDir, 'knowledge-runtime')
  return withProcessFileLock(join(root, 'launcher.flock'), async () => {
    const path = join(root, 'launcher-health.json')
    let previous: LauncherHealth | undefined
    try { previous = JSON.parse(await readFile(path, 'utf8')) as LauncherHealth } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (previous && (previous.version !== 1 || !Number.isInteger(previous.consecutiveFailures) || previous.consecutiveFailures < 0 ||
      typeof previous.notified !== 'boolean')) throw new Error('后台健康回执损坏，拒绝覆盖。')
    const state: LauncherHealth = { version: 1, consecutiveFailures: succeeded ? 0 : (previous?.consecutiveFailures ?? 0) + 1,
      notified: succeeded ? false : previous?.notified ?? false, lastOutcomeAt: new Date().toISOString() }
    if (state.consecutiveFailures >= 3 && !state.notified) {
      try { await notify(); state.notified = true } catch { state.notificationFailed = true }
    }
    await writeAtomicText(path, JSON.stringify(state, null, 2) + '\n')
    return state
  })
}
