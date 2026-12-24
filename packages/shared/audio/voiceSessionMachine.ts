export const VOICE_HANDSHAKE_BUDGET_MS = 6_000

export type VoiceSessionPhase =
  | 'idle'
  | 'starting'
  | 'capturing'
  | 'streaming'
  | 'fallbackRecording'
  | 'finalizing'
  | 'httpTranscribing'
  | 'completed'
  | 'cancelling'

export type VoiceFailureReason =
  | 'permission_denied'
  | 'security_policy'
  | 'silence_timeout'
  | 'disabled'
  | 'not_configured'
  | 'rate_limited'
  | 'handshake_timeout'
  | 'stream_disconnected'
  | 'stream_incomplete'
  | 'backpressure'
  | 'http_failed'

export interface VoiceSessionState {
  readonly phase: VoiceSessionPhase
  readonly sessionId: string | null
  readonly hasFirstAudioSample: boolean
  readonly streamReady: boolean
  readonly usedFallback: boolean
  readonly needsHttpFallback: boolean
  readonly finalText: string | null
  readonly errorReason: VoiceFailureReason | null
  readonly errorMessage: string | null
  readonly preservedPartialText: string | null
}

export type VoiceSessionEvent =
  | Readonly<{ type: 'BEGIN_START'; sessionId: string; skipStreaming?: boolean }>
  | Readonly<{ type: 'FIRST_AUDIO_SAMPLE' }>
  | Readonly<{ type: 'STREAM_READY' }>
  | Readonly<{ type: 'HANDSHAKE_TIMEOUT' }>
  | Readonly<{
      type: 'STREAM_FAILED'
      reason: VoiceFailureReason
      message?: string
    }>
  | Readonly<{ type: 'STOP'; hasAudio: boolean }>
  | Readonly<{ type: 'STREAM_DONE'; text: string; complete: boolean }>
  | Readonly<{ type: 'HTTP_DONE'; text: string }>
  | Readonly<{ type: 'HTTP_FAILED'; message?: string; confirmedText?: string }>
  | Readonly<{ type: 'CANCEL' }>
  | Readonly<{ type: 'CANCEL_COMPLETE' }>
  | Readonly<{ type: 'RESET' }>

const NON_FALLBACK_REASONS = new Set<VoiceFailureReason>([
  'permission_denied',
  'security_policy',
  'silence_timeout'
])

export function isVoiceSessionActive(phase: VoiceSessionPhase): boolean {
  return phase !== 'idle' && phase !== 'completed'
}

export function createInitialVoiceSessionState(): VoiceSessionState {
  return {
    phase: 'idle',
    sessionId: null,
    hasFirstAudioSample: false,
    streamReady: false,
    usedFallback: false,
    needsHttpFallback: false,
    finalText: null,
    errorReason: null,
    errorMessage: null,
    preservedPartialText: null
  }
}

export function transitionVoiceSession(state: VoiceSessionState, event: VoiceSessionEvent): VoiceSessionState {
  switch (event.type) {
    case 'RESET':
      return createInitialVoiceSessionState()

    case 'BEGIN_START':
      if (state.phase !== 'idle' && state.phase !== 'completed') return state
      return {
        ...createInitialVoiceSessionState(),
        phase: 'starting',
        sessionId: event.sessionId,
        usedFallback: Boolean(event.skipStreaming)
      }

    case 'FIRST_AUDIO_SAMPLE': {
      if (state.phase !== 'starting') {
        return state.hasFirstAudioSample ? state : { ...state, hasFirstAudioSample: true }
      }
      if (state.usedFallback) {
        return { ...state, phase: 'fallbackRecording', hasFirstAudioSample: true }
      }
      return {
        ...state,
        phase: state.streamReady ? 'streaming' : 'capturing',
        hasFirstAudioSample: true
      }
    }

    case 'STREAM_READY': {
      if (state.phase === 'starting') {
        return { ...state, streamReady: true }
      }
      if (state.phase === 'capturing') {
        return { ...state, phase: 'streaming', streamReady: true }
      }
      return state
    }

    case 'HANDSHAKE_TIMEOUT': {
      if (state.phase === 'starting') {
        return {
          ...state,
          usedFallback: true,
          errorReason: 'handshake_timeout'
        }
      }
      if (state.phase === 'capturing') {
        return {
          ...state,
          phase: 'fallbackRecording',
          usedFallback: true,
          errorReason: 'handshake_timeout'
        }
      }
      return state
    }

    case 'STREAM_FAILED': {
      if (state.phase === 'idle' || state.phase === 'cancelling' || state.phase === 'completed') {
        return state
      }
      // Permission denial or security policy rejection NEVER falls back to HTTP
      if (NON_FALLBACK_REASONS.has(event.reason)) {
        return {
          ...createInitialVoiceSessionState(),
          errorReason: event.reason,
          errorMessage: event.message ?? null
        }
      }
      if (state.phase === 'starting') {
        return {
          ...state,
          usedFallback: true,
          streamReady: false,
          errorReason: event.reason,
          errorMessage: event.message ?? null
        }
      }
      if (state.phase === 'capturing' || state.phase === 'streaming') {
        return {
          ...state,
          phase: 'fallbackRecording',
          usedFallback: true,
          streamReady: false,
          errorReason: event.reason,
          errorMessage: event.message ?? null
        }
      }
      if (state.phase === 'finalizing') {
        return {
          ...state,
          phase: 'httpTranscribing',
          usedFallback: true,
          needsHttpFallback: true,
          streamReady: false,
          errorReason: event.reason,
          errorMessage: event.message ?? null
        }
      }
      return state
    }

    case 'STOP': {
      if (state.phase === 'starting' || state.phase === 'capturing' || state.phase === 'fallbackRecording') {
        if (!event.hasAudio) {
          return createInitialVoiceSessionState()
        }
        return {
          ...state,
          phase: 'httpTranscribing',
          usedFallback: true,
          needsHttpFallback: true
        }
      }
      if (state.phase === 'streaming') {
        if (!event.hasAudio) {
          return createInitialVoiceSessionState()
        }
        return {
          ...state,
          phase: 'finalizing'
        }
      }
      return state
    }

    case 'STREAM_DONE': {
      if (state.phase !== 'finalizing' && state.phase !== 'streaming') return state
      if (event.complete) {
        return {
          ...state,
          phase: 'completed',
          finalText: event.text,
          needsHttpFallback: false,
          errorReason: null,
          errorMessage: null
        }
      }
      // Incomplete final result triggers full WAV HTTP fallback
      return {
        ...state,
        phase: 'httpTranscribing',
        usedFallback: true,
        needsHttpFallback: true,
        errorReason: 'stream_incomplete'
      }
    }

    case 'HTTP_DONE': {
      if (state.phase !== 'httpTranscribing') return state
      return {
        ...state,
        phase: 'completed',
        finalText: event.text,
        needsHttpFallback: false,
        errorReason: null,
        errorMessage: null
      }
    }

    case 'HTTP_FAILED': {
      if (state.phase !== 'httpTranscribing') return state
      const partial = event.confirmedText?.trim() || null
      return {
        ...createInitialVoiceSessionState(),
        errorReason: 'http_failed',
        errorMessage: event.message ?? null,
        preservedPartialText: partial
      }
    }

    case 'CANCEL': {
      if (!isVoiceSessionActive(state.phase) || state.phase === 'cancelling') {
        return state
      }
      return {
        ...state,
        phase: 'cancelling',
        needsHttpFallback: false
      }
    }

    case 'CANCEL_COMPLETE': {
      if (state.phase !== 'cancelling') return state
      return createInitialVoiceSessionState()
    }
  }
}
