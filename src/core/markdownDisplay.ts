export function splitMarkdownDate(markdown: string): { date: string; content: string } {
  const normalized = markdown.trim()
  const match = normalized.match(/^#\s+(.+?)(?:\n+|$)([\s\S]*)$/)
  if (!match) {
    return { date: '', content: normalized }
  }

  return {
    date: match[1].trim(),
    content: match[2].trim(),
  }
}
