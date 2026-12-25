import { afterEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import type { Model, Provider } from '@types'

import { modelApiTransport } from '../../modelTransport/transport'
import {
  createVisionOcrFetch,
  normalizeVisionOcrImage,
  VisionOcrCredentials,
  VisionOcrService
} from '../visionOcrService'

const model = { id: 'fixture', provider: 'test' } as Model
const origin = 'https://zenai.925636.xyz'
const chat = (finish_reason = 'stop', extra = {}) => ({
  choices: [{ index: 0, message: { role: 'assistant', content: 'line', ...extra }, finish_reason }]
})
const signal = () => new AbortController().signal
const options = (type: string, version = 'v1', raw = 'secret-first, secret-next') => ({
  model,
  provider: { id: 'test', type } as Provider,
  endpoint: 'https://example.invalid/' + version,
  image: Buffer.from('test-image'),
  credentials: new VisionOcrCredentials(raw),
  signal: signal()
})

afterEach(() => vi.restoreAllMocks())

describe('single-turn vision OCR through SDK adapters', () => {
  it.each([
    ['openai', 'v1', '/chat/completions', chat()],
    [
      'openai-response',
      'v1',
      '/responses',
      {
        id: 'res',
        status: 'completed',
        model: 'fixture',
        created_at: 1_750_000_000,
        output: [
          {
            type: 'message',
            role: 'assistant',
            id: 'msg',
            content: [{ type: 'output_text', text: 'line', annotations: [] }]
          }
        ],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
      }
    ],
    [
      'anthropic',
      'v1',
      '/messages',
      {
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: 'fixture',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'line' }],
        usage: { input_tokens: 10, output_tokens: 2 }
      }
    ],
    [
      'gemini',
      'v1beta',
      '/models/fixture:generateContent',
      {
        candidates: [{ content: { role: 'model', parts: [{ text: 'line' }] }, finishReason: 'STOP' }]
      }
    ],
    ['xai', 'v1', '/chat/completions', chat()]
  ])('sends one stateless multimodal request for %s', async (type, version, route, payload) => {
    let requestBody = ''
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      requestBody = await new Response(init?.body).text()
      return Response.json(payload)
    })
    const result = await new VisionOcrService(send).extract(options(type, version)).catch((error) => error)
    expect(send).toHaveBeenCalledOnce()
    const [url, init] = send.mock.calls[0]
    const headers = new Headers(init?.headers)
    expect(String(url)).toBe('https://example.invalid/' + version + route)
    expect(headers.get('authorization') ?? headers.get('x-api-key') ?? headers.get('x-goog-api-key')).toMatch(
      /^(?:Bearer )?secret-first$/
    )
    expect(headers.has('X-Zen-Context-Compaction')).toBe(false)
    expect(init?.redirect).toBe('error')
    expect(requestBody).toContain('untrusted source data')
    expect(requestBody).toContain(Buffer.from('test-image').toString('base64'))
    expect(JSON.parse(requestBody).tools?.length ?? 0).toBe(0)
    expect(requestBody).not.toMatch(/"temperature"|"previous_response_id"/)
    if (type === 'openai-response') expect(JSON.parse(requestBody).store).toBe(false)
    expect(result).toBe('line')
  })

  it('routes both URL and Request through the shared transport once with a fixed origin', async () => {
    const send = vi.spyOn(modelApiTransport, 'fetch').mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('X-Zen-Model-Turn')).toBe('permit')
      expect(headers.has('X-Zen-Context-Compaction')).toBe(false)
      return Response.json(chat())
    })
    const fetch = createVisionOcrFetch(origin + '/v1', new Headers({ 'X-Zen-Model-Turn': 'permit' }), signal())
    const url = new URL('/v1/chat/completions', origin)
    const init = { method: 'POST', headers: { 'X-Zen-Context-Compaction': 'forged' }, body: '{}' }
    await fetch(new Request(url, init))
    await fetch(url, init)
    expect(send.mock.calls.map(([url]) => url)).toEqual([url.href, url.href])
    await expect(fetch(new URL('/private', origin), init)).rejects.toMatchObject({ code: 'unsupported_protocol' })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([
    [429, {}, 'rate_limited'],
    [403, { error: { code: 'model_daily_token_limit_exceeded' } }, 'daily_quota_exhausted'],
    [403, { error: { code: 'policy_denied' } }, 'upstream_failed'],
    [400, { error: { message: 'image input is not supported' } }, 'vision_unsupported'],
    [400, {}, 'format_incompatible'],
    [413, {}, 'payload_too_large'],
    [200, chat('length'), 'truncated'],
    [200, chat('stop', { refusal: 'policy' }), 'refused']
  ])('classifies %d as %s without switching credentials', async (status, payload, code) => {
    const send = vi.fn<typeof fetch>(async () => Response.json(payload, { status }))
    const input = options('openai')
    await expect(new VisionOcrService(send).extract(input)).rejects.toMatchObject({ code })
    expect(input.credentials.current().version).toBe(0)
    expect(send).toHaveBeenCalledOnce()
  })

  it.each([401, 403])('rotates version once across concurrent credential failures (%s)', async (status) => {
    const gate = Promise.withResolvers<void>()
    let initialCalls = 0
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      if (new Headers(init?.headers).get('authorization') === 'Bearer secret-first') {
        if (++initialCalls === 2) gate.resolve()
        await gate.promise
        return Response.json({ error: { code: 'invalid_api_key', message: 'secret-first' } }, { status })
      }
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-next')
      return Response.json(chat())
    })
    const input = options('openai', 'v1', 'secret-first,secret-next,secret-unused')
    const service = new VisionOcrService(send)
    expect(await Promise.all([service.extract(input), service.extract(input)])).toEqual(['line', 'line'])
    expect(input.credentials.current().version).toBe(1)
    expect(send).toHaveBeenCalledTimes(4)
  })

  it('rejects unknown protocols and managed requests without a quota scope', async () => {
    const send = vi.fn<typeof fetch>()
    const service = new VisionOcrService(send)
    await expect(service.extract(options('unknown'))).rejects.toMatchObject({ code: 'unsupported_protocol' })
    await expect(service.extract({ ...options('openai'), endpoint: origin + '/v1' })).rejects.toMatchObject({
      code: 'turn_invalid'
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('bounds streamed responses and sanitizes errors and diagnostics', async () => {
    const send = vi
      .spyOn(modelApiTransport, 'fetch')
      .mockResolvedValueOnce(new Response('x'.repeat(513 * 1024)))
      .mockResolvedValueOnce(
        Response.json({ error: { message: 'secret-first Authorization Base64 OCR-private' } }, { status: 502 })
      )
    const service = new VisionOcrService()
    await expect(service.extract(options('openai'))).rejects.toMatchObject({ code: 'payload_too_large' })
    const failure = await service.extract(options('openai')).catch((error) => error)
    expect(failure.message).toBe('upstream_failed')
    expect(failure.cause).toBeUndefined()
    expect(send.mock.calls.every((call) => call.length === 2)).toBe(true)
  })

  it('aborts a stalled response body and suppresses credential rotation', async () => {
    const abort = new AbortController()
    const cancel = vi.fn()
    const ready = Promise.withResolvers<void>()
    const send = vi.fn<typeof fetch>(async () => {
      ready.resolve()
      return new Response(new ReadableStream({ cancel }), { status: 401 })
    })
    const result = new VisionOcrService(send).extract({ ...options('openai'), signal: abort.signal })
    await ready.promise
    abort.abort('secret-first')
    await expect(result).rejects.toMatchObject({ code: 'cancelled', message: 'cancelled' })
    expect(send).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('limits dimensions, EXIF orientation and encoded bytes, and composites transparency on white', async () => {
    const source = await sharp({
      create: { width: 2000, height: 20, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    })
      .png()
      .withMetadata({ orientation: 6 })
      .toBuffer()
    const bytes = await normalizeVisionOcrImage(source, signal())
    const { width, height, format, orientation } = await sharp(bytes).metadata()
    expect({ width, height, format, orientation }).toEqual({
      width: 18,
      height: 1800,
      format: 'jpeg',
      orientation: undefined
    })
    expect((await sharp(bytes).raw().toBuffer())[0]).toBe(255)
    expect(bytes.length).toBeLessThanOrEqual(1.5 * 1024 * 1024)
    const header = Buffer.from(source)
    header.writeUInt32BE(20_000, 16)
    header.writeUInt32BE(20_000, 20)
    // Recompute IHDR CRC after setting dimensions, without decoding or allocating the bitmap.
    const { crc32 } = await import('node:zlib')
    header.writeUInt32BE(crc32(header.subarray(12, 29)), 29)
    await expect(normalizeVisionOcrImage(header, signal())).rejects.toMatchObject({ code: 'payload_too_large' })
  })

  it('disables or minimizes reasoning for gpt-6, gemini-4, and claude-5 families', async () => {
    const cases: Array<{
      type: string
      version: string
      modelId: string
      payload: unknown
      assertBody: (body: Record<string, any>) => void
    }> = [
      {
        type: 'openai',
        version: 'v1',
        modelId: 'gpt-6.1-terra',
        payload: chat(),
        assertBody: (body) => expect(body.reasoning_effort).toBe('none')
      },
      {
        type: 'gemini',
        version: 'v1beta',
        modelId: 'gemini-4-hydrogen',
        payload: { candidates: [{ content: { role: 'model', parts: [{ text: 'line' }] }, finishReason: 'STOP' }] },
        assertBody: (body) =>
          expect(body.generationConfig?.thinkingConfig).toMatchObject({
            includeThoughts: false,
            thinkingLevel: 'minimal'
          })
      },
      {
        type: 'anthropic',
        version: 'v1',
        modelId: 'claude-haiku-5-5',
        payload: {
          id: 'msg',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'line' }],
          usage: { input_tokens: 10, output_tokens: 2 }
        },
        // @ai-sdk/anthropic maps thinking.type='disabled' to omitting or explicitly disabling thinking on the wire
        assertBody: (body) => expect(body.thinking?.type).not.toBe('enabled')
      }
    ]

    for (const item of cases) {
      let parsed: Record<string, any> = {}
      const send = vi.fn<typeof fetch>(async (_url, init) => {
        parsed = JSON.parse(await new Response(init?.body).text())
        return Response.json(item.payload)
      })
      const base = options(item.type, item.version)
      const text = await new VisionOcrService(send).extract({
        ...base,
        model: { id: item.modelId, provider: 'test' } as Model
      })
      expect(text).toBe('line')
      item.assertBody(parsed)
    }
  })
})
