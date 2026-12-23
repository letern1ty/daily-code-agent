import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import type { KnowledgeContextItem } from '../../core/knowledgeContext'
import { commonTags, lookupTag, type Facet } from './tagLookup'
import './knowledge-current.css'

type Scope = 'work' | 'personal'
interface Layer { name: string; status: string }
type Category = 'bug' | 'api' | 'decision' | 'guide' | 'todo' | 'note'
interface ReadingItem extends KnowledgeContextItem {
  presentation: { title: string; summary: string; category: Category; tags: string[] }
}
interface CatalogResponse {
  status: 'ready' | 'degraded'
  coverage: 'pilot-registry'
  scope: Scope
  total: number
  topics: { topic: string; count: number; categories: Facet[] }[]
  layers: Layer[]
  notice: string
}
interface ItemsResponse {
  status: 'ready' | 'degraded'
  coverage: 'pilot-registry'
  scope: Scope
  topic?: string
  total: number
  items: ReadingItem[]
  facets: { categories: Facet[]; tags: Facet[] }
  layers: Layer[]
  notice: string
  offset: number
  limit: number
}
interface DetailResponse {
  status: 'ready' | 'degraded'
  topic: string
  record: ReadingItem
  layers: Layer[]
  notice: string
}
const PAGE_SIZE = 20
const categoryLabels: Record<Category, string> = {
  bug: '问题排查', api: '接口资料', decision: '技术方案', guide: '使用指南', todo: '待办事项', note: '知识笔记',
}
const topicLabel = (topic: string) => topic === 'alert-agent' ? '告警分析 Agent' : topic === '通用' ? '通用知识' : topic
const verificationLabels: Record<KnowledgeContextItem['verification'], string> = {
  historical_reference: '历史参考',
  user_corrected: '用户更正',
  source_recorded: '来源记录',
  legacy_active_unverified: '旧记录未独立核验',
}

function validLayers(value: unknown): value is Layer[] {
  return Array.isArray(value) && value.every(layer => Boolean(layer) && typeof layer === 'object' &&
    typeof layer.name === 'string' && (layer.status === 'available' || layer.status === 'unavailable'))
}

function validItem(value: unknown, scope: Scope, topic?: string): value is ReadingItem {
  if (!value || typeof value !== 'object') return false
  const item = value as ReadingItem
  const presentation = item.presentation
  return typeof item.id === 'string' && typeof item.revision === 'string' &&
    typeof item.project === 'string' && Boolean(item.project.trim()) && (!topic || item.project === topic) &&
    (item.scope === scope || item.scope === 'shared') && typeof item.text === 'string' &&
    Object.hasOwn(verificationLabels, item.verification) && Boolean(item.source) &&
    (item.source.kind === 'pilot' || item.source.kind === 'chroma') && typeof item.source.id === 'string' &&
    Boolean(presentation) && typeof presentation.title === 'string' && Boolean(presentation.title.trim()) &&
    typeof presentation.summary === 'string' && Boolean(presentation.summary.trim()) &&
    Object.hasOwn(categoryLabels, presentation.category) && Array.isArray(presentation.tags) &&
    presentation.tags.every(tag => typeof tag === 'string' && Boolean(tag.trim())) &&
    new Set(presentation.tags).size === presentation.tags.length
}

function validFacets(value: unknown): value is ItemsResponse['facets'] {
  if (!value || typeof value !== 'object') return false
  const facets = value as ItemsResponse['facets']
  const valid = (items: unknown): items is Facet[] => Array.isArray(items) && items.every(item => Boolean(item) &&
    typeof item.value === 'string' && Boolean(item.value.trim()) && Number.isSafeInteger(item.count) && item.count >= 0) &&
    new Set(items.map(item => item.value)).size === items.length
  return valid(facets.categories) && facets.categories.every(item => Object.hasOwn(categoryLabels, item.value)) && valid(facets.tags)
}

