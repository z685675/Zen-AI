import type { Provider } from '@renderer/types'
import { selectDefaultVisionModel } from '@shared/config/imageCanvas'
import { describe, expect, it } from 'vitest'

import { imageCanvasProviders } from '../imageCanvasProviders'

function provider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'custom',
    name: 'Custom',
    type: 'openai',
    enabled: true,
    apiHost: 'https://proxy.example/custom#',
    apiKey: 'private-key',
    models: [
      {
        id: 'custom-image-name',
        name: 'Custom image',
        group: 'Images',
        provider: 'custom',
        endpoint_type: 'image-generation'
      }
    ],
    ...overrides
  }
}
describe('canvas provider catalog', () => {
  it('retains the managed provider for Key 0 aliases outside the ordinary model intersection', () => {
    const managed = provider({ apiHost: 'https://zenai.925636.xyz/v1', models: [] })
    expect(imageCanvasProviders([managed, provider({ models: [] })])).toMatchObject([
      { id: managed.id, videoModels: [] }
    ])
  })
  it('lists declared video endpoints and arbitrary aliases without listing text models', () => {
    const config = provider({
      models: [
        {
          id: 'new/vendor-alias',
          provider: 'custom',
          group: 'Test',
          name: 'Remote',
          supported_endpoint_types: ['openai-video']
        },
        { id: 'my-clips', provider: 'custom', group: 'Test', name: 'Manual', endpoint_type: 'openai-video' },
        { id: 'ordinary-chat', provider: 'custom', group: 'Test', name: 'Chat', supported_endpoint_types: ['openai'] }
      ]
    })
    expect(imageCanvasProviders([config])[0]).toMatchObject({
      models: [],
      videoModels: [
        { id: 'new/vendor-alias', name: 'Remote' },
        { id: 'my-clips', name: 'Manual' }
      ]
    })
  })
  it('allows an existing keyless image provider so a ComfyUI transport can be configured', () => {
    const result = imageCanvasProviders([provider({ apiHost: 'http://192.168.1.20:8188', apiKey: '' })])
    expect(result).toHaveLength(1)
    expect(result[0].apiKey).toBe('')
    // The main-process OpenAI validator still requires a key until explicitly
    // selecting the ComfyUI transport for this provider/model.
  })
  it('uses configured endpoint declarations for custom model names', () => {
    expect(imageCanvasProviders([provider()])[0]).toMatchObject({
      apiHost: 'https://proxy.example/custom#',
      models: [{ id: 'custom-image-name', protocol: 'openai' }]
    })
  })
  it('includes native Gemini images while excluding text, Vertex and OAuth', () => {
    const gemini = provider({
      id: 'gemini',
      type: 'gemini',
      models: ['gemini-2.5-flash-image', 'gemini-2.5-pro'].map((id) => ({
        id,
        name: id,
        provider: 'gemini',
        group: 'Gemini'
      }))
    })
    const result = imageCanvasProviders([gemini, provider({ isVertex: true }), provider({ authType: 'oauth' })])
    expect(result).toHaveLength(1)
    expect(result[0].models).toEqual([
      { id: 'gemini-2.5-flash-image', name: 'gemini-2.5-flash-image', protocol: 'gemini' }
    ])
  })
  it('selects Ark for Seedream and tolerates incomplete provider URLs', () => {
    const result = imageCanvasProviders([
      provider({ apiHost: 'invalid host' }),
      provider({ apiHost: 'https://ark.cn-beijing.volces.com/api/v3' })
    ])
    expect(result).toHaveLength(1)
    expect(result[0].models[0].protocol).toBe('seedream')
  })
  it('routes Gemini native image models on OpenAI/New-API gateways to gemini protocol unless restricted to openai', () => {
    const result = imageCanvasProviders([
      provider({
        id: 'lan-new-api',
        type: 'new-api',
        apiHost: 'http://192.168.124.8:3000',
        models: [
          {
            id: 'gemini-nano-banana-3',
            name: 'gemini-nano-banana-3',
            provider: 'lan-new-api',
            group: 'Gemini',
            supported_endpoint_types: ['image-generation', 'gemini', 'openai']
          },
          {
            id: 'nano-banana-3',
            name: 'nano-banana-3',
            provider: 'lan-new-api',
            group: 'Gemini'
          },
          {
            id: 'gemini-nano-banana-3-openai-only',
            name: 'gemini-nano-banana-3-openai-only',
            provider: 'lan-new-api',
            group: 'Gemini',
            supported_endpoint_types: ['image-generation', 'openai']
          },
          {
            id: 'gemini-nano-banana-3-explicit-image',
            name: 'gemini-nano-banana-3-explicit-image',
            provider: 'lan-new-api',
            group: 'Gemini',
            endpoint_type: 'image-generation',
            supported_endpoint_types: ['image-generation', 'gemini', 'openai']
          }
        ]
      })
    ])
    expect(result[0].models).toEqual([
      { id: 'gemini-nano-banana-3', name: 'gemini-nano-banana-3', protocol: 'gemini' },
      { id: 'nano-banana-3', name: 'nano-banana-3', protocol: 'gemini' },
      { id: 'gemini-nano-banana-3-openai-only', name: 'gemini-nano-banana-3-openai-only', protocol: 'openai' },
      { id: 'gemini-nano-banana-3-explicit-image', name: 'gemini-nano-banana-3-explicit-image', protocol: 'openai' }
    ])
  })
  it('retains pure vision providers while excluding dedicated image, video, embedding, rerank and unsupported openai-response models', () => {
    const pureVision = provider({
      id: 'dashscope-vision',
      name: 'DashScope Vision',
      apiHost: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      models: [
        { id: 'qwen3-vl-plus', name: 'Qwen3-VL Plus', provider: 'dashscope-vision', group: 'Qwen' },
        { id: 'qwen3-vl-flash', name: 'Qwen3-VL Flash', provider: 'dashscope-vision', group: 'Qwen' },
        { id: 'text-embedding-v3', name: 'Embedding', provider: 'dashscope-vision', group: 'Embed' },
        { id: 'gte-rerank', name: 'Rerank', provider: 'dashscope-vision', group: 'Rerank' }
      ]
    })
    const responsesProvider = provider({
      id: 'responses-only',
      name: 'Responses Only',
      type: 'openai-response',
      apiHost: 'https://responses.example/v1',
      models: [
        { id: 'gpt-4o', name: 'Responses only model', provider: 'responses-only', group: 'OpenAI' },
        {
          id: 'gpt-4o-chat',
          name: 'Explicit chat supported',
          provider: 'responses-only',
          group: 'OpenAI',
          supported_endpoint_types: ['openai']
        }
      ]
    })

    const result = imageCanvasProviders([pureVision, responsesProvider])
    expect(result).toHaveLength(2)
    expect(result[0]).toMatchObject({
      id: 'dashscope-vision',
      models: [],
      visionModels: [
        { id: 'qwen3-vl-plus', name: 'Qwen3-VL Plus', protocol: 'chat' },
        { id: 'qwen3-vl-flash', name: 'Qwen3-VL Flash', protocol: 'chat' }
      ]
    })
    expect(result[1].visionModels).toEqual([
      { id: 'gpt-4o-chat', name: 'Explicit chat supported', protocol: 'chat' }
    ])
  })
  it('recommends default vision models according to the defined priority order', () => {
    expect(
      selectDefaultVisionModel([
        {
          id: 'p1',
          name: 'P1',
          visionModels: [
            { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', protocol: 'gemini' },
            { id: 'glm-4.6v', name: 'GLM-4.6V', protocol: 'chat' }
          ]
        },
        {
          id: 'p2',
          name: 'P2',
          visionModels: [{ id: 'qwen3-vl-flash', name: 'Qwen3-VL Flash', protocol: 'chat' }]
        }
      ])
    ).toEqual({ providerId: 'p2', modelId: 'qwen3-vl-flash' })

    expect(
      selectDefaultVisionModel([
        {
          id: 'p1',
          name: 'P1',
          visionModels: [
            { id: 'qwen3-vl-flash', name: 'Qwen3-VL Flash', protocol: 'chat' },
            { id: 'qwen3-vl-plus', name: 'Qwen3-VL Plus', protocol: 'chat' }
          ]
        }
      ])
    ).toEqual({ providerId: 'p1', modelId: 'qwen3-vl-plus' })

    expect(
      selectDefaultVisionModel([
        {
          id: 'p1',
          name: 'P1',
          visionModels: [{ id: 'custom-multimodal', name: 'Custom', protocol: 'chat' }]
        }
      ])
    ).toEqual({ providerId: 'p1', modelId: 'custom-multimodal' })
  })
  it('retains enabled Zen-API provider with valid apiKey even when image, video and vision model lists are empty', () => {
    const zenGeminiEmpty = provider({
      id: 'zen-managed-only',
      type: 'gemini',
      apiHost: 'https://zenai.925636.xyz/v1',
      apiKey: 'sk-zen-valid',
      models: []
    })
    const zenKeyless = provider({
      id: 'zen-keyless',
      type: 'gemini',
      apiHost: 'https://zenai.925636.xyz/v1',
      apiKey: '   ',
      models: []
    })
    const result = imageCanvasProviders([zenGeminiEmpty, zenKeyless])
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('zen-managed-only')
  })
})
