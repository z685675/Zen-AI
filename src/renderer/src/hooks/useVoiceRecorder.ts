import { loggerService } from '@logger'
import store from '@renderer/store'
import type { Provider } from '@renderer/types'
import { uint8ArrayToBase64 } from '@renderer/utils/audioWavEncoder'
import {
  AUDIO_LOCAL_SILENCE_TIMEOUT_MS,
  AUDIO_SILENCE_RMS_THRESHOLD,
  AUDIO_STREAM_SAMPLE_RATE,
  PcmFrameBuffer,
  PcmResampler,
  VOICE_HANDSHAKE_BUDGET_MS,
  computePcm16Rms,
  createInitialTranscriptState,
  createInitialVoiceSessionState,
  getDisplayTranscript,
  isVoiceSessionActive,
  reduceTranscriptEvent,
  transitionVoiceSession,
  type TranscriptState,
  type VoiceFailureReason,
  type VoiceSessionPhase,
  type VoiceSessionState
} from '@shared/audio'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { type AudioStreamClientEvent, shouldPolishVoiceTranscript } from '@shared/managedAudio'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const logger = loggerService.withContext('useVoiceRecorder')

export type VoiceRecorderStatus = VoiceSessionPhase

const DEFAULT_MAX_RECORDING_SECONDS = 60
const MIN_RECORDING_MS = 350
const DEFAULT_LEVELS = [0.22, 0.32, 0.45, 0.32, 0.22]
const STREAM_UNAVAILABLE_TTL_MS = 5 * 60_000
const UI_TRANSCRIPT_THROTTLE_MS = 60 // ~16 Hz
const MAX_INFLIGHT_STREAM_FRAMES = 16
const FINALIZING_TIMEOUT_MS = 8_000

// 5-minute per-account (baseURL + apiKey) cache ONLY for audio_stream_disabled / audio_stream_not_configured.
const streamingUnavailableCache = new Map<string, number>()
const polishUnavailableCache = new Map<string, number>()

export function clearStreamingUnavailableCacheForTest(): void {
  streamingUnavailableCache.clear()
  polishUnavailableCache.clear()
}

function getGatewayCacheKey(gateway: { baseURL: string; apiKey: string }): string {
  return `${gateway.baseURL}::${gateway.apiKey}`
}

function isStreamingCachedUnavailable(gateway: { baseURL: string; apiKey: string }, now = Date.now()): boolean {
  const key = getGatewayCacheKey(gateway)
  const until = streamingUnavailableCache.get(key)
  if (!until) return false
  if (now >= until) {
    streamingUnavailableCache.delete(key)
    return false
  }
  return true
}

function markStreamingUnavailable(gateway: { baseURL: string; apiKey: string }, now = Date.now()): void {
  streamingUnavailableCache.set(getGatewayCacheKey(gateway), now + STREAM_UNAVAILABLE_TTL_MS)
}

function isPolishCachedUnavailable(gateway: { baseURL: string; apiKey: string }, now = Date.now()): boolean {
  const key = getGatewayCacheKey(gateway)
  const until = polishUnavailableCache.get(key)
  if (!until) return false
  if (now >= until) {
    polishUnavailableCache.delete(key)
    return false
  }
  return true
}

