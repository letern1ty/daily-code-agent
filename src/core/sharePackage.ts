import { readdir, readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { zipSync, type Zippable } from 'fflate'

/** 分享包永远排除的目录：依赖、个人数据、产物与本地 Agent 运行态。 */
export const SHARE_EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.data',
  'reports',
  'profiles',
  'tags',
  '.superpowers',
  '.code-review-graph',
  '.tmp-agent-run',
  '__pycache__',
  '.vscode',
  '.idea',
  '.claude',
])

/** 分享包排除的文件：环境变量与密钥、备份、压缩包、系统文件。 */
export function isShareExcludedFile(name: string): boolean {
  if (name === '.env.example') return false
  if (name === '.env' || /^\.env\./i.test(name)) return true
  if (name === '.DS_Store' || name === 'Thumbs.db') return true
  if (/\.(log|zip|tar|gz|tgz)$/i.test(name)) return true
  if (/\.bak/i.test(name) || /\.backup/i.test(name)) return true
  if (/\.local(\.|$)/i.test(name)) return true
  return false
}

export interface SharePackageOptions {
  root?: string
  outPath?: string
}

export interface SharePackageResult {
  outPath: string
  fileCount: number
  bytes: number
  excludedSecretsChecked: number
}

export async function createSharePackage(options: SharePackageOptions = {}): Promise<SharePackageResult> {
  const root = resolve(options.root ?? process.cwd())
  const outPath = resolve(options.outPath ?? join(root, 'daily-code-agent-share.zip'))
  const files: Array<{ relPath: string; absPath: string; mode: number }> = []
  await walk(root, root, files)

  const secrets = await collectLocalSecrets(root)
  const zippable: Zippable = {}
  for (const file of files) {
    const data = await readFile(file.absPath)
    if (secrets.length > 0 && !looksBinary(data)) {
      const text = data.toString('utf8')
      for (const secret of secrets) {
        if (text.includes(secret.value)) {
          throw new Error(`中止打包：${file.relPath} 包含本机 ${secret.source} 中的敏感值，请先移除后再分享。`)
        }
      }
    }
    const isExecutable = file.relPath === 'start.command' || (file.mode & 0o111) !== 0
    zippable[file.relPath] = [new Uint8Array(data), {
      os: 3,
      attrs: ((isExecutable ? 0o100755 : 0o100644) << 16) >>> 0,
    }]
  }
  const archive = zipSync(zippable, { level: 6 })
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, archive)
  return { outPath, fileCount: files.length, bytes: archive.length, excludedSecretsChecked: secrets.length }
}

async function walk(root: string, dir: string, out: Array<{ relPath: string; absPath: string; mode: number }>): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const absPath = join(dir, entry.name)
    const relPath = relative(root, absPath).split(sep).join('/')
    if (entry.isDirectory()) {
      if (SHARE_EXCLUDED_DIRS.has(entry.name)) continue
      await walk(root, absPath, out)
      continue
    }
    if (!entry.isFile()) continue
    if (isShareExcludedFile(entry.name)) continue
    const info = await stat(absPath)
    out.push({ relPath, absPath, mode: info.mode })
  }
}

interface LocalSecret { source: string; value: string }

async function collectLocalSecrets(root: string): Promise<LocalSecret[]> {
  const secrets: LocalSecret[] = []
  const names = (await readdir(root)).filter((name) => name === '.env' || (name.startsWith('.env.') && name !== '.env.example'))
  for (const name of names) {
    let text: string
    try { text = await readFile(join(root, name), 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line)
      if (!match) continue
      const value = match[2].replace(/^['"]|['"]$/g, '').trim()
      if (value.length < 8) continue
      if (/^(your|xxx|sk-xxx|placeholder|changeme|example)/i.test(value)) continue
      secrets.push({ source: name, value })
    }
  }
  return secrets
}

function looksBinary(data: Buffer): boolean {
  const sample = data.subarray(0, Math.min(data.length, 4096))
  return sample.includes(0)
}
