# KB Hierarchy Browser Design

## Goal

Build a human-readable knowledge-base browser inside `daily-code-agent` that organizes hupu-kb content by layers instead of only showing dashboard metrics.

The selected direction is a three-pane layout:

- Left pane: directory tree.
- Middle pane: index list for the selected directory node.
- Right pane: detail reader for the selected item.

The module stays read-only in this phase. It can guide future cleanup and apply flows, but it must not write Chroma records directly.

## User Experience

The knowledge tab should feel like reading a maintained knowledge base:

1. Start from a stable directory rather than raw records.
2. Drill from broad categories to a focused list.
3. Open one record, memory file, health candidate, or operation and read it in a dedicated detail area.
4. Keep context visible while reading, so the user always knows which project/type/problem area they are inside.

## Directory Model

The left pane groups data into first-level sections:

- `Projects`: derived from Chroma `metadata.project`, sorted by record count.
- `Collections`: fixed order `notes`, `decisions`, `bugs`, `apis`, `todos`.
- `Types`: derived from Chroma `metadata.type`.
- `Health`: metadata issues, duplicate candidates, conflict candidates, stale candidates, weak records.
- `Memory`: Markdown core memories from `~/.hupu-kb` and `/Users/litianyu/code/kb-dashboard.md`.
- `Operations`: recent `operations.jsonl` entries.

Each directory node has:

- `id`: stable string.
- `kind`: project / collection / type / health / memory / operations / overview.
- `label`: display name.
- `count`: item count.
- `status`: normal / warn / missing where applicable.

## Index Pane

The middle pane displays items for the selected directory node.

For project, collection, and type nodes:

- Show matching record summaries.
- Each row shows collection, project, date, id, and a short document excerpt.

For health nodes:

- Show health candidates.
- Rows include severity, candidate id, reason, and suggestion when available.

For memory nodes:

- Show memory files and their status.

For operations:

- Show recent operation entries with timestamp, action, result, risk, summary.

The index pane should also include compact context chips such as current node count, loaded count, and active kind.

## Detail Pane

The right pane is a reader, not just a card.

For Chroma records:

- Title: record id.
- Metadata: project, type, tags, date, collection.
- Body: document excerpt/body available from Dashboard API.
- Related context: same project/type records from the current loaded set.

For health candidates:

- Severity.
- Involved record ids.
- Reason.
- Suggested action.
- Link-like controls to focus involved records if loaded.

For memory files:

- Label, path, exists/missing status, updated time.
- Later phase can add file preview; first implementation can show path and status.

For operations:

- Summary.
- Timestamp, action, risk, result.
- Record ids and files.

## Data Flow

Reuse `/api/kb/status` as the primary endpoint.

Extend or normalize the returned data in the frontend:

- `collections` -> collection directory nodes.
- `types` -> type directory nodes.
- `projects` -> project directory nodes.
- `records` -> index and detail records.
- `healthDetails` -> health index/detail items.
- `markdownMemories` -> memory nodes/items.
- `operations` -> operation nodes/items.

Do not add new write endpoints for this phase.

## Component Boundaries

Keep the module split inside `App.tsx` for now, but with clear local components:

- `KbHierarchyBrowser`: owns selected directory node and selected item.
- `KbDirectoryPane`: renders the left directory.
- `KbIndexPane`: renders the middle index list.
- `KbDetailPane`: renders the right detail reader.
- Small helpers for building directory nodes, index items, and detail view models.

If the component grows beyond comfortable size, move the knowledge-browser helpers into `src/core/kbDashboard.ts` or a new `src/core/kbHierarchy.ts`.

## Visual Rules

- Keep dense operational styling; no marketing layout.
- Three columns on desktop.
- Stack panes vertically below 900px.
- Use buttons for clickable rows with hover, active, and pressed feedback.
- Keep text clamped in index rows but readable in detail pane.
- Preserve existing color language and 8px radius cards.

## Error Handling

- If Dashboard API fails, keep the knowledge tab visible and show the existing unavailable state.
- If a directory node has zero items, show an empty state in index and detail panes.
- If a selected item disappears after refresh, fall back to the first available item in the selected directory, then to overview.

## Testing

Add or update tests for pure helpers where practical:

- Directory node construction.
- Index item filtering for project/collection/type.
- Health candidate normalization.

Manual/browser verification:

- Open `http://127.0.0.1:5174/`.
- Switch to knowledge tab.
- Select a project directory node, then an index record.
- Select a collection node.
- Select duplicate health node.
- Select operations.
- Confirm detail pane changes and browser console has no errors.

## Acceptance Criteria

- The knowledge tab presents a visible three-pane hierarchy browser.
- A user can navigate from directory -> index -> detail without losing context.
- Project, collection, type, health, memory, and operations are all represented.
- Existing dashboard metrics remain available as an overview above or around the hierarchy.
- The module remains read-only.
- `npm test`, `npm run build`, and `npm run lint` pass.
