// Legacy Chroma imports used this complete, dated header when no user question could be recovered.
const captureHeader = /^\d{4}-\d{2}-\d{2} codex 会话沉淀。用户诉求：Codex 本地日志未可靠还原用户问题。结论：/
export const unknownOriginalQuestion = '【原问题待核】'

export function legacyCaptureConclusion(text: string): string | undefined {
  const header = captureHeader.exec(text)
  return header ? text.slice(header[0].length).trimStart() : undefined
}

export function knowledgeListExcerpt(text: string) {
  const conclusion = legacyCaptureConclusion(text)
  return conclusion === undefined ? text : unknownOriginalQuestion + conclusion
}
