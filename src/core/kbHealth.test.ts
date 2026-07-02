import { describe, expect, test } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseWeeklyAudit, readWeeklyAudits } from './kbHealth'

const sampleReport = `# hupu-kb 每周体检报告（2026-07-02）

## Health Score：🟢 **98 / 100**

| 维度 | 得分 | 满分 | 口径 |
| --- | --- | --- | --- |
| 完备性 | 30.0 | 30 | 必填字段 project/type/tags/date 全齐记录占比，缺 0 条 |
| 生命周期 | 24.8 | 25 | 显式标注 status 的记录占比，未标注 2 条 |
| 唯一性 | 18.7 | 20 | 近重复对数 1（按总数 5% 封顶归一） |
| 时效性 | 15.0 | 15 | 超期（>30 天）未完成 todo 0/24 条 |
| 分类 | 9.0 | 10 | 通用记录缺 domain 1 条（按 10 条封顶归一） |

- 记录总数：**315**
- 状态分布：{'active': 299}
- 权威记录：3 条
- 图谱 4 层覆盖（有效记录，(project,domain) 组合 ≥3 条）：**52/62**（84%），达阈值组合 7 个
- project=通用 缺 domain：**1** 条 ⚠️
- 语义近重复候选（≥0.85，已排除 superseded 与同型日志）：**1** 对
`

const legacyReport = `# hupu-kb 每周体检报告（2026-07-01）

- 记录总数：**304**
- 状态分布：{'active': 291, 'superseded': 13}
- 权威记录：3 条
- 语义近重复候选（≥0.85，已排除 superseded 与同型日志）：**4** 对
`

describe('parseWeeklyAudit', () => {
  test('parses health score, dimensions, totals and coverage', () => {
    const audit = parseWeeklyAudit(sampleReport, '2026-07-02', '/tmp/r.md')
    expect(audit.date).toBe('2026-07-02')
    expect(audit.healthScore).toBe(98)
    expect(audit.totalRecords).toBe(315)
    expect(audit.nearDuplicates).toBe(1)
    expect(audit.dimensions).toHaveLength(5)
    expect(audit.dimensions[0]).toEqual({ name: '完备性', got: 30, full: 30, note: '必填字段 project/type/tags/date 全齐记录占比，缺 0 条' })
    expect(audit.coverage).toEqual({ covered: 52, classified: 62, ratio: 52 / 62 })
  })

  test('tolerates light format drift (half-width colon, no emoji, no bold)', () => {
    const drifted = [
      '# 周体检',
      '## Health Score: 87 / 100',
      '- 记录总数: 200',
      '- 图谱 4 层覆盖(有效记录): 40/50（80%）',
      '- 语义近重复候选: 2 对',
    ].join('\n')
    const audit = parseWeeklyAudit(drifted, '2026-07-03', '/tmp/d.md')
    expect(audit.healthScore).toBe(87)
    expect(audit.totalRecords).toBe(200)
    expect(audit.coverage).toEqual({ covered: 40, classified: 50, ratio: 0.8 })
    expect(audit.nearDuplicates).toBe(2)
  })

  test('handles legacy reports without health score', () => {
    const audit = parseWeeklyAudit(legacyReport, '2026-07-01', '/tmp/l.md')
    expect(audit.healthScore).toBeNull()
    expect(audit.dimensions).toHaveLength(0)
    expect(audit.totalRecords).toBe(304)
    expect(audit.nearDuplicates).toBe(4)
    expect(audit.coverage).toBeNull()
  })
})

describe('readWeeklyAudits', () => {
  test('reads weekly audit files sorted by date and skips other files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-health-'))
    await writeFile(join(dir, '2026-07-02-weekly-audit.md'), sampleReport)
    await writeFile(join(dir, '2026-07-01-weekly-audit.md'), legacyReport)
    await writeFile(join(dir, '2026-07-02-batch3-status-reproject.md'), '# 其它报告')
    await writeFile(join(dir, '_launchd.log'), 'noise')
    const audits = await readWeeklyAudits(dir)
    expect(audits.map((a) => a.date)).toEqual(['2026-07-01', '2026-07-02'])
    expect(audits[1].healthScore).toBe(98)
  })

  test('returns empty list when directory is missing', async () => {
    const audits = await readWeeklyAudits(join(tmpdir(), 'kb-health-not-exist'))
    expect(audits).toEqual([])
  })
})
