import { loggerService } from '@logger'
import store from '@renderer/store'
import type { Provider } from '@renderer/types'
import { encodePcm16Wav, uint8ArrayToBase64 } from '@renderer/utils/audioWavEncoder'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const logger = loggerService.withContext('useVoiceRecorder')

export type VoiceRecorderStatus = 'idle' | 'recording' | 'transcribing'

const MAX_RECORDING_SECONDS = 60
const MIN_RECORDING_MS = 350
const DEFAULT_LEVELS = [0.22, 0.32, 0.45, 0.32, 0.22]

function extractFirstApiKey(rawKey?: string): string {
  if (!rawKey) return ''
  for (const part of rawKey.split(',')) {
    const trimmed = part.trim()
    if (trimmed && !/\s/.test(trimmed)) return trimmed
  }
  return ''
}

export function resolveManagedVoiceGateway(providers: readonly Provider[]): { baseURL: string; apiKey: string } | null {
  const pick = (predicate: (p: Provider) => boolean) => {
    for (const provider of providers) {
      if (provider.enabled === false) continue
      const baseURL = provider.apiHost?.trim()
      const apiKey = extractFirstApiKey(provider.apiKey)
      if (!baseURL || !apiKey) continue
      if (predicate(provider)) return { baseURL, apiKey }
    }
    return null
  }
  return pick((p) => isZenManagedApiHost(p.apiHost)) ?? pick((p) => p.type === 'new-api')
}

export interface UseVoiceRecorderOptions {
  onTranscribed: (text: string) => void
  disabled?: boolean
}

function readProvidersFromStore(): readonly Provider[] {
  try {
    return store?.getState?.()?.llm?.providers ?? []
  } catch {
    return []
  }
}

