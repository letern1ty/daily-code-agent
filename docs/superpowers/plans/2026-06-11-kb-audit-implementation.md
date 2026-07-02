# Knowledge Base Audit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a read-only `kb:audit` CLI command that generates a Chinese knowledge base health report.

**Architecture:** Keep audit rules in pure TypeScript functions and keep Chroma access behind a small read-only SQLite adapter. The CLI reads Chroma metadata, generates a Markdown report under `.data/kb-audits`, and never writes to Chroma.

**Tech Stack:** TypeScript, Commander, Vitest, Node `child_process`, local `sqlite3` CLI.

---

### Task 1: Audit Core

**Files:**
- Create: `src/core/kbAudit.ts`
- Test: `src/core/kbAudit.test.ts`

- [ ] Write failing tests for metadata gaps, duplicate candidates, conflict candidates, and Markdown rendering.
- [ ] Run `npm test -- src/core/kbAudit.test.ts` and verify the tests fail because `kbAudit.ts` does not exist.
- [ ] Implement the minimal pure functions needed for the tests.
- [ ] Re-run `npm test -- src/core/kbAudit.test.ts` and verify they pass.

### Task 2: Chroma Read-Only Adapter

**Files:**
- Create: `src/core/chromaSqlite.ts`
- Test: `src/core/chromaSqlite.test.ts`

- [ ] Write failing tests for parsing `sqlite3 -json` output into audit records.
- [ ] Run `npm test -- src/core/chromaSqlite.test.ts` and verify failure.
- [ ] Implement read-only SQLite export helpers.
- [ ] Re-run `npm test -- src/core/chromaSqlite.test.ts` and verify success.

### Task 3: CLI Integration

**Files:**
- Modify: `src/cli.ts`

- [ ] Add `kb:audit` command with `--db`, `--out-dir`, and `--collection` options.
- [ ] Generate `.data/kb-audits/YYYY-MM-DD.md`.
- [ ] Print the generated report path.
- [ ] Run `npm test`, `npm run build`, and a real `npm run agent kb:audit`.

### Task 4: Documentation

**Files:**
- Modify: `docs/superpowers/specs/2026-06-11-kb-audit-design.md`

- [ ] Update the design with the final SQLite read-only approach.
- [ ] Confirm the design still says Chroma is never modified by the first version.

