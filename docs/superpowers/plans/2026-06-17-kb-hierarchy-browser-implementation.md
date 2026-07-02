# KB Hierarchy Browser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a three-pane human-readable knowledge-base browser in the `daily-code-agent` knowledge tab.

**Architecture:** Reuse the existing `/api/kb/status` payload and normalize it in frontend helper functions. Keep the implementation in `App.tsx` and `App.css` for this pass, with small local components for directory, index, and detail panes. Keep the module read-only.

**Tech Stack:** React 19, TypeScript, Vite, Express API, existing Chroma SQLite dashboard data.

---

### Task 1: Add Knowledge Hierarchy View Models

**Files:**
- Modify: `/Users/litianyu/code/daily-code-agent/src/App.tsx`

- [ ] **Step 1: Add hierarchy types near the existing KB dashboard types**

Add:

```ts
type KbDirectoryKind = 'overview' | 'project' | 'collection' | 'type' | 'health' | 'memory' | 'operations'
type KbIndexKind = 'record' | 'health' | 'memory' | 'operation' | 'overview'

interface KbDirectoryNode {
  id: string
  kind: KbDirectoryKind
  label: string
  count: number
  status?: 'normal' | 'warn' | 'missing'
}

interface KbIndexItem {
  id: string
  kind: KbIndexKind
  title: string
  subtitle: string
  excerpt: string
  status?: 'normal' | 'warn' | 'missing'
  record?: KbRecordSummary
  health?: { severity: string; detail: string; recordIds: string[] }
  memory?: KbDashboardData['markdownMemories'][number]
  operation?: KbOperationEntry
}
```

- [ ] **Step 2: Add helper functions**

Add functions:

```ts
function buildKbDirectoryNodes(dashboard: KbDashboardData | null): KbDirectoryNode[] {
  if (!dashboard) return [{ id: 'overview', kind: 'overview', label: '总览', count: 0 }]
  return [
    { id: 'overview', kind: 'overview', label: '总览', count: dashboard.totalRecords },
    ...dashboard.projects.slice(0, 12).map((project) => ({
      id: `project:${project.project}`,
      kind: 'project' as const,
      label: project.project,
      count: project.total,
      status: project.hasMemoryFile ? 'normal' as const : 'missing' as const,
    })),
    ...dashboard.collections.map((collection) => ({
      id: `collection:${collection.collection}`,
      kind: 'collection' as const,
      label: collection.collection,
      count: collection.count,
    })),
    ...dashboard.types.map((type) => ({
      id: `type:${type.type}`,
      kind: 'type' as const,
      label: type.type,
      count: type.count,
    })),
    { id: 'health:duplicateCandidates', kind: 'health', label: '重复候选', count: dashboard.health.duplicateCandidates, status: dashboard.health.duplicateCandidates ? 'warn' : 'normal' },
    { id: 'health:metadataIssues', kind: 'health', label: 'Metadata', count: dashboard.health.metadataIssues, status: dashboard.health.metadataIssues ? 'warn' : 'normal' },
    { id: 'health:conflictCandidates', kind: 'health', label: '冲突候选', count: dashboard.health.conflictCandidates, status: dashboard.health.conflictCandidates ? 'warn' : 'normal' },
    { id: 'health:staleCandidates', kind: 'health', label: '过期候选', count: dashboard.health.staleCandidates, status: dashboard.health.staleCandidates ? 'warn' : 'normal' },
    { id: 'health:weakRecords', kind: 'health', label: '弱记录', count: dashboard.health.weakRecords, status: dashboard.health.weakRecords ? 'warn' : 'normal' },
    { id: 'memory:all', kind: 'memory', label: '核心记忆', count: dashboard.markdownMemories.length },
    { id: 'operations:recent', kind: 'operations', label: '操作日志', count: dashboard.operations.length },
  ]
}
```

- [ ] **Step 3: Run build**

Run: `npm run build`

Expected: TypeScript compiles.

### Task 2: Build Index Item Normalization

**Files:**
- Modify: `/Users/litianyu/code/daily-code-agent/src/App.tsx`

- [ ] **Step 1: Add `buildKbIndexItems`**

Implement filtering for directory nodes:

```ts
function buildKbIndexItems(dashboard: KbDashboardData | null, node: KbDirectoryNode | undefined): KbIndexItem[] {
  if (!dashboard || !node) return []
  if (node.kind === 'overview') {
    return dashboard.recentRecords.map(recordToIndexItem)
  }
  if (node.kind === 'project') {
    return dashboard.records.filter((record) => metadataValue(record.metadata, 'project') === node.label).map(recordToIndexItem)
  }
  if (node.kind === 'collection') {
    return dashboard.records.filter((record) => record.collection === node.label).map(recordToIndexItem)
  }
  if (node.kind === 'type') {
    return dashboard.records.filter((record) => metadataValue(record.metadata, 'type') === node.label).map(recordToIndexItem)
  }
  if (node.kind === 'memory') {
    return dashboard.markdownMemories.map((memory) => ({
      id: `memory:${memory.path}`,
      kind: 'memory',
      title: memory.label,
      subtitle: memory.exists ? '文件存在' : '文件缺失',
      excerpt: memory.path,
      status: memory.exists ? 'normal' : 'missing',
      memory,
    }))
  }
  if (node.kind === 'operations') {
    return dashboard.operations.map((operation) => ({
      id: `operation:${operation.id}`,
      kind: 'operation',
      title: operation.action,
      subtitle: `${formatDateTime(operation.timestamp)} · ${operation.result}`,
      excerpt: operation.summary,
      status: operation.result === 'success' ? 'normal' : 'warn',
      operation,
    }))
  }
  return getKbHealthIndexItems(dashboard, node.id)
}
```

