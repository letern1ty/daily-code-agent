import { describe, expect, test } from 'vitest'
import { hasDegradedBanner, renderDailyMarkdown } from './renderMarkdown'

describe('renderDailyMarkdown', () => {
  test('renders daily report grouped by project, then requirement', () => {
    const markdown = renderDailyMarkdown({
      date: '2026-06-04',
      items: [
        {
          project: 'bbs-pc-web',
          text: '优化帖子列表筛选和返回场景下的状态保持逻辑',
          progress: '优化帖子列表筛选和返回场景下的状态保持逻辑',
          requirement: '列表状态保持',
          source: 'commit',
          confidence: 'high',
          module: '列表状态',
        },
        {
          project: 'bbs-pceditor-web',
          text: '修复图片上传失败后的提示状态',
          progress: '修复图片上传失败后的提示状态',
          requirement: '编辑器上传',
          source: 'uncommitted_diff',
          confidence: 'medium',
        },
      ],
    })

    expect(markdown).toBe(`# 2026-06-04

## bbs-pc-web

### 列表状态保持
- 进度：优化帖子列表筛选和返回场景下的状态保持逻辑
- 来源：列表状态（代码改动）

## bbs-pceditor-web

### 编辑器上传
- 进度：修复图片上传失败后的提示状态
- 来源：（代码改动）
`)
    expect(markdown).not.toContain('uncommitted')
    expect(markdown).not.toContain('提交数')
  })

  test('renders produced line and QA type label when available', () => {
    const markdown = renderDailyMarkdown({
      date: '2026-06-16',
      items: [
        {
          project: 'colorbox-ai',
          text: '完善 MasterGo 匹配链路',
          progress: '完善 MasterGo 匹配链路，提升召回准确性',
          produced: 'fast-path 召回、blockMapper、E2E 验证脚本',
          requirement: 'MasterGo 组件匹配导入',
          source: 'commit',
          confidence: 'high',
          module: 'MasterGo',
        },
        {
          project: 'codex',
          text: '确定 MasterGo 改为身份优先流程',
          progress: '确定 MasterGo 匹配改为身份优先流程',
          produced: '流程决策（身份优先）',
          requirement: 'MasterGo 匹配流程调整',
          source: 'qa',
          confidence: 'medium',
          module: '问答记录',
        },
      ],
    })

    expect(markdown).toContain('## colorbox-ai')
    expect(markdown).toContain('## codex')
    expect(markdown).toContain('- 产出：fast-path 召回、blockMapper、E2E 验证脚本')
    expect(markdown).toContain('（代码改动）')
    expect(markdown).toContain('（QA结论）')
  })

  test('marks high-importance requirements inline with 🔴 instead of a separate top-level tier', () => {
    const markdown = renderDailyMarkdown({
      date: '2026-06-26',
      items: [
        {
          project: 'bbs-passport-fed',
          text: 'PC 阿里云验证码重构',
          progress: '收口 PC 阿里云无痕验证码的初始化与触发时机',
          requirement: 'PC 验证码重构',
          source: 'commit',
          confidence: 'high',
          importance: 'high',
        },
        {
          project: 'va-lottery-fed',
          text: 'pnpm 配置',
          progress: '补充 pnpm 安装配置',
          requirement: 'pnpm 安装配置',
          source: 'uncommitted_diff',
          confidence: 'medium',
          importance: 'normal',
        },
      ],
    })

    expect(markdown).toBe(`# 2026-06-26

## bbs-passport-fed

### 🔴 PC 验证码重构
- 进度：收口 PC 阿里云无痕验证码的初始化与触发时机
- 来源：（代码改动）

## va-lottery-fed

### pnpm 安装配置
- 进度：补充 pnpm 安装配置
- 来源：（代码改动）
`)
  })

  test('splits a requirement that spans multiple projects into each project section', () => {
    const markdown = renderDailyMarkdown({
      date: '2026-06-26',
      items: [
        {
          project: 'iceberg、odyssey-reborn',
          text: 'AI 项目接入',
          progress: '活动中心接入 AI 项目筛选能力',
          requirement: '活动中心 AI 项目接入',
          source: 'commit',
          confidence: 'high',
          importance: 'high',
        },
      ],
    })

    expect(markdown).toContain('## iceberg')
    expect(markdown).toContain('## odyssey-reborn')
    expect(markdown.match(/活动中心 AI 项目接入/g)).toHaveLength(2)
  })

  test('lists projects with a high-importance requirement before routine-only projects', () => {
    const markdown = renderDailyMarkdown({
      date: '2026-06-26',
      items: [
        {
          project: 'routine-project',
          text: 'x',
          progress: '日常依赖调整',
          requirement: '依赖调整',
          source: 'uncommitted_diff',
          confidence: 'medium',
          importance: 'normal',
        },
        {
          project: 'important-project',
          text: 'x',
          progress: '完成关键重构',
          requirement: '关键重构',
          source: 'commit',
          confidence: 'high',
          importance: 'high',
        },
      ],
    })

    expect(markdown.indexOf('## important-project')).toBeLessThan(markdown.indexOf('## routine-project'))
  })

  test('groups work projects before personal projects and suffixes personal headings', () => {
    const markdown = renderDailyMarkdown({
      date: '2026-07-03',
      projectCategories: {
        'daily-code-agent': 'personal',
        'bbs-pc-web': 'work',
      },
      items: [
        {
          project: 'daily-code-agent',
          text: 'x',
          progress: '日报支持公司/个人分组',
          requirement: '日报分组',
          source: 'commit',
          confidence: 'high',
          importance: 'high',
        },
        {
          project: 'bbs-pc-web',
          text: 'x',
          progress: '列表页样式修复',
          requirement: '列表样式',
          source: 'commit',
          confidence: 'high',
          importance: 'normal',
        },
      ],
    })

    expect(markdown).toContain('## daily-code-agent（个人）')
    expect(markdown).toContain('## bbs-pc-web')
    // 公司项目排在个人项目之前，即使个人项目有重点条目
    expect(markdown.indexOf('## bbs-pc-web')).toBeLessThan(markdown.indexOf('## daily-code-agent（个人）'))
  })
})

describe('hasDegradedBanner', () => {
  test('matches the legacy degraded banner quote line', () => {
    expect(hasDegradedBanner('# 2026-07-10\n\n> ⚠️ 本次为规则兜底（LLM 汇总未生效），进度可能为原始采集文本。\n\n## demo')).toBe(true)
    expect(hasDegradedBanner('# 周报 x\n\n> ⚠️ 规则兜底（未配置 LLM 或本周暂无日报），以下为原始需求清单。')).toBe(true)
  })

  test('does not false-positive on legitimate body text mentioning 规则兜底', () => {
    const report = '# 2026-06-30\n\n## daily-code-agent（个人）\n\n### 日报汇总超时兜底定位\n- 进度：定位到推理模型超时退回规则兜底导致进度为原始拼接文本\n'
    expect(hasDegradedBanner(report)).toBe(false)
  })
})
