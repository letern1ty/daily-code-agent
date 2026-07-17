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
    <string>export PATH=/Users/litianyu/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; cd ${escapeXml(projectRoot)} &amp;&amp; npm run agent -- heal; if [ "$(date +%H)" -ge ${Math.max(hour - 1, 0)} ]; then { npm run agent -- report &amp;&amp; npm run agent -- weekly; } || osascript -e 'display notification "LLM 汇总失败，本次未写入报告，午间/晚间会自动重试" with title "daily-code-agent"'; npm run agent -- discover; fi</string>
  </array>
  <!-- 触发两次：午间只跑 heal（夜间 LLM 故障最晚次日中午自愈），晚间跑完整链 -->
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
      <integer>${hour}</integer>
      <key>Minute</key>
      <integer>${minute}</integer>
    </dict>
  </array>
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
