import express from 'express'
import type { AgentConfig } from '../core/config'
import type { KnowledgeContextDependencies } from '../core/knowledgeContext'
import { getKnowledgeDashboardCatalog, getKnowledgeDashboardItem, getKnowledgeDashboardStatus, KnowledgeDashboardError,
  listKnowledgeDashboardItems } from '../core/knowledgeDashboard'
import { fileGovernanceDashboard, fileGovernancePath, readRegisteredOriginal } from '../core/fileGovernanceDashboard'
import type { KnowledgeRegistryScope } from '../core/knowledgeRegistry'

/** 仅读当前有效知识；不暴露原库读取或反馈写入口。 */
export function createKnowledgeDashboardRouter(config: AgentConfig, deps: KnowledgeContextDependencies = {}) {
  const router = express.Router()
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store')
    next()
  })
  router.use('/files', (request, response, next) => {
    const localHost = ['127.0.0.1', 'localhost', '[::1]'].includes(request.hostname)
    const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
    if (!localHost || !localPeer || request.get('sec-fetch-site') === 'cross-site' || request.get('forwarded') || request.get('x-forwarded-for')) {
      response.status(403).json({ message: '文件治理清单仅供本机查看。' })
      return
    }
    response.set('Cross-Origin-Resource-Policy', 'same-origin')
    response.set('X-Content-Type-Options', 'nosniff')
    next()
  })
  router.get('/files', async (request, response) => {
    validateKeys(request.query, ['scope', 'view', 'q', 'filter', 'offset', 'knowledge', 'asset'])
    const { scope } = scopeInput(request.query)
    const view = optionalText(request.query.view) ?? 'assets'
    if (view !== 'coverage' && view !== 'assets' && view !== 'receipts') invalid()
    const q = optionalText(request.query.q) ?? ''
    const filter = optionalText(request.query.filter) ?? ''
    const knowledge = optionalText(request.query.knowledge)
    const asset = optionalText(request.query.asset)
    if (q.length > 300 || filter.length > 32 || (knowledge && knowledge.length > 4096) || (asset && asset.length > 256)) invalid()
    response.json(await fileGovernanceDashboard(fileGovernancePath, config, { scope, view, q, filter, offset: optionalInteger(request.query.offset) ?? 0, knowledge, asset }, deps))
  })
  router.get('/files/:id/original', async (request, response) => {
    validateKeys(request.query, ['scope'])
    const { scope } = scopeInput(request.query)
    const original = await readRegisteredOriginal(fileGovernancePath, scope, request.params.id)
    response.set('Content-Security-Policy', "default-src 'none'; sandbox")
    response.set('Referrer-Policy', 'no-referrer')
    response.set('Content-Type', original.type).send(original.bytes)
  })
  router.get('/status', async (_request, response) => { response.json(await getKnowledgeDashboardStatus(config)) })
  router.get('/catalog', async (request, response) => {
    validateKeys(request.query, ['scope'])
    response.json(await getKnowledgeDashboardCatalog(config, scopeInput(request.query), deps))
  })
  router.get('/items', async (request, response) => {
    validateKeys(request.query, ['scope', 'project', 'topic', 'q', 'category', 'tag', 'offset', 'limit'])
    response.json(await listKnowledgeDashboardItems(config, { ...scopeInput(request.query),
      topic: optionalText(request.query.topic), q: optionalText(request.query.q), category: optionalText(request.query.category), tag: optionalText(request.query.tag), offset: optionalInteger(request.query.offset), limit: optionalInteger(request.query.limit) }, deps))
  })
  router.get('/items/:id', async (request, response) => {
    validateKeys(request.query, ['scope', 'project', 'topic'])
    response.json(await getKnowledgeDashboardItem(config, { ...scopeInput(request.query), topic: optionalText(request.query.topic), id: request.params.id }, deps))
  })
  router.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
    void next
    if (error instanceof KnowledgeDashboardError) {
      response.status(error.statusCode).json({ message: error.message })
      return
    }
    // URI 解析错误发生在路由匹配阶段，不能把框架异常或路径原文返回前端。
    if (error instanceof URIError) {
      response.status(400).json({ message: '知识查询参数不合法。' })
      return
    }
    response.status(503).json({ message: '当前有效知识暂不可用，请稍后重试。' })
  })
  return router
}
function scopeInput(query: Record<string, unknown>) {
  const scope = optionalText(query.scope)
  if (scope !== 'work' && scope !== 'personal') invalid()
  return { scope: scope as KnowledgeRegistryScope, project: optionalText(query.project) }
}
function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') invalid()
  return value
}
function optionalInteger(value: unknown) {
  const text = optionalText(value)
  if (text === undefined) return undefined
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isSafeInteger(Number(text))) invalid()
  return Number(text)
}
function validateKeys(query: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(query).some(key => !allowed.includes(key))) invalid()
}
function invalid(): never { throw new KnowledgeDashboardError(400, '知识查询参数不合法。') }