function markPolishUnavailable(gateway: { baseURL: string; apiKey: string }, now = Date.now()): void {
  polishUnavailableCache.set(getGatewayCacheKey(gateway), now + STREAM_UNAVAILABLE_TTL_MS)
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

function extractFirstApiKey(rawKey?: string): string {
  if (!rawKey) return ''
  for (const part of rawKey.split(',')) {
    const trimmed = part.trim()
    if (trimmed && !/\s/.test(trimmed)) return trimmed
  }
  return ''
}

export function resolveManagedVoiceGateway(providers: readonly Provider[]): { baseURL: string; apiKey: string } | null {
  for (const provider of providers) {
    const baseURL = provider.apiHost?.trim()
    const apiKey = extractFirstApiKey(provider.apiKey)
    if (provider.enabled === false || !baseURL || !apiKey) continue
    if (isZenManagedApiHost(baseURL) && /^https:\/\//i.test(baseURL)) return { baseURL, apiKey }
  }
  return null
}

function mapStreamErrorToReason(code: string): VoiceFailureReason {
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

export interface VoiceTranscribedMeta {
  readonly rawText: string
  readonly polished: boolean
}

export interface UseVoiceRecorderOptions {
  onTranscribed: (text: string, meta?: VoiceTranscribedMeta) => void
  onPartialFailure?: (confirmedText: string) => void
  disabled?: boolean
}

function readProvidersFromStore(): readonly Provider[] {
  try {
    return store?.getState?.()?.llm?.providers ?? []
  } catch {
    return []
  }
}

export function useVoiceRecorder({ onTranscribed, onPartialFailure, disabled = false }: UseVoiceRecorderOptions) {
  const { t, i18n } = useTranslation()
  const [gatewayAvailable, setGatewayAvailable] = useState(() =>
    Boolean(resolveManagedVoiceGateway(readProvidersFromStore()))
  )

  useEffect(() => {
    const sync = () => {
      setGatewayAvailable(Boolean(resolveManagedVoiceGateway(readProvidersFromStore())))
    }
    sync()
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = typeof store?.subscribe === 'function' ? store.subscribe(sync) : undefined
    } catch {
      unsubscribe = undefined
    }
    return () => {
      unsubscribe?.()
    }
  }, [])

  const [sessionState, setSessionState] = useState<VoiceSessionState>(() => createInitialVoiceSessionState())
  const [elapsedSec, setElapsedSec] = useState(0)
  const [levels, setLevels] = useState<number[]>(DEFAULT_LEVELS)
  const [confirmedText, setConfirmedText] = useState('')
  const [interimText, setInterimText] = useState('')
  const [preservedPartialText, setPreservedPartialText] = useState<string | null>(null)
  const [isPolishing, setIsPolishing] = useState(false)

  const sessionStateRef = useRef<VoiceSessionState>(sessionState)
  const isPolishingRef = useRef(false)
  const pendingPolishRawRef = useRef<string | null>(null)
  const polishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const runIdRef = useRef(0)
  const streamSessionIdRef = useRef<string | null>(null)
  const httpRequestIdRef = useRef<string | null>(null)
  const unmountedRef = useRef(false)
  const gatewayRef = useRef<ReturnType<typeof resolveManagedVoiceGateway>>(null)
  const maxDurationSecRef = useRef<number>(DEFAULT_MAX_RECORDING_SECONDS)

  // Audio graph resources
  const streamRef = useRef<MediaStream | null>(null)
  const contextRef = useRef<AudioContext | null>(null)
  const workletNodeRef = useRef<AudioWorkletNode | null>(null)
  const processorRef = useRef<ScriptProcessorNode | null>(null)
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)

  // Canonical single-buffer PCM16 pipeline (@shared/audio)
  const resamplerRef = useRef<PcmResampler | null>(null)
  const frameBufferRef = useRef<PcmFrameBuffer | null>(null)
  const transcriptRef = useRef<TranscriptState>(createInitialTranscriptState())

  // Stream send / backpressure / timers
  const sentSeqRef = useRef(0)
  const ackedSeqRef = useRef(0)
  const startedAtRef = useRef(0)
  const hasSpeechRef = useRef(false)
  const silenceSinceRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const handshakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const drainTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const finalizingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const uiThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastUiSyncMsRef = useRef(0)
  const streamUnsubscribeRef = useRef<(() => void) | null>(null)

  const onTranscribedRef = useRef(onTranscribed)
  onTranscribedRef.current = onTranscribed
  const onPartialFailureRef = useRef(onPartialFailure)
  onPartialFailureRef.current = onPartialFailure

  const dispatchSession = useCallback((event: Parameters<typeof transitionVoiceSession>[1]): VoiceSessionState => {
    const next = transitionVoiceSession(sessionStateRef.current, event)
    sessionStateRef.current = next
    if (!unmountedRef.current) {
      setSessionState(next)
    }
    return next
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
      if (elapsed >= UI_TRANSCRIPT_THROTTLE_MS) {
        flushTranscriptToUI()
        return
      }
      if (uiThrottleTimerRef.current === null) {
        uiThrottleTimerRef.current = setTimeout(() => {
          flushTranscriptToUI()
        }, UI_TRANSCRIPT_THROTTLE_MS - elapsed)
      }
    },
    [flushTranscriptToUI]
  )

  const clearTimers = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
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

  const cleanupAudioResources = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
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
    try {
      analyserRef.current?.disconnect()
    } catch {
      /* ignore */
    }
    workletNodeRef.current = null
    processorRef.current = null
    sourceRef.current = null
    analyserRef.current = null

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop()
      }
      streamRef.current = null
    }
    if (contextRef.current) {
      void contextRef.current.close().catch(() => undefined)
      contextRef.current = null
    }
    if (!unmountedRef.current) {
      setLevels(DEFAULT_LEVELS)
      setElapsedSec(0)
    }
  }, [])

  const cleanupStreamSubscription = useCallback(() => {
    if (streamUnsubscribeRef.current) {
      streamUnsubscribeRef.current()
      streamUnsubscribeRef.current = null
    }
  }, [])

  const resetTransientState = useCallback(() => {
    transcriptRef.current = createInitialTranscriptState()
    resamplerRef.current = null
    frameBufferRef.current = null
    sentSeqRef.current = 0
    ackedSeqRef.current = 0
    hasSpeechRef.current = false
    silenceSinceRef.current = null
    streamSessionIdRef.current = null
    httpRequestIdRef.current = null
    gatewayRef.current = null
    if (!unmountedRef.current) {
      setConfirmedText('')
      setInterimText('')
    }
  }, [])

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
    const sendChunk = window.api?.audio?.sendStreamChunk
    if (!buffer || !sid || typeof sendChunk !== 'function') return

    const inflight = Math.max(0, sentSeqRef.current - ackedSeqRef.current)
    const allowance = Math.max(0, MAX_INFLIGHT_STREAM_FRAMES - inflight)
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

  const deliverFinalTranscript = useCallback(
    (runId: number, rawText: string, gateway: { baseURL: string; apiKey: string } | null) => {
      const cleaned = rawText.trim()
      if (!cleaned) {
        clearTimers()
        cleanupStreamSubscription()
        cleanupAudioResources()
        resetTransientState()
        dispatchSession({ type: 'RESET' })
        window.toast.info(t('chat.input.voice.empty_result'))
        return
      }

      const polishFn = window.api?.audio?.polish
      const canPolish =
        Boolean(gateway) &&
        typeof polishFn === 'function' &&
        shouldPolishVoiceTranscript(cleaned) &&
        !isPolishCachedUnavailable(gateway!)

      if (!canPolish) {
        clearTimers()
        cleanupStreamSubscription()
        cleanupAudioResources()
        resetTransientState()
        dispatchSession({ type: 'RESET' })
        setPreservedPartialText(null)
        onTranscribedRef.current(cleaned)
        return
      }

      clearTimers()
      cleanupStreamSubscription()
      cleanupAudioResources()
      transcriptRef.current = createInitialTranscriptState()
      resamplerRef.current = null
      frameBufferRef.current = null
      sentSeqRef.current = 0
      ackedSeqRef.current = 0
      hasSpeechRef.current = false
      silenceSinceRef.current = null
      streamSessionIdRef.current = null
      httpRequestIdRef.current = null
      gatewayRef.current = null
      dispatchSession({ type: 'RESET' })

      isPolishingRef.current = true
      pendingPolishRawRef.current = cleaned
      if (!unmountedRef.current) {
        setPreservedPartialText(null)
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
        isPolishingRef.current = false
        pendingPolishRawRef.current = null
        setIsPolishing(false)
        setConfirmedText('')
        setInterimText('')
        if (polished) {
          onTranscribedRef.current(finalText, { rawText: cleaned, polished: true })
        } else {
          onTranscribedRef.current(finalText)
        }
      }

      polishTimerRef.current = setTimeout(() => {
        finishPolish(cleaned, false)
      }, 3200)

      void polishFn({
        baseURL: gateway!.baseURL,
        apiKey: gateway!.apiKey,
        text: cleaned,
        language: lang
      })
        .then((res) => {
          if (res && res.status === 'ok' && res.polished) {
            const nextText = res.text.trim()
            if (nextText && nextText !== cleaned) {
              finishPolish(nextText, true)
              return
            }
          } else if (res && 'cacheUnavailable' in res && res.cacheUnavailable && gateway) {
            markPolishUnavailable(gateway)
          }
          finishPolish(cleaned, false)
        })
        .catch(() => {
          finishPolish(cleaned, false)
        })
    },
    [
      clearTimers,
      cleanupAudioResources,
      cleanupStreamSubscription,
      dispatchSession,
      i18n?.language,
      resetTransientState,
      t
    ]
  )

  const runHttpFallback = useCallback(
    async (runId: number) => {
      if (unmountedRef.current || runId !== runIdRef.current) return
      const gateway = gatewayRef.current
      const buffer = frameBufferRef.current
      const confirmedSoFar = transcriptRef.current.confirmedText.trim()

      // Cancel any residual stream session
      const sid = streamSessionIdRef.current
      if (sid) {
        streamSessionIdRef.current = null
        cleanupStreamSubscription()
        void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)
      }
      if (finalizingTimerRef.current !== null) {
        clearTimeout(finalizingTimerRef.current)
        finalizingTimerRef.current = null
      }

      if (!buffer || !buffer.hasAudio()) {
        clearTimers()
        resetTransientState()
        dispatchSession({ type: 'RESET' })
        window.toast.info(t('chat.input.voice.too_short'))
        return
      }

      const current = resolveManagedVoiceGateway(readProvidersFromStore())
      if (!gateway || current?.baseURL !== gateway.baseURL || current.apiKey !== gateway.apiKey) {
        clearTimers()
        resetTransientState()
        dispatchSession({ type: 'RESET' })
        window.toast.error(t('chat.input.voice.not_configured'))
        return
      }

      const requestId = createUuid()
      httpRequestIdRef.current = requestId

      try {
        const wavBytes = buffer.encodeWav()
        const audioBase64 = uint8ArrayToBase64(wavBytes)
        const lang = i18n?.language?.toLowerCase().startsWith('zh') ? 'zh' : undefined

        const res = await window.api.audio.transcribe({
          baseURL: gateway.baseURL,
          apiKey: gateway.apiKey,
          audioBase64,
          mimeType: 'audio/wav',
          filename: 'voice-input.wav',
          language: lang,
          requestId
        })

        if (runId !== runIdRef.current || unmountedRef.current) return
        httpRequestIdRef.current = null

        if (res.status === 'cancelled') {
          clearTimers()
          resetTransientState()
          dispatchSession({ type: 'RESET' })
          return
        }

        if (res.status === 'ok') {
          const text = res.text.trim()
          dispatchSession({ type: 'HTTP_DONE', text })
          deliverFinalTranscript(runId, text, gateway)
          return
        }

        // HTTP fallback failed
        clearTimers()
        resetTransientState()
        dispatchSession({ type: 'HTTP_FAILED', message: res.message, confirmedText: confirmedSoFar })

        if (confirmedSoFar) {
          setPreservedPartialText(confirmedSoFar)
          onPartialFailureRef.current?.(confirmedSoFar)
          window.toast.warning(t('chat.input.voice.incomplete_with_partial'))
        } else if (res.status === 'disabled' || res.status === 'not_configured') {
          window.toast.error(t('chat.input.voice.not_configured'))
        } else if (res.status === 'too_large') {
          window.toast.error(t('chat.input.voice.too_large'))
        } else {
          window.toast.error(res.message || t('chat.input.voice.failed'))
        }
      } catch (error) {
        if (runId !== runIdRef.current || unmountedRef.current) return
        httpRequestIdRef.current = null
        logger.warn('Voice HTTP fallback transcription failed:', error as Error)
        clearTimers()
        resetTransientState()
        dispatchSession({ type: 'HTTP_FAILED', confirmedText: confirmedSoFar })
        if (confirmedSoFar) {
          setPreservedPartialText(confirmedSoFar)
          onPartialFailureRef.current?.(confirmedSoFar)
          window.toast.warning(t('chat.input.voice.incomplete_with_partial'))
        } else {
          window.toast.error(t('chat.input.voice.failed'))
        }
      }
    },
    [clearTimers, cleanupStreamSubscription, deliverFinalTranscript, dispatchSession, i18n?.language, resetTransientState, t]
  )

  const cancelRecording = useCallback(() => {
    if (isPolishingRef.current) {
      const raw = pendingPolishRawRef.current
      runIdRef.current++
      isPolishingRef.current = false
      pendingPolishRawRef.current = null
      clearTimers()
      if (!unmountedRef.current) {
        setIsPolishing(false)
        setConfirmedText('')
        setInterimText('')
      }
      if (raw) {
        onTranscribedRef.current(raw)
      }
      return
    }
    if (!isVoiceSessionActive(sessionStateRef.current.phase)) return
    runIdRef.current++
    dispatchSession({ type: 'CANCEL' })

    const sid = streamSessionIdRef.current
    const reqId = httpRequestIdRef.current

    clearTimers()
    cleanupStreamSubscription()
    cleanupAudioResources()
    resetTransientState()

    if (sid) {
      void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)
    }
    if (reqId) {
      void window.api?.audio?.cancelTranscribe?.(reqId).catch(() => undefined)
    }

    dispatchSession({ type: 'CANCEL_COMPLETE' })
  }, [clearTimers, cleanupAudioResources, cleanupStreamSubscription, dispatchSession, resetTransientState])

  const stopAndTranscribe = useCallback(async () => {
    const phase = sessionStateRef.current.phase
    if (phase !== 'capturing' && phase !== 'streaming' && phase !== 'fallbackRecording') return

    const runId = runIdRef.current
    const recordedMs = startedAtRef.current > 0 ? Date.now() - startedAtRef.current : 0

    // Flush resampler & trailing <100ms PCM frame before closing audio resources
    const resampler = resamplerRef.current
    const buffer = frameBufferRef.current
    if (resampler && buffer) {
      const flushedSamples = resampler.flush()
      if (flushedSamples.length > 0) {
        buffer.pushSamples(flushedSamples)
      }
      buffer.flushTail()
    }

    cleanupAudioResources()
    if (handshakeTimerRef.current !== null) {
      clearTimeout(handshakeTimerRef.current)
      handshakeTimerRef.current = null
    }
    if (drainTimerRef.current !== null) {
      clearTimeout(drainTimerRef.current)
      drainTimerRef.current = null
    }

    const hasAudio = Boolean(buffer?.hasAudio())
    if (recordedMs < MIN_RECORDING_MS || !hasAudio) {
      const sid = streamSessionIdRef.current
      clearTimers()
      cleanupStreamSubscription()
      resetTransientState()
      dispatchSession({ type: 'RESET' })
      if (sid) {
        void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)
      }
      window.toast.info(t('chat.input.voice.too_short'))
      return
    }

    const next = dispatchSession({ type: 'STOP', hasAudio: true })

    if (next.phase === 'finalizing') {
      const sid = streamSessionIdRef.current
      const sendChunk = window.api?.audio?.sendStreamChunk
      const stopStream = window.api?.audio?.stopStream

      if (sid && buffer && typeof sendChunk === 'function' && typeof stopStream === 'function') {
        // Flush any remaining unsent frames (including the final tail frame) before stop
        const remaining = buffer.drainSendable(Date.now() + 60_000)
        for (const frame of remaining) {
          sendChunk({ sessionId: sid, seq: frame.seq, pcm: frame.pcm })
          sentSeqRef.current = frame.seq
        }
        try {
          const stopped = await stopStream({ sessionId: sid })
          if (runId !== runIdRef.current || unmountedRef.current) return
          if (!stopped) {
            dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
            void runHttpFallback(runId)
            return
          }
          // Bounded safety timeout waiting for gateway `done`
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
  }, [
    clearTimers,
    cleanupAudioResources,
    cleanupStreamSubscription,
    dispatchSession,
    resetTransientState,
    runHttpFallback,
    t
  ])

  const startRecording = useCallback(async () => {
    if (disabled || sessionStateRef.current.phase !== 'idle') return

    const gateway = resolveManagedVoiceGateway(readProvidersFromStore())
    if (!gateway) {
      window.toast.error(t('chat.input.voice.not_configured'))
      return
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      window.toast.error(t('chat.input.voice.no_microphone'))
      return
    }

    const runId = ++runIdRef.current
    const stale = () => unmountedRef.current || runId !== runIdRef.current

    const streamSessionId = createUuid()
    const hasStreamApi =
      typeof window.api?.audio?.startStream === 'function' &&
      typeof window.api?.audio?.onStreamEvent === 'function' &&
      typeof window.api?.audio?.sendStreamChunk === 'function'
    const skipStreaming = !hasStreamApi || isStreamingCachedUnavailable(gateway)

    gatewayRef.current = gateway
    maxDurationSecRef.current = DEFAULT_MAX_RECORDING_SECONDS
    transcriptRef.current = createInitialTranscriptState()
    sentSeqRef.current = 0
    ackedSeqRef.current = 0
    startedAtRef.current = 0
    setPreservedPartialText(null)
    setConfirmedText('')
    setInterimText('')

    dispatchSession({ type: 'BEGIN_START', sessionId: streamSessionId, skipStreaming })

    // Subscribe and initiate streaming handshake in parallel with mic permission/acquisition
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
        if (event.ackedSeq > ackedSeqRef.current) {
          ackedSeqRef.current = event.ackedSeq
        }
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
          deliverFinalTranscript(runId, event.text, gatewayRef.current)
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
        if (event.cacheUnavailable && gatewayRef.current) {
          markStreamingUnavailable(gatewayRef.current)
        }
        if (event.code === 'audio_stream_timeout') {
          const spoken = getDisplayTranscript(transcriptRef.current).fullText.trim()
          const gw = gatewayRef.current
          if (spoken) {
            window.toast.info(t('chat.input.voice.silence_auto_stopped'))
            deliverFinalTranscript(runId, spoken, gw)
          } else {
            clearTimers()
            cleanupStreamSubscription()
            cleanupAudioResources()
            resetTransientState()
            dispatchSession({ type: 'RESET' })
            window.toast.info(t('chat.input.voice.silence_auto_stopped_empty'))
          }
          return
        }
        const reason = mapStreamErrorToReason(event.code)
        const next = dispatchSession({ type: 'STREAM_FAILED', reason, message: event.message })
        streamSessionIdRef.current = null
        cleanupStreamSubscription()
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
          cleanupStreamSubscription()
          if (next.phase === 'httpTranscribing') {
            void runHttpFallback(runId)
          }
        }
      }
    }

    if (!skipStreaming) {
      streamSessionIdRef.current = streamSessionId
      streamUnsubscribeRef.current = window.api.audio.onStreamEvent(handleStreamEvent)
      const lang = i18n?.language?.toLowerCase().startsWith('zh') ? 'zh' : undefined

      handshakeTimerRef.current = setTimeout(() => {
        if (stale()) return
        const cur = sessionStateRef.current
        if (!cur.streamReady && (cur.phase === 'starting' || cur.phase === 'capturing')) {
          const sid = streamSessionIdRef.current
          streamSessionIdRef.current = null
          cleanupStreamSubscription()
          if (sid) {
            void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)
          }
          dispatchSession({ type: 'HANDSHAKE_TIMEOUT' })
        }
      }, VOICE_HANDSHAKE_BUDGET_MS)

      void window.api.audio
        .startStream({
          sessionId: streamSessionId,
          baseURL: gateway.baseURL,
          apiKey: gateway.apiKey,
          language: lang
        })
        .then((startRes) => {
          if (stale()) return
          if (!startRes.ok) {
            if (handshakeTimerRef.current !== null) {
              clearTimeout(handshakeTimerRef.current)
              handshakeTimerRef.current = null
            }
            if (startRes.cacheUnavailable && gatewayRef.current) {
              markStreamingUnavailable(gatewayRef.current)
            }
            streamSessionIdRef.current = null
            cleanupStreamSubscription()
            dispatchSession({
              type: 'STREAM_FAILED',
              reason: mapStreamErrorToReason(startRes.code),
              message: startRes.message
            })
          }
        })
        .catch(() => {
          if (stale()) return
          streamSessionIdRef.current = null
          cleanupStreamSubscription()
          dispatchSession({ type: 'STREAM_FAILED', reason: 'stream_disconnected' })
        })
    }

    // 1. Check macOS / OS microphone permission via main process
    try {
      const perm = await window.api?.audio?.requestMicrophonePermission?.()
      if (stale()) return
      if (perm === 'denied' || perm === 'restricted') {
        const sid = streamSessionIdRef.current
        clearTimers()
        cleanupStreamSubscription()
        resetTransientState()
        dispatchSession({ type: 'STREAM_FAILED', reason: 'permission_denied' })
        if (sid) void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)
        window.toast.error(t('chat.input.voice.permission_denied'))
        return
      }
    } catch (error) {
      if (stale()) return
      logger.warn('Microphone permission check failed:', error as Error)
      const sid = streamSessionIdRef.current
      clearTimers()
      cleanupStreamSubscription()
      resetTransientState()
      dispatchSession({ type: 'STREAM_FAILED', reason: 'permission_denied' })
      if (sid) void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)
      window.toast.error(t('chat.input.voice.permission_denied'))
      return
    }

    // 2. Acquire microphone stream & attach AudioWorklet (with ScriptProcessor fallback)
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
      streamRef.current = stream

      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const audioContext = new AudioCtx()
      contextRef.current = audioContext
      if (audioContext.state === 'suspended') {
        await audioContext.resume()
        if (stale()) return
      }

      const source = audioContext.createMediaStreamSource(stream)
      const analyser = audioContext.createAnalyser()
      analyser.fftSize = 128
      analyser.smoothingTimeConstant = 0.72
      const silentGain = audioContext.createGain()
      silentGain.gain.value = 0

      const resampler = new PcmResampler(audioContext.sampleRate || 48000, AUDIO_STREAM_SAMPLE_RATE)
      const frameBuffer = new PcmFrameBuffer({ maxDurationSeconds: maxDurationSecRef.current })
      resamplerRef.current = resampler
      frameBufferRef.current = frameBuffer

      const handlePcmFloatChunk = (samples: Float32Array) => {
        if (stale() || samples.length === 0) return
        const curPhase = sessionStateRef.current.phase
        if (
          curPhase !== 'starting' &&
          curPhase !== 'capturing' &&
          curPhase !== 'streaming' &&
          curPhase !== 'fallbackRecording'
        ) {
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
              cancelRecording()
              window.toast.info(t('chat.input.voice.silence_auto_stopped_empty'))
            } else {
              window.toast.info(t('chat.input.voice.silence_auto_stopped'))
              void stopAndTranscribe()
            }
            return
          }

          const { capped } = frameBuffer.pushSamples(pcm16)
          if (sessionStateRef.current.phase === 'streaming') {
            pumpStreamFrames(runId)
          }
          if (capped) {
            void stopAndTranscribe()
          }
        }
      }

      let attachedWorklet = false
      if (audioContext.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          const workletUrl = new URL('../workers/pcmCaptureWorklet.js', import.meta.url).href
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
              handlePcmFloatChunk(payload.samples)
            }
          }
          source.connect(analyser)
          analyser.connect(workletNode)
          workletNode.connect(silentGain)
          silentGain.connect(audioContext.destination)
          workletNodeRef.current = workletNode
          attachedWorklet = true
        } catch (workletErr) {
          logger.debug('AudioWorklet unavailable, falling back to ScriptProcessorNode:', workletErr as Error)
        }
      }

      if (!attachedWorklet) {
        const processor = audioContext.createScriptProcessor(4096, 1, 1)
        processor.onaudioprocess = (event) => {
          const input = event.inputBuffer.getChannelData(0)
          handlePcmFloatChunk(new Float32Array(input))
        }
        source.connect(analyser)
        analyser.connect(processor)
        processor.connect(silentGain)
        silentGain.connect(audioContext.destination)
        processorRef.current = processor
      }

      sourceRef.current = source
      analyserRef.current = analyser
      setElapsedSec(0)

      const freqData = new Uint8Array(analyser.frequencyBinCount)
      const updateLevels = () => {
        if (stale() || !analyserRef.current) return
        const p = sessionStateRef.current.phase
        if (p !== 'starting' && p !== 'capturing' && p !== 'streaming' && p !== 'fallbackRecording') return
        analyserRef.current.getByteFrequencyData(freqData)
        const buckets = [2, 5, 9, 14, 20].map((idx) => {
          const v = (freqData[Math.min(idx, freqData.length - 1)] ?? 0) / 255
          return Math.max(0.18, Math.min(1, 0.18 + v * 0.92))
        })
        setLevels(buckets)
        rafRef.current = requestAnimationFrame(updateLevels)
      }
      rafRef.current = requestAnimationFrame(updateLevels)

      timerRef.current = setInterval(() => {
        if (stale() || startedAtRef.current <= 0) return
        const secs = Math.floor((Date.now() - startedAtRef.current) / 1000)
        setElapsedSec(secs)
        if (secs >= maxDurationSecRef.current) {
          void stopAndTranscribe()
        }
      }, 250)
    } catch (error) {
      if (stale()) return
      const sid = streamSessionIdRef.current
      clearTimers()
      cleanupStreamSubscription()
      cleanupAudioResources()
      resetTransientState()
      if (sid) void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)

      const name = error instanceof DOMException ? error.name : (error as { name?: string })?.name || ''
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        dispatchSession({ type: 'STREAM_FAILED', reason: 'permission_denied' })
        window.toast.error(t('chat.input.voice.permission_denied'))
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        dispatchSession({ type: 'RESET' })
        window.toast.error(t('chat.input.voice.no_microphone'))
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        dispatchSession({ type: 'RESET' })
        window.toast.error(t('chat.input.voice.device_busy'))
      } else {
        dispatchSession({ type: 'RESET' })
        logger.warn('Failed to start microphone recording:', error as Error)
        window.toast.error(t('chat.input.voice.start_failed'))
      }
    }
  }, [
    clearTimers,
    cleanupAudioResources,
    cleanupStreamSubscription,
    deliverFinalTranscript,
    disabled,
    dispatchSession,
    i18n?.language,
    pumpStreamFrames,
    resetTransientState,
    runHttpFallback,
    scheduleTranscriptUIUpdate,
    stopAndTranscribe,
    t
  ])

  // Unmount cleanup
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      runIdRef.current++
      isPolishingRef.current = false
      pendingPolishRawRef.current = null
      const sid = streamSessionIdRef.current
      const reqId = httpRequestIdRef.current
      clearTimers()
      cleanupStreamSubscription()
      cleanupAudioResources()
      resetTransientState()
      if (sid) void window.api?.audio?.cancelStream?.({ sessionId: sid }).catch(() => undefined)
      if (reqId) void window.api?.audio?.cancelTranscribe?.(reqId).catch(() => undefined)
    }
  }, [clearTimers, cleanupAudioResources, cleanupStreamSubscription, resetTransientState])

  const toggleRecording = useCallback(() => {
    const phase = sessionStateRef.current.phase
    if (phase === 'capturing' || phase === 'streaming' || phase === 'fallbackRecording') {
      void stopAndTranscribe()
    } else if (phase === 'idle') {
      void startRecording()
    }
  }, [startRecording, stopAndTranscribe])

  const acceptPreservedPartial = useCallback(() => {
    if (!preservedPartialText) return
    const text = preservedPartialText
    setPreservedPartialText(null)
    onTranscribedRef.current(text)
  }, [preservedPartialText])

  const dismissPreservedPartial = useCallback(() => {
    setPreservedPartialText(null)
  }, [])

  const status = sessionState.phase
  const isActive = isVoiceSessionActive(status) || isPolishing

  return {
    status,
    isActive,
    isPolishing,
    elapsedSec,
    levels,
    confirmedText,
    interimText,
    preservedPartialText,
    gatewayAvailable,
    startRecording,
    stopAndTranscribe,
    cancelRecording,
    toggleRecording,
    acceptPreservedPartial,
    dismissPreservedPartial
  }
}
