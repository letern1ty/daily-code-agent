import { readFile } from 'node:fs/promises'

/** ~/.hupu-kb/project-aliases.json 的最小结构：project → system 映射 + 体系目录。 */
interface ProjectAliasesFile {
  systems?: Array<{ name?: string; mergedInDaily?: boolean }>
  aliases?: Array<{ project?: string; system?: string }>
}

/** 读取项目→体系映射；别名表缺失或损坏时返回空映射（体系展示自动退化为无标签）。 */
export async function loadProjectSystems(aliasesPath: string): Promise<Record<string, string>> {
  const parsed = await readAliasesFile(aliasesPath)
  const map: Record<string, string> = {}
  for (const alias of parsed.aliases ?? []) {
    if (alias.project && alias.system) {
      map[alias.project] = alias.system
    }
  }
  return map
}

/** 标记了 mergedInDaily 的体系：其成员项目在日报卡片上合并成一个体系组展示。 */
export async function loadMergedSystems(aliasesPath: string): Promise<string[]> {
  const parsed = await readAliasesFile(aliasesPath)
  return (parsed.systems ?? [])
    .filter((system) => system.name && system.mergedInDaily)
    .map((system) => system.name as string)
}

async function readAliasesFile(aliasesPath: string): Promise<ProjectAliasesFile> {
  try {
    return JSON.parse(await readFile(aliasesPath, 'utf8')) as ProjectAliasesFile
  } catch {
    return {}
  }
}