async function readResponse(response: Response, detail = false): Promise<unknown> {
  if (!response.ok) {
    if (detail && response.status === 404) throw new Error('这条知识已撤出、发生变化或不在当前范围内，请刷新列表。')
    if (response.status === 503) throw new Error('知识来源暂时不可用，请稍后重试。')
    throw new Error(`读取失败（${response.status}），请稍后重试。`)
  }
  return response.json()
}

function SourceState({ status, layers }: { status: 'ready' | 'degraded'; layers: Layer[] }) {
  if (status !== 'degraded') return null
  const unavailable = layers.filter(layer => layer.status !== 'available')
    .map(layer => layer.name === 'pilot' ? '聊天记录' : layer.name === 'chroma' ? '旧知识库' : '部分知识来源')
  return <p className="knowledgeCurrentNotice" role="status">{unavailable.length ? [...new Set(unavailable)].join('、') : '部分知识来源'}暂不可用，当前仅展示可读取的内容，结果可能不完整。</p>
}

export function KnowledgeCurrentView({ initialScope = 'work' }: { initialScope?: Scope }) {
  const [scope, setScope] = useState<Scope>(initialScope)
  const [byProject, setByProject] = useState(false)
  const [topic, setTopic] = useState<string | null>(null)
  function changeScope(next: Scope) { setScope(next); setTopic(null) }

  return <section className="knowledgeCurrent panel" aria-label="当前知识（试点）" data-testid="knowledge-current">
    <div className="panelHeader knowledgeCurrentHeader">
      <div><h2>当前知识（试点）</h2><p>在当前范围内按标签查找，或进入项目查看知识。</p></div>
      <div className="knowledgeCurrentHeaderActions">
        <div className="knowledgeCurrentScope" role="group" aria-label="知识范围">
          <button type="button" aria-pressed={scope === 'work'} onClick={() => { if (scope !== 'work') changeScope('work') }}>工作</button>
          <button type="button" aria-pressed={scope === 'personal'} onClick={() => { if (scope !== 'personal') changeScope('personal') }}>个人</button>
        </div>
        <span className="knowledgeCurrentPill">试点中 · 尚未全局启用</span>
      </div>
    </div>
    <div className="knowledgeCurrentBody">
      <div className="knowledgeCurrentScope knowledgeEntry" role="group" aria-label="查找方式">
        <button type="button" aria-pressed={!byProject} onClick={() => { setByProject(false); setTopic(null) }}>按标签</button>
        <button type="button" aria-pressed={byProject} onClick={() => setByProject(true)}>按项目</button>
      </div>
      {!byProject ? <KnowledgeItems key={scope} scope={scope} /> :
        topic === null ? <KnowledgeCatalog key={scope} scope={scope} onSelect={setTopic} /> : <>
        <nav className="knowledgeCurrentBreadcrumb" aria-label="知识目录路径"><button type="button" onClick={() => setTopic(null)}>返回知识目录</button><span aria-hidden="true">/</span><strong>{topicLabel(topic)}</strong></nav>
        <KnowledgeItems key={`${scope}:${topic}`} scope={scope} topic={topic} />
      </>}
    </div>
  </section>
}

