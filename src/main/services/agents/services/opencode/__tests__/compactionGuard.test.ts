import { describe, expect, it } from 'vitest'

import { openCodeCompactionFailure } from '../compactionGuard'
import { type NativeHistoryRow, projectHistory } from '../protocol'

const time = { created: 1, completed: 2 }
const error = { type: 'compaction.empty', message: 'Compaction produced no summary' }
const original: NativeHistoryRow = { id: 'user', type: 'user', time, text: 'Keep this input' }
const checkpoint: NativeHistoryRow = { id: 'compact', type: 'compaction', time, status: 'failed', error }
const answer: NativeHistoryRow = {
  id: 'answer',
  type: 'assistant',
  time,
  content: [{ type: 'text', text: 'Recovered answer' }]
}
const nativeFailure = { name: 'compaction.empty', data: { message: error.message } }

describe('native v2 compaction failure handling', () => {
  it('reports an empty native summary and leaves original input intact', () => {
    const history = projectHistory([original, checkpoint])
    expect(openCodeCompactionFailure(history)).toMatchObject(nativeFailure)
    expect(history[0].row.text).toBe(original.text)
  })
  it('does not count a preliminary answer before the failed checkpoint as recovered', () => {
    expect(openCodeCompactionFailure(projectHistory([original, answer, checkpoint]))).toMatchObject(nativeFailure)
  })
  it('accepts a completed answer following a failed checkpoint', () => {
    expect(openCodeCompactionFailure(projectHistory([original, checkpoint, answer]))).toBeUndefined()
  })
  it('does not treat running and completed checkpoints as failures', () => {
    for (const status of ['completed', 'running'])
      expect(openCodeCompactionFailure(projectHistory([original, { ...checkpoint, status }]))).toBeUndefined()
  })
  it('uses persisted failure evidence after stream loss', () => {
    expect(
      openCodeCompactionFailure(projectHistory([original, checkpoint, { id: 'idle', type: 'idle', time }]))
    ).toMatchObject(nativeFailure)
  })
  it('uses live error details when the native row is not yet present and no answer exists', () => {
    expect(openCodeCompactionFailure(projectHistory([original]), nativeFailure)).toBe(nativeFailure)
    expect(openCodeCompactionFailure(projectHistory([original, answer]), nativeFailure)).toBeUndefined()
  })
})
