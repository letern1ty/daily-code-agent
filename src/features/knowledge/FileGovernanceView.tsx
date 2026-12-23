import { useEffect, useState } from 'react'
import type { FileGovernancePage, FileScope, FileView } from '../../core/fileGovernanceDashboard'
import './file-governance.css'

const roles: Record<string, string> = { temporary: '过程件', work: '工作文件', delivery: '交付件', evidence: '证据', original: '原件', unclassified: '待归类' }
const states: Record<string, string> = { identified: '已登记', candidate: '待回收', quarantined: '已隔离', changed: '已变化', 'pending-quarantine': '隔离待恢复', 'pending-restore': '恢复待完成', 'pending-purge': '清除待恢复', restored: '已恢复', missing: '待核位置', discovered: '已发现', purged: '已清除',
  measured: '已计量', partial: '部分覆盖', excluded: '已排除', offline: '离线', open: '进行中', closed: '已收口', quarantine: '隔离', restore: '恢复', purge: '清除' }
const ruleNames = { generation: '生成与归档', closeout: '任务收口', periodic: '周期复核', protection: '保留条件' }
const tabs: Array<[FileView,string]> = [['coverage','空间与覆盖'],['assets','任务文件'],['receipts','回收记录']]
const filename = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path
function bytes(value: number | null) {
  if (value === null) return '未计量'
  const units = ['B','KiB','MiB','GiB','TiB']
  const unit = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)))
  return `${Number((value / 1024 ** unit).toFixed(2)).toLocaleString()} ${units[unit]}`
}
function date(value: string | null) {
  if (!value) return '未记录'
  const time = new Date(value)
  return Number.isNaN(time.valueOf()) ? value : time.toLocaleString('zh-CN', { hour12: false })
}
function CurrentConclusion({ id, title, scope }: { id: string; title: string; scope: FileScope }) {
  const [show, setShow] = useState(false)
  const [content, setContent] = useState('')
  useEffect(() => {
    if (!show) return
    const controller = new AbortController()
    void fetch(`/api/knowledge/items/${encodeURIComponent(id)}?${new URLSearchParams({ scope })}`, {signal: controller.signal})
      .then(async response => {
        if (!response.ok) throw new Error()
        const { record } = await response.json()
        if ((record.scope !== scope && record.scope !== 'shared') || record.id !== id || typeof record.text !== 'string') throw new Error()
        if (!controller.signal.aborted) setContent(record.text)
      }).catch(() => { if (!controller.signal.aborted) setContent('这条知识已变化或暂不可读。') })
    return () => controller.abort()
  }, [show, id, scope])
  return <div><button type="button" aria-expanded={show} onClick={() => {setContent(''); setShow(!show)}}>{title}</button>
    {show && <p className="fileConclusion" role="status">{content || '正在读取当前结论…'}</p>}</div>
}

