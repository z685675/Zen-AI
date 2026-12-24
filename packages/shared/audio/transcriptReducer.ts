export interface NormalizedSentence {
  readonly sentence_id: number
  readonly revision: number
  readonly begin_ms?: number
  readonly end_ms?: number
  readonly text: string
  readonly is_final: boolean
}

export type TranscriptReducerEvent =
  | Readonly<{ type: 'partial'; sentence: NormalizedSentence }>
  | Readonly<{ type: 'final'; sentence: NormalizedSentence }>
  | Readonly<{ type: 'done'; text: string; complete: boolean; duration_ms?: number }>
  | Readonly<{ type: 'reset' }>

export interface TranscriptState {
  readonly confirmedById: Readonly<Record<number, NormalizedSentence>>
  readonly confirmedOrder: readonly number[]
  readonly confirmedText: string
  readonly interimSentence: NormalizedSentence | null
  readonly interimText: string
  readonly authoritativeText: string | null
  readonly isDone: boolean
  readonly isComplete: boolean
  readonly durationMs: number
}

export function createInitialTranscriptState(): TranscriptState {
  return {
    confirmedById: {},
    confirmedOrder: [],
    confirmedText: '',
    interimSentence: null,
    interimText: '',
    authoritativeText: null,
    isDone: false,
    isComplete: false,
    durationMs: 0
  }
}

/**
 * Pure reducer aligned with Zen-API Stage 1A `partial` / `final` / `done` events.
 * - Orders finalized sentences by `sentence_id`.
 * - Ignores duplicate finals and late partials for an already-finalized `sentence_id`.
 * - NEVER deduplicates distinct `sentence_id`s by text equality (preserves repeated utterances like "好的"+"好的").
 * - Uses `done.text` as authoritative final transcript when `done.complete === true`.
 */
export function reduceTranscriptEvent(state: TranscriptState, event: TranscriptReducerEvent): TranscriptState {
  if (event.type === 'reset') {
    return createInitialTranscriptState()
  }

  if (event.type === 'done') {
    if (event.complete) {
      return {
        ...state,
        confirmedText: event.text,
        interimSentence: null,
        interimText: '',
        authoritativeText: event.text,
        isDone: true,
        isComplete: true,
        durationMs: event.duration_ms ?? state.durationMs
      }
    }
    return {
      ...state,
      isDone: true,
      isComplete: false,
      durationMs: event.duration_ms ?? state.durationMs
    }
  }

  const sentence = event.sentence
  if (!sentence || !Number.isInteger(sentence.sentence_id) || sentence.sentence_id <= 0) {
    return state
  }

  const id = sentence.sentence_id

  // Already finalized: ignore duplicate finals and late partials.
  if (state.confirmedById[id]) {
    return state
  }

  if (event.type === 'final' || sentence.is_final) {
    const nextConfirmedById: Record<number, NormalizedSentence> = {
      ...state.confirmedById,
      [id]: { ...sentence, is_final: true }
    }
    const nextOrder = [...state.confirmedOrder, id].sort((a, b) => a - b)
    const confirmedText = nextOrder.map((sid) => nextConfirmedById[sid].text).join('')
    const clearInterim = state.interimSentence?.sentence_id === id
    return {
      ...state,
      confirmedById: nextConfirmedById,
      confirmedOrder: nextOrder,
      confirmedText,
      interimSentence: clearInterim ? null : state.interimSentence,
      interimText: clearInterim ? '' : state.interimText
    }
  }

  // Partial update: ignore stale revision for the same active sentence
  if (
    state.interimSentence &&
    state.interimSentence.sentence_id === id &&
    sentence.revision < state.interimSentence.revision
  ) {
    return state
  }

  return {
    ...state,
    interimSentence: { ...sentence, is_final: false },
    interimText: sentence.text
  }
}

export function getDisplayTranscript(state: TranscriptState): {
  confirmedText: string
  interimText: string
  fullText: string
} {
  if (state.authoritativeText !== null) {
    return {
      confirmedText: state.authoritativeText,
      interimText: '',
      fullText: state.authoritativeText
    }
  }
  return {
    confirmedText: state.confirmedText,
    interimText: state.interimText,
    fullText: state.confirmedText + state.interimText
  }
}
