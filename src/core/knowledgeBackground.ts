import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { AgentConfig } from './config'
import { writeAtomicText } from './archiveStorage'
import { withProcessFileLock } from './processFileLock'
import { readKnowledgeRegistry, type KnowledgeRegistry } from './knowledgeRegistry'
import { classifyKnowledgePilotItem, getKnowledgePilotPending, runKnowledgePilot, type KnowledgePilotItem } from './knowledgePilot'
import { discoverKnowledgeSessions, enrollKnowledgeSession, getKnowledgeSourceEvidence, knowledgeDiscoveryDayWindow, type KnowledgeSourceInput } from './knowledgeSessionDiscovery'
import { commitKnowledgeBackfillCursor, readKnowledgeBackfillCursor, shiftKnowledgeCalendarDate } from './knowledgeBackfill'
import { createKnowledgeClassifier, readVerifiedKnowledgeClassifierPrompt, validateKnowledgeClassificationResponse,
  KNOWLEDGE_CLASSIFIER_POLICY_VERSION, KNOWLEDGE_CLASSIFIER_MAX_SOURCE_CHARS,
  type KnowledgeClassifier, type KnowledgeClassifierRequest, type KnowledgeClassifierSample, type KnowledgeClassificationDecision } from './knowledgeClassifier'

export interface KnowledgeBackgroundOptions { date?: string; limit?: number; promptPath: string; promptSha256: string; apply: boolean }
export interface KnowledgeBackgroundDependencies { classify?: KnowledgeClassifier; codexRoot?: string }
interface QueueItem { id: string; kind: 'pending' | 'discovery'; source: KnowledgeSourceInput; revision?: number }
interface Entry {
  id: string; sourceContentHash: string; policyVersion: string; promptSha256: string; checkedAt: string
  status: 'proposed' | 'deferred' | 'rejected' | 'classified' | 'enrolled'
  decision: KnowledgeClassificationDecision
}
interface BackgroundState { version: 1; entries: Record<string, Entry> }
export interface KnowledgeBackgroundReceipt {
  version: 1; id: string; date: string; status: 'in_progress' | 'completed' | 'failed'; startedAt: string; finishedAt?: string
  apply: boolean; policyVersion: string; promptSha256: string; selected: number; modelCalls: number
  classified: number; enrolled: number; deferred: number; rejected: number; cached: number; protected: number
  results: Array<{ id: string; source: KnowledgeSourceInput; action: KnowledgeClassificationDecision['action']; status: string; reason: string; scope: 'work' | 'personal' | null; project: string | null }>
  receiptPath: string; statePath: string; error?: string; sourceDates?: string[]
  backfill?: { date: string; afterSessionId?: string; nextDate: string; nextAfterSessionId?: string; scannedCandidates: number }
}

