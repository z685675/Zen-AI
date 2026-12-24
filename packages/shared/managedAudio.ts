import type { NormalizedSentence } from './audio/transcriptReducer'

export type ManagedAudioTranscribeRequest = Readonly<{
  baseURL: string
  apiKey: string
  audioBase64: string
  mimeType: string
  filename?: string
  language?: string
  requestId?: string
}>

export type ManagedAudioTranscribeResponse =
  | Readonly<{
      status: 'ok'
      text: string
      model?: string
      duration?: number
      language?: string
    }>
  | Readonly<{
      status: 'disabled' | 'not_configured' | 'too_large' | 'invalid' | 'unavailable' | 'cancelled'
      message?: string
    }>

export const AUDIO_POLISH_MIN_NON_WS_CHARS = 10

export function shouldPolishVoiceTranscript(rawText: string): boolean {
  const nonWs = rawText.replace(/\s+/g, '')
  return Array.from(nonWs).length >= AUDIO_POLISH_MIN_NON_WS_CHARS
}

export type ManagedAudioPolishRequest = Readonly<{
  baseURL: string
  apiKey: string
  text: string
  language?: string
  requestId?: string
}>

export type ManagedAudioPolishResponse =
  | Readonly<{
      status: 'ok'
      text: string
      polished: boolean
      skipped?: boolean
      model?: string
      durationMs?: number
    }>
  | Readonly<{
      status: 'disabled' | 'not_configured' | 'invalid' | 'unavailable' | 'cancelled'
      message?: string
      cacheUnavailable?: boolean
    }>

export type MicrophonePermissionStatus = 'granted' | 'denied' | 'restricted' | 'not-determined'

export type AudioCapabilities = Readonly<{
  streamingEnabled?: boolean
  maxDurationSeconds?: number
  maxBatchBytes?: number
}>

export type AudioStreamStartRequest = Readonly<{
  sessionId: string
  baseURL: string
  apiKey: string
  language?: string
  accountRevision?: number
}>

export type AudioStreamStartResponse =
  | Readonly<{
      ok: true
      sessionId: string
    }>
  | Readonly<{
      ok: false
      code:
        | 'invalid_request'
        | 'unauthorized'
        | 'audio_stream_disabled'
        | 'audio_stream_not_configured'
        | 'rate_limit_exceeded'
        | 'audio_stream_unavailable'
        | 'audio_stream_failed'
      message?: string
      cacheUnavailable?: boolean
    }>

export type AudioStreamChunkPayload = Readonly<{
  sessionId: string
  seq: number
  pcm: Uint8Array
  accountRevision?: number
}>

export type AudioStreamControlRequest = Readonly<{
  sessionId: string
  accountRevision?: number
}>

export type AudioStreamClientEvent =
  | Readonly<{
      sessionId: string
      type: 'ready'
      maxDurationSeconds: number
    }>
  | Readonly<{
      sessionId: string
      type: 'ack'
      ackedSeq: number
    }>
  | Readonly<{
      sessionId: string
      type: 'partial' | 'final'
      sentence: NormalizedSentence
    }>
  | Readonly<{
      sessionId: string
      type: 'done'
      text: string
      complete: boolean
      durationMs: number
    }>
  | Readonly<{
      sessionId: string
      type: 'error'
      code: string
      message?: string
      httpStatus?: number
      cacheUnavailable?: boolean
      fallbackEligible: boolean
    }>
  | Readonly<{
      sessionId: string
      type: 'closed'
      code?: number
      reason?: string
    }>
