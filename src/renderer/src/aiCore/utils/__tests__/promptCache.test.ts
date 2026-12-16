import { OpenAICompatibleChatLanguageModel } from '@ai-sdk/openai-compatible'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  attachAnthropicSessionMetadata,
  attachPromptCacheKeyToProviderOptions,
  attachZenSessionHeader,
  buildPromptCacheKey,
  type CacheExtension,
  downgradeRejectedCacheExtension,
  readDisabledCacheExtensions
} from '../../promptCache'
import { createNewApi, type NewApiEndpointType } from '../../provider/custom/newapi-provider'

vi.unmock('uuid')

afterEach(() => vi.unstubAllGlobals())

describe('prompt cache request options', () => {
  it('keeps same-tick Gemini tool calls distinct and preserves image input', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1234)
    try {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        Response.json({
          candidates: [
            {
              index: 0,
              content: { role: 'model', parts: [1, 2].map((n) => ({ functionCall: { name: 'lookup', args: { n } } })) },
              finishReason: 'STOP'
            }
          ]
        })
      )
      const model = createNewApi({
        apiKey: 'fixture',
        baseURL: 'https://gateway.example.test/v1beta',
        endpointType: 'gemini',
        fetch: fetchMock
      }).languageModel('gemini-4-neon')
      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'file', data: 'AQID', mediaType: 'image/png' }] }]
      })
      const calls = result.content.filter((part) => part.type === 'tool-call')
      expect(calls).toHaveLength(2)
      expect(calls[0].toolCallId).not.toEqual(calls[1].toolCallId)
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
      expect(body.contents[0].parts[0].inlineData).toMatchObject({ mimeType: 'image/png', data: 'AQID' })
    } finally {
      clock.mockRestore()
    }
  })

  it('uses the OpenAI SDK camelCase option for native OpenAI requests', () => {
    const result = attachPromptCacheKeyToProviderOptions({ openai: { serviceTier: 'auto' } }, 'topic-1', {
      runtimeProviderId: 'openai',
      actualProviderId: 'openai',
      modelId: 'gpt-5.6-sol'
    })

    expect(result).toMatchObject({
      scope: 'openai',
      field: 'promptCacheKey',
      providerOptions: {
        openai: {
          serviceTier: 'auto'
        }
      }
    })
    expect(result?.promptCacheKey).toMatch(/^topic-1:openai:gpt-5\.6-sol:svc-[0-9a-f]{8}$/)
    expect(result?.providerOptions.openai?.promptCacheKey).toBe(result?.promptCacheKey)
  })

  it('uses the snake_case field for OpenAI-compatible requests', () => {
    const result = attachPromptCacheKeyToProviderOptions({ newapi: { reasoningEffort: 'high' } }, 'topic-1', {
      runtimeProviderId: 'newapi',
      actualProviderId: 'new-api',
      modelId: 'gpt-5.6-sol',
      modelEndpointType: 'openai'
    })

    expect(result?.field).toBe('prompt_cache_key')
    expect(result?.providerOptions.newapi).toMatchObject({
      reasoningEffort: 'high'
    })
    expect(result?.providerOptions.newapi?.prompt_cache_key).toBe(result?.promptCacheKey)
    expect(result?.promptCacheKey).toMatch(/^topic-1:new-api:gpt-5\.6-sol:svc-[0-9a-f]{8}$/)
    expect(result?.providerOptions.newapi).not.toHaveProperty('promptCacheKey')
  })

  it('serializes the compatible option as prompt_cache_key in the HTTP body', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })
    const model = new OpenAICompatibleChatLanguageModel('gpt-5.6-sol', {
      provider: 'newapi.chat',
      url: ({ path }) => `https://example.test${path}`,
      headers: () => ({}),
      fetch: fetchMock
    })

    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      providerOptions: {
        newapi: { prompt_cache_key: 'topic-1:newapi:gpt-5.6-sol' }
      }
    })

    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(requestBody.prompt_cache_key).toBe('topic-1:newapi:gpt-5.6-sol')
    expect(requestBody).not.toHaveProperty('promptCacheKey')
  })

  it('maps NewAPI Responses requests to the native OpenAI option scope', () => {
    const result = attachPromptCacheKeyToProviderOptions({ newapi: {} }, 'topic-1', {
      runtimeProviderId: 'newapi',
      actualProviderId: 'new-api',
      modelId: 'gpt-5.6-sol',
      modelEndpointType: 'openai-response'
    })

    expect(result?.providerOptions.openai?.promptCacheKey).toBe(result?.promptCacheKey)
    expect(result?.providerOptions.openai?.promptCacheRetention).toBe('24h')
  })

  it('does not create a cache key without a topic', () => {
    expect(
      attachPromptCacheKeyToProviderOptions({}, undefined, {
        runtimeProviderId: 'newapi',
        actualProviderId: 'newapi',
        modelId: 'gpt-5.6-sol'
      })
    ).toBeUndefined()
    expect(buildPromptCacheKey('topic-1', 'newapi', 'gpt-5.6-sol')).toBe('topic-1:newapi:gpt-5.6-sol')
  })

  it('isolates the same topic/model when the API service changes', () => {
    const first = attachPromptCacheKeyToProviderOptions({}, 'topic-1', {
      runtimeProviderId: 'newapi',
      actualProviderId: 'newapi',
      modelId: 'gpt-5.6-sol',
      apiHost: 'https://api.first.example/v1/'
    })
    const second = attachPromptCacheKeyToProviderOptions({}, 'topic-1', {
      runtimeProviderId: 'newapi',
      actualProviderId: 'newapi',
      modelId: 'gpt-5.6-sol',
      apiHost: 'https://api.second.example/v1/'
    })

    expect(first?.promptCacheKey).not.toBe(second?.promptCacheKey)
  })

  it.each([
    ['openai', 'gpt-6.2-sol'],
    ['openai-response', 'gpt-5.1'],
    ['anthropic', 'claude-sonnet-4-6'],
    ['gemini', 'gemini-3-pro']
  ] as const)('serializes session and cache options via SDK v3 for %s', async (endpoint, modelId) => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ error: { message: 'fixture' } }, { status: 400 }))
    const model = createNewApi({
      apiKey: 'offline-fixture',
      baseURL: 'https://gateway.example.test/v1',
      endpointType: endpoint satisfies NewApiEndpointType,
      fetch: fetchMock
    }).languageModel(modelId)

    const context = { runtimeProviderId: 'newapi', actualProviderId: 'new-api', modelId, modelEndpointType: endpoint }
    const headers = attachZenSessionHeader({ 'x-zen-session-id': 'wrong' }, 'topic-1', context)
    const options =
      endpoint === 'anthropic'
        ? attachAnthropicSessionMetadata({}, 'topic-1')
        : attachPromptCacheKeyToProviderOptions({}, 'topic-1', context)?.providerOptions
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        headers,
        providerOptions: options
      })
    ).rejects.toMatchObject({ statusCode: 400 })

    const init = fetchMock.mock.calls[0][1]
    const body = JSON.parse(String(init?.body))
    expect(new Headers(init?.headers).get('x-zen-session-id')).toMatch(/^zen-[0-9a-f]{8}$/)
    expect(body).not.toHaveProperty('extra_body.session_id')
    if (endpoint === 'anthropic') {
      expect(body.metadata.user_id).toMatch(/^zen-topic-[0-9a-f]{8}$/)
      expect(body).not.toHaveProperty('prompt_cache_key')
    } else if (endpoint === 'gemini') {
      expect(body.contents).toHaveLength(1)
      expect(body).not.toHaveProperty('prompt_cache_key')
    } else {
      expect(body.prompt_cache_key).toBeTruthy()
      expect(body.prompt_cache_retention).toBe(endpoint === 'openai-response' ? '24h' : undefined)
    }
  })

  it('keeps user metadata and scopes the gateway header to gateway providers', () => {
    const options = { anthropic: { metadata: { userId: 'configured-user' } } }
    expect(attachAnthropicSessionMetadata(options, 'topic')).toBe(options)
    expect(
      attachZenSessionHeader(undefined, 'topic', {
        runtimeProviderId: 'openai',
        actualProviderId: 'openai',
        modelId: 'gpt-6.2-sol',
        apiHost: 'https://example.test'
      })
    ).toBeUndefined()
  })

  it.each([
    ['no_prompt_cache_retention', 'Unrecognized request argument: prompt_cache_retention'],
    ['no_anthropic_1h_ttl', 'cache_control.ttl: Unsupported parameter']
  ] as const)('learns %s for seven days only before visible output', (extension, message) => {
    const values = new Map<string, unknown>()
    const set = vi.fn((key, value) => values.set(key, value))
    vi.stubGlobal('keyv', { get: (key: string) => values.get(key), set })
    const used = new Set<CacheExtension>([extension])
    const disabled = new Set<CacheExtension>()
    const error = { statusCode: 400, responseBody: JSON.stringify({ error: { message } }) }
    expect(downgradeRejectedCacheExtension(error, true, used, disabled, 'gateway', 'model')).toBeUndefined()
    expect(
      downgradeRejectedCacheExtension({ ...error, statusCode: 500 }, false, used, disabled, 'gateway', 'model')
    ).toBeUndefined()
    expect(downgradeRejectedCacheExtension(error, false, new Set(), disabled, 'gateway', 'model')).toBeUndefined()
    expect(downgradeRejectedCacheExtension(error, false, used, disabled, 'gateway', 'model')).toBe(extension)
    expect(downgradeRejectedCacheExtension(error, false, used, disabled, 'gateway', 'model')).toBeUndefined()
    expect(set).toHaveBeenCalledTimes(1)
    const expiration = (set.mock.calls[0] as unknown[])[2] as { expires: Date }
    expect(expiration.expires.getTime() - Date.now()).toBeCloseTo(7 * 24 * 60 * 60 * 1000, -3)
    expect(readDisabledCacheExtensions('gateway', 'model')).toEqual(new Set([extension]))
    expect(readDisabledCacheExtensions('gateway', 'other-model').size).toBe(0)
  })
})

it('isolates managed Responses keys by endpoint and topic without exposing the topic', () => {
  const key = (topic: string, modelEndpointType = 'openai-response') =>
    attachPromptCacheKeyToProviderOptions({}, topic, {
      runtimeProviderId: 'newapi',
      actualProviderId: 'new-api',
      apiHost: 'https://zenai.925636.xyz/v1',
      modelEndpointType,
      modelId: 'gpt-6'
    })?.promptCacheKey
  const value = key('private-topic')
  expect(value).toMatch(/^[a-f0-9-]{36}$/)
  expect(value).not.toContain('private-topic')
  expect(value).toBe(key('private-topic'))
  expect(value).not.toBe(key('another-topic'))
  expect(value).not.toBe(key('private-topic', 'openai'))
})
