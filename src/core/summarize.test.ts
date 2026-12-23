import { describe, expect, test } from 'vitest'
import type { AgentConfig } from './config'
import { isDeepSeekChat, normalizeProduced, summarizeWorkItems } from './summarize'
import type { WorkItem } from './types'
import { renderDailyMarkdown } from './renderMarkdown'

describe('summarizeWorkItems', () => {
  test('same requirement never merges company and personal progress', async () => {
    const items: WorkItem[] = [
      { project: 'company', requirement: '同名需求', progress: '公司页面完成联调', text: '公司页面完成联调', source: 'commit', confidence: 'high' },
      { project: 'personal', requirement: '同名需求', progress: '个人实验记录私有内容', text: '个人实验记录私有内容', source: 'commit', confidence: 'high' },
    ]
    const projects = [
      { name: 'company', path: '/work/company', kind: 'git' as const, category: 'work' as const },
      { name: 'personal', path: '/personal/personal', kind: 'git' as const, category: 'personal' as const },
    ]
    const result = await summarizeWorkItems(items, [], { llmApiKey: undefined, llmModel: 'demo' } as AgentConfig, projects)
    expect(result.items).toHaveLength(2)
    const markdown = renderDailyMarkdown({ date: '2026-10-19', items: result.items, tags: [], projectCategories: { company: 'work', personal: 'personal' } })
    const companySection = markdown.split('## company\n')[1]?.split('## personal（个人）')[0]
    expect(companySection).toContain('公司页面完成联调')
    expect(companySection).not.toContain('个人实验记录私有内容')
  })

  test('fallback summary retains direct source IDs when merging related changes', async () => {
    const result = await summarizeWorkItems([
      { project: 'demo', text: '完成页面入口调整', source: 'commit', confidence: 'high', requirement: '页面入口调整', sourceId: 'source-a', files: ['src/a.ts'] },
      { project: 'demo', text: '补充页面入口验证', source: 'commit', confidence: 'high', requirement: '页面入口调整', sourceId: 'source-b', files: ['src/b.ts'] },
    ], [], { llmApiKey: undefined, llmModel: 'demo' } as AgentConfig)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({ sourceIds: ['source-a', 'source-b'], sourceLinkMethod: 'direct' })
  })

  test('only enables DeepSeek-specific chat options for the official DeepSeek endpoint', () => {
    expect(isDeepSeekChat({ llmBaseUrl: 'https://api.deepseek.com', llmModel: 'deepseek-v4-flash' })).toBe(true)
    expect(isDeepSeekChat({ llmBaseUrl: 'https://api.openai.com/v1', llmModel: 'gpt-4.1-mini' })).toBe(false)
    expect(isDeepSeekChat({ llmBaseUrl: 'not-a-url', llmModel: 'deepseek-v4-flash' })).toBe(false)
  })

  test('fallback summary rewrites commit-like text into daily report items', async () => {
    const items: WorkItem[] = [
      {
        project: 'bbs-pc-web',
        text: '恢复 antd-mobile 的 transpileModules 配置',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'bbs-pc-web',
        text: '更新内容声明文本',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'devbup-afnews-fed',
        text: '更新内容标注选项文本',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'devbup-afnews-fed',
        text: '新闻发布表单新增内容标注(containsAi)字段',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'hupu-post-detail',
        text: '1.4.13-1',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'hupu-post-detail',
        text: '添加 CLAUDE.md 项目说明',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'bbs-detailapp-opg',
        text: '升级 post-detail 至 1.4.13-1 修正内容标注文案，并补充 CLAUDE.md',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'bbs-pceditor-web',
        text: '帖子内容声明功能及类型按钮顺序优化',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'devbup-afnews-fed',
        text: '将内容标注下拉提取为 ContainsAiSelect 公共组件',
        source: 'commit',
        confidence: 'high',
      },
      {
        project: 'a-share-floating-widget',
        text: '调整__tests__相关内容',
        source: 'snapshot_diff',
        confidence: 'medium',
      },
      {
        project: 'devbup-afnews-fed',
        text: '调整pages相关代码',
        source: 'uncommitted_diff',
        confidence: 'medium',
      },
    ]

    const result = await summarizeWorkItems(items, [], { llmApiKey: undefined } as AgentConfig)

    expect(result.tokenUsage?.source).toBe('estimated')
    expect(result.tokenUsage?.totalTokens).toBeGreaterThan(0)
    expect(result.items.map((item) => ({ requirement: item.requirement, progress: item.progress }))).toEqual([
      { requirement: '内容声明组件', progress: '恢复 antd-mobile 的 transpileModules 配置，更新内容声明文本' },
      { requirement: '新闻内容标注', progress: '更新内容标注选项文本，新闻发布表单新增内容标注(containsAi)字段，将内容标注下拉提取为 ContainsAiSelect 公共组件' },
      { requirement: '帖子详情标注', progress: '升级 post-detail 至 1.4.13-1 修正内容标注文案' },
      { requirement: '发帖内容声明', progress: '帖子内容声明功能及类型按钮顺序优化' },
      { requirement: '测试补充', progress: '调整__tests__相关内容' },
      { requirement: '页面功能开发', progress: '调整pages相关代码' },
    ])
  })

  test('fallback summary groups work by concrete requirement progress', async () => {
    const items: WorkItem[] = [
      {
        project: 'iceberg',
        text: 'include ai projects in activity center',
        source: 'commit',
        confidence: 'high',
        files: ['src/api/project/activity-list.ts', 'tests/project-activity-list.test.ts'],
      },
      {
        project: 'odyssey-reborn',
        text: 'support ai projects in activity center',
        source: 'commit',
        confidence: 'high',
        files: ['packages/colorbox-editor/src/pages/ai-code/types.ts'],
      },
      {
        project: 'colorbox-ai',
        text: 'MasterGo 设计稿 -> Colorbox 组件显式匹配管线',
        source: 'commit',
        confidence: 'high',
        files: ['src/mastergo-match/matcher.ts'],
      },
      {
        project: 'odyssey-reborn',
        text: 'MasterGo 设计稿组件匹配导入（编辑器入口）',
        source: 'commit',
        confidence: 'high',
        files: ['packages/colorbox-editor/src/pages/components/mastergo-import/MasterGoImportModal.tsx'],
      },
    ]

    const result = await summarizeWorkItems(items, [], { llmApiKey: undefined } as AgentConfig)

    expect(result.tokenUsage?.source).toBe('estimated')
    expect(result.items.map((item) => ({ requirement: item.requirement, progress: item.progress }))).toEqual([
      {
        requirement: '活动中心 AI 项目接入',
        progress: 'include ai projects in activity center，support ai projects in activity center',
      },
      {
        requirement: 'MasterGo 组件匹配导入',
        progress: 'MasterGo 设计稿 -> Colorbox 组件显式匹配管线，MasterGo 设计稿组件匹配导入（编辑器入口）',
      },
    ])
  })

  test('fallback summary rewrites english infrastructure and content label commits', async () => {
    const items: WorkItem[] = [
      {
        project: 'devbup-afnews-fed',
        text: 'restrict content label to video news',
        source: 'commit',
        confidence: 'high',
        module: 'component',
        files: ['src/component/ImageText/index.tsx'],
      },
      {
        project: 'iceberg',
        text: 'configure pnpm install',
        source: 'commit',
        confidence: 'high',
        module: '项目',
        files: ['.npmrc', 'pnpm-workspace.yaml'],
      },
    ]

    const result = await summarizeWorkItems(items, [], { llmApiKey: undefined } as AgentConfig)

    expect(result.items.map((item) => ({ requirement: item.requirement, progress: item.progress, module: item.module }))).toEqual([
      {
        requirement: '视频新闻内容标注',
        progress: 'restrict content label to video news',
        module: '内容标注',
      },
      {
        requirement: 'pnpm 安装配置',
        progress: 'configure pnpm install',
        module: '依赖配置',
      },
    ])
  })

  test('rewrites parroted "未提交改动涉及 N 个文件" placeholder into an honest thin-evidence sentence', async () => {
    const items: WorkItem[] = [
      {
        project: 'bbs-passport-fed',
        text: '未提交改动涉及 6 个文件（hooks）',
        source: 'uncommitted_diff',
        confidence: 'medium',
        module: 'hooks',
        files: ['src/hooks/useCaptcha.ts', 'src/hooks/useLogin.ts'],
      },
    ]

    const result = await summarizeWorkItems(items, [], { llmApiKey: undefined } as AgentConfig)

    expect(result.items).toHaveLength(1)
    expect(result.items[0].progress).not.toMatch(/^未提交改动涉及/)
    expect(result.items[0].progress).toContain('hooks')
  })

  test('fallback marks heavily-touched or high-signal work as importance high, routine work as normal', async () => {
    const items: WorkItem[] = [
      {
        project: 'bbs-passport-fed',
        text: '重构 PC 阿里云无痕验证码初始化流程',
        source: 'commit',
        confidence: 'high',
        files: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'],
      },
      {
        project: 'iceberg',
        text: 'configure pnpm install',
        source: 'commit',
        confidence: 'high',
        module: '项目',
        files: ['.npmrc'],
      },
    ]

    const result = await summarizeWorkItems(items, [], { llmApiKey: undefined } as AgentConfig)

    const byRequirement = Object.fromEntries(result.items.map((item) => [item.requirement, item.importance]))
    expect(byRequirement['bbs-passport-fed']).toBe('high')
    expect(byRequirement['pnpm 安装配置']).toBe('normal')
  })

  test('summarizes code items and QA items through independent budgets so a large QA batch cannot crowd out code work', async () => {
    const codeItems: WorkItem[] = [
      {
        project: 'iceberg',
        text: '活动中心新增已发布/暂未发布状态筛选',
        source: 'commit',
        confidence: 'high',
        files: ['src/api/activity-list.ts'],
      },
    ]
    // 模拟一天里 QA 记录远多于代码改动的情况（真实场景里出现过 65 条 QA vs 8 条代码）。
    const qaItems: WorkItem[] = Array.from({ length: 20 }, (_, index) => ({
      project: 'claude-code',
      text: `确定第 ${index} 个不相关的技术决策`,
      source: 'qa' as const,
      confidence: 'medium' as const,
      module: '问答记录',
    }))

    const result = await summarizeWorkItems([...codeItems, ...qaItems], [], { llmApiKey: undefined } as AgentConfig)

    expect(result.items.some((item) => item.project === 'iceberg')).toBe(true)
    expect(result.items.some((item) => item.project === 'claude-code')).toBe(true)
  })

  test('merges duplicate project requirements from separate summary passes into one concise item', async () => {
    const result = await summarizeWorkItems(
      [
        { project: 'iceberg', text: '接入活动中心列表接口', source: 'commit', confidence: 'high', requirement: '活动中心接口接入', progress: '接入活动中心列表接口' },
        { project: 'iceberg', text: '补充活动中心列表接口错误处理', source: 'qa', confidence: 'medium', requirement: '活动中心接口接入', progress: '补充活动中心列表接口错误处理' },
      ],
      [],
      { llmApiKey: undefined } as AgentConfig,
    )
    expect(result.items).toHaveLength(1)
    expect(result.items[0].progress).toContain('错误处理')
  })

  test('produced derived from git quotepath-escaped paths strips stray quotes and dedups modules', async () => {
    // git 默认 core.quotepath=true，含非 ASCII 字符的路径会输出成 "docs/..." 带引号形态，
    // 顶层目录名解析出来是 `"docs`，与普通 `docs` 被 Set 当成两个模块（reports/2026-07-01.md 的实际杂质）。
    const items: WorkItem[] = [
      {
        project: 'demo-site',
        text: '整理站点文档与静态资源',
        source: 'commit',
        confidence: 'high',
        files: ['"docs/需求文档.md"', 'docs/guide.md', 'assets/logo.png', 'components/Button.tsx', 'fonts/inter.woff2'],
      },
    ]

    const result = await summarizeWorkItems(items, [], { llmApiKey: undefined } as AgentConfig)

    expect(result.items).toHaveLength(1)
    expect(result.items[0].produced).toBe('docs、assets、components、fonts')
  })
})

describe('normalizeProduced', () => {
  test('strips stray leading quote and dedups 、-separated segments', () => {
    expect(normalizeProduced('"docs、docs、assets、components、fonts')).toBe('docs、assets、components、fonts')
  })

  test('trims per-segment quotes and whitespace, drops empty segments', () => {
    expect(normalizeProduced('“som 模块注册”、 入口接入 、、')).toBe('som 模块注册、入口接入')
  })

  test('keeps meaningful parentheses inside segments', () => {
    expect(normalizeProduced('类型错误修复方案（动态 import + 类型声明）')).toBe('类型错误修复方案（动态 import + 类型声明）')
  })

  test('returns undefined when nothing survives cleanup', () => {
    expect(normalizeProduced(undefined)).toBeUndefined()
    expect(normalizeProduced('')).toBeUndefined()
    expect(normalizeProduced('"、 、"')).toBeUndefined()
  })
})
