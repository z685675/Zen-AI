import { describe, expect, it, vi } from 'vitest'

import { cancelManagedAudioTranscription, transcribeManagedAudio } from '../managedAudioTranscription'

const TINY_WAV_BASE64 = Buffer.from('RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00data\x00\x00\x00\x00').toString('base64')

describe('transcribeManagedAudio', () => {
  it('posts multipart audio to /v1/audio/transcribe and returns normalized text', async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://zenai.925636.xyz/v1/audio/transcribe')
      expect(init?.method).toBe('POST')
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-voice-test')
      expect(init?.body).toBeInstanceOf(FormData)
      return new Response(
        JSON.stringify({
          text: '  帮我整理第一季度财务报表  ',
          model: 'FunAudioLLM/SenseVoiceSmall',
          duration: 4.2,
          language: 'zh'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })

    const res = await transcribeManagedAudio(
      {
        baseURL: 'https://zenai.925636.xyz',
        apiKey: 'sk-voice-test',
        audioBase64: TINY_WAV_BASE64,
        mimeType: 'audio/wav',
        filename: 'voice-input.wav',
        language: 'zh'
      },
      fetcher as never
    )

    expect(res).toEqual({
      status: 'ok',
      text: '帮我整理第一季度财务报表',
      model: 'FunAudioLLM/SenseVoiceSmall',
      duration: 4.2,
      language: 'zh'
    })
  })

  it('rejects malformed requests before calling network', async () => {
    const fetcher = vi.fn()
    const res = await transcribeManagedAudio(
      {
        baseURL: 'ftp://bad.example.com',
        apiKey: 'sk-voice-test',
        audioBase64: TINY_WAV_BASE64,
        mimeType: 'audio/wav'
      },
      fetcher as never
    )
    expect(res).toEqual({ status: 'invalid' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('maps gateway disabled and not_configured responses cleanly', async () => {
    const disabledFetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'audio_transcription_disabled', message: 'disabled' } }), {
          status: 503
        })
    )
    const r1 = await transcribeManagedAudio(
      {
        baseURL: 'https://zenai.925636.xyz',
        apiKey: 'sk-voice-test',
        audioBase64: TINY_WAV_BASE64,
        mimeType: 'audio/wav'
      },
      disabledFetcher as never
    )
    expect(r1.status).toBe('disabled')

    const notFoundFetcher = vi.fn(async () => new Response('not found', { status: 404 }))
    const r2 = await transcribeManagedAudio(
      {
        baseURL: 'https://zenai.925636.xyz',
        apiKey: 'sk-voice-test',
        audioBase64: TINY_WAV_BASE64,
        mimeType: 'audio/wav'
      },
      notFoundFetcher as never
    )
    expect(r2.status).toBe('not_configured')
  })

  it('redacts apiKey from unexpected network error messages', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('Upstream rejected sk-super-secret-key')
    })
    const res = await transcribeManagedAudio(
      {
        baseURL: 'https://zenai.925636.xyz',
        apiKey: 'sk-super-secret-key',
        audioBase64: TINY_WAV_BASE64,
        mimeType: 'audio/wav'
      },
      fetcher as never
    )
    expect(res.status).toBe('unavailable')
    if (res.status !== 'ok') {
      expect(res.message).not.toContain('sk-super-secret-key')
      expect(res.message).toContain('[redacted]')
    }
  })
})

it('cancels a streaming response immediately at the byte limit', async () => {
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(2097153))
    },
    cancel
  })
  const result = await transcribeManagedAudio(
    { baseURL: 'https://zenai.925636.xyz', apiKey: 'test', mimeType: 'audio/wav', audioBase64: TINY_WAV_BASE64 },
    async () => new Response(body)
  )
  expect(result.status).toBe('unavailable')
  expect(cancel).toHaveBeenCalledOnce()
})

it('supports active cancellation via AbortSignal and requestId with ownerKey isolation', async () => {
  // 1. External AbortSignal cancellation returns status=cancelled without reporting network failure
  const controller = new AbortController()
  const hangingFetcher = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
  })
  const p1 = transcribeManagedAudio(
    {
      baseURL: 'https://zenai.925636.xyz',
      apiKey: 'sk-voice-test',
      audioBase64: TINY_WAV_BASE64,
      mimeType: 'audio/wav'
    },
    { fetcher: hangingFetcher as never, signal: controller.signal }
  )
  controller.abort()
  expect(await p1).toEqual({ status: 'cancelled' })

  // 2. Active cancellation via requestId + ownerKey isolation
  const p2 = transcribeManagedAudio(
    {
      baseURL: 'https://zenai.925636.xyz',
      apiKey: 'sk-voice-test',
      audioBase64: TINY_WAV_BASE64,
      mimeType: 'audio/wav',
      requestId: 'req-audio-cancel-1'
    },
    { fetcher: hangingFetcher as never, ownerKey: 'wc:10' }
  )
  // Wrong owner cannot cancel
  expect(cancelManagedAudioTranscription('req-audio-cancel-1', 'wc:99')).toBe(false)
  // Matching owner cancels cleanly
  expect(cancelManagedAudioTranscription('req-audio-cancel-1', 'wc:10')).toBe(true)
  expect(await p2).toEqual({ status: 'cancelled' })
})
