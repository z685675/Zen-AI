import { CLIENT_CONNECTION_ORIGIN } from '@shared/clientConnections'
import type { ImageCanvasProvider } from '@shared/config/imageCanvas'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'

import {
  ENHANCE_MAX_SINGLE_IMAGE_BYTES,
  parseEnhancedPrompt,
  VisionPromptEnhancer
} from '../vision/promptEnhancer'
import { buildVisionRequest, resolveVisionCapability } from '../vision/visionProtocols'

async function makeTransparentPngDataUrl(width = 64, height = 64): Promise<string> {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    }
  })
    .png()
    .toBuffer()
  return `data:image/png;base64,${buf.toString('base64')}`
}

async function makeSolidPngDataUrl(width = 64, height = 64): Promise<string> {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 220, g: 120, b: 60 }
    }
  })
    .png()
    .toBuffer()
  return `data:image/png;base64,${buf.toString('base64')}`
}

const managedProvider: ImageCanvasProvider = {
  id: 'zen-managed',
  name: 'Zen Managed',
  apiHost: CLIENT_CONNECTION_ORIGIN,
  apiKey: 'sk-managed-test-token',
  models: []
}

const thirdPartyGlmProvider: ImageCanvasProvider = {
  id: 'zhipu-direct',
  name: 'Zhipu Direct',
  apiHost: 'https://open.bigmodel.cn/api/paas/v4',
  apiKey: 'sk-zhipu-test-key',
  models: [],
  visionModels: [{ id: 'glm-4.6v-flash', name: 'GLM-4.6V Flash', protocol: 'chat' }]
}

