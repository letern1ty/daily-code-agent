export interface Facet { value: string; count: number }

// Only normalize lookup text. The API requires the original, case-sensitive value.
function key(word: string) {
  return word.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

export function lookupTag(draft: string, facets: Facet[]) {
  const input = draft.trim()
  if (!/^[#＃]/.test(input)) return null
  const text = input.slice(1).trim()
  if (/\s[#＃]/.test(text)) return { multiple: true, unique: undefined, keyword: '', suggestions: [] }
  // Prefer a complete multi-word tag before interpreting the rest as a keyword.
  const normalized = key(text)
  const matches = facets.filter(tag => normalized === key(tag.value) || normalized.startsWith(key(tag.value) + ' '))
  if (matches.length) {
    const length = Math.max(...matches.map(tag => key(tag.value).length))
    const suggestions = matches.filter(tag => key(tag.value).length === length)
    const words = key(suggestions[0].value).split(' ').length
    const end = [...text.matchAll(/\S+/g)][words]?.index ?? text.length
    return { multiple: false, unique: suggestions.length === 1 ? suggestions[0] : undefined, keyword: text.slice(end), suggestions }
  }
  const [word] = text.split(/\s+/)
  const suggestions = facets.filter(tag => key(tag.value).includes(key(word)))
  return { multiple: false, unique: undefined, keyword: text.slice(word.length).trim(), suggestions }
}

const structural = new Set(['bug', 'api', 'todo', 'decision', 'guide', 'note', '未归类', '通用'])

export function commonTags(tags: Facet[], topic?: string) {
  return tags.filter(tag => tag.value !== topic && !structural.has(key(tag.value))).slice(0, 6)
}
