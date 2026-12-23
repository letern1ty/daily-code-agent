import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AgentConfig } from './config'

export async function writeLaunchdPlist(config: AgentConfig): Promise<string> {
  await mkdir(config.dataDir, { recursive: true })
  const [hour, minute] = config.reportTime.split(':').map(Number)
  const [reviewHour, reviewMinute] = (config.weeklyReviewTime ?? '22:20').split(':').map(Number)
  const plistPath = join(config.dataDir, 'com.local.daily-code-agent.plist')
  const projectRoot = process.cwd()
  // 触发器只负责唤醒；到期、补偿与幂等均由持久回执驱动。
  const runtimePath = `${dirname(process.execPath)}:${process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'}`
  const command = [
    `export PATH=${shellQuote(runtimePath)}`,
    `cd ${shellQuote(projectRoot)} || exit 1`,
    'failed=0',
    'npm run agent -- scheduled || failed=1',
    'if [ "$failed" -ne 0 ]; then osascript -e \'display notification "归档或日报失败，请查看 launchd 日志" with title "daily-code-agent"\' || true; fi',
    'exit "$failed"',
  ].join('; ')
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.local.daily-code-agent</string>
  <key>WorkingDirectory</key>
  <string>${escapeXml(projectRoot)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>${escapeXml(command)}</string>
  </array>
  <!-- 12:30 补偿；${pad2(hour)}:${pad2(minute)} 归档+日报；周日 ${pad2(reviewHour)}:${pad2(reviewMinute)} 知识库复盘 -->
  <key>StartCalendarInterval</key>
  <array>
    <dict>
      <key>Hour</key>
      <integer>12</integer>
      <key>Minute</key>
      <integer>30</integer>
    </dict>
    <dict>
      <key>Hour</key>
      <integer>${reviewHour}</integer>
      <key>Minute</key>
      <integer>${reviewMinute}</integer>
      <key>Weekday</key>
      <integer>0</integer>
    </dict>
    <dict>
      <key>Hour</key>
      <integer>${hour}</integer>
      <key>Minute</key>
      <integer>${minute}</integer>
    </dict>
  </array>
  <!-- 到期任务由 scheduled 按配置时区补偿，并记录独立阶段回执 -->
  <key>StandardOutPath</key>
  <string>${escapeXml(join(config.dataDir, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(config.dataDir, 'launchd.err.log'))}</string>
</dict>
</plist>
`
  await writeFile(plistPath, content, 'utf8')
  return plistPath
}


function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function isWeekend(date: string, timezone: string): boolean {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
  }).format(new Date(`${date}T12:00:00Z`))
  return weekday === 'Sat' || weekday === 'Sun'
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}


/** 按平台给出定时任务安装方式：macOS 用 launchd，Linux 用 cron，Windows 用 schtasks。 */
export function scheduleInstallInstructions(
  plistPath: string,
  options: { projectRoot?: string; reportTime?: string; weeklyReviewTime?: string; platform?: NodeJS.Platform } = {},
): string[] {
  const platform = options.platform ?? process.platform
  if (platform === 'darwin') {
    return [
      `cp "${plistPath}" "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"`,
      'launchctl bootout gui/$(id -u)/com.local.daily-code-agent 2>/dev/null || true',
      'launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.local.daily-code-agent.plist"',
    ]
  }
  const projectRoot = options.projectRoot ?? process.cwd()
  const [hour, minute] = (options.reportTime ?? '22:05').split(':').map(Number)
  const [reviewHour, reviewMinute] = (options.weeklyReviewTime ?? '22:20').split(':').map(Number)
  if (platform === 'win32') {
    const runner = `cd /d "${projectRoot}" && npm run agent -- scheduled`
    return [
      `schtasks /Create /SC DAILY /TN "daily-code-agent-report" /ST ${pad2(hour)}:${pad2(minute)} /TR "cmd /c ${runner}"`,
      `schtasks /Create /SC WEEKLY /D SUN /TN "daily-code-agent-review" /ST ${pad2(reviewHour)}:${pad2(reviewMinute)} /TR "cmd /c ${runner}"`,
    ]
  }
  const line = `cd ${JSON.stringify(projectRoot)} && npm run agent -- scheduled >> .data/scheduled-cron.log 2>&1`
  return [
    'crontab -e  # 添加以下行（scheduled 命令会自行按到期时间补偿）',
    `${minute} ${hour} * * * ${line}`,
    `${reviewMinute} ${reviewHour} * * 0 ${line}`,
  ]
}

function pad2(value: number): string {
  return Number.isFinite(value) ? String(value).padStart(2, '0') : '00'
}
