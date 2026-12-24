import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { type ManagedAudioPolishResponse, shouldPolishVoiceTranscript } from '@shared/managedAudio'
import * as z from 'zod'

import { managedApiFetch } from './modelTransport/apiFetch'
import { readAudioResponse } from './readAudioResponse'

const MAX_RESPONSE_BYTES = 256 * 1024
const POLISH_TIMEOUT_MS = 3_000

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
    text: z.string().trim().min(1).max(4000),
    language: z.string().trim().min(1).max(16).optional(),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict()

export interface PolishManagedAudioOptions {
  readonly fetcher?: typeof managedApiFetch
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

function sanitizeErrorMessage(raw: string, apiKey: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 240)
  if (!clean) return ''
  return apiKey ? clean.split(apiKey).join('[redacted]') : clean
}

export async function polishManagedAudio(
  input: unknown,
  fetcherOrOptions: typeof managedApiFetch | PolishManagedAudioOptions = managedApiFetch
): Promise<ManagedAudioPolishResponse> {
  const options: PolishManagedAudioOptions =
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
  if (!shouldPolishVoiceTranscript(req.text)) {
    return { status: 'ok', text: req.text, polished: false, skipped: true }
  }

  let endpoint: URL
  try {
    endpoint = new URL('/v1/audio/polish', req.baseURL)
  } catch {
    return { status: 'invalid' }
  }
  if (endpoint.protocol !== 'https:' || !isZenManagedApiHost(endpoint.href) || endpoint.username || endpoint.password) {
    return { status: 'invalid' }
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs >= 500 && options.timeoutMs <= 15_000
      ? options.timeoutMs
      : POLISH_TIMEOUT_MS

  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)]
  if (externalSignal) {
    signals.push(externalSignal)
  }
  const combinedSignal = AbortSignal.any(signals)

  const language = req.language?.toLowerCase().startsWith('en') ? 'en' : 'zh'

  try {
    const response = await fetcher(endpoint.href, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${req.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        text: req.text,
        language
      }),
      signal: combinedSignal,
      redirect: 'error',
      credentials: 'omit'
    })

    const rawText = await readAudioResponse(response, MAX_RESPONSE_BYTES)
    if (externalSignal?.aborted) {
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
      if (code === 'audio_polish_disabled') {
        return { status: 'disabled', message, cacheUnavailable: true }
      }
      if (code === 'audio_polish_not_configured' || response.status === 404) {
        return { status: 'not_configured', message, cacheUnavailable: true }
      }
      return { status: 'unavailable', message }
    }

    const text = typeof payload?.text === 'string' ? payload.text.trim() : ''
    if (!text) {
      return { status: 'unavailable' }
    }
    const polished = Boolean(payload?.polished) && text !== req.text
    const skipped = Boolean(payload?.skipped)
    const model = typeof payload?.model === 'string' ? payload.model : undefined
    const durationMs = typeof payload?.duration_ms === 'number' ? payload.duration_ms : undefined
    return { status: 'ok', text, polished, skipped, model, durationMs }
  } catch (error) {
    if (externalSignal?.aborted) {
      return { status: 'cancelled' }
    }
    const message = error instanceof Error ? sanitizeErrorMessage(error.message, req.apiKey) : undefined
    return { status: 'unavailable', message }
  }
}
