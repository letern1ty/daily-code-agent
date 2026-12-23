import { describe, expect, test } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  readOperations,
  filterKbRecords,
  summarizeAudit,
  summarizeAuditDetails,
  summarizeCollections,
  summarizeProjects,
  summarizeTypes,
  type KbOperationEntry,
} from './kbDashboard'
import { createKbAuditReport, type KnowledgeRecord } from './kbAudit'

const records: KnowledgeRecord[] = [
  {
    collection: 'notes',
    id: 'colorbox-note',
    document: 'Colorbox AI 当前能力记录。',
    metadata: {
      project: 'colorbox-ai',
      type: 'note',
      tags: 'Colorbox,AI',
      date: '2026-06-16',
    },
  },
  {
    collection: 'bugs',
    id: 'colorbox-bug',
    document: 'Colorbox AI 修复 MasterGo trace 解析问题。',
    metadata: {
      project: 'colorbox-ai',
      type: 'bug',
      tags: 'Colorbox,MasterGo',
      date: '2026-06-17',
    },
  },
  {
    collection: 'todos',
    id: 'missing-metadata',
    document: '补充 README。',
    metadata: {
      project: 'iceberg',
    },
  },
]

describe('kbDashboard', () => {
  test('searches records beyond the dashboard recent index with pagination', () => {
    const many = Array.from({ length: 200 }, (_, index): KnowledgeRecord => ({
      collection: 'notes', id: `note-${index}`, document: index === 0 ? '隐藏在旧记录的关键决策' : '普通记录',
      metadata: { project: 'demo', date: `2026-10-${String(Math.min(31, index + 1)).padStart(2, '0')}` },
    }))
    expect(filterKbRecords(many, '关键决策').records.map((record) => record.id)).toEqual(['note-0'])
    expect(filterKbRecords(many, '', { offset: 20, limit: 20 })).toMatchObject({ total: 200, records: expect.any(Array) })
    expect(filterKbRecords(many, '关键决策', { project: 'other' }).total).toBe(0)
  })

  test('summarizes records by collection in fixed order', () => {
    expect(summarizeCollections(records)).toEqual([
      { collection: 'notes', count: 1 },
      { collection: 'decisions', count: 0 },
      { collection: 'bugs', count: 1 },
      { collection: 'apis', count: 0 },
      { collection: 'todos', count: 1 },
    ])
  })

  test('summarizes records by metadata type', () => {
    expect(summarizeTypes(records)).toEqual([
      { type: 'bug', count: 1 },
      { type: 'note', count: 1 },
      { type: '未标注', count: 1 },
    ])
  })

  test('summarizes records by project and marks memory files', () => {
    expect(summarizeProjects(records, new Set(['colorbox-ai']))).toEqual([
      {
        project: 'colorbox-ai',
        total: 2,
        byCollection: {
          notes: 1,
          bugs: 1,
        },
        latestDate: '2026-06-17',
        hasMemoryFile: true,
        memoryPath: expect.stringContaining('.hupu-kb/projects/colorbox-ai.md'),
      },
      {
        project: 'iceberg',
        total: 1,
        byCollection: {
          todos: 1,
        },
        latestDate: undefined,
        hasMemoryFile: false,
        memoryPath: undefined,
      },
    ])
  })

  test('summarizes audit health counts for dashboard cards', () => {
    expect(summarizeAudit(createKbAuditReport(records, '2026-06-17'))).toMatchObject({
      metadataIssues: 1,
      weakRecords: 2,
    })
  })

  test('limits audit details for interactive dashboard panels', () => {
    const report = createKbAuditReport(records, '2026-06-17')
    expect(summarizeAuditDetails(report).metadataIssues).toHaveLength(1)
    expect(summarizeAuditDetails(report).weakRecords).toHaveLength(2)
  })

  test('operation entry shape stays compatible with operations.jsonl', () => {
    const entry: KbOperationEntry = {
      id: 'hupu-kb-project-alias-table-created-2026-06-16',
      timestamp: '2026-06-16T17:13:22+08:00',
      action: 'index',
      collection: 'notes',
      recordIds: ['通用-project-alias-table-created-2026-06-16'],
      files: ['/Users/litianyu/.hupu-kb/project-aliases.json'],
      risk: 'low',
      result: 'success',
      summary: 'Created the hupu-kb project alias table.',
    }

    expect(entry.recordIds).toHaveLength(1)
    expect(entry.result).toBe('success')
  })

  test('skips malformed operation log lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-dashboard-'))
    const operationPath = join(dir, 'operations.jsonl')
    await writeFile(
      operationPath,
      [
        JSON.stringify({
          id: 'valid-operation',
          timestamp: '2026-06-17T12:00:00+08:00',
          action: 'note',
          collection: 'notes',
          recordIds: ['valid-record'],
          files: [],
          risk: 'low',
          result: 'success',
          summary: 'Valid operation.',
        }),
        '{bad-json',
      ].join('\n'),
      'utf8',
    )

    expect(await readOperations(operationPath)).toHaveLength(1)
  })
})