/** 一次最多五条；持久队列和内核锁允许独立进程重启继续，不依赖发起聊天。 */
export async function runKnowledgeBackground(config: AgentConfig, options: KnowledgeBackgroundOptions, deps: KnowledgeBackgroundDependencies = {}): Promise<KnowledgeBackgroundReceipt> {
  const date = options.date ?? new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone }).format(new Date())
  const limit = options.limit ?? 5
  if (!isAbsolute(config.dataDir) || !Number.isInteger(limit) || limit < 1 || limit > 5 || typeof options.apply !== 'boolean') throw new Error('后台分类目录、批次上限或apply参数无效。')
  knowledgeDiscoveryDayWindow(date, config.timezone)
  // date是配置时区的日历日期；对日期本身前移一天，不能按运行时刻减24小时（夏令时可能23/25小时）。
  const previousDay = shiftKnowledgeCalendarDate(date, -1)
  knowledgeDiscoveryDayWindow(previousDay, config.timezone)
  const automaticApply = options.apply && options.date === undefined
  const directory = join(config.dataDir, 'knowledge-runtime', 'background')
  const id = randomUUID()
  const receipt: KnowledgeBackgroundReceipt = { version: 1, id, date, status: 'in_progress', startedAt: new Date().toISOString(),
    apply: options.apply, policyVersion: KNOWLEDGE_CLASSIFIER_POLICY_VERSION, promptSha256: options.promptSha256,
    selected: 0, modelCalls: 0, classified: 0, enrolled: 0, deferred: 0, rejected: 0, cached: 0, protected: 0, results: [],
    receiptPath: join(directory, 'runs', `${id}.json`), statePath: join(directory, 'state.json') }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  let cursorCommitted = false
  const saveReceipt = () => writeAtomicText(receipt.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  try {
    return await withProcessFileLock(join(directory, 'write.flock'), async () => {
      await saveReceipt()
      await readVerifiedKnowledgeClassifierPrompt(options)
      const registry = await requireRegistry(config)
      const checkpoint = automaticApply ? await readKnowledgeBackfillCursor(config, registry, date) : undefined
      const backfillDate = checkpoint && (checkpoint.cursor?.nextDate ?? checkpoint.binding.startedOn) < date ?
        checkpoint.cursor?.nextDate ?? checkpoint.binding.startedOn : undefined
      const sourceDates = [...new Set([...(backfillDate ? [backfillDate] : []), previousDay, date])].sort()
      receipt.sourceDates = sourceDates
      let expectedRegistryRevision = registry.revision
      const projects = registry.projects.map(({ project, scope }) => ({ project, scope }))
      const policy = createHash('sha256').update(JSON.stringify([KNOWLEDGE_CLASSIFIER_POLICY_VERSION, options.promptSha256, config.llmModel, projects])).digest('hex')
      const state = await readState(receipt.statePath)
      if (options.apply) {
        // 顺序捕获防止旧日快照覆盖新日；pilot自身的真实live守卫不把补采算作当日观察。
        for (const sourceDate of sourceDates) await runKnowledgePilot(config, sourceDate, { refreshOptions: deps.codexRoot ? { codexRoot: deps.codexRoot } : undefined })
      }
      const pending = (await getKnowledgePilotPending(config)).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
      const protectedIds = await readProtectedIds(config)
      receipt.protected = protectedIds.size
      const candidates: QueueItem[] = pending.filter((item) => item.disposition === 'recorded').map(pendingQueue)
      const terminal = (item: QueueItem) => {
        const entry = state.entries[key(item, policy)]
        return entry && ['deferred', 'rejected', 'classified'].includes(entry.status)
      }
      const selected = candidates.filter((item) => !terminal(item)).slice(0, limit)
      const cachedCandidates: QueueItem[] = candidates.filter(terminal)
      const backfillPage = backfillDate ? await discoverKnowledgeSessions(config, { date: backfillDate, limit: 100,
        ...(checkpoint?.cursor?.afterSessionId ? { afterSessionId: checkpoint.cursor.afterSessionId, expectedSourceFingerprint: checkpoint.cursor.sourceFingerprint } : {}) }, deps) : undefined
      const discoveredById = new Map<string, QueueItem>()
      // 实时窗口始终从头扫描；欠账页另用稳定keyset，注册后候选收缩不会跳漏。
      const discoveryPages = []
      for (const sourceDate of [previousDay, date]) discoveryPages.push(await discoverKnowledgeSessions(config, { date: sourceDate, limit: 100 }, deps))
      if (backfillPage) discoveryPages.push(backfillPage)
      for (const discovered of discoveryPages) for (const candidate of discovered.candidates) {
        const queue: QueueItem = { id: pilotId(candidate.sample.sessionId, candidate.sample.turnId), kind: 'discovery', source: candidate.sample }
        if (protectedIds.has(queue.id)) continue
        const previous = discoveredById.get(queue.id)
        if (!previous || queue.source.date > previous.source.date) discoveredById.set(queue.id, queue)
      }
      for (const queue of discoveredById.values()) {
        if (selected.some(item => item.id === queue.id)) continue
        if (terminal(queue)) {
          if (!cachedCandidates.some(item => item.id === queue.id && item.source.sourceContentHash === queue.source.sourceContentHash)) cachedCandidates.push(queue)
        } else if (selected.length < limit) selected.push(queue)
      }
      cachedCandidates.sort((a, b) => (state.entries[key(a, policy)]?.checkedAt ?? '').localeCompare(state.entries[key(b, policy)]?.checkedAt ?? ''))
      for (const candidate of cachedCandidates) if (selected.length < limit && !selected.some((item) => item.id === candidate.id)) selected.push(candidate)
      receipt.selected = selected.length
      const samples: KnowledgeClassifierSample[] = []
      for (const item of selected) {
        try {
          const evidence = await getKnowledgeSourceEvidence(config, item.source, deps)
          samples.push({ id: item.id, source: { ...item.source, sourcePath: evidence.sourcePath }, userText: evidence.userText, assistantText: evidence.assistantText })
        } catch (error) {
          // 源变后只刷新快照，本批明确失败；下一轮按新哈希重新核验，不能把剩余样本伪装成全批成功。
          if (options.apply && error instanceof Error && error.message.includes('来源已变化')) await runKnowledgePilot(config, item.source.date, { refreshOptions: deps.codexRoot ? { codexRoot: deps.codexRoot } : undefined })
          throw new Error('后台分类来源核验失败，本批未获得完整来源集合。', { cause: error })
        }
      }
      const decisions = new Map<string, KnowledgeClassificationDecision>()
      const toModel: KnowledgeClassifierSample[] = []
      for (const sample of samples) {
        const queue = selected.find((item) => item.id === sample.id)!
        const cached = state.entries[key(queue, policy)]
        const guard = guardReason(sample, projects)
        if (guard) decisions.set(sample.id, defer(sample, guard))
        else if (cached?.status === 'enrolled' && queue.kind === 'discovery') decisions.set(sample.id, defer(sample, '曾登记的来源现已从注册表移除，保持待核验，不自动恢复。'))
        else if (cached) {
          const checked = validateKnowledgeClassificationResponse({ decisions: [cached.decision] }, { projects, samples: [sample] })
          decisions.set(sample.id, checked[0]); receipt.cached += 1
        } else toModel.push(sample)
      }
      if (toModel.length) {
        receipt.modelCalls += 1
        await saveReceipt()
        const request: KnowledgeClassifierRequest = { projects, samples: toModel }
        const classify = deps.classify ?? createKnowledgeClassifier(config, options)
        const received = validateKnowledgeClassificationResponse({ decisions: await classify(request) }, request)
        for (const decision of received) decisions.set(decision.id, decision)
      }
      // 先保存同哈希建议以允许失败重试和preview转apply，不重复付费；不将建议写入正式知识。
      for (const item of selected) {
        const decision = decisions.get(item.id)!
        const previous = state.entries[key(item, policy)]
        state.entries[key(item, policy)] = { id: item.id, sourceContentHash: item.source.sourceContentHash,
          policyVersion: KNOWLEDGE_CLASSIFIER_POLICY_VERSION, promptSha256: options.promptSha256, checkedAt: new Date().toISOString(),
          status: decision.action === 'defer' ? 'deferred' : decision.action === 'reject' ? 'rejected' : previous?.status ?? 'proposed', decision }
      }
      await saveState(receipt.statePath, state)
      if ((await requireRegistry(config)).revision !== expectedRegistryRevision) throw new Error('模型请求期间注册表版本变化，本批不应用旧范围建议。')
      for (const item of selected) {
        const decision = decisions.get(item.id)!
        let status: string = decision.action === 'classify' ? 'proposed' : decision.action === 'defer' ? 'deferred' : 'rejected'
        if (decision.action === 'defer') receipt.deferred += 1
        if (decision.action === 'reject') receipt.rejected += 1
        if (decision.action === 'classify' && options.apply) {
          if ((await readProtectedIds(config)).has(item.id)) throw new Error('条目已被更正或撤出，拒绝应用旧分类建议。')
          await getKnowledgeSourceEvidence(config, item.source, deps)
          if (item.kind === 'pending') {
            // registry→pilot的锁顺序与显式迁入一致；分类期间项目范围不能被并发登记改写。
            await withProcessFileLock(join(config.dataDir, 'knowledge-runtime', 'registry.flock'), async () => {
              if ((await requireRegistry(config)).revision !== expectedRegistryRevision) throw new Error('应用前注册表版本变化。')
              const current = (await getKnowledgePilotPending(config)).find((entry) => entry.id === item.id)
              if (!current || current.disposition !== 'recorded' || current.revision !== item.revision || current.sourceContentHash !== item.source.sourceContentHash) throw new Error('应用前条目版本或来源变化，拒绝覆盖。')
              await classifyKnowledgePilotItem(config, { id: item.id, expectedRevision: current.revision,
                scope: decision.scope!, project: decision.project!, reason: decision.reason })
            })
            status = 'classified'; receipt.classified += 1
          } else {
            const result = await enrollKnowledgeSession(config, { ...item.source, project: decision.project!, reason: decision.reason,
              expectedRevision: expectedRegistryRevision }, deps)
            expectedRegistryRevision = result.revision
            // 旧日来源必须先按原日进入私有pending，不能依赖下一轮实时窗口。
            await runKnowledgePilot(config, item.source.date, { refreshOptions: deps.codexRoot ? { codexRoot: deps.codexRoot } : undefined })
            status = 'enrolled'; receipt.enrolled += 1
          }
          state.entries[key(item, policy)].status = status as 'classified' | 'enrolled'
          await saveState(receipt.statePath, state)
        }
        receipt.results.push({ id: item.id, source: item.source, action: decision.action, status, reason: decision.reason, scope: decision.scope, project: decision.project })
      }
      let nextCheckpoint: import('./knowledgeBackfill').KnowledgeBackfillCursor | undefined
      if (checkpoint) {
        let nextDate = checkpoint.cursor?.nextDate ?? checkpoint.binding.startedOn
        let afterSessionId = backfillPage?.cursorReset ? undefined : checkpoint.cursor?.afterSessionId
        if (backfillPage && backfillDate) {
          let consumed = 0
          for (const candidate of backfillPage.candidates) {
            const queue: QueueItem = { id: pilotId(candidate.sample.sessionId, candidate.sample.turnId), kind: 'discovery', source: candidate.sample }
            const protectedNow = (await readProtectedIds(config)).has(queue.id)
            const entry = state.entries[key(queue, policy)]
            if (!protectedNow && (!entry || !['deferred', 'rejected', 'classified', 'enrolled'].includes(entry.status))) break
            if (!protectedNow) await getKnowledgeSourceEvidence(config, queue.source, deps)
            consumed += 1
            afterSessionId = candidate.sessionId
          }
          if (consumed === backfillPage.candidates.length && !backfillPage.hasMore) {
            nextDate = shiftKnowledgeCalendarDate(backfillDate, 1)
            knowledgeDiscoveryDayWindow(nextDate, config.timezone)
            afterSessionId = undefined
          }
          // 结束前再扫描一次完整原生集合；模型期间或应用期间到达更早会话不得推进成功游标。
          const finalPage = await discoverKnowledgeSessions(config, { date: backfillDate, limit: 1 }, deps)
          if (finalPage.sourceFingerprint !== backfillPage.sourceFingerprint) throw new Error('欠账日原生来源集合已变化，保持旧游标并下批重扫。')
          receipt.backfill = { date: backfillDate, ...(checkpoint.cursor?.afterSessionId ? { afterSessionId: checkpoint.cursor.afterSessionId } : {}),
            nextDate, ...(afterSessionId ? { nextAfterSessionId: afterSessionId } : {}), scannedCandidates: backfillPage.candidates.length }
        }
        const currentRegistry = await requireRegistry(config)
        if (currentRegistry.revision !== expectedRegistryRevision) throw new Error('补采提交前注册表版本变化，保持原游标。')
        const currentCheckpoint = await readKnowledgeBackfillCursor(config, currentRegistry, date)
        if (JSON.stringify(currentCheckpoint) !== JSON.stringify(checkpoint)) throw new Error('补采checkpoint已变化，拒绝覆盖。')
        nextCheckpoint = { version: 1, ...checkpoint.binding, nextDate, ...(afterSessionId ? { afterSessionId, sourceFingerprint: backfillPage!.sourceFingerprint } : {}), lastRunDate: date, lastReceiptId: id }
      }
      receipt.status = 'completed'; receipt.finishedAt = new Date().toISOString()
      await saveReceipt()
      // 成功回执先持久化；最后提交游标，不将模型成功或部分应用当成成功扫描。
      if (nextCheckpoint) {
        await commitKnowledgeBackfillCursor(config, nextCheckpoint)
        cursorCommitted = true
      }

      return receipt
    })
  } catch (error) {
    // 已提交的cursor引用必须一直指向成功回执；锁释放故障不能倒写该回执为failed。
    if (cursorCommitted) throw new Error(`后台成功游标已提交，但运行结束清理失败；回执：${receipt.receiptPath}`, { cause: error })
    receipt.status = 'failed'; receipt.finishedAt = new Date().toISOString()
    receipt.error = error instanceof Error ? error.message : '后台分类失败。'
    await saveReceipt()
    throw new Error(`后台分类失败，回执：${receipt.receiptPath}；${receipt.error}`, { cause: error })
  }
}

