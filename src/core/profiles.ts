import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectInfo, XlsxCategoryTag } from './types'
import { listProjectFiles, readOptionalText } from './files'

export async function createProjectProfiles(
  projects: ProjectInfo[],
  profileDir: string,
  tags: XlsxCategoryTag[] = [],
): Promise<ProjectInfo[]> {
  await mkdir(profileDir, { recursive: true })
  const enriched: ProjectInfo[] = []

  for (const project of projects) {
    const profile = await buildProjectProfile(project, tags)
    await writeFile(join(profileDir, `${project.name}.md`), profile.markdown, 'utf8')
    enriched.push({ ...project, description: profile.description, tags: profile.tags })
  }

  return enriched
}

export async function buildProjectProfile(
  project: ProjectInfo,
  tags: XlsxCategoryTag[] = [],
): Promise<{ description: string; tags: string[]; markdown: string }> {
  const [readme, packageJson, agents, claude, files] = await Promise.all([
    readOptionalText(join(project.path, 'README.md')),
    readOptionalText(join(project.path, 'package.json')),
    readOptionalText(join(project.path, 'AGENTS.md')),
    readOptionalText(join(project.path, 'CLAUDE.md')),
    listProjectFiles(project.path, 80),
  ])

  const matchedTags = matchTags(project.name, `${readme ?? ''}\n${packageJson ?? ''}`, tags)
  const techStack = inferTechStack(packageJson)
  const mainDirs = Array.from(
    new Set(files.map((file) => file.path.split('/')[0]).filter((part) => part && !part.includes('.'))),
  ).slice(0, 12)

  const description = inferDescription(project.name, readme, packageJson)
  const markdown = `# ${project.name}

${description}

## 技术栈
${techStack.length ? techStack.map((item) => `- ${item}`).join('\n') : '- 暂未识别'}

## 主要目录
${mainDirs.length ? mainDirs.map((dir) => `- ${dir}`).join('\n') : '- 暂未识别'}

## 关联标签
${matchedTags.length ? matchedTags.map((tag) => `- ${tag}`).join('\n') : '- 暂未匹配'}

## 本地说明摘要
${[readme, agents, claude].filter(Boolean).join('\n\n').slice(0, 1800) || '暂无'}
`

  return { description, tags: matchedTags, markdown }
}

function inferDescription(name: string, readme?: string, packageJson?: string): string {
  const readmeTitle = readme?.split('\n').find((line) => line.trim().startsWith('#'))?.replace(/^#+\s*/, '')
  if (readmeTitle) {
    return `自动识别：${readmeTitle}`
  }

  try {
    const parsed = JSON.parse(packageJson ?? '{}') as { description?: string }
    if (parsed.description) {
      return `自动识别：${parsed.description}`
    }
  } catch {
    return `自动识别：${name} 项目`
  }

  return `自动识别：${name} 项目`
}

function inferTechStack(packageJson?: string): string[] {
  try {
    const parsed = JSON.parse(packageJson ?? '{}') as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const deps = { ...parsed.dependencies, ...parsed.devDependencies }
    return ['react', 'vue', 'next', 'vite', 'webpack', 'typescript', 'tailwindcss']
      .filter((name) => deps[name] || deps[`@${name}`])
      .map((name) => (name === 'typescript' ? 'TypeScript' : name))
  } catch {
    return []
  }
}

function matchTags(projectName: string, text: string, tags: XlsxCategoryTag[]): string[] {
  const haystack = `${projectName}\n${text}`.toLowerCase()
  return tags
    .filter((tag) => haystack.includes(tag.label.toLowerCase()) || haystack.includes(tag.id.toLowerCase()))
    .map((tag) => tag.label)
    .slice(0, 8)
}
