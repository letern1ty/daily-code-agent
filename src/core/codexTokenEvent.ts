export interface CodexTokenEventInfo {
  last_token_usage?: { total_tokens?: number }
  total_token_usage?: { total_tokens?: number }
}

export interface CodexTokenEventState {
  cumulativeTotal?: number
}

/** Codex 可能重复发出同一累计快照，此时 last_token_usage 仍保留上次增量，不能重复计费。 */
export function isNewCodexTokenEvent(info: CodexTokenEventInfo | undefined, state: CodexTokenEventState): boolean {
  if (!info?.last_token_usage) {
    return false
  }
  const cumulativeTotal = info.total_token_usage?.total_tokens
  if (!Number.isFinite(cumulativeTotal)) {
    return true
  }
  const duplicate = state.cumulativeTotal === cumulativeTotal
  state.cumulativeTotal = cumulativeTotal
  return !duplicate
}