function useCatalog(scope: Scope) {
  const [version, setVersion] = useState(0)
  const [result, setResult] = useState<{ key: string; data?: CatalogResponse; error?: string }>({ key: '' })
  const requestKey = JSON.stringify([scope, version])
  useEffect(() => {
    const controller = new AbortController()
    void fetch(`/api/knowledge/catalog?${new URLSearchParams({ scope })}`, { signal: controller.signal }).then(response => readResponse(response))
      .then(value => {
        const data = value as CatalogResponse
        if (!data || (data.status !== 'ready' && data.status !== 'degraded') || data.coverage !== 'pilot-registry' || data.scope !== scope ||
          !Number.isSafeInteger(data.total) || data.total < 0 || !validLayers(data.layers) || !Array.isArray(data.topics) ||
          !data.topics.every(item => Boolean(item) && typeof item.topic === 'string' && Boolean(item.topic.trim()) &&
            Number.isSafeInteger(item.count) && item.count >= 0 && validFacets({ categories: item.categories, tags: [] }) &&
            item.categories.reduce((sum, category) => sum + category.count, 0) === item.count) ||
          new Set(data.topics.map(item => item.topic)).size !== data.topics.length ||
          data.topics.reduce((sum, item) => sum + item.count, 0) !== data.total) throw new Error('收到的知识目录不完整，请刷新重试。')
        if (!controller.signal.aborted) setResult({ key: requestKey, data })
      }).catch((cause: unknown) => {
        if (!controller.signal.aborted) setResult({ key: requestKey, error: cause instanceof Error ? cause.message : '知识目录读取失败。' })
      })
    return () => controller.abort()
  }, [scope, version, requestKey])
  const current = result.key === requestKey ? result : undefined
  return { current, reload: () => setVersion(value => value + 1) }
}

function KnowledgeCatalog({ scope, onSelect }: { scope: Scope; onSelect: (topic: string) => void }) {
  const { current, reload } = useCatalog(scope)
  const data = current?.data
  return <section className="knowledgeCurrentCatalog" aria-label="知识目录" aria-busy={!current}>
    <div className="knowledgeCurrentCatalogHeader"><div><h3>{scope === 'work' ? '工作知识目录' : '个人知识目录'}</h3><p>选择一个项目或主题进入</p></div><button type="button" className="knowledgeCurrentRefresh" aria-label="刷新目录" title="刷新目录" onClick={reload}><span aria-hidden="true">↻</span></button></div>
    {!current ? <p role="status">正在读取知识目录…</p> : null}
    {current?.error ? <div className="knowledgeCurrentError" role="alert"><p>{current.error}</p><button type="button" onClick={reload}>重试</button></div> : null}
    {data ? <><SourceState status={data.status} layers={data.layers} />
      <p className="knowledgeCurrentCount" role="status">{data.topics.length} 个项目或主题 · 共 {data.total} 条知识</p>
      {!data.topics.length ? <p className="knowledgeCurrentEmpty">这个范围暂时没有可展示的知识主题。</p> :
        <div className="knowledgeCurrentTopicGrid">{data.topics.map(item => <button type="button" className="knowledgeCurrentTopic" key={item.topic} onClick={() => onSelect(item.topic)} aria-label={`进入主题：${topicLabel(item.topic)}`}>
          <span className="knowledgeCurrentTopicTop"><strong>{topicLabel(item.topic)}</strong><span>{item.count} 条</span></span>
          <span className="knowledgeCurrentTopicTypes">{item.categories.filter(category => category.count > 0).map(category => <span key={category.value}>{categoryLabels[category.value as Category]} {category.count}</span>)}</span>
          <span className="knowledgeCurrentTopicEnter">查看主题知识 →</span>
        </button>)}</div>}
    </> : null}
  </section>
}

function TopicFilter({ scope, value, onChange }: { scope: Scope; value?: string; onChange: (value?: string) => void }) {
  const { current, reload } = useCatalog(scope)
  const topics = current?.data?.topics ?? []
  if (current?.error) return <button type="button" onClick={reload}>重新加载项目</button>
  return <label>项目或主题<select disabled={!current} value={value ?? ''} onChange={event => onChange(event.target.value || undefined)}>
    <option value="">{current ? '全部项目' : '正在读取项目…'}</option>
    {value && !topics.some(item => item.topic === value) ? <option value={value}>{topicLabel(value)}</option> : null}
    {topics.map(item => <option key={item.topic} value={item.topic}>{topicLabel(item.topic)}</option>)}
  </select>{current?.data?.status === 'degraded' ? '部分项目暂不可用' : null}</label>
}

