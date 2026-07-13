import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'

export async function writeLaunchdPlist(config: AgentConfig): Promise<string> {
  await mkdir(config.dataDir, { recursive: true })
  const [hour, minute] = config.reportTime.split(':').map(Number)
  const plistPath = join(config.dataDir, 'com.local.daily-code-agent.plist')
  const projectRoot = process.cwd()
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
    <string>export PATH=/Users/litianyu/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; cd ${escapeXml(projectRoot)} &amp;&amp; npm run agent -- heal; npm run agent -- report; npm run agent -- discover</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${hour}</integer>
    <key>Minute</key>
    <integer>${minute}</integer>
  </dict>
  <!-- 周末由程序内 isWeekend 判断跳过，plist 仍每日触发 -->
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

/** 每周一早上生成上周周报的 launchd 配置（Weekday 1 = 周一）。 */
export async function writeWeeklyLaunchdPlist(config: AgentConfig): Promise<string> {
  await mkdir(config.dataDir, { recursive: true })
  const [hour, minute] = config.weeklyReportTime.split(':').map(Number)
  const plistPath = join(config.dataDir, 'com.local.daily-code-agent.weekly.plist')
  const projectRoot = process.cwd()
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.local.daily-code-agent.weekly</string>
  <key>WorkingDirectory</key>
  <string>${escapeXml(projectRoot)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>export PATH=/Users/litianyu/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; cd ${escapeXml(projectRoot)} &amp;&amp; npm run agent -- weekly</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Weekday</key>
    <integer>1</integer>
    <key>Hour</key>
    <integer>${hour}</integer>
    <key>Minute</key>
    <integer>${minute}</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(config.dataDir, 'launchd.weekly.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(config.dataDir, 'launchd.weekly.err.log'))}</string>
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
