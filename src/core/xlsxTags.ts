import { readFile } from 'node:fs/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { XMLParser } from 'fast-xml-parser'
import type { XlsxCategoryTag } from './types'

type HeaderValue = string | number | boolean | null | undefined

const GROUP_LABELS: Record<string, string> = {
  项目投入: 'project-investment',
  '人力投入/天（分类二：品类支持）': 'category-support',
}

export async function extractXlsxTags(path: string): Promise<XlsxCategoryTag[]> {
  const zip = unzipSync(new Uint8Array(await readFile(path)))
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' })
  const sharedStrings = parseSharedStrings(parser, zip['xl/sharedStrings.xml'])
  const sheetXml = zip['xl/worksheets/sheet1.xml']
  if (!sheetXml) {
    return []
  }

  const worksheet = parser.parse(strFromU8(sheetXml)) as WorksheetXml
  const sheetRows = toArray(worksheet.worksheet.sheetData.row)
  const rows = [2, 3, 4].map((rowNumber) =>
    rowToValues(sheetRows.find((row) => Number(row.r) === rowNumber), sharedStrings),
  )
  return tagsFromHeaderRows(rows)
}

function parseSharedStrings(parser: XMLParser, xml?: Uint8Array): string[] {
  if (!xml) {
    return []
  }
  const parsed = parser.parse(strFromU8(xml)) as SharedStringsXml
  return toArray(parsed.sst.si).map(textFromSharedString)
}

function rowToValues(row: RowXml | undefined, sharedStrings: string[]): HeaderValue[] {
  const values: HeaderValue[] = []
  for (const cell of toArray(row?.c)) {
    const index = columnIndex(cell.r)
    values[index - 1] = cellValue(cell, sharedStrings)
  }
  return values
}

function cellValue(cell: CellXml, sharedStrings: string[]): HeaderValue {
  if (cell.t === 's') {
    return sharedStrings[Number(cell.v)] ?? ''
  }
  if (cell.t === 'inlineStr') {
    return textNode(cell.is?.t)
  }
  return textNode(cell.v)
}

function textFromSharedString(item: SharedStringXml): string {
  if (item.t !== undefined) {
    return textNode(item.t)
  }
  return toArray(item.r)
    .map((run) => textNode(run.t))
    .join('')
}

function textNode(value: TextXml | string | number | undefined): string {
  if (value === undefined) {
    return ''
  }
  if (typeof value === 'object' && '#text' in value) {
    return decodeXmlText(String(value['#text']))
  }
  return decodeXmlText(String(value))
}

function decodeXmlText(value: string): string {
  return value
    .replaceAll('&#xA;', '\n')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
}

function columnIndex(cellRef: string): number {
  const letters = cellRef.replace(/\d+/g, '')
  return letters.split('').reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0)
}

function toArray<T>(value: T | T[] | undefined): T[] {
  if (!value) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

export function tagsFromHeaderRows(rows: HeaderValue[][]): XlsxCategoryTag[] {
  const groupRow = rows[0] ?? []
  const labelRow = rows[1] ?? []
  const detailRow = rows[2] ?? []
  const tags: XlsxCategoryTag[] = []
  let activeGroup = ''

  for (let index = 0; index < Math.max(groupRow.length, labelRow.length); index += 1) {
    const groupCell = normalizeCell(groupRow[index])
    if (groupCell) {
      activeGroup = groupCell
    }

    const label = normalizeCell(labelRow[index])
    if (!label || !activeGroup || !isTagGroup(activeGroup)) {
      continue
    }

    const detail = detailFromCell(detailRow[index])
    tags.push({
      id: `${groupSlug(activeGroup)}-${slugify(label)}`,
      label,
      group: activeGroup,
      ...(detail ? { detail } : {}),
      column: index + 1,
    })
  }

  return tags
}

function isTagGroup(group: string): boolean {
  return group === '项目投入' || group.includes('品类支持')
}

function groupSlug(group: string): string {
  if (group.includes('品类支持')) {
    return 'category-support'
  }
  return GROUP_LABELS[group] ?? slugify(group)
}

function normalizeCell(value: HeaderValue): string {
  return String(value ?? '').trim()
}

function detailFromCell(value: HeaderValue): string | undefined {
  const normalized = normalizeCell(value)
  if (!normalized) {
    return undefined
  }

  return normalized
    .split(/\n+/)
    .map((line) => line.replace(/^\s*\d+[.、]\s*/, '').trim())
    .filter(Boolean)
    .join('；')
}

function slugify(value: string): string {
  const replacements: Record<string, string> = {
    AI: 'ai',
    DeepTalk: 'deeptalk',
    导航: 'navigation',
    信息流: 'feed',
    播客: 'podcast',
    篮球: 'basketball',
  }

  let result = value
  for (const [source, target] of Object.entries(replacements)) {
    result = result.replaceAll(source, target)
  }

  return result
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
}

interface WorksheetXml {
  worksheet: {
    sheetData: {
      row: RowXml | RowXml[]
    }
  }
}

interface RowXml {
  r: string | number
  c?: CellXml | CellXml[]
}

interface CellXml {
  r: string
  t?: string
  v?: string | number
  is?: {
    t?: TextXml | string
  }
}

interface SharedStringsXml {
  sst: {
    si: SharedStringXml | SharedStringXml[]
  }
}

interface SharedStringXml {
  t?: TextXml | string
  r?: Array<{ t?: TextXml | string }> | { t?: TextXml | string }
}

interface TextXml {
  '#text': string | number
}
