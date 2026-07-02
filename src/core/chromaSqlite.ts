import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { KnowledgeRecord } from './kbAudit'

const execFileAsync = promisify(execFile)

export interface ChromaSqliteRow {
  collection: string
  embedding_id: string
  document: string
  metadata_json: string
}

export interface ReadChromaOptions {
  dbPath: string
  collections: string[]
}

export async function readChromaRecords(options: ReadChromaOptions): Promise<KnowledgeRecord[]> {
  const query = buildChromaAuditQuery(options.collections)
  const { stdout } = await execFileAsync('sqlite3', ['-json', options.dbPath, query], {
    maxBuffer: 20 * 1024 * 1024,
  })
  const rows = stdout.trim() ? (JSON.parse(stdout) as ChromaSqliteRow[]) : []
  return parseChromaRows(rows)
}

export function parseChromaRows(rows: ChromaSqliteRow[]): KnowledgeRecord[] {
  return rows.map((row) => ({
    collection: row.collection,
    id: row.embedding_id,
    document: row.document ?? '',
    metadata: parseMetadata(row.metadata_json),
  }))
}

export function buildChromaAuditQuery(collections: string[]): string {
  const collectionList = collections.map((collection) => `'${escapeSqlString(collection)}'`).join(',')

  return `
select
  c.name as collection,
  e.embedding_id,
  coalesce(doc.string_value, '') as document,
  coalesce(
    json_group_object(
      meta.key,
      coalesce(
        meta.string_value,
        cast(meta.int_value as text),
        cast(meta.float_value as text),
        cast(meta.bool_value as text)
      )
    ),
    '{}'
  ) as metadata_json
from collections c
join segments s on s.collection = c.id and s.scope = 'METADATA'
join embeddings e on e.segment_id = s.id
left join embedding_metadata doc on doc.id = e.id and doc.key = 'chroma:document'
left join embedding_metadata meta on meta.id = e.id and meta.key != 'chroma:document'
where c.name in (${collectionList})
group by c.name, e.embedding_id, doc.string_value
order by c.name, e.embedding_id;
`.trim()
}

function parseMetadata(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
}

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''")
}
