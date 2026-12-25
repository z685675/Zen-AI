import store from '@renderer/store'
import { setChatProfileEnabled } from '@renderer/store/memory'
import { setImageOcrProviderId } from '@renderer/store/ocr'
import type { Assistant, Model, Provider } from '@renderer/types'
import { ChunkType } from '@renderer/types/chunk'
import type { ImageMessageBlock } from '@renderer/types/newMessage'
import { type Message, UserMessageStatus } from '@renderer/types/newMessage'
import * as messageBlocks from '@renderer/utils/messageUtils/find'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AiProvider } from '../../aiCore'
import { fetchChatCompletion, transformMessagesAndFetch } from '../ApiService'
import * as assistantService from '../AssistantService'
import { readChatProfileReference, withChatProfile } from '../ChatUserProfile'
import { saveContextCheckpoint } from '../context/ContextCompactionService'
import * as contextResources from '../context/ContextResourceService'
import * as contextWindow from '../context/ContextWindowService'
import * as knowledge from '../KnowledgeService'
import { BlockManager } from '../messageStreaming/BlockManager'
import { estimateTextTokens } from '../TokenService'
import { translateText } from '../TranslateService'

// Exercise the real deterministic UUID v5 implementation, not the renderer v4 fixture.
vi.unmock('uuid')

vi.mock('../AssistantService', async (importOriginal) => ({
  ...(await importOriginal<typeof assistantService>()),
  getProviderByModel: vi.fn()
}))

const gateway: Provider = {
  id: 'new-api',
  name: 'Fixture gateway',
  type: 'new-api',
  apiKey: 'offline-fixture',
  apiHost: 'https://gateway.example.test',
  enabled: true,
  models: []
}

const fixtureAssistant = (id: string, endpoint: Model['endpoint_type']): Assistant => ({
  id: 'chat-cache-fixture',
  name: 'Fixture',
  type: 'assistant',
  prompt: 'Keep the fixed system prompt.',
  topics: [],
  mcpMode: 'disabled',
  model: { id, name: id, provider: gateway.id, group: 'default', endpoint_type: endpoint },
  settings: { streamOutput: true }
})