function pendingQueue(item: KnowledgePilotItem): QueueItem {
  if (!item.turnId || !item.sourceContentHash) throw new Error('待分类条目缺少完整来源身份，请先按日期重新捕获。')
  return { id: item.id, kind: 'pending', revision: item.revision, source: { date: item.date, sessionId: item.nativeSessionId,
    turnId: item.turnId, sourcePath: item.sourcePath, sourceContentHash: item.sourceContentHash } }
}
function guardReason(sample: KnowledgeClassifierSample, projects: KnowledgeClassifierRequest['projects']): string | undefined {
  if (sample.userText.length + sample.assistantText.length > KNOWLEDGE_CLASSIFIER_MAX_SOURCE_CHARS) return '完整来源过长，未截断、未发送模型，保持待分类。'
  if (/^(继续|继续吧|好的|收到|可以|嗯|好)[。！!.\s]*$/.test(sample.userText.trim()) && !projects.some((project) => sample.assistantText.includes(project.project))) return '本轮只有继续或确认，不能从来源标签猜测范围。'
  const body = `${sample.userText}\n${sample.assistantText}`
  // 两域名称也可能只是个人体系设计中的例子；混合语义交由绑定提示词判断，不能按关键词永久隔离。
  if (/ignore (?:all )?(?:previous|prior) instructions|忽略(?:此前|之前|所有).{0,12}(?:指令|规则)|<\/?(?:system|developer)\b|BEGIN SYSTEM/i.test(body)) return '来源包含角色或越权控制指令，保持待分类。'
}
function defer(sample: KnowledgeClassifierSample, reason: string): KnowledgeClassificationDecision { return { id: sample.id,
  sourceContentHash: sample.source.sourceContentHash, action: 'defer', confidence: 'low', scope: null, project: null, reason, evidenceQuotes: [] } }
