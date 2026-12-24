import { isZenManagedApiHost } from '@shared/config/zenProvider'
import type { ManagedAudioTranscribeResponse } from '@shared/managedAudio'
import * as z from 'zod'

import { managedApiFetch } from './modelTransport/apiFetch'
import { readAudioResponse } from './readAudioResponse'

const MAX_AUDIO_BINARY_BYTES = 25 * 1024 * 1024
const MAX_AUDIO_BASE64_LENGTH = Math.ceil((MAX_AUDIO_BINARY_BYTES * 4) / 3) + 16
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const TRANSCRIBE_TIMEOUT_MS = 130_000

const ALLOWED_MIME_TYPES = new Set([
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/webm',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/ogg',
  'audio/flac'
])

const requestSchema = z
  .object({
    baseURL: z
      .string()
      .trim()
      .max(4096)
      .regex(/^https?:\/\/[^/\\?#\s@]+(?:\/[^?#]*)?$/i),
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .regex(/^[\x21-\x7e]+$/),
    audioBase64: z.string().min(16).max(MAX_AUDIO_BASE64_LENGTH),
    mimeType: z
      .string()
      .trim()
      .toLowerCase()
      .refine((v) => ALLOWED_MIME_TYPES.has(v.split(';')[0].trim())),
    filename: z.string().trim().min(1).max(128).optional(),
    language: z.string().trim().min(1).max(16).optional(),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict()

export interface TranscribeManagedAudioOptions {
  readonly fetcher?: typeof managedApiFetch
  readonly signal?: AbortSignal
  readonly ownerKey?: string
}

interface TrackedTranscribeRequest {
  readonly controller: AbortController
  readonly ownerKey: string
}

const activeTranscribeRequests = new Map<string, TrackedTranscribeRequest>()

export function cancelManagedAudioTranscription(requestId: string, ownerKey?: string): boolean {
  if (!requestId) return false
  const entry = activeTranscribeRequests.get(requestId)
  if (!entry) return false
  if (ownerKey !== undefined && entry.ownerKey !== ownerKey) return false
  activeTranscribeRequests.delete(requestId)
  entry.controller.abort(new DOMException('Audio transcription cancelled', 'AbortError'))
  return true
}

function sanitizeErrorMessage(raw: string, apiKey: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 240)
  if (!clean) return ''
  return apiKey ? clean.split(apiKey).join('[redacted]') : clean
}

export async function transcribeManagedAudio(
  input: unknown,
  fetcherOrOptions: typeof managedApiFetch | TranscribeManagedAudioOptions = managedApiFetch
): Promise<ManagedAudioTranscribeResponse> {
  const options: TranscribeManagedAudioOptions =
    typeof fetcherOrOptions === 'function' ? { fetcher: fetcherOrOptions } : fetcherOrOptions
  const fetcher = options.fetcher ?? managedApiFetch
  const externalSignal = options.signal

  if (externalSignal?.aborted) {
    return { status: 'cancelled' }
  }

  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) {
    return { status: 'invalid' }
  }

  const req = parsed.data
  let endpoint: URL
  try {
    endpoint = new URL('/v1/audio/transcribe', req.baseURL)
  } catch {
    return { status: 'invalid' }
  }
  if (endpoint.protocol !== 'https:' || !isZenManagedApiHost(endpoint.href) || endpoint.username || endpoint.password) {
    return { status: 'invalid' }
  }

  const audioBuffer = Buffer.from(req.audioBase64, 'base64')
  if (audioBuffer.length === 0) {
    return { status: 'invalid' }
  }
  if (audioBuffer.length > MAX_AUDIO_BINARY_BYTES) {
    return { status: 'too_large' }
  }

  const mimeBase = req.mimeType.split(';')[0].trim()
  const filename = (req.filename || 'voice-input.wav').replace(/[^\w.-]/g, '_')
  const form = new FormData()
  form.append('file', new Blob([audioBuffer], { type: mimeBase }), filename)
  if (req.language) {
    form.append('language', req.language)
  }

  const requestController = new AbortController()
  const signals: AbortSignal[] = [AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS), requestController.signal]
  if (externalSignal) {
    signals.push(externalSignal)
  }
  const combinedSignal = AbortSignal.any(signals)

  const trackedId = req.requestId
  if (trackedId) {
    activeTranscribeRequests.set(trackedId, {
      controller: requestController,
      ownerKey: options.ownerKey ?? ''
    })
  }

  try {
    const response = await fetcher(endpoint.href, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${req.apiKey}`,
        Accept: 'application/json'
      },
      body: form,
      signal: combinedSignal,
      redirect: 'error',
      credentials: 'omit'
    })

    const rawText = await readAudioResponse(response, MAX_RESPONSE_BYTES)
    if (requestController.signal.aborted || externalSignal?.aborted) {
      return { status: 'cancelled' }
    }

    let payload: Record<string, unknown> | undefined
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>
    } catch {
      payload = undefined
    }

    if (!response.ok) {
      const errObj = payload?.error as { code?: string; message?: string } | undefined
      const code = errObj?.code ?? ''
      const message = typeof errObj?.message === 'string' ? sanitizeErrorMessage(errObj.message, req.apiKey) : undefined
      if (code === 'audio_transcription_disabled') {
        return { status: 'disabled', message }
      }
      if (code === 'audio_transcription_not_configured' || response.status === 404) {
        return { status: 'not_configured', message }
      }
      if (code === 'file_too_large' || response.status === 413) {
        return { status: 'too_large', message }
      }
      return { status: 'unavailable', message }
    }

    const text = typeof payload?.text === 'string' ? payload.text.trim() : ''
    const model = typeof payload?.model === 'string' ? payload.model : undefined
    const duration = typeof payload?.duration === 'number' ? payload.duration : undefined
    const language = typeof payload?.language === 'string' ? payload.language : undefined
    return { status: 'ok', text, model, duration, language }
  } catch (error) {
    if (requestController.signal.aborted || externalSignal?.aborted) {
      return { status: 'cancelled' }
    }
    const message = error instanceof Error ? sanitizeErrorMessage(error.message, req.apiKey) : undefined
    return { status: 'unavailable', message }
  } finally {
    if (trackedId) {
      const current = activeTranscribeRequests.get(trackedId)
      if (current?.controller === requestController) {
        activeTranscribeRequests.delete(trackedId)
      }
    }
  }
}
