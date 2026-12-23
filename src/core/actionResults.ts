import type { DailyTokenUsage, ProjectTokenUsage } from './types'

export type ActionKey = 'report' | 'current' | 'tokens' | 'profiles' | 'tags' | 'schedule'

export interface ActionResultView {
  title: string
  detail: string
  copyText?: string
  copyLabel?: string
}

export function describeActionResult(action: ActionKey, data: unknown): ActionResultView {
  const payload = data as {
    date?: string
    reportPath?: string
    items?: unknown[]
    reportTags?: unknown[]
    projects?: unknown[]
    tags?: unknown[]
    tokenUsage?: DailyTokenUsage
    projectTokenUsage?: ProjectTokenUsage
    path?: string
    installCommands?: string[]
    skipped?: { reason: string }
    protected?: boolean
    degraded?: boolean
    warnings?: string[]
  }

  if (action === 'report') {
    if (payload.skipped) return { title: '日报生成已跳过', detail: payload.skipped.reason }
    const projectTokenDetail = describeProjectTokenUsage(payload.projectTokenUsage)
    return {
      title: payload.degraded || payload.warnings?.length ? '日报部分完成' : payload.protected ? '新日报待审' : '日报已生成',
      detail: [
        `${payload.date ?? '今日'}，${payload.items?.length ?? 0} 条事项，${payload.reportTags?.length ?? 0} 个标签`,
        payload.protected ? '原日报已保留，请审阅候选版本' : '',
        payload.degraded ? '模型摘要失败，已使用规则兜底' : '',
        ...(payload.warnings ?? []),
        projectTokenDetail,
      ]
        .filter(Boolean)
        .join('，'),
      copyText: payload.reportPath,
      copyLabel: '复制日报路径',
    }
  }

  if (action === 'current') {
    const projectTokenDetail = describeProjectTokenUsage(payload.projectTokenUsage)
    return {
      title: '当前任务已更新',
      detail: [`${payload.date ?? '今日'}，${payload.items?.length ?? 0} 条事项`, projectTokenDetail].filter(Boolean).join('，'),
      copyText: payload.reportPath,
      copyLabel: '复制日报路径',
    }
  }

  if (action === 'tokens') {
    return {
      title: 'token 已更新',
      detail: [`${payload.date ?? '今日'}`, describeProjectTokenUsage(payload.projectTokenUsage)].filter(Boolean).join('，'),
    }
  }

  if (action === 'profiles') {
    return {
      title: '项目画像已初始化',
      detail: `${payload.projects?.length ?? 0} 个项目画像已写入 profiles/`,
      copyText: 'profiles/',
      copyLabel: '复制目录',
    }
  }

  if (action === 'tags') {
    return {
      title: 'XLSX 标签已提取',
      detail: `${payload.tags?.length ?? 0} 个标签已写入 tags/xlsx-categories.json`,
      copyText: 'tags/xlsx-categories.json',
      copyLabel: '复制文件路径',
    }
  }

  return {
    title: '定时任务已生成',
    detail: payload.path ?? '',
    copyText: payload.installCommands?.join('\n'),
    copyLabel: '复制安装命令',
  }
}

function describeProjectTokenUsage(usage: ProjectTokenUsage | undefined): string {
  if (!usage) {
    return ''
  }
  const entries = Object.entries(usage)
    .filter(([, stat]) => stat.allTokens > 0)
    .sort((left, right) => right[1].allTokens - left[1].allTokens)
    .slice(0, 3)
  return entries.length
    ? `项目 token：${entries.map(([project, stat]) => `${project} ${stat.allTokens}`).join('、')}${Object.keys(usage).length > 3 ? '…' : ''}`
    : '暂无可归属项目 token'
}