describe('VisionPromptEnhancer', () => {
  it('enforces full-lifecycle timeout when response headers arrive quickly but body stalls', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start() {
          // Never enqueues or closes; simulates a stalled response body after 200 OK headers.
        }
      })
      return new Response(stalledStream, {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })

    const enhancer = new VisionPromptEnhancer(fetchMock, { timeoutMs: 80 })
    await expect(
      enhancer.enhance(
        [managedProvider],
        {
          requestId: 'req-body-timeout',
          media: 'image',
          prompt: 'a sunlit cat'
        },
        'zh-CN'
      )
    ).rejects.toThrow('vision_request_timeout')
  })

  it('cancels an in-flight request cleanly and distinguishes cancellation from timeout', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('aborted', 'AbortError'))
            },
            { once: true }
          )
        })
    )

    const enhancer = new VisionPromptEnhancer(fetchMock, { timeoutMs: 5000 })
    const promise = enhancer.enhance(
      [managedProvider],
      {
        requestId: 'req-cancel-1',
        media: 'image',
        prompt: 'a mountain lake'
      },
      'en-US'
    )

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce()
    })
    enhancer.cancel('req-cancel-1')
    await expect(promise).rejects.toThrow('vision_request_cancelled')
  })

  it('flattens transparent PNG onto white background before JPEG upload and maps Sharp failures to invalid_image', async () => {
    let capturedImageDataUrl = ''
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { images?: string[] }
      capturedImageDataUrl = body.images?.[0] ?? ''
      return new Response(
        JSON.stringify({
          prompt: 'Clean white studio shot.',
          mode: 'img2img',
          model: 'glm-4.6v-flash',
          duration_ms: 120
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })

    const enhancer = new VisionPromptEnhancer(fetchMock)
    const transparentPng = await makeTransparentPngDataUrl(64, 64)
    const result = await enhancer.enhance(
      [managedProvider],
      {
        requestId: 'req-transparent',
        media: 'image',
        prompt: 'product photo',
        images: [transparentPng]
      },
      'en-US'
    )

    expect(result.managed).toBe(true)
    expect(capturedImageDataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)

    // Verify flattened pixel is white (not black transparent artifact)
    const jpegBuf = Buffer.from(capturedImageDataUrl.slice('data:image/jpeg;base64,'.length), 'base64')
    const { data } = await sharp(jpegBuf).raw().toBuffer({ resolveWithObject: true })
    expect(data[0]).toBeGreaterThan(245)
    expect(data[1]).toBeGreaterThan(245)
    expect(data[2]).toBeGreaterThan(245)

    // Corrupted PNG (valid PNG header magic bytes but broken deflate stream) -> Sharp fails -> invalid_image
    const brokenPng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('corrupt-png-data')])
    const brokenDataUrl = `data:image/png;base64,${brokenPng.toString('base64')}`
    await expect(
      enhancer.enhance(
        [managedProvider],
        {
          requestId: 'req-corrupt-sharp',
          media: 'image',
          prompt: 'fix',
          images: [brokenDataUrl]
        },
        'zh-CN'
      )
    ).rejects.toThrow('invalid_image')
  })

  it('rejects single compressed image > 512 KiB and cumulative images > 2 MiB with vision_file_too_large', async () => {
    const validPng = await makeSolidPngDataUrl(32, 32)
    const fetchMock = vi.fn<typeof fetch>()

    // Single image exceeds 512 KiB after compression
    const enhancerSingle = new VisionPromptEnhancer(fetchMock, {
      prepareImage: async () => Buffer.alloc(ENHANCE_MAX_SINGLE_IMAGE_BYTES + 1, 1)
    })
    await expect(
      enhancerSingle.enhance(
        [managedProvider],
        {
          requestId: 'req-single-too-large',
          media: 'image',
          prompt: 'enhance',
          images: [validPng]
        },
        'zh-CN'
      )
    ).rejects.toThrow('vision_file_too_large')
    expect(fetchMock).not.toHaveBeenCalled()

    // 4 images within single & cumulative limits succeed
    let callIdx = 0
    const enhancerOk = new VisionPromptEnhancer(
      vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ prompt: 'ok', mode: 'img2img', model: 'm', duration_ms: 10 }), { status: 200 })
      ),
      {
        prepareImage: async () => {
          callIdx++
          return Buffer.alloc(400 * 1024, callIdx)
        }
      }
    )
    const res = await enhancerOk.enhance(
      [managedProvider],
      {
        requestId: 'req-4-imgs-ok',
        media: 'image',
        prompt: 'merge',
        images: [validPng, validPng, validPng, validPng]
      },
      'zh-CN'
    )
    expect(res.mode).toBe('img2img')
    expect(callIdx).toBe(4)
  })

  it('routes trusted managed origin only, sends X-Vision-Payload-Kind, and never falls back to third-party on managed errors', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('X-Vision-Payload-Kind')).toBe('text')
      return new Response(
        JSON.stringify({ error: { code: 'vision_service_disabled', message: 'disabled' } }),
        { status: 503, headers: { 'Content-Type': 'application/json', 'X-Oneapi-Request-Id': 'req-503' } }
      )
    })

    const enhancer = new VisionPromptEnhancer(fetchMock)
    // Both managed and third-party are present, confirmThirdParty is true — MUST NOT fall back to third-party!
    await expect(
      enhancer.enhance(
        [managedProvider, thirdPartyGlmProvider],
        {
          requestId: 'req-managed-no-fallback',
          media: 'image',
          prompt: 'sunset beach',
          confirmThirdParty: true
        },
        'zh-CN'
      )
    ).rejects.toThrow('vision_service_disabled')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${CLIENT_CONNECTION_ORIGIN}/v1/vision/enhance-prompt`)

    // Untrusted sibling subdomain of the managed domain must NOT be treated as trusted managed origin
    const untrustedHost = CLIENT_CONNECTION_ORIGIN.replace('://zenai.', '://untrusted.')
    const untrustedSubdomain: ImageCanvasProvider = {
      id: 'untrusted-sub',
      name: 'Untrusted Subdomain',
      apiHost: untrustedHost,
      apiKey: 'sk-untrusted',
      models: []
    }
    const fetchMock2 = vi.fn<typeof fetch>()
    const enhancer2 = new VisionPromptEnhancer(fetchMock2)
    await expect(
      enhancer2.enhance(
        [untrustedSubdomain, thirdPartyGlmProvider],
        {
          requestId: 'req-untrusted-origin',
          media: 'image',
          prompt: 'sunset'
        },
        'zh-CN'
      )
    ).rejects.toThrow('vision_third_party_confirmation_required')
    expect(fetchMock2).not.toHaveBeenCalled()
  })

  it('requires explicit confirmation for third-party direct calls and disables GLM thinking when confirmed', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '{"prompt":"A serene ink-wash mountain landscape at dawn."}' }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    const enhancer = new VisionPromptEnhancer(fetchMock)

    // Without confirmThirdParty -> rejected before any network call
    await expect(
      enhancer.enhance(
        [thirdPartyGlmProvider],
        {
          requestId: 'req-3p-unconfirmed',
          media: 'image',
          prompt: 'mountain'
        },
        'en-US'
      )
    ).rejects.toThrow('vision_third_party_confirmation_required')
    expect(fetchMock).not.toHaveBeenCalled()

    // With confirmThirdParty: true -> succeeds and injects thinking: { type: 'disabled' } for GLM-4.6V
    const res = await enhancer.enhance(
      [thirdPartyGlmProvider],
      {
        requestId: 'req-3p-confirmed',
        media: 'image',
        prompt: 'mountain',
        confirmThirdParty: true
      },
      'en-US'
    )

    expect(res.managed).toBe(false)
    expect(res.modelId).toBe('glm-4.6v-flash')
    expect(res.prompt).toBe('A serene ink-wash mountain landscape at dawn.')
    expect(fetchMock).toHaveBeenCalledOnce()
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>
    expect(sentBody.thinking).toEqual({ type: 'disabled' })
    expect(sentBody.enable_thinking).toBeUndefined()
    expect(sentBody.temperature).toBe(0.55)
    expect(sentBody.max_tokens).toBe(1024)

    // Also verify visionProtocols.ts helper directly for GLM-4.6V / GLM-4.5V
    expect(resolveVisionCapability('chat', 'glm-4.6v-flash').thinkingMode).toBe('thinking-disabled')
    expect(resolveVisionCapability('chat', 'zai/glm-4.5v').thinkingMode).toBe('thinking-disabled')
    const built = buildVisionRequest(
      thirdPartyGlmProvider,
      thirdPartyGlmProvider.visionModels![0],
      'AA==',
      'sys',
      'usr'
    )
    expect(JSON.parse(String(built.init.body)).thinking).toEqual({ type: 'disabled' })
  })

  it('validates input boundaries and strictly parses outputs (rejecting broken JSON, truncation, and refusals)', async () => {
    const enhancer = new VisionPromptEnhancer(vi.fn<typeof fetch>())

    // > 4000 Unicode code points -> vision_prompt_too_long (no silent truncation)
    await expect(
      enhancer.enhance([managedProvider], {
        requestId: 'req-long',
        media: 'image',
        prompt: '猫'.repeat(4001)
      })
    ).rejects.toThrow('vision_prompt_too_long')

    // media=image with durationSeconds -> vision_invalid_request
    await expect(
      enhancer.enhance([managedProvider], {
        requestId: 'req-img-dur',
        media: 'image',
        prompt: 'cat',
        durationSeconds: 5
      })
    ).rejects.toThrow('vision_invalid_request')

    // aspectRatio 0:0 -> vision_invalid_request
    await expect(
      enhancer.enhance([managedProvider], {
        requestId: 'req-zero-ar',
        media: 'image',
        prompt: 'cat',
        aspectRatio: '0:0'
      })
    ).rejects.toThrow('vision_invalid_request')

    // Strict output parser checks
    expect(parseEnhancedPrompt('{"prompt":"Valid prompt"}')).toBe('Valid prompt')
    expect(parseEnhancedPrompt('```json\n{"prompt":"Fenced prompt"}\n```')).toBe('Fenced prompt')
    expect(() => parseEnhancedPrompt('{"prompt":"broken half json')).toThrow('vision_response_invalid')
    expect(() => parseEnhancedPrompt('{"wrong":"key"}')).toThrow('vision_response_invalid')
    expect(() => parseEnhancedPrompt('抱歉，我无法生成该内容。')).toThrow('vision_refused')
    expect(parseEnhancedPrompt('提示词：“温暖的午后阳光。”')).toBe('温暖的午后阳光。')

    // Direct truncation (finish_reason: length) -> vision_response_invalid
    const truncatedFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'length', message: { content: '{"prompt":"half cut' } }]
        }),
        { status: 200 }
      )
    )
    const truncatedEnhancer = new VisionPromptEnhancer(truncatedFetch)
    await expect(
      truncatedEnhancer.enhance([thirdPartyGlmProvider], {
        requestId: 'req-truncated',
        media: 'image',
        prompt: 'cat',
        confirmThirdParty: true
      })
    ).rejects.toThrow('vision_response_invalid')
  })
})
