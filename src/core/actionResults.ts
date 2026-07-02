import { describeTokenUsage } from './tokenUsage'
import type { DailyTokenUsage } from './types'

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
    path?: string
    installCommands?: string[]
  }

  if (action === 'report') {
    const tokenDetail = describeTokenUsage(payload.tokenUsage)
    return {
      title: '日报已生成',
      detail: [
        `${payload.date ?? '今日'}，${payload.items?.length ?? 0} 条事项，${payload.reportTags?.length ?? 0} 个标签`,
        tokenDetail,
      ]
        .filter(Boolean)
        .join('，'),
      copyText: payload.reportPath,
      copyLabel: '复制日报路径',
    }
  }

  if (action === 'current') {
    const tokenDetail = describeTokenUsage(payload.tokenUsage)
    return {
      title: '当前任务已更新',
      detail: [`${payload.date ?? '今日'}，${payload.items?.length ?? 0} 条事项`, tokenDetail].filter(Boolean).join('，'),
      copyText: payload.reportPath,
      copyLabel: '复制日报路径',
    }
  }

  if (action === 'tokens') {
    const tokenDetail = describeTokenUsage(payload.tokenUsage)
    return {
      title: 'token 已更新',
      detail: [`${payload.date ?? '今日'}`, tokenDetail].filter(Boolean).join('，'),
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