export function FileGovernanceView({ route, onKnowledge }: { route: string; onKnowledge: (scope: FileScope) => void }) {
  const params = new URLSearchParams(route.split('?')[1] || '')
  const [scope, setScope] = useState<FileScope>(params.get('scope') === 'personal' || (route.startsWith('#knowledge-files') && params.get('scope') !== 'work') ? 'personal' : 'work')
  const [knowledge, setKnowledge] = useState(params.get('knowledge') || '')
  const [asset, setAsset] = useState(params.get('asset') || '')
  const [view, setView] = useState<FileView>(knowledge || asset ? 'assets' : 'coverage')
  const [draft, setDraft] = useState('')
  const [q, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [offset, setOffset] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const [result, setResult] = useState<{key: string; data?: FileGovernancePage; error?: string}>({key:''})
  const query = new URLSearchParams({scope,view,q,filter,offset:String(offset)})
  if (knowledge) query.set('knowledge', knowledge)
  if (asset) query.set('asset', asset)
  const url = '/api/knowledge/files?' + query
  const key = `${refresh}:${url}`
  useEffect(() => {
    const controller = new AbortController()
    void fetch(url, {signal: controller.signal}).then(async response => {
      const value = await response.json()
      if (!response.ok) throw new Error(value.message || '文件索引暂不可用。')
      if (value.scope !== scope || !value.counts || !Array.isArray(value.assets) || !Array.isArray(value.coverage) || !Array.isArray(value.receipts)) throw new Error('文件索引格式不完整。')
      if (!controller.signal.aborted) {
        if (offset && value.total <= offset) setOffset(0)
        else setResult({key, data: value})
      }
    }).catch((err: unknown) => { if (!controller.signal.aborted) setResult({key,error:err instanceof Error ? err.message : '文件索引暂不可用。'}) })
    return () => controller.abort()
  }, [key, url, scope, offset])
  const current = result.key === key ? result : undefined
  const data = current?.data
  function select(next: FileView, option = '') {
    setView(next); setFilter(option); setOffset(0); setDraft(''); setQuery(''); setKnowledge(''); setAsset('')
  }
  function find(id: string) { select('assets'); setAsset(id) }
  return <section className="knowledgeCurrent panel fileGovernance" aria-label="文件与知识总览">
    <header className="panelHeader knowledgeCurrentHeader">
      <div><h2>文件与知识总览</h2><p>{data ? `清单更新于 ${date(data.updatedAt)}` : '本机文件索引'}</p></div>
      <div className="knowledgeCurrentHeaderActions"><div className="knowledgeCurrentScope" role="group" aria-label="文件范围">
        {(['personal','work'] as const).map(s => <button key={s} type="button" aria-pressed={scope === s} onClick={() => {if (s !== scope) { select(view); setScope(s) }}}>{s === 'personal' ? '个人' : '工作'}</button>)}
      </div><button type="button" onClick={() => setRefresh(v => v+1)}>刷新</button></div>
    </header>
    <div className="knowledgeCurrentBody">
      <div className="fileSummary">
        {tabs.map(([tab,label]) => <button key={tab} type="button" aria-pressed={view === tab} onClick={() => select(tab)}>{label} <strong>{data?.counts[tab] ?? '…'}</strong></button>)}
        <button type="button" onClick={() => onKnowledge(scope)}>阅读当前知识</button>
      </div>
      {!current ? <p role="status">正在读取本机清单…</p> : null}
      {current?.error && <p className="knowledgeCurrentError" role="alert">{current.error}</p>}
      <form className="fileQuery" onSubmit={event => {event.preventDefault(); setOffset(0); setQuery(draft.trim())}}>
        <input aria-label="搜索文件治理清单" placeholder={view === 'assets' ? '搜索任务、项目、文件名或路径' : '搜索目录、路径或说明'} maxLength={300} value={draft} onChange={event => setDraft(event.target.value)} />
        {view === 'coverage' && <select aria-label="扫描覆盖状态" value={filter} onChange={event => {setFilter(event.target.value); setOffset(0)}}>
          <option value="">全部覆盖状态</option>{['measured','partial','discovered','excluded','offline'].map(v => <option key={v} value={v}>{states[v]}</option>)}
        </select>}
        {view === 'assets' && <select aria-label="文件类别或状态" value={filter} onChange={event => {setFilter(event.target.value); setOffset(0)}}>
          <option value="">全部文件</option><option value="same-content">同内容待复核</option>{Object.entries(roles).map(([v,label]) => <option key={v} value={v}>{label}</option>)}
          {['candidate','quarantined','restored','purged','missing','changed','pending-quarantine','pending-restore','pending-purge','open','closed'].map(v => <option key={v} value={v}>{states[v]}</option>)}
        </select>}
        <button type="submit">搜索</button>
        {(q || filter || knowledge || asset) && <button type="button" onClick={() => select(view)}>清除筛选</button>}
      </form>
      {knowledge && <p className="knowledgeCurrentHint">正在查看所选知识的关联文件。</p>}
      {data && <>
        {view === 'coverage' && <p className="fileMeta">各目录单独计量，嵌套目录的占用可能重叠。</p>}
        {view === 'assets' && <p className="fileMeta">{data.counts.tasks} 个任务 · {data.counts.unclassified} 项待归类 · {data.counts.sameContent} 项同内容待复核（{data.counts.sameContentGroups} 组） · {data.counts.candidates} 项待回收 · {data.counts.quarantined} 项已隔离</p>}
        {view === 'receipts' && <p className="fileMeta">隔离文件仍占磁盘。回执记录当次操作涉及的字节数。</p>}
        {data.knowledgeUnavailable && <p className="knowledgeCurrentNotice">部分知识来源暂不可读，当前引用可能不完整。</p>}
        <div className="fileRows">
          {data.coverage.map(row => <details key={row.id}><summary><span><strong>{row.label}</strong><small>{row.kind}{row.path && row.path !== row.label ? ' · ' + row.path : ''}</small></span><span>{bytes(row.allocatedBytes)}<small>{states[row.status] ?? row.status}</small></span></summary>
            <div className="fileRowBody"><p>{row.detail}</p>
              {row.capacityBytes != null && row.freeBytes != null && <p>容量 {bytes(row.capacityBytes)} · 可用 {bytes(row.freeBytes)}</p>}
              {row.previousAllocatedBytes != null && row.deltaBytes != null && <p>上次占用 {bytes(row.previousAllocatedBytes)}（{date(row.previousScannedAt ?? null)}） · {row.deltaBytes < 0 ? '减少' : '增加'} {bytes(Math.abs(row.deltaBytes))}</p>}
              <p>上次扫描 {date(row.scannedAt)} · {row.files === null ? '文件数未知' : `${row.files.toLocaleString()} 个文件`} · {row.errors === null ? '异常数未知' : `${row.errors} 项异常`}</p></div></details>)}
          {data.assets.map(row => <details key={row.id}><summary><span><strong>{filename(row.path)}</strong><small>{[row.project,row.task].filter(Boolean).join(' / ') || '归属待核'} · {roles[row.role] ?? row.role}</small></span>
            <span>{bytes(row.sizeBytes)}<small>{states[row.status] ?? row.status}</small></span></summary>
            <div className="fileRowBody"><dl><dt>原路径</dt><dd><code>{row.path}</code></dd><dt>保留或处置依据</dt><dd>{row.reason || '尚待核实'}</dd><dt>任务状态</dt><dd>{states[row.taskStatus] ?? row.taskStatus}</dd>
              <dt>登记时间</dt><dd>{date(row.updatedAt)}</dd>{row.sha256 && <><dt>版本 SHA-256</dt><dd><code>{row.sha256}</code></dd></>}
              {row.review && <><dt>同内容待复核</dt><dd>{row.review.reason}
                <div>{row.review.related.map(ref => <button type="button" key={ref.id} title={ref.path} onClick={() => find(ref.id)}>查看同内容文件 · {filename(ref.path)}</button>)}</div></dd></>}
              {row.versionHistory.length > 0 && <><dt>历史版本</dt><dd>{row.versionHistory.map((version, i) => <p key={i}>{date(version.registeredAt)} · {bytes(version.sizeBytes)}<br/><code>{version.sha256 || '未登记指纹'}</code></p>)}</dd></>}
              {row.references.length > 0 && <><dt>引用的文件</dt><dd>{row.references.map(ref => <button type="button" key={ref.id} onClick={() => find(ref.id)}>{filename(ref.path)}</button>)}</dd></>}
              {row.referencedBy.length > 0 && <><dt>被哪些文件引用</dt><dd>{row.referencedBy.map(ref => <button type="button" key={ref.id} onClick={() => find(ref.id)}>{filename(ref.path)}</button>)}</dd></>}
              <dt>关联知识</dt><dd>{row.knowledge.length ? row.knowledge.map(item => <CurrentConclusion key={item.id} scope={scope} id={item.id} title={item.title}/>) : '本范围暂无可读取的关联结论'}</dd></dl>
              {row.preview && <a href={`/api/knowledge/files/${encodeURIComponent(row.id)}/original?scope=${scope}`} target="_blank" rel="noreferrer">打开登记版本</a>}</div></details>)}
          {data.receipts.map(row => <details key={row.id}><summary><span><strong>{row.name}</strong><small>{date(row.at)}</small></span><span>{states[row.action] ?? row.action}<small>{bytes(row.bytes)}</small></span></summary>
            <div className="fileRowBody"><p>{row.reason}</p><code>{row.path}</code><p><button type="button" onClick={() => find(row.assetId)}>查看文件登记</button></p></div></details>)}
        </div>
        {!data.total && <p className="knowledgeCurrentEmpty">{view === 'coverage' && scope === 'work' && !data.counts.coverage
          ? '工作范围还没有独立盘点的目录。整台 Mac 的容量盘点可在“个人”范围查看。' : '当前范围和筛选条件下没有记录。'}</p>}
        {data.total > data.limit && <div className="knowledgeCurrentPager"><button type="button" disabled={offset===0} onClick={() => setOffset(Math.max(0,offset-data.limit))}>上一页</button>
          <span>第 {Math.floor(offset/data.limit)+1} / {Math.ceil(data.total/data.limit)} 页</span><button type="button" disabled={offset+data.limit >= data.total} onClick={() => setOffset(offset+data.limit)}>下一页</button></div>}
        <details className="fileRules"><summary>查看归档与回收规则</summary>{data.handbook &&
          <p><a href={`/api/knowledge/files/${encodeURIComponent(data.handbook.id)}/original?scope=${scope}`} target="_blank" rel="noreferrer">打开完整治理手册</a></p>}<dl>{(Object.keys(ruleNames) as Array<keyof typeof ruleNames>).map(k => <div key={k}><dt>{ruleNames[k]}</dt><dd>{data.rules[k]}</dd></div>)}</dl></details>
      </>}
    </div>
  </section>
}
