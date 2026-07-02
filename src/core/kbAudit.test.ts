import { describe, expect, test } from 'vitest'
import {
  detectConflictCandidates,
  detectDuplicateCandidates,
  findMetadataIssues,
  renderKbAuditMarkdown,
  type KnowledgeRecord,
} from './kbAudit'

const baseRecord: KnowledgeRecord = {
  collection: 'apis',
  id: 'base',
  document: 'bbs-pc-web 登录接口请求头需要携带 token。',
  metadata: {
    project: 'bbs-pc-web',
    type: 'api',
    tags: '登录,token',
    date: '2026-06-11',
  },
}

describe('kbAudit', () => {
  test('finds missing required metadata and recommended traceability fields', () => {
    const issues = findMetadataIssues([
      {
        collection: 'notes',
        id: 'missing-fields',
        document: '一条来源不完整的记录。',
        metadata: {
          project: '通用',
        },
      },
    ])

    expect(issues).toEqual([
      {
        severity: 'high',
        recordId: 'missing-fields',
        collection: 'notes',
        missingRequired: ['type', 'tags', 'date'],
        missingRecommended: ['sourceType', 'sourceRef', 'confidence', 'status'],
      },
    ])
  })

  test('does not create per-record issues for missing future traceability fields only', () => {
    const issues = findMetadataIssues([baseRecord])

    expect(issues).toEqual([])
  })

  test('detects duplicate candidates with same project, type, tags, and similar text', () => {
    const duplicates = detectDuplicateCandidates([
      baseRecord,
      {
        collection: 'apis',
        id: 'same-login-rule',
        document: 'bbs-pc-web 登录 API 的请求头要带 token。',
        metadata: {
          project: 'bbs-pc-web',
          type: 'api',
          tags: '登录,token,鉴权',
          date: '2026-06-12',
        },
      },
      {
        collection: 'apis',
        id: 'other-project',
        document: 'deeptalk 登录接口请求头需要携带 token。',
        metadata: {
          project: 'deeptalk',
          type: 'api',
          tags: '登录,token',
          date: '2026-06-12',
        },
      },
    ])

    expect(duplicates).toHaveLength(1)
    expect(duplicates[0]).toMatchObject({
      severity: 'medium',
      recordIds: ['base', 'same-login-rule'],
      reason: expect.stringContaining('project/type 相同'),
    })
  })

  test('keeps broad generic-project records out of duplicate candidates unless they are very close', () => {
    const duplicates = detectDuplicateCandidates([
      {
        collection: 'decisions',
        id: 'colorbox-ai-current-capabilities-html-2026-06-10',
        document: 'Colorbox AI 当前能力包括 DSL 生成、组件匹配和 HTML 产物预览。',
        metadata: {
          project: '通用',
          type: 'decision',
          tags: 'colorbox-ai,MasterGo,DSL',
          date: '2026-06-10',
        },
      },
      {
        collection: 'decisions',
        id: 'odyssey-mastergo-ai-integration-tech-plan-2026-06-10',
        document: 'Odyssey 接入 MasterGo AI 需要设计导入入口、模板注册和 DSL 校验。',
        metadata: {
          project: '通用',
          type: 'decision',
          tags: 'odyssey-reborn,MasterGo,DSL',
          date: '2026-06-10',
        },
      },
    ])

    expect(duplicates).toEqual([])
  })

  test('does not flag different bug fixes in the same build area as duplicates', () => {
    const duplicates = detectDuplicateCandidates([
      {
        collection: 'bugs',
        id: 'hupu-post-detail-build-duplicate-types-react',
        document: 'tsc 报 React 组件不能当 JSX 使用，原因是 node_modules 里有多份 @types/react。',
        metadata: {
          project: 'hupu-post-detail',
          type: 'bug',
          tags: 'tsc,TS2786,@types/react,JSX,重复依赖,构建,build:component',
          date: '2026-06-04',
        },
      },
      {
        collection: 'bugs',
        id: 'hupu-post-detail-build-parse-path-stub',
        document: 'tsc 报 TS2688 Cannot find type definition file for parse-path，原因是 @types/parse-path 空 stub。',
        metadata: {
          project: 'hupu-post-detail',
          type: 'bug',
          tags: 'tsc,TS2688,parse-path,@types,stub,构建,build:component',
          date: '2026-06-04',
        },
      },
    ])

    expect(duplicates).toEqual([])
  })


  test('detects conservative conflict candidates', () => {
    const conflicts = detectConflictCandidates([
      {
        collection: 'decisions',
        id: 'db-prompt',
        document: 'deeptalk 提示词应该放数据库，便于后台动态修改。',
        metadata: {
          project: 'deeptalk',
          type: 'decision',
          tags: '提示词,存储',
          date: '2026-06-01',
        },
      },
      {
        collection: 'decisions',
        id: 'git-prompt',
        document: 'deeptalk 提示词应该放 Git 里的 markdown 文件，走 MR review。',
        metadata: {
          project: 'deeptalk',
          type: 'decision',
          tags: '提示词,存储,git',
          date: '2026-06-03',
        },
      },
    ])

    expect(conflicts).toEqual([
      {
        severity: 'high',
        recordIds: ['db-prompt', 'git-prompt'],
        topic: 'deeptalk / decision',
        reason: '同主题记录同时出现“数据库”和“Git”方案，需要确认最新决策。',
      },
    ])
  })

  test('does not flag unrelated records just because one mentions database and another mentions Git', () => {
    const conflicts = detectConflictCandidates([
      {
        collection: 'decisions',
        id: 'kb-chroma',
        document: '知识库使用 Chroma 向量数据库，通过 MCP 接入。',
        metadata: {
          project: '通用',
          type: 'decision',
          tags: 'chroma,mcp,知识库',
          date: '2026-06-03',
        },
      },
      {
        collection: 'decisions',
        id: 'branch-naming',
        document: 'Git 分支命名应保持短而扁平。',
        metadata: {
          project: '通用',
          type: 'decision',
          tags: 'git,branch,naming',
          date: '2026-06-11',
        },
      },
    ])

    expect(conflicts).toEqual([])
  })


  test('renders a readable Chinese health report with overview and suggestions', () => {
    const markdown = renderKbAuditMarkdown({
      generatedAt: '2026-06-11',
      records: [baseRecord],
      metadataIssues: [
        {
          severity: 'high',
          recordId: 'base',
          collection: 'apis',
          missingRequired: ['source'],
          missingRecommended: ['sourceRef'],
        },
      ],
      duplicateCandidates: [
        {
          severity: 'medium',
          recordIds: ['base', 'same-login-rule'],
          reason: 'project/type 相同，tags 有重叠，正文关键词相似。',
          suggestion: '建议后续合并为一条更完整的记录。',
        },
      ],
      conflictCandidates: [],
      staleCandidates: [],
      weakRecords: [],
    })

    expect(markdown).toContain('# 知识库体检报告')
    expect(markdown).toContain('本次扫描 1 条知识记录')
    expect(markdown).toContain('## 重复记录')
    expect(markdown).toContain('[中] base、same-login-rule')
    expect(markdown).toContain('当前动作：只读报告，不自动修改 Chroma。')
    expect(markdown).toContain('## 来源不完整')
  })
})
