import { describe, expect, test } from 'vitest'
import { buildChromaAuditQuery, parseChromaRows, type ChromaSqliteRow } from './chromaSqlite'

describe('chromaSqlite', () => {
  test('parses sqlite json rows into knowledge records', () => {
    const rows: ChromaSqliteRow[] = [
      {
        collection: 'apis',
        embedding_id: 'api-login',
        document: '登录接口需要 token。',
        metadata_json: '{"project":"bbs-pc-web","type":"api","tags":"登录,token","date":"2026-06-11"}',
      },
    ]

    expect(parseChromaRows(rows)).toEqual([
      {
        collection: 'apis',
        id: 'api-login',
        document: '登录接口需要 token。',
        metadata: {
          project: 'bbs-pc-web',
          type: 'api',
          tags: '登录,token',
          date: '2026-06-11',
        },
      },
    ])
  })

  test('keeps malformed metadata as an empty object instead of crashing', () => {
    const rows: ChromaSqliteRow[] = [
      {
        collection: 'notes',
        embedding_id: 'broken',
        document: '格式不完整。',
        metadata_json: '{bad json',
      },
    ]

    expect(parseChromaRows(rows)[0]).toMatchObject({
      collection: 'notes',
      id: 'broken',
      metadata: {},
    })
  })

  test('builds a query constrained to requested collections', () => {
    const query = buildChromaAuditQuery(['bugs', 'decisions'])

    expect(query).toContain("c.name in ('bugs','decisions')")
    expect(query).toContain("doc.key = 'chroma:document'")
    expect(query).toContain('json_group_object')
  })
})
