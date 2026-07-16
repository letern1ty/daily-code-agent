import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig } from './config'
import type { OkrData } from './types'

/**
 * 读取季度 OKR（.data/okr.json）；未配置时返回 null，周报的 OKR 对齐与前端面板自动隐藏。
 * OKR 属个人工作数据，跟随 .data 目录不入库。
 */
export async function loadOkr(config: AgentConfig): Promise<OkrData | null> {
  try {
    const parsed = JSON.parse(await readFile(join(config.dataDir, 'okr.json'), 'utf8')) as OkrData
    return parsed.objectives?.length ? parsed : null
  } catch {
    return null
  }
}