export function useVoiceRecorder({ onTranscribed, disabled = false }: UseVoiceRecorderOptions) {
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

  const [status, setStatus] = useState<VoiceRecorderStatus>('idle')
  const [elapsedSec, setElapsedSec] = useState(0)
  const [levels, setLevels] = useState<number[]>(DEFAULT_LEVELS)

  const statusRef = useRef<VoiceRecorderStatus>('idle')
  const streamRef = useRef<MediaStream | null>(null)
  const contextRef = useRef<AudioContext | null>(null)
  const processorRef = useRef<ScriptProcessorNode | null>(null)
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const chunksRef = useRef<Float32Array[]>([])
  const sampleRateRef = useRef<number>(48000)
  const startedAtRef = useRef<number>(0)
  const rafRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const onTranscribedRef = useRef(onTranscribed)
  onTranscribedRef.current = onTranscribed

  const setStatusSync = useCallback((next: VoiceRecorderStatus) => {
    statusRef.current = next
    setStatus(next)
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
    setLevels(DEFAULT_LEVELS)
    setElapsedSec(0)
  }, [])

  useEffect(() => {
    return () => {
      chunksRef.current = []
      cleanupAudioResources()
    }
  }, [cleanupAudioResources])

  const cancelRecording = useCallback(() => {
    if (statusRef.current !== 'recording') return
    chunksRef.current = []
    cleanupAudioResources()
    setStatusSync('idle')
  }, [cleanupAudioResources, setStatusSync])

  const stopAndTranscribe = useCallback(async () => {
    if (statusRef.current !== 'recording') return

    const recordedMs = Date.now() - startedAtRef.current
    const chunks = chunksRef.current
    const sampleRate = sampleRateRef.current
    chunksRef.current = []
    cleanupAudioResources()

    if (recordedMs < MIN_RECORDING_MS || chunks.length === 0) {
      setStatusSync('idle')
      window.toast.info(t('chat.input.voice.too_short'))
      return
    }

    const gateway = resolveManagedVoiceGateway(readProvidersFromStore())
    if (!gateway) {
      setStatusSync('idle')
      window.toast.error(t('chat.input.voice.not_configured'))
      return
    }

    setStatusSync('transcribing')
    try {
      const wavBytes = encodePcm16Wav(chunks, sampleRate)
      const audioBase64 = uint8ArrayToBase64(wavBytes)
      const lang = i18n?.language?.toLowerCase().startsWith('zh') ? 'zh' : undefined

      const res = await window.api.audio.transcribe({
        baseURL: gateway.baseURL,
        apiKey: gateway.apiKey,
        audioBase64,
        mimeType: 'audio/wav',
        filename: 'voice-input.wav',
        language: lang
      })

      if (res.status === 'ok') {
        const text = res.text.trim()
        if (!text) {
          window.toast.info(t('chat.input.voice.empty_result'))
        } else {
          onTranscribedRef.current(text)
        }
        return
      }

      if (res.status === 'disabled' || res.status === 'not_configured') {
        window.toast.error(t('chat.input.voice.not_configured'))
      } else if (res.status === 'too_large') {
        window.toast.error(t('chat.input.voice.too_large'))
      } else {
        window.toast.error(res.message || t('chat.input.voice.failed'))
      }
    } catch (error) {
      logger.warn('Voice transcription failed:', error as Error)
      window.toast.error(t('chat.input.voice.failed'))
    } finally {
      setStatusSync('idle')
    }
  }, [cleanupAudioResources, i18n?.language, setStatusSync, t])

  const startRecording = useCallback(async () => {
    if (disabled || statusRef.current !== 'idle') return

    const gateway = resolveManagedVoiceGateway(readProvidersFromStore())
    if (!gateway) {
      window.toast.error(t('chat.input.voice.not_configured'))
      return
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      window.toast.error(t('chat.input.voice.no_microphone'))
      return
    }

    try {
      const perm = await window.api?.audio?.requestMicrophonePermission?.()
      if (perm === 'denied' || perm === 'restricted') {
        window.toast.error(t('chat.input.voice.permission_denied'))
        return
      }
    } catch (error) {
      logger.warn('Microphone permission check failed:', error as Error)
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      })

      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const audioContext = new AudioCtx()
      if (audioContext.state === 'suspended') {
        await audioContext.resume()
      }

      const source = audioContext.createMediaStreamSource(stream)
      const analyser = audioContext.createAnalyser()
      analyser.fftSize = 128
      analyser.smoothingTimeConstant = 0.72

      const processor = audioContext.createScriptProcessor(4096, 1, 1)
      const silentGain = audioContext.createGain()
      silentGain.gain.value = 0

      chunksRef.current = []
      sampleRateRef.current = audioContext.sampleRate
      startedAtRef.current = Date.now()

      processor.onaudioprocess = (event) => {
        if (statusRef.current !== 'recording') return
        const input = event.inputBuffer.getChannelData(0)
        chunksRef.current.push(new Float32Array(input))
      }

      source.connect(analyser)
      analyser.connect(processor)
      processor.connect(silentGain)
      silentGain.connect(audioContext.destination)

      streamRef.current = stream
      contextRef.current = audioContext
      sourceRef.current = source
      analyserRef.current = analyser
      processorRef.current = processor

      setElapsedSec(0)
      setStatusSync('recording')

      const freqData = new Uint8Array(analyser.frequencyBinCount)
      const updateLevels = () => {
        if (statusRef.current !== 'recording' || !analyserRef.current) return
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
        const secs = Math.floor((Date.now() - startedAtRef.current) / 1000)
        setElapsedSec(secs)
        if (secs >= MAX_RECORDING_SECONDS) {
          void stopAndTranscribe()
        }
      }, 250)
    } catch (error) {
      cleanupAudioResources()
      setStatusSync('idle')
      const name = error instanceof DOMException ? error.name : ''
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        window.toast.error(t('chat.input.voice.permission_denied'))
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        window.toast.error(t('chat.input.voice.no_microphone'))
      } else {
        logger.warn('Failed to start microphone recording:', error as Error)
        window.toast.error(t('chat.input.voice.start_failed'))
      }
    }
  }, [cleanupAudioResources, disabled, setStatusSync, stopAndTranscribe, t])

  const toggleRecording = useCallback(() => {
    if (statusRef.current === 'recording') {
      void stopAndTranscribe()
    } else if (statusRef.current === 'idle') {
      void startRecording()
    }
  }, [startRecording, stopAndTranscribe])

  return {
    status,
    elapsedSec,
    levels,
    gatewayAvailable,
    startRecording,
    stopAndTranscribe,
    cancelRecording,
    toggleRecording
  }
}
