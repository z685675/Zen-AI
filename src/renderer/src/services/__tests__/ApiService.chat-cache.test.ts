import store from '@renderer/store'
import type { Assistant, Model, Provider } from '@renderer/types'
import { ChunkType } from '@renderer/types/chunk'
import { type Message, UserMessageStatus } from '@renderer/types/newMessage'
import * as messageBlocks from '@renderer/utils/messageUtils/find'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AiProvider } from '../../aiCore'
import { fetchChatCompletion, transformMessagesAndFetch } from '../ApiService'
import * as assistantService from '../AssistantService'
import { saveContextCheckpoint } from '../context/ContextCompactionService'
import * as contextResources from '../context/ContextResourceService'
import { BlockManager } from '../messageStreaming/BlockManager'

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
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps the main chat system prefix stable and sends the time on the latest user message', async () => {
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

    const assistant = { ...fixtureAssistant('gpt-6.2-sol', 'openai'), prompt: 'Time={{time}} / DateTime={{datetime}}' }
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
    expect(systems[0]).toBe(
      'Time=(use the latest <current-time> annotation) / DateTime=(use the latest <current-time> annotation)\n\nCurrent local date: 2026-12-02'
    )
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
