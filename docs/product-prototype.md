# Daily Code Agent v0.1 Product Prototype

## Positioning

Daily Code Agent is a local R&D daily-report assistant. It scans `/Users/litianyu/code`, understands code changes across projects, and generates a concise Markdown daily report at 21:00.

## Scope

- Scan every direct project folder under `/Users/litianyu/code`.
- Git projects use commits and uncommitted diffs.
- Non-git folders use file snapshots.
- Reports include committed and uncommitted work in the same clean body.
- Report copy is grouped by project and written as short task bullets.
- The report does not include overview, risks, key commits, file counts, or commit counts.
- OpenAI is used for wording and grouping when configured; deterministic fallback is available.

## Project Understanding

The agent creates a first-pass profile for every project from README, package metadata, local agent docs, directory names, and lightweight file structure. Profiles are stored as Markdown and can be edited later.

## XLSX Category Tags

The agent can read the supplied people/project investment workbook and extract simple tags from the header area. These tags describe high-level categories such as project investment, category support, and specific business areas. Tags are shown in the UI and included as context for report generation.

## Output

- Markdown report: `reports/YYYY-MM-DD.md`
- Raw run data: `.data/runs/YYYY-MM-DD.json`
- Project profiles: `profiles/<project>.md`
- XLSX tags: `tags/xlsx-categories.json`

## UI

The local web UI shows scan status, projects, extracted tags, and the latest report. It is designed for quick review and manual regeneration.
