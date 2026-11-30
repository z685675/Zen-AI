import type { HistoryEntry } from './protocol'
import { nativeError } from './protocol'
import type { NativeMessage } from './transform'

/** A failed v2 checkpoint leaves its source intact. Surface a failed recovery
 * when the current turn never produced an answer after that checkpoint. */
export function openCodeCompactionFailure(
  history: HistoryEntry[],
  liveError?: NativeMessage['error']
): NativeMessage['error'] {
  const checkpoint = history.findLastIndex(({ row }) => row.type === 'compaction')
  const answer = history.findLastIndex(
    ({ info, parts }) =>
      info.role === 'assistant' &&
      !!info.time?.completed &&
      !info.error &&
      parts.some((part) => part.type === 'text' && part.text?.trim())
  )
  if (checkpoint >= 0) {
    const row = history[checkpoint].row
    return row.status === 'failed' && answer <= checkpoint ? (nativeError(row.error) ?? liveError) : undefined
  }
  return answer < 0 ? liveError : undefined
}
