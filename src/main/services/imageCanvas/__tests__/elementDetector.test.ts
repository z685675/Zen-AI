import type { ImageCanvasProvider } from '@shared/config/imageCanvas'
import sharp from 'sharp'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { VisionElementDetector } from '../vision/elementDetector'
import { extractVisionText, parseDetectedElements } from '../vision/parseElements'

let samplePng: Buffer
let sampleDataUrl: string

beforeAll(async () => {
  samplePng = await sharp({
    create: { width: 1200, height: 800, channels: 4, background: { r: 220, g: 230, b: 245, alpha: 1 } }
  })
    .png()
    .toBuffer()
  sampleDataUrl = `data:image/png;base64,${samplePng.toString('base64')}`
})

function provider(overrides: Partial<ImageCanvasProvider> = {}): ImageCanvasProvider {
  return {
    id: 'vision-p',
    name: 'Vision Provider',
    apiHost: 'https://vision.example.com',
    apiKey: 'secret-vision-key',
    headers: {
      Host: 'evil.example',
      'Content-Length': '999',
      'X-Image-Studio': '1',
      'X-Zen-Model-Turn': 'turn-1',
      'X-Zen-Model-Turn-Mode': 'auto',
      'X-Custom-Header': 'keep-me'
    },
    models: [],
    visionModels: [
      { id: 'qwen3-vl-plus', name: 'Qwen3-VL Plus', protocol: 'chat' },
      { id: 'glm-4.6v', name: 'GLM-4.6V', protocol: 'chat' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', protocol: 'gemini' }
    ],
    ...overrides
  }
}

function chatJsonResponse(content: string, status = 200) {
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

const VALID_ELEMENTS_JSON = JSON.stringify({
  elements: [
    {
      label: '原木茶几',
      category: 'furniture',
      description: '浅色实木低矮茶几',
      box: { x1: 200, y1: 500, x2: 650, y2: 850 }
    },
    {
      label: '吊灯',
      category: 'lighting',
      description: '暖光球形吊灯',
      box: { x1: 420, y1: 40, x2: 580, y2: 260 }
    }
  ]
})

describe('VisionElementDetector protocols, headers, caching & concurrency', () => {
  const assetId = '11111111-1111-4111-8111-111111111111'
  const store = { sourceBuffer: vi.fn(() => samplePng) }

  it('sends Qwen3-VL chat request with enable_thinking=false, clean headers, redirect=error and credentials=omit', async () => {
    const fetchMock = vi.fn(async () => chatJsonResponse(VALID_ELEMENTS_JSON))
    const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)

    const result = await detector.analyze([provider()], store, {
      providerId: 'vision-p',
      modelId: 'qwen3-vl-plus',
      assetId,
      requestId: 'req-qwen'
    })

    expect(result.requestId).toBe('req-qwen')
    expect(result.cached).toBe(false)
    expect(result.elements).toHaveLength(2)
    expect(result.elements[0].label).toBe('原木茶几')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://vision.example.com/v1/chat/completions')
    expect(init.redirect).toBe('error')
    expect(init.credentials).toBe('omit')

    const headers = init.headers as Headers
    expect(headers.get('authorization')).toBe('Bearer secret-vision-key')
    expect(headers.get('x-custom-header')).toBe('keep-me')
    expect(headers.get('x-image-studio')).toBeNull()
    expect(headers.get('x-zen-model-turn')).toBeNull()
    expect(headers.get('x-zen-model-turn-mode')).toBeNull()
    expect(headers.get('host')).toBeNull()
    expect(headers.get('content-length')).toBeNull()

    const body = JSON.parse(String(init.body))
    expect(body.model).toBe('qwen3-vl-plus')
    expect(body.enable_thinking).toBe(false)
    expect(body.response_format).toBeUndefined()
  })

  it('sends minimal compatible request for GLM-4.6V without enable_thinking or response_format', async () => {
    const fetchMock = vi.fn(async () => chatJsonResponse(VALID_ELEMENTS_JSON))
    const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)

    await detector.analyze([provider()], store, {
      providerId: 'vision-p',
      modelId: 'glm-4.6v',
      imageDataUrl: sampleDataUrl
    })

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(String(init.body))
    expect(body.model).toBe('glm-4.6v')
    expect(body.enable_thinking).toBeUndefined()
    expect(body.response_format).toBeUndefined()
  })

  it('sends native Gemini request with x-goog-api-key and skips thought parts', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { thought: true, text: 'Let me think about the bounding boxes...' },
                  { text: VALID_ELEMENTS_JSON }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)

    const result = await detector.analyze([provider()], store, {
      providerId: 'vision-p',
      modelId: 'gemini-2.5-flash',
      assetId
    })

    expect(result.elements).toHaveLength(2)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://vision.example.com/v1beta/models/gemini-2.5-flash:generateContent')
    const headers = init.headers as Headers
    expect(headers.get('x-goog-api-key')).toBe('secret-vision-key')
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('x-image-studio')).toBeNull()
    const body = JSON.parse(String(init.body))
    expect(body.generationConfig).toMatchObject({ temperature: 0.1, responseMimeType: 'application/json' })
  })

  it('coalesces concurrent double-clicks into 1 POST, hits resultCache, isolates providerBinding, and handles forceRefresh', async () => {
    let release!: () => void
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
      return chatJsonResponse(VALID_ELEMENTS_JSON)
    })
    const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)
    const p1 = provider()

    // Concurrent double-click (even with forceRefresh on second click) => 1 POST
    const first = detector.analyze([p1], store, {
      providerId: 'vision-p',
      modelId: 'qwen3-vl-plus',
      assetId,
      requestId: 'req-1'
    })
    const second = detector.analyze([p1], store, {
      providerId: 'vision-p',
      modelId: 'qwen3-vl-plus',
      assetId,
      forceRefresh: true,
      requestId: 'req-2'
    })

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    release()
    const [r1, r2] = await Promise.all([first, second])
    expect(r1.requestId).toBe('req-1')
    expect(r2.requestId).toBe('req-2')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Subsequent call hits resultCache
    const r3 = await detector.analyze([p1], store, {
      providerId: 'vision-p',
      modelId: 'qwen3-vl-plus',
      assetId,
      requestId: 'req-3'
    })
    expect(r3.cached).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Different providerBinding (rotated apiKey) does NOT hit stale cache
    const p2 = provider({ apiKey: 'different-key' })
    const r4 = await detector.analyze([p2], store, {
      providerId: 'vision-p',
      modelId: 'qwen3-vl-plus',
      assetId,
      requestId: 'req-4'
    })
    expect(r4.cached).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // forceRefresh on completed cache issues 1 new POST
    const r5 = await detector.analyze([p2], store, {
      providerId: 'vision-p',
      modelId: 'qwen3-vl-plus',
      assetId,
      forceRefresh: true,
      requestId: 'req-5'
    })
    expect(r5.cached).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('never retries on HTTP 400 and maps timeout and oversized responses cleanly', async () => {
    const fetch400 = vi.fn(async () => new Response('{"error":"bad_param"}', { status: 400 }))
    const detector400 = new VisionElementDetector(fetch400 as unknown as typeof fetch)
    await expect(
      detector400.analyze([provider()], store, { providerId: 'vision-p', modelId: 'qwen3-vl-plus', assetId })
    ).rejects.toThrow('vision_http_400')
    expect(fetch400).toHaveBeenCalledTimes(1)

    const fetchSlow = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
    )
    const detectorTimeout = new VisionElementDetector(fetchSlow as unknown as typeof fetch, { timeoutMs: 30 })
    await expect(
      detectorTimeout.analyze([provider()], store, { providerId: 'vision-p', modelId: 'qwen3-vl-plus', assetId })
    ).rejects.toThrow('vision_request_timeout')

    const bigBody = 'x'.repeat(2048)
    const fetchTooLarge = vi.fn(async () => new Response(bigBody, { status: 200 }))
    const detectorBig = new VisionElementDetector(fetchTooLarge as unknown as typeof fetch, {
      maxResponseBytes: 512
    })
    await expect(
      detectorBig.analyze([provider()], store, { providerId: 'vision-p', modelId: 'qwen3-vl-plus', assetId })
    ).rejects.toThrow('vision_response_too_large')
  })

  it('routes to Zen-API managed POST /v1/vision/elements with resized JPEG and language when Zen-API provider exists', async () => {
    const managedProvider: ImageCanvasProvider = {
      id: 'zen-api',
      name: 'Zen API',
      apiHost: 'https://zenai.925636.xyz/v1',
      apiKey: 'sk-zen-managed-token',
      models: []
    }
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          model: 'qwen3-vl-plus',
          elements: [
            {
              id: 'el-1',
              label: '原木茶几',
              category: 'furniture',
              description: '浅色实木低矮茶几',
              box: { x: 0.2, y: 0.5, width: 0.45, height: 0.35 }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)

    const result = await detector.analyze([provider(), managedProvider], store, { assetId, requestId: 'req-managed' }, 'zh-CN')
    expect(result.requestId).toBe('req-managed')
    expect(result.providerId).toBe('zen-api')
    expect(result.modelId).toBe('qwen3-vl-plus')
    expect(result.cached).toBe(false)
    expect(result.elements).toHaveLength(1)
    expect(result.elements[0].label).toBe('原木茶几')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://zenai.925636.xyz/v1/vision/elements')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.credentials).toBe('omit')

    const headers = init.headers as Headers
    expect(headers.get('authorization')).toBe('Bearer sk-zen-managed-token')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('accept')).toBe('application/json')

    const body = JSON.parse(String(init.body)) as { image: string; language: string }
    expect(body.language).toBe('zh-CN')
    expect(body.image.startsWith('data:image/jpeg;base64,')).toBe(true)
    const jpegMeta = await sharp(Buffer.from(body.image.slice('data:image/jpeg;base64,'.length), 'base64')).metadata()
    expect(jpegMeta.format).toBe('jpeg')
    expect(Math.max(jpegMeta.width ?? 0, jpegMeta.height ?? 0)).toBeLessThanOrEqual(1024)
  })

  it('maps managed Zen-API disabled/not_configured/404/413 errors exactly and never falls back to third-party models', async () => {
    const managedProvider: ImageCanvasProvider = {
      id: 'zen-api',
      name: 'Zen API',
      apiHost: 'https://zenai.925636.xyz',
      apiKey: 'sk-zen-managed-token',
      models: []
    }
    const cases: Array<{ status: number; body: unknown; expected: string }> = [
      { status: 503, body: { error: { code: 'vision_service_disabled' } }, expected: 'vision_service_disabled' },
      {
        status: 503,
        body: { error: { code: 'vision_service_not_configured' } },
        expected: 'vision_service_not_configured'
      },
      { status: 404, body: { error: { code: 'not_found' } }, expected: 'vision_service_not_configured' },
      { status: 413, body: { error: { code: 'file_too_large' } }, expected: 'vision_file_too_large' }
    ]

    for (const c of cases) {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify(c.body), { status: c.status }))
      const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)
      await expect(detector.analyze([provider(), managedProvider], store, { assetId })).rejects.toThrow(c.expected)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0][0])).toBe('https://zenai.925636.xyz/v1/vision/elements')
    }
  })

  it('auto-selects best local vision model via selectDefaultVisionModel when no Zen-API provider exists and providerId/modelId are omitted', async () => {
    const fetchMock = vi.fn(async () => chatJsonResponse(VALID_ELEMENTS_JSON))
    const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)

    const result = await detector.analyze([provider()], store, { assetId })
    expect(result.providerId).toBe('vision-p')
    expect(result.modelId).toBe('qwen3-vl-plus')
    expect(result.elements).toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://vision.example.com/v1/chat/completions')
  })

  it('supports LRU cache, concurrent double-click coalescing, and cancel(requestId) on managed Zen-API path', async () => {
    const managedProvider: ImageCanvasProvider = {
      id: 'zen-api',
      name: 'Zen API',
      apiHost: 'https://zenai.925636.xyz/v1',
      apiKey: 'sk-zen-managed-token',
      models: []
    }
    let releaseFirst!: () => void
    let callCount = 0
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      callCount++
      if (callCount === 1) {
        await new Promise<void>((resolve, reject) => {
          releaseFirst = resolve
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      } else if (callCount === 2) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return new Response(
        JSON.stringify({
          model: 'qwen3-vl-plus',
          elements: [{ label: '吊灯', category: 'lighting', box: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })
    const detector = new VisionElementDetector(fetchMock as unknown as typeof fetch)

    // Concurrent double-click coalesces into 1 POST
    const p1 = detector.analyze([managedProvider], store, { assetId, requestId: 'm-1' }, 'zh-CN')
    const p2 = detector.analyze([managedProvider], store, { assetId, forceRefresh: true, requestId: 'm-2' }, 'zh-CN')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.requestId).toBe('m-1')
    expect(r2.requestId).toBe('m-2')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Subsequent call hits cache
    const r3 = await detector.analyze([managedProvider], store, { assetId, requestId: 'm-3' }, 'zh-CN')
    expect(r3.cached).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Cancel in-flight request via cancel(requestId)
    const pendingCancel = detector.analyze([managedProvider], store, { assetId, forceRefresh: true, requestId: 'm-cancel' }, 'en-US')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    detector.cancel('m-cancel')
    await expect(pendingCancel).rejects.toThrow('vision_request_cancelled')
  })
})

describe('parseDetectedElements & extractVisionText tolerance and sanitization', () => {
  it('parses markdown-fenced JSON, 0..1 float boxes, reversed/out-of-bounds boxes, and truncates long text', () => {
    const longLabel = '超长标题'.repeat(20) + '\n<script>'
    const raw =
      '```json\n' +
      JSON.stringify({
        elements: [
          {
            label: longLabel,
            category: 'furniture',
            description: '描述'.repeat(100),
            box: { x1: 0.8, y1: 0.9, x2: 0.2, y2: 0.1 }
          },
          {
            label: '越界物体',
            category: 'unknown_cat',
            box: { x1: -50, y1: 100, x2: 1200, y2: 400 }
          },
          {
            label: '无效数值',
            category: 'object',
            box: { x1: Number.NaN, y1: 0, x2: 500, y2: 500 }
          }
        ]
      }) +
      '\n```'

    const elements = parseDetectedElements(raw)
    expect(elements).toHaveLength(2)
    expect(Array.from(elements[0].label).length).toBeLessThanOrEqual(40)
    expect(elements[0].label).not.toContain('\n')
    expect(Array.from(elements[0].description!).length).toBeLessThanOrEqual(120)
    expect(elements[0].box.x).toBeCloseTo(0.2, 4)
    expect(elements[0].box.y).toBeCloseTo(0.1, 4)
    expect(elements[0].box.width).toBeCloseTo(0.6, 4)
    expect(elements[0].box.height).toBeCloseTo(0.8, 4)
    expect(elements[1].category).toBe('other')
    expect(elements[1].box.x).toBe(0)
    expect(elements[1].box.width).toBe(1)
  })

  it('deduplicates same-category IoU > 0.85, preserves overlapping text+object, keeps small text and drops full-frame boxes', () => {
    const raw = JSON.stringify({
      elements: [
        { label: '招牌文字', category: 'text', box: { x1: 100, y1: 100, x2: 150, y2: 130 } }, // area = 0.0015 (kept for text)
        { label: '极小噪点', category: 'object', box: { x1: 10, y1: 10, x2: 30, y2: 30 } }, // area = 0.0004 (dropped for object)
        { label: '整图伪框', category: 'background', box: { x1: 0, y1: 0, x2: 990, y2: 990 } }, // area > 0.96 (dropped)
        { label: '沙发A', category: 'furniture', box: { x1: 200, y1: 400, x2: 700, y2: 800 } },
        { label: '沙发重复', category: 'furniture', box: { x1: 202, y1: 402, x2: 698, y2: 798 } }, // same category IoU > 0.85 -> deduped
        { label: '沙发文字牌', category: 'text', box: { x1: 202, y1: 402, x2: 698, y2: 798 } } // different category -> preserved
      ]
    })

    const elements = parseDetectedElements(raw)
    expect(elements.map((e) => e.label)).toEqual(['招牌文字', '沙发A', '沙发文字牌'])
  })

  it('rejects malformed JSON, empty responses, and safety refusals', () => {
    expect(() => parseDetectedElements('not valid json at all')).toThrow('vision_response_invalid')
    expect(() => extractVisionText('chat', { choices: [{ message: { content: '' } }] })).toThrow(
      'vision_empty_response'
    )
    expect(() => extractVisionText('chat', { choices: [{ message: { refusal: 'Cannot comply' } }] })).toThrow(
      'vision_refused'
    )
    expect(() => extractVisionText('gemini', { promptFeedback: { blockReason: 'SAFETY' } })).toThrow('vision_refused')
    expect(() =>
      extractVisionText('gemini', {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'only thought' }] } }]
      })
    ).toThrow('vision_empty_response')
  })

  it('parses and sanitizes optional text and deduplicated suggestions fields', () => {
    const raw = JSON.stringify({
      elements: [
        {
          label: '玄武湖主题文字',
          category: 'text',
          description: '背景墙上的主标题',
          text: '南京·玄武湖\nXUANWU LAKE',
          suggestions: ['改为金色字体', '改为金色字体', '替换为英文', '增加发光效果', '移除文字', '额外第五条'],
          box: { x1: 100, y1: 120, x2: 450, y2: 260 }
        }
      ]
    })
    const elements = parseDetectedElements(raw)
    expect(elements).toHaveLength(1)
    expect(elements[0].text).toBe('南京·玄武湖 XUANWU LAKE')
    expect(elements[0].suggestions).toEqual(['改为金色字体', '替换为英文', '增加发光效果', '移除文字'])
  })
})
