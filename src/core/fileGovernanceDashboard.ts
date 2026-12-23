import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { AgentConfig } from './config'
import { listEffectiveKnowledgeItems, type KnowledgeContextDependencies } from './knowledgeContext'
import { presentKnowledgeItem } from './knowledgePresentation'
import { KnowledgeDashboardError } from './knowledgeDashboard'

export const fileGovernancePath = join(homedir(), 'Library/Application Support/DailyCodeAgent/file-governance/dashboard.json')
const scope = z.enum(['work', 'personal'])
const text = z.string()
const count = z.number().int().nonnegative()
const path = text.refine(isAbsolute)
const duplicateReview = z.object({ kind: z.literal('same-content'), groupId: text, reason: text, relatedIds: z.array(text) })
const snapshotSchema = z.object({
  schemaVersion: z.literal(1), updatedAt: text,
  rules: z.object({ generation: text, closeout: text, periodic: text, protection: text, documentAssetId: text.nullish() }),
  coverage: z.array(z.object({ id: text, scope, label: text, path: text, kind: text, status: text, allocatedBytes: count.nullable(), files: count.nullable(), errors: count.nullable(), scannedAt: text.nullable(), previousAllocatedBytes: count.nullish(), previousScannedAt: text.nullish(), deltaBytes: z.number().int().nullish(), freeBytes: count.nullish(), capacityBytes: count.nullish(), detail: text })),
  assets: z.array(z.object({ id: text, scope, path, task: text, project: text, role: text, status: text, taskStatus: text,
    sizeBytes: count.nullable(), sha256: text.nullable(), reason: text, review: duplicateReview.nullish(), references: z.array(text), knowledgeIds: z.array(text), versionHistory: z.array(z.object({sha256: text.nullable(), sizeBytes: count.nullable(), registeredAt: text})).default([]), updatedAt: text })),
  receipts: z.array(z.object({ id: text, assetId: text, action: text, at: text, bytes: count, reason: text })),
})
export type FileScope = z.infer<typeof scope>
type Snapshot = z.infer<typeof snapshotSchema>
export type FileView = 'coverage' | 'assets' | 'receipts'
const inlineTypes: Record<string, string> = { '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }
const maxOriginal = 16 * 1024 * 1024
export const governancePageSize = 12

async function snapshot(location: string) {
  try {
    const file = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error()
      return snapshotSchema.parse(JSON.parse(await file.readFile('utf8')))
    } finally { await file.close() }
  } catch { throw new KnowledgeDashboardError(503, '文件治理清单暂不可读，请检查本机最近一次盘点。') }
}
function previewType(asset: Snapshot['assets'][number]) {
  if (!['delivery', 'evidence', 'original', 'work'].includes(asset.role) || !['identified', 'restored', 'discovered'].includes(asset.status) ||
      !asset.sha256 || !/^[a-f0-9]{64}$/.test(asset.sha256) || asset.sizeBytes === null || asset.sizeBytes > maxOriginal) return
  return inlineTypes[extname(asset.path).toLowerCase()]
}
export async function readRegisteredOriginal(location: string, scope: FileScope, id: string) {
  const asset = (await snapshot(location)).assets.find(row => row.scope === scope && row.id === id)
  const type = asset && previewType(asset)
  if (!asset || !type) throw new KnowledgeDashboardError(404, '当前范围内没有可预览的登记版本。')
  try {
    if (await realpath(asset.path) !== asset.path) throw new Error()
    const file = await open(asset.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size !== asset.sizeBytes) throw new Error()
      const buffer = Buffer.alloc(stat.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      const bytes = buffer.subarray(0, offset)
      if (offset !== stat.size || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new Error()
      return { type, bytes }
    } finally { await file.close() }
  } catch { throw new KnowledgeDashboardError(404, '文件已变化、移位或暂不可读，请重新核验这一版本。') }
}

export interface FileQuery { scope: FileScope; view: FileView; q: string; filter: string; offset: number; knowledge?: string; asset?: string }
export async function fileGovernanceDashboard(location: string, config: AgentConfig, query: FileQuery, deps: KnowledgeContextDependencies = {}) {
  const data = await snapshot(location)
  const assets = data.assets.filter(asset => asset.scope === query.scope)
  const coverage = data.coverage.filter(row => row.scope === query.scope)
  const assetsById = new Map(assets.map(asset => [asset.id, asset]))
  // All file and knowledge edges are resolved after scope selection. Other scopes never reach the browser.
  const fileEdges = (ids: string[]) => ids.flatMap(id => {
    const linked = assetsById.get(id)
    return linked ? [{ id, path: linked.path }] : []
  })
  const reviews = new Map<string, {group: string; reason: string; related: Array<{id: string; path: string}>}>()
  for (const asset of assets) {
    if (!asset.review) continue
    const related = fileEdges(asset.review.relatedIds.filter(id => id !== asset.id))
    if (related.length) reviews.set(asset.id, {group: asset.review.groupId, reason: asset.review.reason, related})
  }
  const receipts = data.receipts.filter(row => assetsById.has(row.assetId))
  const keyword = query.q.toLocaleLowerCase()
  const matches = (...parts: string[]) => parts.some(value => value.toLocaleLowerCase().includes(keyword))
  const page = <T,>(rows: T[]) => rows.slice(query.offset, query.offset + governancePageSize)
  const taskKeys = new Set(assets.filter(asset => asset.task).map(asset => JSON.stringify([asset.project, asset.task])))
  const unclassified = new Set(assets.filter(asset => asset.role === 'unclassified' &&
    ['discovered', 'identified', 'restored', 'changed'].includes(asset.status)).map(asset => asset.id))
  const counts = { coverage: coverage.length, assets: assets.length, tasks: taskKeys.size, receipts: receipts.length,
    candidates: assets.filter(asset => asset.status === 'candidate').length, unclassified: unclassified.size,
    quarantined: assets.filter(asset => asset.status === 'quarantined').length, sameContent: reviews.size,
    sameContentGroups: new Set([...reviews.values()].map(review => review.group)).size }
  function matchesFilter(row: Snapshot['assets'][number]) {
    if (query.filter === 'unclassified') return unclassified.has(row.id)
    if (query.filter === 'same-content') return reviews.has(row.id)
    return !query.filter || [row.role, row.status, row.taskStatus].includes(query.filter)
  }
  const filteredAssets = query.view !== 'assets' ? [] : assets.filter(row => (!query.asset || row.id === query.asset) &&
    (!query.knowledge || row.knowledgeIds.includes(query.knowledge)) && matchesFilter(row) &&
    matches(row.path, row.task, row.project, row.reason)).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path))
  const currentRefs = new Set(page(filteredAssets).flatMap(asset => asset.knowledgeIds))
  if (query.knowledge && filteredAssets.length) currentRefs.add(query.knowledge)
  const knowledge = new Map<string, { id: string; title: string; project: string }>()
  let knowledgeUnavailable = false
  if (query.view === 'assets' && currentRefs.size) {
    try {
      const result = await listEffectiveKnowledgeItems(config, { scope: query.scope }, deps)
      knowledgeUnavailable = result.status === 'degraded'
      for (const item of result.items) {
        if ((item.scope === query.scope || item.scope === 'shared') && currentRefs.has(item.id)) knowledge.set(item.id, { id: item.id, project: item.project, title: presentKnowledgeItem(item).presentation.title })
      }
    } catch { knowledgeUnavailable = true }
  }
  const coverageRank = (kind: string) => kind === '当前卷状态' ? 2 : kind === '个人目录容量' ? 1 : 0
  const filteredCoverage = coverage.filter(row => (!query.filter || row.status === query.filter) && matches(row.label, row.kind, row.path, row.detail))
    .sort((a, b) => coverageRank(b.kind) - coverageRank(a.kind) || (b.allocatedBytes ?? -1) - (a.allocatedBytes ?? -1))
  const visibleAssets = query.knowledge && !knowledge.has(query.knowledge) ? [] : filteredAssets
  const filteredReceipts = receipts.filter(row => matches(assetsById.get(row.assetId)!.path, row.reason, row.action)).sort((a,b) => b.at.localeCompare(a.at))
  const total = query.view === 'assets' ? visibleAssets.length : query.view === 'coverage' ? filteredCoverage.length : filteredReceipts.length
  const backrefs = new Map<string, string[]>()
  for (const row of assets) for (const target of row.references) {
    if (assetsById.has(target)) backrefs.set(target, [...(backrefs.get(target) ?? []), row.id])
  }
  const {documentAssetId, ...rules} = data.rules
  const manual = documentAssetId ? assetsById.get(documentAssetId) : undefined
  const handbook = manual && previewType(manual) ? {id: manual.id, name: basename(manual.path)} : undefined
  return { scope: query.scope, updatedAt: data.updatedAt, rules, handbook, counts, total, knowledgeUnavailable, limit: governancePageSize,
    coverage: query.view === 'coverage' ? page(filteredCoverage) : [],
    assets: query.view !== 'assets' ? [] : page(visibleAssets).map(row => ({ id: row.id, path: row.path, project: row.project, task: row.task,
      taskStatus: row.taskStatus, role: row.role, status: row.status, reason: row.reason, review: reviews.get(row.id), sizeBytes: row.sizeBytes, updatedAt: row.updatedAt,
      sha256: row.sha256, versionHistory: row.versionHistory, preview: Boolean(previewType(row)), references: fileEdges(row.references), referencedBy: fileEdges(backrefs.get(row.id) ?? []),
      knowledge: row.knowledgeIds.flatMap(id => {const entry = knowledge.get(id); return entry ? [entry] : []}) })),
    receipts: query.view !== 'receipts' ? [] : page(filteredReceipts).map(row => ({ ...row, path: assetsById.get(row.assetId)!.path, name: basename(assetsById.get(row.assetId)!.path) })) }
}
export type FileGovernancePage = Awaited<ReturnType<typeof fileGovernanceDashboard>>
