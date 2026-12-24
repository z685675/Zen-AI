import {
  AUDIO_LOCAL_SILENCE_TIMEOUT_MS,
  AUDIO_SILENCE_RMS_THRESHOLD,
  AUDIO_STREAM_SAMPLE_RATE,
  PcmFrameBuffer,
  PcmResampler,
  VOICE_HANDSHAKE_BUDGET_MS,
  commitLiveSpan,
  computePcm16Rms,
  createInitialTranscriptState,
  createInitialVoiceSessionState,
  getDisplayTranscript,
  isVoiceSessionActive,
  reduceTranscriptEvent,
  renderLiveSpan,
  transitionVoiceSession,
  type TranscriptState,
  type VoiceAnchor,
  type VoiceFailureReason,
  type VoiceSessionPhase,
  type VoiceSessionState
} from '@shared/audio'
import { type AudioStreamClientEvent, shouldPolishVoiceTranscript } from '@shared/managedAudio'
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export type PromptOperation = 'idle' | 'voice' | 'enhance' | 'submit'

const DEFAULT_MAX_DURATION_SEC = 60
const MIN_RECORDING_MS = 350
const STREAM_UNAVAILABLE_TTL_MS = 5 * 60_000
const UI_THROTTLE_MS = 60
const MAX_INFLIGHT_FRAMES = 16
const FINALIZING_TIMEOUT_MS = 8_000

let cachedStreamUnavailableUntil = 0
let cachedPolishUnavailableUntil = 0

export function resetWorkbenchVoiceCacheForTest(): void {
  cachedStreamUnavailableUntil = 0
  cachedPolishUnavailableUntil = 0
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return btoa(parts.join(''))
}

function createUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function mapErrorCodeToReason(code: string): VoiceFailureReason {
  switch (code) {
    case 'audio_stream_disabled':
      return 'disabled'
    case 'audio_stream_not_configured':
      return 'not_configured'
    case 'rate_limit_exceeded':
      return 'rate_limited'
    case 'backpressure':
      return 'backpressure'
    case 'audio_stream_timeout':
      return 'silence_timeout'
    default:
      return 'stream_disconnected'
  }
}

export interface WorkbenchVoiceController {
  readonly available: boolean
  readonly status: VoiceSessionPhase
  readonly isActive: boolean
  readonly isPolishing: boolean
  readonly elapsedSec: number
  readonly confirmedText: string
  readonly interimText: string
  readonly preservedPartialText: string | null
  readonly lastPolishUndo: { readonly rawPrompt: string; readonly polishedPrompt: string } | null
  readonly error: string
  readonly displayValue: (currentPrompt: string) => string
  readonly start: (textarea?: HTMLTextAreaElement | null) => void
  readonly stop: () => void
  readonly cancel: () => void
  readonly toggle: (textarea?: HTMLTextAreaElement | null) => void
  readonly acceptPreservedPartial: () => void
  readonly dismissPreservedPartial: () => void
  readonly undoLastPolish: () => void
  readonly clearPolishUndo: () => void
  readonly clearError: () => void
}