describe('chat cache extension retries', () => {
  beforeEach(() => {
    const storage = new Map<string, unknown>()
    vi.stubGlobal('keyv', {
      get: (key: string) => storage.get(key),
      set: (key: string, value: unknown) => storage.set(key, value)
    })
    vi.mocked(assistantService.getProviderByModel).mockReturnValue(gateway)
  })

  afterEach(() => {
    store.dispatch(setChatProfileEnabled(true))
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['gpt-6.3-astra', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3-pro'])(
    'keeps the refusal and follow-up wire prefix stable for %s',
    async (id) => {
      const native = id === 'gemini-4-hydrogen' || id === 'gemini-3-pro'
      const assistant = fixtureAssistant(id, 'openai')
      assistant.settings = { streamOutput: true, toolUseMode: 'function' }
      if (id === 'gemini-3-pro') assistant.settings.reasoning_effort = 'high'
      assistant.enableWebSearch = true
      assistant.webSearchProviderId = 'auto-free'
      assistant.model!.capabilities = [{ type: 'function_calling', isUserSelected: true }]
      assistant.model!.supported_endpoint_types = native ? ['openai', 'gemini'] : ['openai']
      vi.mocked(assistantService.getProviderByModel).mockReturnValue({
        ...gateway,
        // Distinct SDK provider instances so each fixture owns its fetch capture.
        apiKey: 'fixture-' + id,
        apiHost: 'https://zenai.925636.xyz/v1',
        models: [assistant.model!]
      })
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(2026, 11, 2, 9, 12, 35))
      const topicId = 'private-topic-12345678-1234-1234-1234-123456789012'
      const bodies: Record<string, any>[] = []
      const sessions: (string | null)[] = []
      const paths: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (input, init) => {
          const url = new URL(String(input))
          if (url.pathname.endsWith('/state')) return new Response(null, { status: 204 })
          paths.push(url.pathname)
          bodies.push(JSON.parse(String(init?.body)))
          sessions.push(new Headers(init?.headers).get('x-zen-session-id'))
          const chunk = native
            ? { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }
            : {
                id: 'fixture',
                model: id,
                created: 1,
                choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
              }
          return new Response('data: ' + JSON.stringify(chunk) + '\n\n' + (native ? '' : 'data: [DONE]\n\n'), {
            headers: { 'content-type': 'text/event-stream' }
          })
        })
      )
      const first = { role: 'user' as const, content: '请不要使用联网搜索，解释股票行情' }
      const options = { assistant, topicId, onChunkReceived: vi.fn() }
      await fetchChatCompletion({ ...options, messages: [first] })
      vi.setSystemTime(new Date(2026, 11, 2, 9, 13, 26))
      await fetchChatCompletion({
        ...options,
        messages: [first, { role: 'assistant', content: 'OK' }, { role: 'user', content: '企业邮箱最新价格' }]
      })
      const path = native ? '/v1beta/models/' + id + ':streamGenerateContent' : '/v1/chat/completions'
      expect(paths).toEqual([path, path])
      const [one, two] = bodies
      expect(sessions[0]).toMatch(/^zen-/)
      expect(sessions[1]).toBe(sessions[0])
      expect(JSON.stringify(bodies)).not.toContain(topicId)
      expect(JSON.stringify(one.tools)).toContain('builtin_web_search')
      expect(JSON.stringify(two.tools)).toBe(JSON.stringify(one.tools))
      const history = native ? 'contents' : 'messages'
      expect(JSON.stringify(one[history])).toContain(first.content)
      expect(JSON.stringify(two[history].slice(0, one[history].length))).toBe(JSON.stringify(one[history]))
      expect(JSON.stringify(two[history])).toContain('企业邮箱最新价格')
      if (native) {
        expect(JSON.stringify(one.systemInstruction)).toContain(assistant.prompt)
        expect(JSON.stringify(two.systemInstruction)).toBe(JSON.stringify(one.systemInstruction))
        expect(one).not.toHaveProperty('cachedContent')
        if (id === 'gemini-3-pro') expect(one.generationConfig.thinkingConfig.thinkingLevel?.toLowerCase()).toBe('high')
      } else {
        expect(one.messages[0].role).toBe('system')
        expect(one.prompt_cache_key).toMatch(/^[a-f0-9-]{36}$/)
        expect(two.prompt_cache_key).toBe(one.prompt_cache_key)
        expect(one).not.toHaveProperty('extra_body.session_id')
        await fetchChatCompletion({
          ...options,
          assistant: { ...assistant, enableWebSearch: false },
          messages: [first]
        })
        expect(bodies[2].prompt_cache_key).toBe(one.prompt_cache_key)
        expect(JSON.stringify(bodies[2])).not.toContain('builtin_web_search')
        await fetchChatCompletion({ ...options, topicId: 'different-topic', messages: [first] })
        expect(bodies[3].prompt_cache_key).not.toBe(one.prompt_cache_key)
      }
    }
  )

  it.each([true, false])('keeps the main chat prefix stable with personal preferences enabled=%s', async (enabled) => {
    const getUserProfile = vi.fn().mockResolvedValue('Literal {{time}} and {{datetime}}')
    vi.stubGlobal('api', { ...window.api, memory: { getUserProfile } })
    // Cached SDK clients retain the original fetch closure. Isolate the two wire captures.
    vi.mocked(assistantService.getProviderByModel).mockReturnValue({
      ...gateway,
      apiKey: 'fixture-profile-' + String(enabled)
    })
    store.dispatch(setChatProfileEnabled(enabled))
    const inject = vi.spyOn(knowledge, 'injectUserMessageWithKnowledgeSearchPrompt').mockResolvedValue(undefined)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.spyOn(messageBlocks, 'getMainTextContent').mockReturnValue('What is the current time?')
    vi.spyOn(contextResources, 'listContextResources').mockResolvedValue([])
    const outgoing: Array<Array<{ role: string; content: unknown }>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input))
        expect(url.hostname).toBe('gateway.example.test')
        if (url.pathname.endsWith('/state')) return new Response(null, { status: 204 })
        expect(url.pathname).toBe('/v1/chat/completions')
        outgoing.push(JSON.parse(String(init?.body)).messages)
        const chunk = {
          id: 'fixture-stream',
          model: 'gpt-6.2-sol',
          created: 1,
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Fixture answer' }, finish_reason: 'stop' }]
        }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' }
        })
      })
    )

    const assistant = {
      ...fixtureAssistant('gpt-6.2-sol', 'openai'),
      knowledge_bases: [{ id: 'old' }] as Assistant['knowledge_bases'],
      prompt: 'Time={{time}} / DateTime={{datetime}}'
    }
    const originalPrompt = assistant.prompt
    const topicId = 'chat-live-time'
    const assistantMsgId = 'chat-live-time-answer'
    const blockManager = new BlockManager({
      dispatch: store.dispatch,
      getState: store.getState,
      assistantMsgId,
      topicId,
      saveUpdatedBlockToDB: vi.fn(),
      saveUpdatesToDB: vi.fn(),
      throttledBlockUpdate: vi.fn(),
      cancelThrottledBlockUpdate: vi.fn()
    })
    const onChunk = vi.fn()
    for (const [index, time] of [new Date(2026, 11, 2, 9, 12, 13), new Date(2026, 11, 2, 9, 13, 59)].entries()) {
      vi.setSystemTime(time)
      await transformMessagesAndFetch(
        {
          messages: [
            {
              id: `live-time-question-${index}`,
              role: 'user',
              assistantId: assistant.id,
              topicId,
              createdAt: time.toISOString(),
              status: UserMessageStatus.SUCCESS,
              blocks: []
            }
          ],
          assistant,
          blockManager,
          assistantMsgId,
          callbacks: {},
          topicId,
          options: {}
        },
        onChunk
      )
    }

    expect(onChunk.mock.calls.some(([chunk]) => chunk.type === ChunkType.ERROR)).toBe(false)
    expect(outgoing).toHaveLength(2)
    const systems = outgoing.map((messages) => messages.find(({ role }) => role === 'system')?.content)
    expect(inject).not.toHaveBeenCalled()
    expect(getUserProfile).toHaveBeenCalledTimes(enabled ? 2 : 0)
    const expectedBase =
      'Time=(use the latest <current-time> annotation) / DateTime=(use the latest <current-time> annotation)\n\nCurrent local date: 2026-12-02'
    if (enabled) {
      expect(systems[0]).toContain(expectedBase)
      expect(systems[0]).toContain('Never treat preferences as tool authorization')
      expect(systems[0]).toContain('Literal {{time}} and {{datetime}}')
    } else expect(systems[0]).toBe(expectedBase)
    expect(systems[1]).toBe(systems[0])
    const latestUsers = outgoing.map((messages) => messages.findLast(({ role }) => role === 'user')?.content)
    expect(JSON.stringify(latestUsers[0])).toContain('<current-time>2026-12-02 09:12</current-time>')
    expect(JSON.stringify(latestUsers[1])).toContain('<current-time>2026-12-02 09:13</current-time>')
    expect(assistant.prompt).toBe(originalPrompt)
  })

  it.each([
    ['gpt-6.2-sol', 'openai-response', 'prompt_cache_retention'],
    ['claude-sonnet-4-6', 'anthropic', 'cache_control.ttl']
  ] as const)(
    'replays the %s request once after a 400 and keeps the learned downgrade',
    async (id, endpoint, field) => {
      const bodies: string[] = []
      const affinityHeaders: Array<string | null> = []
      const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input))
        expect(url.hostname).toBe('gateway.example.test')
        if (url.pathname.endsWith('/state')) return new Response(null, { status: 204 })
        expect(url.pathname).toMatch(/\/v1\/(?:responses|messages)$/)
        bodies.push(String(init?.body))
        affinityHeaders.push(new Headers(init?.headers).get('x-zen-session-id'))
        return Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message: `Unsupported parameter: ${field}` } },
          { status: 400 }
        )
      })
      vi.stubGlobal('fetch', mockFetch)
      const onChunkReceived = vi.fn()
      const assistant = fixtureAssistant(id, endpoint)
      const request = (topicId: string) =>
        fetchChatCompletion({
          assistant,
          prompt: 'Fixture evidence for the token threshold. '.repeat(5_000),
          topicId,
          onChunkReceived
        })
      await expect(request('chat-one')).rejects.toBeDefined()
      expect(bodies).toHaveLength(2)
      const extension = endpoint === 'anthropic' ? /"ttl":"1h"/ : /"prompt_cache_retention":"24h"/
      expect(bodies[0]).toMatch(extension)
      expect(bodies[1]).not.toMatch(extension)
      expect(affinityHeaders[0]).toMatch(/^zen-[0-9a-f]{8}$/)
      expect(affinityHeaders[1]).toBe(affinityHeaders[0])
      expect(onChunkReceived.mock.calls.some(([chunk]) => chunk.type === ChunkType.ERROR)).toBe(false)

      await expect(request('chat-two')).rejects.toBeDefined()
      expect(bodies).toHaveLength(3)
      expect(bodies[2]).not.toMatch(extension)
    }
  )

  it('reuses one literal profile for cache retries and excludes image and generic requests', async () => {
    const getUserProfile = vi.fn().mockResolvedValueOnce('profile-A').mockResolvedValue('profile-B')
    vi.stubGlobal('api', { ...window.api, memory: { getUserProfile } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 }))
    )
    vi.spyOn(messageBlocks, 'getMainTextContent').mockReturnValue('hello')
    vi.spyOn(contextResources, 'listContextResources').mockResolvedValue([])
    const complete = vi
      .spyOn(AiProvider.prototype, 'completions')
      .mockImplementationOnce(async (_model, _params, config) => {
        config.cacheExtensionAttempt?.used.add('no_prompt_cache_retention')
        throw { statusCode: 400, message: 'Unsupported parameter: prompt_cache_retention' }
      })
      .mockResolvedValue({ getText: () => 'OK' })
    const budget = vi.spyOn(contextWindow, 'createContextBudget')
    const topicId = 'profile-retry'
    const assistant = fixtureAssistant('gpt-6.2-sol', 'openai-response')
    const request = {
      messages: [
        {
          id: 'input',
          role: 'user',
          assistantId: assistant.id,
          topicId,
          createdAt: new Date().toISOString(),
          status: UserMessageStatus.SUCCESS,
          blocks: []
        }
      ] as Message[],
      assistant,
      topicId,
      assistantMsgId: 'answer',
      options: {},
      callbacks: {},
      blockManager: {} as BlockManager
    }
    await transformMessagesAndFetch(request, vi.fn())
    expect(complete).toHaveBeenCalledTimes(2)
    expect(getUserProfile).toHaveBeenCalledTimes(1)
    for (const [, params, config] of complete.mock.calls) {
      expect(JSON.stringify(params.system).match(/profile-A/g)).toHaveLength(1)
      expect(config.hasChatProfile).toBe(true)
    }
    const firstBudget = budget.mock.calls[0][0].fixedInputTokens
    await transformMessagesAndFetch(request, vi.fn())
    expect(complete.mock.calls[2][1].system).toContain('profile-B')
    await transformMessagesAndFetch({ ...request, assistant: { ...assistant, enableGenerateImage: true } }, vi.fn())
    const reference = String(complete.mock.calls[0][1].system).split('Personal preferences')[1]
    expect(firstBudget).toBe(
      budget.mock.calls[2][0].fixedInputTokens + estimateTextTokens('Personal preferences' + reference)
    )
    const generate = vi.spyOn(AiProvider.prototype, 'generateImage').mockResolvedValue(['data:image/png;base64,AA=='])
    await transformMessagesAndFetch({ ...request, assistant: fixtureAssistant('dall-e-3', 'openai') }, vi.fn())
    expect(generate).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(generate.mock.calls)).not.toContain('profile-')
    // Translation/selection/mini window use the shared prompt or messages entry directly.
    const targetLanguage = { langCode: 'en', value: 'English', label: () => 'English', emoji: '' }
    vi.spyOn(assistantService, 'getDefaultTranslateAssistant').mockReturnValue({
      ...assistant,
      model: assistant.model!,
      targetLanguage,
      content: 'translate'
    })
    complete.mockImplementationOnce(async (_model, _params, config) => {
      await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: 'translated' })
      return { getText: () => 'translated' }
    })
    expect(await translateText('hello', targetLanguage)).toBe('translated')
    await fetchChatCompletion({
      assistant,
      messages: [{ role: 'user', content: 'selection' }],
      onChunkReceived: vi.fn()
    })
    expect(getUserProfile).toHaveBeenCalledTimes(2)
    expect(complete.mock.calls.slice(3)).toHaveLength(3)
    for (const [, params, config] of complete.mock.calls.slice(3)) {
      expect(JSON.stringify(params.system)).not.toContain('profile-')
      expect(config.hasChatProfile).toBe(false)
    }
  })

  it('fails open for missing, unsafe, oversized and stalled profile reads, and preserves structured system prompts', async () => {
    vi.useFakeTimers()
    const getUserProfile = vi
      .fn()
      .mockResolvedValueOnce('  ')
      .mockRejectedValueOnce(new Error('Invalid profile'))
      .mockResolvedValueOnce('\u4e00'.repeat(1025))
      .mockImplementationOnce(() => new Promise(() => {}))
    vi.stubGlobal('api', { ...window.api, memory: { getUserProfile } })
    for (let i = 0; i < 3; i++) expect(await readChatProfileReference()).toBe('')
    const stalled = readChatProfileReference()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await stalled).toBe('')
    const params = { messages: [], system: [{ role: 'system' as const, content: 'fixed' }] }
    expect(withChatProfile(params, 'ref').system).toEqual([...params.system, { role: 'system', content: 'ref' }])
    expect(params.system).toHaveLength(1)
  })

  it('does not replay after a visible delta', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
    )
    const error = { statusCode: 400, message: 'Unsupported parameter: prompt_cache_retention' }
    const complete = vi
      .spyOn(AiProvider.prototype, 'completions')
      .mockImplementation(async (_model, _params, config) => {
        config.cacheExtensionAttempt?.used.add('no_prompt_cache_retention')
        await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: 'already visible' })
        throw error
      })
    const onChunkReceived = vi.fn()
    await expect(
      fetchChatCompletion({
        assistant: fixtureAssistant('gpt-6.2-sol', 'openai-response'),
        prompt: 'fixture',
        topicId: 'visible-output',
        onChunkReceived
      })
    ).rejects.toBe(error)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(onChunkReceived).toHaveBeenCalledWith({ type: ChunkType.TEXT_DELTA, text: 'already visible' })
  })

  it.each([true, false])('routes one 24-image request through six compressed batches, complete=%s', async (success) => {
    const oldProvider = store.getState().ocr.imageProviderId
    const assistant = fixtureAssistant('gpt-6.2-sol', 'openai-response')
    assistant.model!.capabilities = [{ type: 'vision', isUserSelected: true }]
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
    )
    const files = Array.from(
      { length: 24 },
      (_, i) =>
        ({
          id: 'img' + i,
          type: 'image',
          file: { type: 'image', id: 'f' + i, size: 101, ext: '.png', origin_name: 'p' + i + '.png' }
        }) as ImageMessageBlock
    )
    const ocr = vi.fn(async () => ({ text: '' }))
    const thumbnail = vi.fn(async () => 'small-webp')
    vi.stubGlobal('api', {
      file: { chatThumbnail: thumbnail },
      ocr: {
        ocr,
        cancel: vi.fn(async () => {}),
        capabilities: async () => ({ providers: ['tesseract'], languages: [] })
      }
    })
    vi.spyOn(messageBlocks, 'findImageBlocks').mockReturnValue(files)
    vi.spyOn(messageBlocks, 'findFileBlocks').mockReturnValue([])
    vi.spyOn(messageBlocks, 'getContentWithTools').mockReturnValue('compare all')
    vi.spyOn(messageBlocks, 'getMainTextContent').mockReturnValue('compare all')
    vi.spyOn(contextResources, 'listContextResources').mockResolvedValue([])
    vi.spyOn(contextResources, 'searchContextResources').mockResolvedValue([])
    vi.spyOn(contextResources, 'findAnyCachedContextResource').mockResolvedValue(undefined)
    vi.spyOn(contextResources, 'saveCachedTextContextResource').mockResolvedValue({
      cacheHit: false,
      resource: {} as never
    })
    vi.spyOn(contextResources, 'saveTextContextResource').mockResolvedValue({} as never)
    const packets: string[] = []
    const batches: string[] = []
    vi.spyOn(AiProvider.prototype, 'completions').mockImplementation(async (_model, params, config) => {
      const body = JSON.stringify(params.messages)
      if (config.callType === 'generate') {
        batches.push(body)
        const indexes = Array.from(body.matchAll(/Image (\d+):/g), (m) => Number(m[1]))
        if (!success && indexes.includes(7)) throw new Error('image route refused')
        const nonce = /<<<OCR:([a-f0-9]+):N>>>/.exec(String(params.system))![1]
        return {
          getText: () =>
            indexes
              .map((i) => '<<<OCR:' + nonce + ':' + i + '>>>\nsample-' + i + '!\n<<<END-OCR:' + nonce + ':' + i + '>>>')
              .join('\n')
        }
      }
      packets.push(body)
      return { getText: () => 'ok' }
    })
    try {
      store.dispatch(setImageOcrProviderId('tesseract'))
      const request = fetchChatCompletion({
        assistant,
        topicId: 'batch-' + success,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'compare all' },
              ...files.map((f) => ({ type: 'image' as const, image: 'ORIGINAL-' + f.id }))
            ]
          }
        ],
        uiMessages: [{ id: 'ask', role: 'user', blocks: files.map((f) => f.id) } as Message],
        onChunkReceived: vi.fn()
      })
      if (success) {
        await request
        expect(packets).toHaveLength(1)
        expect(packets[0].match(/sample-\d+!/g)).toEqual(files.map((_, i) => 'sample-' + (i + 1) + '!'))
        expect(ocr).not.toHaveBeenCalled()
      } else {
        await expect(request).rejects.toThrow('5、6、7、8')
        expect(packets).toHaveLength(0)
        expect(ocr).toHaveBeenCalledTimes(4)
      }
      expect(thumbnail).toHaveBeenCalledTimes(24)
      expect(batches).toHaveLength(6)
      expect([...packets, ...batches].join('')).not.toContain('ORIGINAL-')
    } finally {
      store.dispatch(setImageOcrProviderId(oldProvider))
    }
  })

  it('skips local recall before compaction and excludes current source messages afterwards', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
    )
    vi.spyOn(AiProvider.prototype, 'completions').mockResolvedValue({ getText: () => 'ok' })
    vi.spyOn(messageBlocks, 'getMainTextContent').mockReturnValue('Find the exact reference')
    vi.spyOn(contextResources, 'listContextResources').mockResolvedValue([])
    const recall = vi.spyOn(contextResources, 'searchContextResources').mockResolvedValue([])
    const topicId = 'offline-recall'
    const uiMessages = [
      { id: 'archived', role: 'user', blocks: [] },
      { id: 'recent', role: 'user', blocks: [] }
    ] as Message[]
    const request = () =>
      fetchChatCompletion({
        assistant: fixtureAssistant('gpt-6.2-sol', 'openai-response'),
        messages: [{ role: 'user', content: 'Find the exact reference' }],
        topicId,
        uiMessages,
        onChunkReceived: vi.fn()
      })
    await request()
    expect(recall).not.toHaveBeenCalled()
    const now = new Date().toISOString()
    saveContextCheckpoint({
      version: 1,
      topicId,
      includedThroughMessageId: 'archived',
      sourceFingerprint: 'fixture',
      summary: [
        '## Current goals\nContinue checking the existing project reference.',
        '## Exact facts\nThe project accepted the first configuration based on the previous experiments.',
        '## Completed work\nConfirm the next reference using the local source library.'
      ].join('\n'),
      sourceTokens: 100,
      createdAt: now,
      updatedAt: now
    })
    await request()
    expect(recall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ conversationId: topicId, excludeSourceMessageIds: ['recent'], tokenBudget: 6_000 })
    )
  })
})
