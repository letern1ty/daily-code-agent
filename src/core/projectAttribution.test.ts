import { describe, expect, it } from 'vitest'
import { mergeCwdRules } from './projectAttribution'
import type { QaRecord } from './types'

function record(id: string, cwd?: string, modifiedPaths?: string[], endedAt = '2026-10-20T08:00:00.000Z'): QaRecord {
  return { id, cwd, modifiedPaths, endedAt } as QaRecord
}

const rule = { project: 'daily', createdAt: '2026-10-19T08:00:00.000Z' }

describe('mergeCwdRules', () => {
  it('仅匹配无文件改动证据的绝对目录，并让单条更正优先', () => {
    const records = [
      record('same', '/work/app'),
      record('child', '/work/app/child'),
      record('changed', '/work/app', ['/other/file.ts']),
      record('explicit', '/work/app'),
      record('relative', 'work/app'),
      record('before-rule', '/work/app', [], '2026-10-18T08:00:00.000Z'),
    ]
    expect(mergeCwdRules(records, { explicit: 'manual' }, { '/work/app': rule }, new Set(['daily', 'manual']))).toEqual({
      same: 'daily', explicit: 'manual',
    })
  })

  it('忽略已经不在扫描目录中的项目规则', () => {
    expect(mergeCwdRules([record('old', '/work/app')], {}, { '/work/app': { ...rule, project: 'removed' } }, new Set(['current']))).toEqual({})
  })
})