export function useWorkbenchVoiceInput({
  contextId,
  prompt,
  active,
  hydrated,
  opLockRef,
  onCommit
}: {
  contextId: string
  prompt: string
  active: boolean
  hydrated: boolean
  opLockRef: MutableRefObject<PromptOperation>
  onCommit: (nextPrompt: string) => void
}): WorkbenchVoiceController {
  const { t, i18n } = useTranslation()
  const [available, setAvailable] = useState(false)
  const [sessionState, setSessionState] = useState<VoiceSessionState>(() => createInitialVoiceSessionState())
  const [elapsedSec, setElapsedSec] = useState(0)
  const [confirmedText, setConfirmedText] = useState('')
  const [interimText, setInterimText] = useState('')
  const [preservedPartialText, setPreservedPartialText] = useState<string | null>(null)
  const [lastPolishUndo, setLastPolishUndo] = useState<{ rawPrompt: string; polishedPrompt: string } | null>(null)
  const [isPolishing, setIsPolishing] = useState(false)
  const [error, setError] = useState('')
  const [anchor, setAnchor] = useState<VoiceAnchor | null>(null)

  const sessionStateRef = useRef(sessionState)
  const isPolishingRef = useRef(false)
  const pendingPolishRawRef = useRef<string | null>(null)
  const pendingPolishAnchorRef = useRef<VoiceAnchor | null>(null)
  const polishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const anchorRef = useRef<VoiceAnchor | null>(null)
  const contextIdRef = useRef(contextId)
  contextIdRef.current = contextId
  const promptRef = useRef(prompt)
  promptRef.current = prompt
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit
  const draftRevRef = useRef(0)
  const runIdRef = useRef(0)
  const unmountedRef = useRef(false)

  const streamSessionIdRef = useRef<string | null>(null)
  const httpRequestIdRef = useRef<string | null>(null)
  const maxDurationSecRef = useRef(DEFAULT_MAX_DURATION_SEC)

  const mediaStreamRef = useRef<MediaStream | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const workletNodeRef = useRef<AudioWorkletNode | null>(null)
  const processorRef = useRef<ScriptProcessorNode | null>(null)
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null)

  const resamplerRef = useRef<PcmResampler | null>(null)
  const frameBufferRef = useRef<PcmFrameBuffer | null>(null)
  const transcriptRef = useRef<TranscriptState>(createInitialTranscriptState())

  const sentSeqRef = useRef(0)
  const ackedSeqRef = useRef(0)
  const startedAtRef = useRef(0)
  const hasSpeechRef = useRef(false)
  const silenceSinceRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const handshakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const drainTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const finalizingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const uiThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastUiSyncMsRef = useRef(0)
  const streamUnsubRef = useRef<(() => void) | null>(null)

  // Query managed audio capability without ever seeing keys/URLs
  useEffect(() => {
    const bridge = window.imageCanvas
    if (!bridge) {
      setAvailable(false)
      return
    }
    if (typeof bridge.audioCapabilities !== 'function') {
      setAvailable(Boolean(bridge.startAudioStream || bridge.transcribeAudio))
      return
    }
    let cancelled = false
    void bridge
      .audioCapabilities()
      .then((caps) => {
        if (!cancelled) {
          setAvailable(Boolean(caps?.streamingEnabled))
          if (typeof caps?.maxDurationSeconds === 'number' && caps.maxDurationSeconds >= 15) {
            maxDurationSecRef.current = Math.min(180, caps.maxDurationSeconds)
          }
        }
      })
      .catch(() => {
        if (!cancelled) setAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [active, hydrated])

  const releaseVoiceLock = useCallback(() => {
    if (opLockRef.current === 'voice') {
      opLockRef.current = 'idle'
    }
  }, [opLockRef])

  const dispatchSession = useCallback(
    (event: Parameters<typeof transitionVoiceSession>[1]): VoiceSessionState => {
      const next = transitionVoiceSession(sessionStateRef.current, event)
      sessionStateRef.current = next
      if (!isVoiceSessionActive(next.phase) && !isPolishingRef.current) {
        releaseVoiceLock()
      }
      if (!unmountedRef.current) {
        setSessionState(next)
      }
      return next
    },
    [releaseVoiceLock]
  )

  const clearTimers = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (handshakeTimerRef.current !== null) {
      clearTimeout(handshakeTimerRef.current)
      handshakeTimerRef.current = null
    }
    if (drainTimerRef.current !== null) {
      clearTimeout(drainTimerRef.current)
      drainTimerRef.current = null
    }
    if (finalizingTimerRef.current !== null) {
      clearTimeout(finalizingTimerRef.current)
      finalizingTimerRef.current = null
    }
    if (uiThrottleTimerRef.current !== null) {
      clearTimeout(uiThrottleTimerRef.current)
      uiThrottleTimerRef.current = null
    }
    if (polishTimerRef.current !== null) {
      clearTimeout(polishTimerRef.current)
      polishTimerRef.current = null
    }
  }, [])

  const cleanupAudioGraph = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    try {
      if (workletNodeRef.current) {
        workletNodeRef.current.port.postMessage({ type: 'stop' })
        workletNodeRef.current.port.onmessage = null
        workletNodeRef.current.disconnect()
      }
    } catch {
      /* ignore */
    }
    try {
      if (processorRef.current) processorRef.current.onaudioprocess = null
      processorRef.current?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      sourceRef.current?.disconnect()
    } catch {
      /* ignore */
    }
    workletNodeRef.current = null
    processorRef.current = null
    sourceRef.current = null

    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) track.stop()
      mediaStreamRef.current = null
    }
    if (audioContextRef.current) {
      void audioContextRef.current.close().catch(() => undefined)
      audioContextRef.current = null
    }
    if (!unmountedRef.current) {
      setElapsedSec(0)
    }
  }, [])

  const cleanupSubscription = useCallback(() => {
    if (streamUnsubRef.current) {
      streamUnsubRef.current()
      streamUnsubRef.current = null
    }
  }, [])

  const resetTransient = useCallback(() => {
    transcriptRef.current = createInitialTranscriptState()
    resamplerRef.current = null
    frameBufferRef.current = null
    sentSeqRef.current = 0
    ackedSeqRef.current = 0
    hasSpeechRef.current = false
    silenceSinceRef.current = null
    streamSessionIdRef.current = null
    httpRequestIdRef.current = null
    anchorRef.current = null
    if (!unmountedRef.current) {
      setAnchor(null)
      setConfirmedText('')
      setInterimText('')
    }
  }, [])

  const flushTranscriptToUI = useCallback(() => {
    if (uiThrottleTimerRef.current !== null) {
      clearTimeout(uiThrottleTimerRef.current)
      uiThrottleTimerRef.current = null
    }
    lastUiSyncMsRef.current = Date.now()
    if (unmountedRef.current) return
    const display = getDisplayTranscript(transcriptRef.current)
    setConfirmedText(display.confirmedText)
    setInterimText(display.interimText)
  }, [])

  const scheduleTranscriptUIUpdate = useCallback(
    (immediate = false) => {
      if (immediate) {
        flushTranscriptToUI()
        return
      }
      const now = Date.now()
      const elapsed = now - lastUiSyncMsRef.current
      if (elapsed >= UI_THROTTLE_MS) {
        flushTranscriptToUI()
        return
      }
      if (uiThrottleTimerRef.current === null) {
        uiThrottleTimerRef.current = setTimeout(() => {
          flushTranscriptToUI()
        }, UI_THROTTLE_MS - elapsed)
      }
    },
    [flushTranscriptToUI]
  )

  const buildCommittedPrompt = useCallback((rawText: string, targetAnchor: VoiceAnchor | null): string | null => {
    const cleaned = rawText.trim()
    if (!cleaned) return null
    if (targetAnchor) {
      const before = targetAnchor.originalText.slice(
        0,
        Math.min(targetAnchor.selectionStart, targetAnchor.originalText.length)
      )
      const needsSpace = /[A-Za-z0-9]$/.test(before) && /^[A-Za-z0-9]/.test(cleaned)
      const insertion = needsSpace ? ` ${cleaned}` : cleaned
      const res = commitLiveSpan(targetAnchor, contextIdRef.current, insertion)
      return res.committed ? res.nextText : null
    }
    const cur = promptRef.current
    const needsSpace = /[A-Za-z0-9]$/.test(cur) && /^[A-Za-z0-9]/.test(cleaned)
    return `${cur}${needsSpace ? ' ' : ''}${cleaned}`
  }, [])

  const commitFinalText = useCallback(
    (rawText: string, overrideAnchor?: VoiceAnchor | null, rawBeforePolish?: string) => {
      const cleaned = rawText.trim()
      const targetAnchor = overrideAnchor !== undefined ? overrideAnchor : anchorRef.current
      if (!cleaned) {
        setError(t('voice.emptyResult'))
        return
      }
      const nextPrompt = buildCommittedPrompt(cleaned, targetAnchor)
      if (nextPrompt === null) return
      if (rawBeforePolish && rawBeforePolish.trim() && rawBeforePolish.trim() !== cleaned) {
        const rawPrompt = buildCommittedPrompt(rawBeforePolish.trim(), targetAnchor)
        if (rawPrompt !== null && rawPrompt !== nextPrompt) {
          setLastPolishUndo({ rawPrompt, polishedPrompt: nextPrompt })
        } else {
          setLastPolishUndo(null)
        }
      } else {
        setLastPolishUndo(null)
      }
      onCommitRef.current(nextPrompt)
    },
    [buildCommittedPrompt, t]
  )

  const deliverFinalTextWithPolish = useCallback(
    (runId: number, rawText: string, savedAnchor: VoiceAnchor | null) => {
      const cleaned = rawText.trim()
      if (!cleaned) {
        clearTimers()
        cleanupSubscription()
        cleanupAudioGraph()
        resetTransient()
        dispatchSession({ type: 'RESET' })
        setError(t('voice.emptyResult'))
        return
      }

      const polishFn = window.imageCanvas?.polishAudio
      const canPolish =
        typeof polishFn === 'function' &&
        shouldPolishVoiceTranscript(cleaned) &&
        Date.now() >= cachedPolishUnavailableUntil

      if (!canPolish) {
        clearTimers()
        cleanupSubscription()
        cleanupAudioGraph()
        resetTransient()
        dispatchSession({ type: 'RESET' })
        commitFinalText(cleaned, savedAnchor)
        setPreservedPartialText(null)
        return
      }

      isPolishingRef.current = true
      pendingPolishRawRef.current = cleaned
      pendingPolishAnchorRef.current = savedAnchor

      clearTimers()
      cleanupSubscription()
      cleanupAudioGraph()
      transcriptRef.current = createInitialTranscriptState()
      resamplerRef.current = null
      frameBufferRef.current = null
      sentSeqRef.current = 0
      ackedSeqRef.current = 0
      hasSpeechRef.current = false
      silenceSinceRef.current = null
      streamSessionIdRef.current = null
      httpRequestIdRef.current = null
      dispatchSession({ type: 'RESET' })

      if (!unmountedRef.current) {
        setPreservedPartialText(null)
        setAnchor(savedAnchor)
        setConfirmedText(cleaned)
        setInterimText('')
        setIsPolishing(true)
      }

      const lang = i18n?.language?.toLowerCase().startsWith('en') ? 'en' : 'zh'
      const finishPolish = (finalText: string, polished: boolean) => {
        if (polishTimerRef.current !== null) {
          clearTimeout(polishTimerRef.current)
          polishTimerRef.current = null
        }
        if (unmountedRef.current || runId !== runIdRef.current || !isPolishingRef.current) return
        const commitAnchor = pendingPolishAnchorRef.current
        isPolishingRef.current = false
        pendingPolishRawRef.current = null
        pendingPolishAnchorRef.current = null
        anchorRef.current = null
        setIsPolishing(false)
        setAnchor(null)
        setConfirmedText('')
        setInterimText('')
        releaseVoiceLock()
        commitFinalText(finalText, commitAnchor, polished ? cleaned : undefined)
      }

      polishTimerRef.current = setTimeout(() => {
        finishPolish(cleaned, false)
      }, 3200)

      void polishFn({ text: cleaned, language: lang })
        .then((res) => {
          if (res && res.status === 'ok' && res.polished) {
            const nextText = res.text.trim()
            if (nextText && nextText !== cleaned) {
              finishPolish(nextText, true)
              return
            }
          } else if (res && 'cacheUnavailable' in res && res.cacheUnavailable) {
            cachedPolishUnavailableUntil = Date.now() + STREAM_UNAVAILABLE_TTL_MS
          }
          finishPolish(cleaned, false)
        })
        .catch(() => {
          finishPolish(cleaned, false)
        })
    },
    [
      clearTimers,
      cleanupAudioGraph,
      cleanupSubscription,
      commitFinalText,
      dispatchSession,
      i18n?.language,
      releaseVoiceLock,
      resetTransient,
      t
    ]
  )

  const pumpStreamFrames = useCallback((runId: number) => {
    if (drainTimerRef.current !== null) {
      clearTimeout(drainTimerRef.current)
      drainTimerRef.current = null
    }
    if (unmountedRef.current || runId !== runIdRef.current) return
    const state = sessionStateRef.current
    if (state.phase !== 'streaming' || !state.streamReady) return
    const buffer = frameBufferRef.current
    const sid = streamSessionIdRef.current
    const sendChunk = window.imageCanvas?.sendAudioStreamChunk
    if (!buffer || !sid || typeof sendChunk !== 'function') return

    const inflight = Math.max(0, sentSeqRef.current - ackedSeqRef.current)
    const allowance = Math.max(0, MAX_INFLIGHT_FRAMES - inflight)
    if (allowance > 0) {
      const sendable = buffer.drainSendable(Date.now(), allowance)
      for (const frame of sendable) {
        sendChunk({ sessionId: sid, seq: frame.seq, pcm: frame.pcm })
        sentSeqRef.current = frame.seq
      }
    }

    if (buffer.getUnsentCount() > 0) {
      const waitMs = Math.max(25, buffer.msUntilNextSend(Date.now()))
      drainTimerRef.current = setTimeout(() => {
        pumpStreamFrames(runId)
      }, waitMs)
    }
  }, [])

  const runHttpFallback = useCallback(
    async (runId: number) => {
      if (unmountedRef.current || runId !== runIdRef.current) return
      const bridge = window.imageCanvas
      const buffer = frameBufferRef.current
      const confirmedSoFar = transcriptRef.current.confirmedText.trim()

      const sid = streamSessionIdRef.current
      if (sid) {
        streamSessionIdRef.current = null
        cleanupSubscription()
        void bridge?.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
      }
      if (finalizingTimerRef.current !== null) {
        clearTimeout(finalizingTimerRef.current)
        finalizingTimerRef.current = null
      }

      if (!buffer || !buffer.hasAudio() || typeof bridge?.transcribeAudio !== 'function') {
        clearTimers()
        resetTransient()
        dispatchSession({ type: 'RESET' })
        setError(t('voice.tooShort'))
        return
      }

      const requestId = createUuid()
      httpRequestIdRef.current = requestId

      try {
        const wavBytes = buffer.encodeWav()
        const audioBase64 = uint8ToBase64(wavBytes)
        const lang = i18n?.language?.toLowerCase().startsWith('zh') ? 'zh' : undefined
        const res = await bridge.transcribeAudio({
          audioBase64,
          mimeType: 'audio/wav',
          filename: 'workbench-voice.wav',
          language: lang,
          requestId
        })

        if (runId !== runIdRef.current || unmountedRef.current) return
        httpRequestIdRef.current = null

        if (res.status === 'cancelled') {
          clearTimers()
          resetTransient()
          dispatchSession({ type: 'RESET' })
          return
        }

        if (res.status === 'ok') {
          const text = res.text.trim()
          const savedAnchor = anchorRef.current
          dispatchSession({ type: 'HTTP_DONE', text })
          deliverFinalTextWithPolish(runId, text, savedAnchor)
          return
        }

        clearTimers()
        resetTransient()
        dispatchSession({ type: 'HTTP_FAILED', message: res.message, confirmedText: confirmedSoFar })
        if (confirmedSoFar) {
          setPreservedPartialText(confirmedSoFar)
          setError(t('voice.incompleteWithPartial'))
        } else if (res.status === 'disabled' || res.status === 'not_configured') {
          setError(t('voice.notConfigured'))
        } else if (res.status === 'too_large') {
          setError(t('voice.tooLarge'))
        } else {
          setError(t('voice.failed'))
        }
      } catch {
        if (runId !== runIdRef.current || unmountedRef.current) return
        httpRequestIdRef.current = null
        clearTimers()
        resetTransient()
        dispatchSession({ type: 'HTTP_FAILED', confirmedText: confirmedSoFar })
        if (confirmedSoFar) {
          setPreservedPartialText(confirmedSoFar)
          setError(t('voice.incompleteWithPartial'))
        } else {
          setError(t('voice.failed'))
        }
      }
    },
    [clearTimers, cleanupSubscription, deliverFinalTextWithPolish, dispatchSession, i18n?.language, resetTransient, t]
  )

  const cancel = useCallback(() => {
    if (isPolishingRef.current) {
      const raw = pendingPolishRawRef.current
      const savedAnchor = pendingPolishAnchorRef.current
      runIdRef.current++
      isPolishingRef.current = false
      pendingPolishRawRef.current = null
      pendingPolishAnchorRef.current = null
      clearTimers()
      resetTransient()
      if (!unmountedRef.current) {
        setIsPolishing(false)
      }
      releaseVoiceLock()
      if (raw) {
        commitFinalText(raw, savedAnchor)
      }
      return
    }
    if (!isVoiceSessionActive(sessionStateRef.current.phase) && opLockRef.current !== 'voice') return
    runIdRef.current++
    dispatchSession({ type: 'CANCEL' })

    const sid = streamSessionIdRef.current
    const reqId = httpRequestIdRef.current

    clearTimers()
    cleanupSubscription()
    cleanupAudioGraph()
    resetTransient()

    if (sid) {
      void window.imageCanvas?.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
    }
    if (reqId) {
      void window.imageCanvas?.cancelTranscribeAudio?.(reqId).catch(() => undefined)
    }

    dispatchSession({ type: 'CANCEL_COMPLETE' })
    releaseVoiceLock()
  }, [clearTimers, cleanupAudioGraph, cleanupSubscription, dispatchSession, opLockRef, releaseVoiceLock, resetTransient])

  const stop = useCallback(async () => {
    const phase = sessionStateRef.current.phase
    if (phase !== 'capturing' && phase !== 'streaming' && phase !== 'fallbackRecording') return

    const runId = runIdRef.current
    const recordedMs = startedAtRef.current > 0 ? Date.now() - startedAtRef.current : 0

    const resampler = resamplerRef.current
    const buffer = frameBufferRef.current
    if (resampler && buffer) {
      const flushed = resampler.flush()
      if (flushed.length > 0) buffer.pushSamples(flushed)
      buffer.flushTail()
    }

    cleanupAudioGraph()
    if (handshakeTimerRef.current !== null) {
      clearTimeout(handshakeTimerRef.current)
      handshakeTimerRef.current = null
    }
    if (drainTimerRef.current !== null) {
      clearTimeout(drainTimerRef.current)
      drainTimerRef.current = null
    }

    if (recordedMs < MIN_RECORDING_MS || !buffer?.hasAudio()) {
      const sid = streamSessionIdRef.current
      clearTimers()
      cleanupSubscription()
      resetTransient()
      dispatchSession({ type: 'RESET' })
      if (sid) void window.imageCanvas?.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
      setError(t('voice.tooShort'))
      return
    }

    const next = dispatchSession({ type: 'STOP', hasAudio: true })
    if (next.phase === 'finalizing') {
      const sid = streamSessionIdRef.current
      const bridge = window.imageCanvas
      if (sid && buffer && typeof bridge?.sendAudioStreamChunk === 'function' && typeof bridge?.stopAudioStream === 'function') {
        const remaining = buffer.drainSendable(Date.now() + 60_000)
        for (const frame of remaining) {
          bridge.sendAudioStreamChunk({ sessionId: sid, seq: frame.seq, pcm: frame.pcm })
          sentSeqRef.current = frame.seq
        }
        try {
          const stopped = await bridge.stopAudioStream({ sessionId: sid })
          if (runId !== runIdRef.current || unmountedRef.current) return
          if (!stopped) {
            dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
            void runHttpFallback(runId)
            return
          }
          finalizingTimerRef.current = setTimeout(() => {
            if (runId !== runIdRef.current || unmountedRef.current) return
            if (sessionStateRef.current.phase === 'finalizing') {
              dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
              void runHttpFallback(runId)
            }
          }, FINALIZING_TIMEOUT_MS)
        } catch {
          if (runId !== runIdRef.current || unmountedRef.current) return
          dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
          void runHttpFallback(runId)
        }
      } else {
        dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
        void runHttpFallback(runId)
      }
      return
    }

    if (next.phase === 'httpTranscribing') {
      void runHttpFallback(runId)
    }
  }, [clearTimers, cleanupAudioGraph, cleanupSubscription, dispatchSession, resetTransient, runHttpFallback, t])

  const start = useCallback(
    async (textarea?: HTMLTextAreaElement | null) => {
      if (!hydrated || !active || !available) return
      // Synchronous mutual-exclusion lock: prevents double-click race with enhance or submit
      if (opLockRef.current !== 'idle' || sessionStateRef.current.phase !== 'idle') return
      const bridge = window.imageCanvas
      if (!bridge) return
      if (!navigator.mediaDevices?.getUserMedia) {
        setError(t('voice.noMicrophone'))
        return
      }

      opLockRef.current = 'voice'
      const runId = ++runIdRef.current
      const stale = () => unmountedRef.current || runId !== runIdRef.current

      const currentText = promptRef.current
      const selStart = textarea?.selectionStart ?? currentText.length
      const selEnd = textarea?.selectionEnd ?? selStart
      const selDir =
        textarea?.selectionDirection === 'backward' || textarea?.selectionDirection === 'forward'
          ? textarea.selectionDirection
          : 'none'
      const nextAnchor: VoiceAnchor = {
        contextId: contextIdRef.current,
        draftRevision: ++draftRevRef.current,
        originalText: currentText,
        selectionStart: selStart,
        selectionEnd: selEnd,
        selectionDirection: selDir
      }
      anchorRef.current = nextAnchor
      setAnchor(nextAnchor)
      setError('')
      setPreservedPartialText(null)
      setLastPolishUndo(null)
      setConfirmedText('')
      setInterimText('')

      const streamSessionId = createUuid()
      const hasStreamApi =
        typeof bridge.startAudioStream === 'function' &&
        typeof bridge.onAudioStreamEvent === 'function' &&
        typeof bridge.sendAudioStreamChunk === 'function'
      const skipStreaming = !hasStreamApi || Date.now() < cachedStreamUnavailableUntil

      transcriptRef.current = createInitialTranscriptState()
      sentSeqRef.current = 0
      ackedSeqRef.current = 0
      startedAtRef.current = 0

      dispatchSession({ type: 'BEGIN_START', sessionId: streamSessionId, skipStreaming })

      const handleStreamEvent = (event: AudioStreamClientEvent) => {
        if (stale() || event.sessionId !== streamSessionIdRef.current) return

        if (event.type === 'ready') {
          if (handshakeTimerRef.current !== null) {
            clearTimeout(handshakeTimerRef.current)
            handshakeTimerRef.current = null
          }
          if (event.maxDurationSeconds > 0) {
            maxDurationSecRef.current = Math.min(180, Math.max(15, event.maxDurationSeconds))
          }
          dispatchSession({ type: 'STREAM_READY' })
          pumpStreamFrames(runId)
          return
        }

        if (event.type === 'ack') {
          if (event.ackedSeq > ackedSeqRef.current) ackedSeqRef.current = event.ackedSeq
          pumpStreamFrames(runId)
          return
        }

        if (event.type === 'partial' || event.type === 'final') {
          transcriptRef.current = reduceTranscriptEvent(transcriptRef.current, event)
          scheduleTranscriptUIUpdate(event.type === 'final')
          return
        }

        if (event.type === 'done') {
          if (finalizingTimerRef.current !== null) {
            clearTimeout(finalizingTimerRef.current)
            finalizingTimerRef.current = null
          }
          transcriptRef.current = reduceTranscriptEvent(transcriptRef.current, {
            type: 'done',
            text: event.text,
            complete: event.complete,
            duration_ms: event.durationMs
          })
          scheduleTranscriptUIUpdate(true)

          const next = dispatchSession({ type: 'STREAM_DONE', text: event.text, complete: event.complete })
          if (next.phase === 'completed') {
            const savedAnchor = anchorRef.current
            deliverFinalTextWithPolish(runId, event.text, savedAnchor)
          } else if (next.phase === 'httpTranscribing') {
            void runHttpFallback(runId)
          }
          return
        }

        if (event.type === 'error') {
          if (handshakeTimerRef.current !== null) {
            clearTimeout(handshakeTimerRef.current)
            handshakeTimerRef.current = null
          }
          if (event.cacheUnavailable) {
            cachedStreamUnavailableUntil = Date.now() + STREAM_UNAVAILABLE_TTL_MS
          }
          if (event.code === 'audio_stream_timeout') {
            const spoken = getDisplayTranscript(transcriptRef.current).fullText.trim()
            const savedAnchor = anchorRef.current
            if (spoken) {
              setError(t('voice.silenceAutoStopped'))
              deliverFinalTextWithPolish(runId, spoken, savedAnchor)
            } else {
              clearTimers()
              cleanupSubscription()
              cleanupAudioGraph()
              resetTransient()
              dispatchSession({ type: 'RESET' })
              setError(t('voice.silenceAutoStoppedEmpty'))
            }
            return
          }
          const next = dispatchSession({
            type: 'STREAM_FAILED',
            reason: mapErrorCodeToReason(event.code),
            message: event.message
          })
          streamSessionIdRef.current = null
          cleanupSubscription()
          if (next.phase === 'httpTranscribing') {
            void runHttpFallback(runId)
          }
          return
        }

        if (event.type === 'closed') {
          const curPhase = sessionStateRef.current.phase
          if (curPhase === 'capturing' || curPhase === 'streaming' || curPhase === 'finalizing') {
            const next = dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
            streamSessionIdRef.current = null
            cleanupSubscription()
            if (next.phase === 'httpTranscribing') {
              void runHttpFallback(runId)
            }
          }
        }
      }

      if (!skipStreaming && bridge.startAudioStream && bridge.onAudioStreamEvent) {
        streamSessionIdRef.current = streamSessionId
        streamUnsubRef.current = bridge.onAudioStreamEvent(handleStreamEvent)
        const lang = i18n?.language?.toLowerCase().startsWith('zh') ? 'zh' : undefined

        handshakeTimerRef.current = setTimeout(() => {
          if (stale()) return
          const cur = sessionStateRef.current
          if (!cur.streamReady && (cur.phase === 'starting' || cur.phase === 'capturing')) {
            const sid = streamSessionIdRef.current
            streamSessionIdRef.current = null
            cleanupSubscription()
            if (sid) void bridge.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
            dispatchSession({ type: 'HANDSHAKE_TIMEOUT' })
          }
        }, VOICE_HANDSHAKE_BUDGET_MS)

        void bridge
          .startAudioStream({ sessionId: streamSessionId, language: lang })
          .then((startRes) => {
            if (stale()) return
            if (!startRes.ok) {
              if (handshakeTimerRef.current !== null) {
                clearTimeout(handshakeTimerRef.current)
                handshakeTimerRef.current = null
              }
              if (startRes.cacheUnavailable) {
                cachedStreamUnavailableUntil = Date.now() + STREAM_UNAVAILABLE_TTL_MS
              }
              streamSessionIdRef.current = null
              cleanupSubscription()
              dispatchSession({
                type: 'STREAM_FAILED',
                reason: mapErrorCodeToReason(startRes.code),
                message: startRes.message
              })
            }
          })
          .catch(() => {
            if (stale()) return
            streamSessionIdRef.current = null
            cleanupSubscription()
            dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
          })
      }

      // Request OS/sandbox microphone grant via main process
      try {
        const perm = await bridge.requestMicrophonePermission?.()
        if (stale()) return
        if (perm === 'denied' || perm === 'restricted') {
          const sid = streamSessionIdRef.current
          clearTimers()
          cleanupSubscription()
          resetTransient()
          dispatchSession({ type: 'STREAM_FAILED', reason: 'permission_denied' })
          if (sid) void bridge.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
          setError(t('voice.permissionDenied'))
          return
        }
      } catch {
        if (stale()) return
        const sid = streamSessionIdRef.current
        clearTimers()
        cleanupSubscription()
        resetTransient()
        dispatchSession({ type: 'STREAM_FAILED', reason: 'permission_denied' })
        if (sid) void bridge.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
        setError(t('voice.permissionDenied'))
        return
      }

      // Acquire microphone stream (audio ONLY)
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1
          }
        })
        if (stale()) {
          for (const track of stream.getTracks()) track.stop()
          return
        }
        mediaStreamRef.current = stream

        const AudioCtx =
          window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
        const audioContext = new AudioCtx()
        audioContextRef.current = audioContext
        if (audioContext.state === 'suspended') {
          await audioContext.resume()
          if (stale()) return
        }

        const source = audioContext.createMediaStreamSource(stream)
        const silentGain = audioContext.createGain()
        silentGain.gain.value = 0

        const resampler = new PcmResampler(audioContext.sampleRate || 48000, AUDIO_STREAM_SAMPLE_RATE)
        const frameBuffer = new PcmFrameBuffer({ maxDurationSeconds: maxDurationSecRef.current })
        resamplerRef.current = resampler
        frameBufferRef.current = frameBuffer

        const handleFloatChunk = (samples: Float32Array) => {
          if (stale() || samples.length === 0) return
          const phase = sessionStateRef.current.phase
          if (phase !== 'starting' && phase !== 'capturing' && phase !== 'streaming' && phase !== 'fallbackRecording') {
            return
          }
          if (!sessionStateRef.current.hasFirstAudioSample) {
            startedAtRef.current = Date.now()
            dispatchSession({ type: 'FIRST_AUDIO_SAMPLE' })
          }
          const pcm16 = resampler.process(samples)
          if (pcm16.length > 0) {
            const rms = computePcm16Rms(pcm16)
            const now = Date.now()
            if (rms >= AUDIO_SILENCE_RMS_THRESHOLD) {
              hasSpeechRef.current = true
              silenceSinceRef.current = null
            } else if (silenceSinceRef.current === null) {
              silenceSinceRef.current = now
            } else if (now - silenceSinceRef.current >= AUDIO_LOCAL_SILENCE_TIMEOUT_MS) {
              if (!hasSpeechRef.current) {
                cancel()
                setError(t('voice.silenceAutoStoppedEmpty'))
              } else {
                setError(t('voice.silenceAutoStopped'))
                void stop()
              }
              return
            }

            const { capped } = frameBuffer.pushSamples(pcm16)
            if (sessionStateRef.current.phase === 'streaming') {
              pumpStreamFrames(runId)
            }
            if (capped) {
              void stop()
            }
          }
        }

        let attachedWorklet = false
        if (audioContext.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
          try {
            const workletUrl = new URL('./pcm-capture-worklet.js', window.location.href).href
            await audioContext.audioWorklet.addModule(workletUrl)
            if (stale()) return
            const workletNode = new AudioWorkletNode(audioContext, 'pcm-capture-processor', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              channelCount: 1,
              processorOptions: { chunkSize: 1024 }
            })
            workletNode.port.onmessage = (event) => {
              const payload = event.data as { type?: string; samples?: Float32Array } | undefined
              if (payload?.type === 'pcm' && payload.samples instanceof Float32Array) {
                handleFloatChunk(payload.samples)
              }
            }
            source.connect(workletNode)
            workletNode.connect(silentGain)
            silentGain.connect(audioContext.destination)
            workletNodeRef.current = workletNode
            attachedWorklet = true
          } catch {
            // Fallback to ScriptProcessorNode cleanly
          }
        }

        if (!attachedWorklet) {
          const processor = audioContext.createScriptProcessor(4096, 1, 1)
          processor.onaudioprocess = (event) => {
            const input = event.inputBuffer.getChannelData(0)
            handleFloatChunk(new Float32Array(input))
          }
          source.connect(processor)
          processor.connect(silentGain)
          silentGain.connect(audioContext.destination)
          processorRef.current = processor
        }

        sourceRef.current = source
        setElapsedSec(0)

        timerRef.current = setInterval(() => {
          if (stale() || startedAtRef.current <= 0) return
          const secs = Math.floor((Date.now() - startedAtRef.current) / 1000)
          setElapsedSec(secs)
          if (secs >= maxDurationSecRef.current) {
            void stop()
          }
        }, 250)
      } catch (err) {
        if (stale()) return
        const sid = streamSessionIdRef.current
        clearTimers()
        cleanupSubscription()
        cleanupAudioGraph()
        resetTransient()
        if (sid) void bridge.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
        const name = err instanceof DOMException ? err.name : (err as { name?: string })?.name || ''
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
          dispatchSession({ type: 'STREAM_FAILED', reason: 'permission_denied' })
          setError(t('voice.permissionDenied'))
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          dispatchSession({ type: 'RESET' })
          setError(t('voice.noMicrophone'))
        } else if (name === 'NotReadableError' || name === 'TrackStartError') {
          dispatchSession({ type: 'RESET' })
          setError(t('voice.deviceBusy'))
        } else {
          dispatchSession({ type: 'RESET' })
          setError(t('voice.startFailed'))
        }
      }
    },
    [
      active,
      available,
      clearTimers,
      cleanupAudioGraph,
      cleanupSubscription,
      deliverFinalTextWithPolish,
      dispatchSession,
      hydrated,
      i18n?.language,
      opLockRef,
      pumpStreamFrames,
      resetTransient,
      runHttpFallback,
      scheduleTranscriptUIUpdate,
      stop,
      t
    ]
  )

  // Cancel on contextId switch or tab deactivation
  const prevContextIdRef = useRef(contextId)
  useEffect(() => {
    if (prevContextIdRef.current !== contextId) {
      prevContextIdRef.current = contextId
      cancel()
      setPreservedPartialText(null)
      setLastPolishUndo(null)
      setError('')
    }
  }, [cancel, contextId])

  // Clear polish undo as soon as user manually edits, enhances, or submits the prompt
  useEffect(() => {
    if (lastPolishUndo && prompt !== lastPolishUndo.polishedPrompt) {
      setLastPolishUndo(null)
    }
  }, [lastPolishUndo, prompt])

  useEffect(() => {
    if (!active) {
      cancel()
    }
  }, [active, cancel])

  // Unmount cleanup
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      runIdRef.current++
      isPolishingRef.current = false
      pendingPolishRawRef.current = null
      pendingPolishAnchorRef.current = null
      const sid = streamSessionIdRef.current
      const reqId = httpRequestIdRef.current
      clearTimers()
      cleanupSubscription()
      cleanupAudioGraph()
      resetTransient()
      releaseVoiceLock()
      if (sid) void window.imageCanvas?.cancelAudioStream?.({ sessionId: sid }).catch(() => undefined)
      if (reqId) void window.imageCanvas?.cancelTranscribeAudio?.(reqId).catch(() => undefined)
    }
  }, [clearTimers, cleanupAudioGraph, cleanupSubscription, releaseVoiceLock, resetTransient])

  const toggle = useCallback(
    (textarea?: HTMLTextAreaElement | null) => {
      const phase = sessionStateRef.current.phase
      if (phase === 'capturing' || phase === 'streaming' || phase === 'fallbackRecording') {
        void stop()
      } else if (phase === 'idle') {
        void start(textarea)
      }
    },
    [start, stop]
  )

  const acceptPreservedPartial = useCallback(() => {
    if (!preservedPartialText) return
    const text = preservedPartialText
    setPreservedPartialText(null)
    setError('')
    commitFinalText(text)
  }, [commitFinalText, preservedPartialText])

  const dismissPreservedPartial = useCallback(() => {
    setPreservedPartialText(null)
    setError('')
  }, [])

  const undoLastPolish = useCallback(() => {
    if (!lastPolishUndo) return
    const raw = lastPolishUndo.rawPrompt
    setLastPolishUndo(null)
    onCommitRef.current(raw)
  }, [lastPolishUndo])

  const clearPolishUndo = useCallback(() => {
    setLastPolishUndo(null)
  }, [])

  const clearError = useCallback(() => {
    setError('')
  }, [])

  const isActive = isVoiceSessionActive(sessionState.phase) || isPolishing

  const displayValue = useCallback(
    (currentPrompt: string) => {
      if (!isActive || !anchor) return currentPrompt
      return renderLiveSpan(anchor, confirmedText, interimText).displayText
    },
    [anchor, confirmedText, interimText, isActive]
  )

  return {
    available,
    status: sessionState.phase,
    isActive,
    isPolishing,
    elapsedSec,
    confirmedText,
    interimText,
    preservedPartialText,
    lastPolishUndo,
    error,
    displayValue,
    start: (ta) => void start(ta),
    stop: () => void stop(),
    cancel,
    toggle,
    acceptPreservedPartial,
    dismissPreservedPartial,
    undoLastPolish,
    clearPolishUndo,
    clearError
  }
}