- [ ] **Step 2: Add helper mappers**

Add:

```ts
function recordToIndexItem(record: KbRecordSummary): KbIndexItem {
  return {
    id: `record:${record.collection}:${record.id}`,
    kind: 'record',
    title: record.id,
    subtitle: `${record.collection} · ${metadataValue(record.metadata, 'project')} · ${metadataValue(record.metadata, 'date')}`,
    excerpt: record.document,
    record,
  }
}
```

- [ ] **Step 3: Add health mapper**

Add `getKbHealthIndexItems` that maps each health detail type into `KbIndexItem`.

- [ ] **Step 4: Run build**

Run: `npm run build`

Expected: build passes.

### Task 3: Render Three-Pane Browser

**Files:**
- Modify: `/Users/litianyu/code/daily-code-agent/src/App.tsx`

- [ ] **Step 1: Add `KbHierarchyBrowser` component**

State:

```ts
const nodes = useMemo(() => buildKbDirectoryNodes(dashboard), [dashboard])
const [selectedNodeId, setSelectedNodeId] = useState('overview')
const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? nodes[0]
const indexItems = useMemo(() => buildKbIndexItems(dashboard, selectedNode), [dashboard, selectedNode])
const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
const selectedItem = indexItems.find((item) => item.id === selectedItemId) ?? indexItems[0]
```

- [ ] **Step 2: Render panes**

Add:

```tsx
<section className="kbHierarchy panel" aria-label="知识库分层浏览">
  <KbDirectoryPane nodes={nodes} selectedNodeId={selectedNode.id} onSelect={setSelectedNodeId} />
  <KbIndexPane node={selectedNode} items={indexItems} selectedItemId={selectedItem?.id ?? ''} onSelect={setSelectedItemId} />
  <KbDetailPane item={selectedItem} dashboard={dashboard} />
</section>
```

- [ ] **Step 3: Place component below `KbDashboardPanel` in knowledge tab**

In the knowledge page:

```tsx
<KbDashboardPanel dashboard={kbDashboard} error={kbDashboardError} />
<KbHierarchyBrowser dashboard={kbDashboard} />
```

### Task 4: Detail Pane Renderers

**Files:**
- Modify: `/Users/litianyu/code/daily-code-agent/src/App.tsx`

- [ ] **Step 1: Implement record detail**

Display id, metadata chips, body, and related loaded records by same project/type.

- [ ] **Step 2: Implement health detail**

Display severity, involved ids, reason/suggestion, and a short note that this is a read-only candidate.

- [ ] **Step 3: Implement memory detail**

Display status, path, updated time.

- [ ] **Step 4: Implement operation detail**

Display summary, action/result/risk/timestamp, record ids, and files.

### Task 5: Styling

**Files:**
- Modify: `/Users/litianyu/code/daily-code-agent/src/App.css`

- [ ] **Step 1: Add desktop three-column layout**

CSS:

```css
.kbHierarchy {
  display: grid;
  grid-template-columns: minmax(220px, 0.75fr) minmax(300px, 1fr) minmax(380px, 1.35fr);
  gap: 12px;
  padding: 12px;
}
```

- [ ] **Step 2: Add pane, row, and active styles**

Add classes for `.kbDirectoryPane`, `.kbIndexPane`, `.kbDetailPane`, `.kbDirectoryRow`, `.kbIndexRow`, `.kbDetailMeta`, `.kbDetailBody`, `.kbRelatedList`.

- [ ] **Step 3: Add mobile layout**

In existing `@media (max-width: 900px)`, set `.kbHierarchy { grid-template-columns: 1fr; }`.

### Task 6: Verification And Docs

**Files:**
- Modify: `/Users/litianyu/code/kb-dashboard.md`
- Modify: `/Users/litianyu/.hupu-kb/projects/daily-code-agent.md`
- Modify: `/Users/litianyu/.hupu-kb/daily/2026-06-17.md`
- Modify: `/Users/litianyu/.hupu-kb/operations.jsonl`

- [ ] **Step 1: Run verification**

Run:

```bash
npm test
npm run build
npm run lint
```

Expected: all pass.

- [ ] **Step 2: Browser verification**

Open `http://127.0.0.1:5174/`, select knowledge tab, click:

- `通用` project node.
- `notes` collection node.
- `重复候选` health node.
- `操作日志` node.

Expected: middle index and right detail pane update with no console errors.

- [ ] **Step 3: Update knowledge docs**

Record that the hierarchy browser is implemented and remains read-only.

---

## Self-Review

- Spec coverage: directory, index, detail, data flow, visual rules, error handling, and testing are covered.
- Placeholder scan: no TBD/TODO placeholders are used.
- Type consistency: `KbDirectoryNode`, `KbIndexItem`, `KbRecordSummary`, and `KbOperationEntry` are used consistently.
