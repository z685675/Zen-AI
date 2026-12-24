export interface VoiceAnchor {
  readonly contextId: string
  readonly draftRevision: number
  readonly originalText: string
  readonly selectionStart: number
  readonly selectionEnd: number
  readonly selectionDirection?: 'forward' | 'backward' | 'none'
}

export interface LiveSpanRenderResult {
  readonly displayText: string
  readonly prefix: string
  readonly confirmedText: string
  readonly interimText: string
  readonly suffix: string
  readonly confirmedStart: number
  readonly confirmedEnd: number
  readonly interimStart: number
  readonly interimEnd: number
  readonly caretPosition: number
}

export type LiveSpanCommitResult =
  | Readonly<{
      committed: true
      nextText: string
      nextCursor: number
    }>
  | Readonly<{
      committed: false
      reason: 'context_mismatch'
    }>

function clampSelection(text: string, start: number, end: number): [number, number] {
  const len = text.length
  const s = Math.max(0, Math.min(len, Math.floor(Number.isFinite(start) ? start : len)))
  const e = Math.max(s, Math.min(len, Math.floor(Number.isFinite(end) ? end : s)))
  return [s, e]
}

/**
 * Computes the transient display overlay (`prefix + confirmedText + interimText + suffix`)
 * without mutating the underlying persisted draft.
 */
export function renderLiveSpan(
  anchor: VoiceAnchor,
  confirmedText: string,
  interimText: string
): LiveSpanRenderResult {
  const [start, end] = clampSelection(anchor.originalText, anchor.selectionStart, anchor.selectionEnd)
  const prefix = anchor.originalText.slice(0, start)
  const suffix = anchor.originalText.slice(end)
  const confirmedStart = prefix.length
  const confirmedEnd = confirmedStart + confirmedText.length
  const interimStart = confirmedEnd
  const interimEnd = interimStart + interimText.length
  const displayText = prefix + confirmedText + interimText + suffix

  return {
    displayText,
    prefix,
    confirmedText,
    interimText,
    suffix,
    confirmedStart,
    confirmedEnd,
    interimStart,
    interimEnd,
    caretPosition: interimEnd
  }
}

/**
 * Performs the single authoritative draft commit upon `done` or HTTP fallback completion.
 * Safely drops the commit if the active `contextId` has changed (e.g. topic/session switch).
 */
export function commitLiveSpan(
  anchor: VoiceAnchor,
  currentContextId: string,
  finalText: string
): LiveSpanCommitResult {
  if (anchor.contextId !== currentContextId) {
    return { committed: false, reason: 'context_mismatch' }
  }
  const [start, end] = clampSelection(anchor.originalText, anchor.selectionStart, anchor.selectionEnd)
  const prefix = anchor.originalText.slice(0, start)
  const suffix = anchor.originalText.slice(end)
  const nextText = prefix + finalText + suffix
  const nextCursor = prefix.length + finalText.length
  return {
    committed: true,
    nextText,
    nextCursor
  }
}