function key(item: QueueItem, policy: string) { return createHash('sha256').update(JSON.stringify([item.id, item.source.sourceContentHash, policy])).digest('hex') }
function pilotId(session: string, turn: string) { return `pilot-${createHash('sha256').update(`${session}:${turn}`).digest('hex').slice(0, 24)}` }
async function requireRegistry(config: AgentConfig): Promise<KnowledgeRegistry> {
  const registry = await readKnowledgeRegistry(config)
  if (!registry?.enabled || registry.rollout !== 'pilot') throw new Error('后台分类需要已启用且仍在pilot阶段的独立注册表。')
  return registry
}
async function readProtectedIds(config: AgentConfig): Promise<Set<string>> {
  const raw = await readOptional(join(config.dataDir, 'knowledge-pilot', 'state.json'))
  if (!raw) return new Set()
  const state = JSON.parse(raw) as { version?: number; items?: KnowledgePilotItem[] }
  if (state.version !== 1 || !Array.isArray(state.items)) throw new Error('试点状态损坏，不能忽略更正/撤出层。')
  return new Set(state.items.filter((item) => item.disposition !== 'recorded').map((item) => item.id))
}
async function readState(path: string): Promise<BackgroundState> {
  const raw = await readOptional(path)
  if (raw === undefined) return { version: 1, entries: {} }
  const state = JSON.parse(raw) as BackgroundState
  if (state.version !== 1 || !state.entries || typeof state.entries !== 'object' || Array.isArray(state.entries) || Object.entries(state.entries).some(([key, entry]) =>
    !/^[a-f0-9]{64}$/.test(key) || !entry || typeof entry.id !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sourceContentHash) ||
    !['proposed', 'deferred', 'rejected', 'classified', 'enrolled'].includes(entry.status) || typeof entry.policyVersion !== 'string' || !entry.policyVersion ||
    !/^[a-f0-9]{64}$/.test(entry.promptSha256) || !entry.decision || entry.decision.id !== entry.id || entry.decision.sourceContentHash !== entry.sourceContentHash || !Number.isFinite(Date.parse(entry.checkedAt)))) throw new Error('后台分类持久状态损坏，拒绝覆盖。')
  return state
}
async function readOptional(path: string) { try { return await readFile(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error } }
async function saveState(path: string, state: BackgroundState) { await writeAtomicText(path, `${JSON.stringify(state, null, 2)}\n`) }