function KnowledgeItems({ scope, topic: fixedTopic }: { scope: Scope; topic?: string }) {
  const [topicFilter, setTopicFilter] = useState<string>()
  const topic = fixedTopic ?? topicFilter
  const [draft, setDraft] = useState('')
  const [expanded, setExpanded] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [tag, setTag] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filterPanelId = useId()
  const filterToggleRef = useRef<HTMLButtonElement>(null)
  const [offset, setOffset] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listPosition = useRef({ page: 0, list: 0 })
  const navigationSequence = useRef(0)
  const pendingNavigationRef = useRef<{ id: string; nonce: number } | null>(null)
  const [pendingNavigation, setPendingNavigation] = useState<{ id: string; nonce: number } | null>(null)
  const [result, setResult] = useState<{ key: string; facetsKey?: string; data?: ItemsResponse; error?: string }>({ key: '' })
  const facetsKey = JSON.stringify([scope, topic, query])
  const requestKey = JSON.stringify([scope, topic, query, category, tag, offset, refresh])

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ scope, q: query, offset: String(offset), limit: String(PAGE_SIZE) })
    if (topic) params.set('topic', topic)
    if (category) params.set('category', category)
    if (tag) params.set('tag', tag)
    void fetch(`/api/knowledge/items?${params}`, { signal: controller.signal }).then(response => readResponse(response))
      .then(value => {
        const data = value as ItemsResponse
        if (!data || (data.status !== 'ready' && data.status !== 'degraded') || data.coverage !== 'pilot-registry' || data.scope !== scope ||
          data.topic !== topic || !Number.isSafeInteger(data.total) || data.total < 0 || data.offset !== offset ||
          data.limit !== PAGE_SIZE || !Array.isArray(data.items) || !data.items.every(item => validItem(item, scope, topic) &&
            (!category || item.presentation.category === category) && (!tag || item.presentation.tags.includes(tag))) ||
          !validLayers(data.layers) || !validFacets(data.facets)) throw new Error('收到的知识列表不完整，请刷新重试。')
        if (!controller.signal.aborted) setResult({ key: requestKey, facetsKey, data })
      }).catch((cause: unknown) => {
        if (!controller.signal.aborted) setResult({ key: requestKey, error: cause instanceof Error ? cause.message : '知识列表读取失败。' })
      })
    return () => controller.abort()
  }, [scope, topic, query, category, tag, offset, refresh, requestKey, facetsKey])

  const current = result.key === requestKey ? result : undefined
  const data = current?.data
  const active = data?.items.find(item => item.id === selectedId)
  const activeId = active?.id
  const loading = !current
  const facets = result.facetsKey === facetsKey ? result.data?.facets : undefined
  const lookup = lookupTag(draft, facets?.tags ?? [])
  const filterCount = Number(Boolean(category)) + Number(Boolean(topicFilter)) + Number(Boolean(fixedTopic && tag))
  function resetSelection() {
    setSelectedId(null)
    navigationSequence.current += 1
    pendingNavigationRef.current = null
    setPendingNavigation(null)
  }
  function submitQuery(text: string) {
    setDraft(text); setQuery(text); setOffset(0); resetSelection()
    setFiltersOpen(false); setExpanded(false); setRefresh(value => value + 1)
  }
  function search(event: FormEvent) {
    event.preventDefault()
    if (!lookup) return submitQuery(draft.trim())
    if (lookup.unique) chooseTag(lookup.unique.value)
    else inputRef.current?.focus()
  }
  function reload() { resetSelection(); setRefresh(value => value + 1) }
  function page(next: number) { resetSelection(); setOffset(next) }
  function filterCategory(value: string) { setCategory(value); setOffset(0); resetSelection() }
  function filterTag(value: string) { setTag(value); setOffset(0); resetSelection(); setExpanded(false) }
  function chooseTag(value: string) {
    filterTag(value)
    if (lookup) submitQuery(lookup.keyword)
  }
  function filterTopic(value?: string) { setTopicFilter(value); setOffset(0); resetSelection() }
  function clearFilters() { setTopicFilter(undefined); setCategory(''); setTag(''); submitQuery('') }
  function clearQuery() { setDraft(''); setQuery(''); setOffset(0); resetSelection(); setRefresh(value => value + 1) }
  function openDetail(id: string) {
    listPosition.current = { page: window.scrollY, list: listRef.current?.scrollTop ?? 0 }
    setSelectedId(id)
    navigationSequence.current += 1
    pendingNavigationRef.current = null
    setPendingNavigation(null)
    if (window.matchMedia('(max-width: 760px)').matches) {
      const navigation = { id, nonce: navigationSequence.current }
      pendingNavigationRef.current = navigation
      setPendingNavigation(navigation)
    }
  }
  function backToList() {
    const target = listRef.current?.querySelector<HTMLButtonElement>('.active .knowledgeCurrentOpen')
    resetSelection()
    requestAnimationFrame(() => {
      const list = listRef.current
      if (!list) return
      list.scrollTop = listPosition.current.list
      target?.focus({ preventScroll: true })
      window.scrollTo(0, listPosition.current.page)
    })
  }
  const navigateSettledDetail = useCallback((id: string, nonce: number) => {
    const pending = pendingNavigationRef.current
    if (!pending || pending.id !== id || pending.nonce !== nonce) return
    pendingNavigationRef.current = null
    setPendingNavigation(null)
    requestAnimationFrame(() => {
      if (navigationSequence.current === nonce && window.matchMedia('(max-width: 760px)').matches) {
        detailRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
      }
    })
  }, [])

  const tags = facets?.tags ?? []
  const visibleTags = lookup?.suggestions ?? (expanded ? tags : commonTags(tags, topic))
  const filtered = Boolean(query || category || tag || topicFilter)
  return <div className="knowledgeCurrentItems" aria-busy={loading}>
    <div className="knowledgeCurrentToolbar">
      <form className="knowledgeCurrentSearch" onSubmit={search}>
        <input ref={inputRef} aria-label="搜索当前知识" placeholder="输入 # 找标签，或搜索知识" value={draft}
          onChange={event => setDraft(event.target.value)} maxLength={200}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') { setDraft(query); setExpanded(false) }
            if (event.key === 'ArrowDown' && lookup && visibleTags.length) {
              event.preventDefault()
              event.currentTarget.closest('.knowledgeCurrentItems')?.querySelector<HTMLButtonElement>('.knowledgeTagChoices button')?.focus()
            }
          }} />
        <button type="submit">搜索</button>
      </form>
      <button type="button" ref={filterToggleRef} className="knowledgeCurrentFilterToggle" aria-expanded={filtersOpen} aria-controls={filterPanelId} onClick={() => setFiltersOpen(value => !value)}>筛选{filterCount ? <span className="knowledgeCurrentFilterCount">{filterCount}</span> : null}</button>
      <button type="button" className="knowledgeCurrentRefresh" aria-label="刷新当前知识" title="刷新当前知识" onClick={reload}><span aria-hidden="true">↻</span></button>
    </div>
    <div id={filterPanelId} hidden={!filtersOpen} className="knowledgeCurrentReadingFilters" aria-label="更多筛选" onKeyDown={event => { if (event.key === 'Escape') { setFiltersOpen(false); filterToggleRef.current?.focus() } }}>
      {!fixedTopic && filtersOpen ? <TopicFilter scope={scope} value={topicFilter} onChange={filterTopic} /> : null}
      <label>内容类型<select aria-label="内容类型" value={category} onChange={event => filterCategory(event.target.value)}>
        <option value="">全部类型</option>{Object.entries(categoryLabels).map(([value, label]) => {
          const count = !tag ? facets?.categories.find(item => item.value === value)?.count : undefined
          return <option key={value} value={value}>{label}{count === undefined ? '' : `（${count}）`}</option>
        })}
      </select></label>
      {fixedTopic ? <label>标签<select aria-label="知识标签" value={tag} onChange={event => filterTag(event.target.value)}>
        <option value="">全部标签</option>{tag && !facets?.tags.some(item => item.value === tag) ? <option value={tag}>{tag}</option> : null}
        {tags.map(item => <option key={item.value} value={item.value}>{item.value}{!category ? `（${item.count}）` : ''}</option>)}
      </select></label> : null}
    </div>
    {(!fixedTopic || lookup) && facets && (tags.length > 0 || lookup) ? <div className="knowledgeTagPanel">
      <div className="knowledgeTagHeading">
        <span>{lookup ? '匹配标签' : expanded ? '全部标签' : '常用标签'} · 单选{category ? '' : query ? ' · 数字为关键词范围内条数' : topic ? ' · 数字为项目内条数' : ' · 数字为范围内条数'}</span>
        {!lookup && (expanded || tags.length > visibleTags.length) ?
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : `全部标签（${tags.length}）`}</button> : null}
      </div>
      {lookup && !visibleTags.length ? <p className="knowledgeCurrentHint" role="status">
        {lookup.multiple ? '一次只能选择一个标签，其他条件可输入关键词。' :
          query ? '当前关键词下未找到该标签，可先移除已选的搜索条件。' : '当前可用标签中没有匹配项，去掉 # 可按文字搜索。'}
      </p> : null}
      <div className="knowledgeCurrentTags knowledgeTagChoices" role="group" aria-label="可选标签"
        onKeyDown={event => {
          if (event.key === 'Escape') { setDraft(query); setExpanded(false); inputRef.current?.focus() }
        }}>
        {visibleTags.map(item => <button type="button" key={item.value} aria-pressed={tag === item.value}
          className={tag === item.value ? 'active' : ''} onClick={() => {
            chooseTag(!lookup && tag === item.value ? '' : item.value)
            if (lookup || expanded) inputRef.current?.focus()
          }}>#{item.value}{!category && <span>{item.count}</span>}</button>)}
      </div>
    </div> : null}
    {filtered ? <div className="knowledgeCurrentAppliedFilters" aria-label="已选条件">
      {topicFilter ? <button type="button" aria-label="移除项目" onClick={() => filterTopic()}><span>{topicLabel(topicFilter)}</span><span aria-hidden="true">×</span></button> : null}
      {query ? <button type="button" aria-label={`移除搜索：${query}`} onClick={clearQuery}><span>搜索：{query}</span><span aria-hidden="true">×</span></button> : null}
      {category ? <button type="button" aria-label={`移除类型：${categoryLabels[category as Category]}`} onClick={() => filterCategory('')}><span>{categoryLabels[category as Category]}</span><span aria-hidden="true">×</span></button> : null}
      {tag ? <button type="button" aria-label={`移除标签：${tag}`} onClick={() => filterTag('')}><span>#{tag}</span><span aria-hidden="true">×</span></button> : null}
      <button type="button" className="knowledgeCurrentClearAll" onClick={clearFilters}>清除全部</button>
    </div> : null}
    {loading ? <p role="status">正在读取{scope === 'work' ? '工作' : '个人'}知识…</p> : null}
    {current?.error ? <div className="knowledgeCurrentError" role="alert"><p>{current.error}</p><button type="button" onClick={reload}>重试</button></div> : null}
    {data ? <>
      <SourceState status={data.status} layers={data.layers} />
      <p className="knowledgeCurrentCount" role="status">共 {data.total} 条{query ? '匹配知识' : '知识'} · 显示第 {data.items.length ? offset + 1 : 0}–{data.items.length ? offset + data.items.length : 0} 条</p>
      {!data.items.length ? <div className="knowledgeCurrentEmpty"><p>{data.status === 'degraded' ? '可读取的来源中暂无匹配知识。' : filtered ? '当前条件下没有结果，请调整标签或关键词。' : '试点范围内暂时没有可展示的知识。'}</p>
        {filtered ? <button type="button" onClick={clearFilters}>{fixedTopic ? '查看本主题全部知识' : '清除条件，查看全部知识'}</button> : null}</div> :
        <div className={`knowledgeCurrentColumns${active ? ' reading' : ''}`}>
          <div ref={listRef} className="knowledgeCurrentList" role="region" aria-label="当前知识列表" tabIndex={0}>
            {data.items.map(item => <article key={item.id} className={`knowledgeCurrentCard${activeId === item.id ? ' active' : ''}`}>
              <button type="button" className="knowledgeCurrentOpen" aria-pressed={activeId === item.id} onClick={() => openDetail(item.id)}>
                <span className="knowledgeCurrentCategory">{categoryLabels[item.presentation.category]}</span>
                <strong data-testid="knowledge-current-title">{item.presentation.title}</strong>
                <span className="knowledgeCurrentSummary">{item.presentation.summary}</span>
                <span className="knowledgeCurrentItemMeta">{topicLabel(item.project)} · {item.date ?? '日期未记录'} · {verificationLabels[item.verification]}</span>
              </button>
              <KnowledgeTags tags={item.presentation.tags} selectedTag={tag} onSelect={filterTag} />
            </article>)}
          </div>
          <div className={`knowledgeCurrentDetailSlot${activeId ? ' hasDetail' : ''}`} ref={detailRef}>
            {active ? <>
              <button type="button" className="knowledgeBack" onClick={backToList}>← 返回列表</button>
              <KnowledgeDetail key={`${requestKey}:${active.id}`} id={active.id} revision={active.revision} scope={scope} topic={active.project} onRefresh={reload} onTag={filterTag} selectedTag={tag}
                navigationNonce={pendingNavigation?.id === active.id ? pendingNavigation.nonce : undefined} onSettled={navigateSettledDetail} /></> :
              <div className="knowledgeCurrentDetail knowledgeCurrentEmpty">选择一条知识查看完整内容和来源。</div>}
          </div>
        </div>}
      <div className="knowledgeCurrentPager">
        <button type="button" disabled={offset === 0} onClick={() => page(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
        <span>第 {Math.floor(offset / PAGE_SIZE) + 1} 页</span>
        <button type="button" disabled={offset + PAGE_SIZE >= data.total} onClick={() => page(offset + PAGE_SIZE)}>下一页</button>
      </div>
    </> : null}
  </div>
}

function KnowledgeTags({ tags, selectedTag, onSelect }: { tags: string[]; selectedTag: string; onSelect: (tag: string) => void }) {
  return tags.length ? <div className="knowledgeCurrentTags" aria-label="知识标签列表">{tags.map(tag => <button type="button" key={tag} className={tag === selectedTag ? 'active' : ''} aria-label={`按标签筛选：${tag}`} aria-pressed={tag === selectedTag} onClick={() => onSelect(tag)}>#{tag}</button>)}</div> : null
}

function KnowledgeDetail({ id, revision, scope, topic, onRefresh, onTag, selectedTag, navigationNonce, onSettled }: {
  id: string; revision: string; scope: Scope; topic: string; onRefresh: () => void; onTag: (tag: string) => void; selectedTag: string
  navigationNonce?: number; onSettled: (id: string, nonce: number) => void
}) {
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{ version: number; data?: DetailResponse; error?: string }>({ version: -1 })
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ scope, topic })
    void fetch(`/api/knowledge/items/${encodeURIComponent(id)}?${params}`, { signal: controller.signal }).then(response => readResponse(response, true))
      .then(value => {
        const data = value as DetailResponse
        if (!data || (data.status !== 'ready' && data.status !== 'degraded') || data.topic !== topic || !validItem(data.record, scope, topic) ||
          data.record.id !== id || !validLayers(data.layers)) throw new Error('这条知识的详情暂时无法确认，请刷新列表。')
        if (data.record.revision !== revision) throw new Error('这条知识已更新，请刷新列表再查看。')
        if (!controller.signal.aborted) setResult({ version: retry, data })
      }).catch((cause: unknown) => {
        if (!controller.signal.aborted) setResult({ version: retry, error: cause instanceof Error ? cause.message : '知识详情读取失败。' })
      })
    return () => controller.abort()
  }, [id, revision, scope, topic, retry])
  const current = result.version === retry ? result : undefined
  const record = current?.data?.record
  const filesHref = '#knowledge-files?' + new URLSearchParams({ scope, knowledge: id })
  const settled = Boolean(current)
  useEffect(() => {
    if (settled && navigationNonce !== undefined) onSettled(id, navigationNonce)
  }, [settled, navigationNonce, id, onSettled])
  return <article className="knowledgeCurrentDetail" aria-label="当前知识详情" aria-busy={!current}>
    {!current ? <p role="status">正在读取最新详情…</p> : current.error ? <div className="knowledgeCurrentError" role="alert"><p>{current.error}</p><button type="button" onClick={() => setRetry(value => value + 1)}>重试详情</button><button type="button" onClick={onRefresh}>刷新列表</button></div> : null}
    {record && current?.data ? <>
      <div className="knowledgeCurrentDetailHeader"><span className="knowledgeCurrentCategory">{categoryLabels[record.presentation.category]}</span><span className="knowledgeCurrentVerification">{verificationLabels[record.verification]}</span></div>
      <h3 className="knowledgeCurrentDetailTitle">{record.presentation.title}</h3>
      <p className="knowledgeCurrentDetailSummary">{record.presentation.summary}</p>
      <KnowledgeTags tags={record.presentation.tags} selectedTag={selectedTag} onSelect={onTag} />
      <SourceState status={current.data.status} layers={current.data.layers} />
      {record.verification === 'historical_reference' ? <p className="knowledgeCurrentNotice">历史参考：范围已确认，当前情况仍需核实。</p> : null}
      {record.verification === 'legacy_active_unverified' ? <p className="knowledgeCurrentNotice">旧记录中的事实尚未独立核验。</p> : null}
      <div className="knowledgeCurrentText" data-testid="knowledge-current-text"><ReactMarkdown skipHtml>{record.text}</ReactMarkdown></div>
      <p><a href={filesHref} onClick={event => {
        if (window.location.hash === filesHref) {
          event.preventDefault()
          window.dispatchEvent(new Event('hashchange'))
        }
      }}>查看此知识关联的文件</a></p>
      <details className="knowledgeCurrentEvidence"><summary>来源与问题摘要</summary>
      {record.verification === 'source_recorded' ? <p className="knowledgeCurrentHint">内容来自聊天整理，完成或生效情况仍需结合原始证据核实。</p> : null}
      {record.goal ? <div className="knowledgeCurrentOriginal"><h4>问题摘要</h4><p>{record.goal}</p></div> : null}
      {!record.source.path ? <p className="knowledgeCurrentHint">当前记录未提供原聊天位置。</p> : null}
      <dl className="knowledgeCurrentSources"><dt>所属主题</dt><dd>{topicLabel(record.project)}</dd><dt>记录日期</dt><dd>{record.date ?? '未记录'}</dd><dt>来源</dt><dd>{record.source.kind === 'pilot' ? '聊天记录' : '旧知识库'}{record.source.collection ? ` · ${record.source.collection}` : ''}</dd>
        {record.source.path ? <><dt>来源位置</dt><dd>{record.source.path}{record.source.line ? `，第 ${record.source.line} 行` : ''}</dd></> : null}
        {record.scopeReview?.evidence.length ? <><dt>范围依据</dt><dd>{record.scopeReview.evidence.map((evidence, index) => <div key={`${evidence.path}:${index}`}>{evidence.path}{evidence.claim ? `：${evidence.claim}` : ''}</div>)}</dd></> : null}
      </dl>
      </details>
    </> : null}
  </article>
}
