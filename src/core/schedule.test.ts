import { describe, expect, test } from 'vitest'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { scheduleInstallInstructions, writeLaunchdPlist } from './schedule'
import type { AgentConfig } from './config'

describe('writeLaunchdPlist', () => {
  test('使用统一到期运行器，保留三个触发时间与 Node PATH', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'daily-code-agent-schedule-'))
    try {
      const path = await writeLaunchdPlist({ dataDir, reportTime: '22:05', weeklyReviewTime: '22:20' } as AgentConfig)
      const content = await readFile(path, 'utf8')
      expect(content).toContain('<string>com.local.daily-code-agent</string>')
      expect(content).toContain('npm run agent -- scheduled || failed=1')
      expect(content).toContain(dirname(process.execPath))
      expect(content).toContain('|| exit 1')
      expect(content).not.toContain('date +%H:%M')
      expect(content).not.toContain('npm run agent -- heal')
      expect(content).toContain('<integer>12</integer>')
      expect(content).toContain('<integer>30</integer>')
      expect(content).toContain('<integer>5</integer>')
      expect(content).toContain('<integer>20</integer>')
      expect(content).toContain('<key>Weekday</key>')
    } finally { await rm(dataDir, { recursive: true, force: true }) }
  })

  test('prints platform-appropriate install instructions', () => {
    const mac = scheduleInstallInstructions('/tmp/a.plist', { platform: 'darwin' })
    expect(mac[0]).toContain('cp "/tmp/a.plist"')
    expect(mac.join('\n')).toContain('launchctl bootstrap')
    const linux = scheduleInstallInstructions('/tmp/a.plist', { platform: 'linux', projectRoot: '/srv/app', reportTime: '21:30', weeklyReviewTime: '22:00' })
    expect(linux.join('\n')).toContain('crontab -e')
    expect(linux.join('\n')).toContain('30 21 * * *')
    expect(linux.join('\n')).toContain('0 22 * * 0')
    expect(linux.join('\n')).toContain('/srv/app')
    const win = scheduleInstallInstructions('/tmp/a.plist', { platform: 'win32', projectRoot: 'C:\\app', reportTime: '21:30' })
    expect(win.join('\n')).toContain('schtasks /Create')
  })

  test('运行器失败不会被通知成功或失败掩盖', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'schedule-exit-'))
    try {
      const file = await writeLaunchdPlist({ dataDir, reportTime: '22:05' } as AgentConfig)
      const xml = await readFile(file, 'utf8')
      const encoded = xml.match(/<string>\/bin\/zsh<\/string>\s*<string>-lc<\/string>\s*<string>([\s\S]*?)<\/string>/)![1]
      const command = encoded.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
      for (const [name, script] of Object.entries({ npm: '#!/bin/sh\nexit 7\n', osascript: '#!/bin/sh\nexit 9\n' })) {
        const path = join(dataDir, name)
        await writeFile(path, script)
        await chmod(path, 0o700)
      }
      const isolated = command.replace(/^export PATH=[^;]+;/, `export PATH='${dataDir}:/usr/bin:/bin';`)
      await expect(promisify(execFile)('/bin/zsh', ['-c', isolated])).rejects.toMatchObject({ code: 1 })
    } finally { await rm(dataDir, { recursive: true, force: true }) }
  })
})
