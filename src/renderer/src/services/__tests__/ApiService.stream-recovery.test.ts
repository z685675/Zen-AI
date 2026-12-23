import { beginDiagnostic, getDiagnosticEvidence } from '@renderer/services/DiagnosticEvidenceService'
import { BlockManager } from '@renderer/services/messageStreaming/BlockManager'
import { createTextCallbacks } from '@renderer/services/messageStreaming/callbacks/textCallbacks'
import { createThinkingCallbacks } from '@renderer/services/messageStreaming/callbacks/thinkingCallbacks'
import { createStreamProcessor } from '@renderer/services/StreamProcessingService'
import store from '@renderer/store'
import { updateOneBlock } from '@renderer/store/messageBlock'
import { newMessagesActions } from '@renderer/store/newMessage'
import type { Assistant, Model, Provider } from '@renderer/types'
import { type Chunk, ChunkType } from '@renderer/types/chunk'
import { AssistantMessageStatus, type Message, MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import {
  createStreamResumeStitcher,
  findStreamResumeOverlap,
  isTransientStreamDisconnectError
} from '@renderer/utils/streamDisconnect'
import { DIAGNOSTIC_OPERATION_HEADER } from '@shared/diagnostics'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AiProvider } from '../../aiCore'
import { fetchChatCompletion } from '../ApiService'
import * as assistantService from '../AssistantService'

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

const fixtureAssistant = (id = 'gpt-6.2-sol'): Assistant => ({
  id: 'stream-recovery-fixture',
  name: 'Fixture',
  type: 'assistant',
  prompt: 'You are a helpful assistant.',
  topics: [],
  mcpMode: 'disabled',
  model: {
    id,
    name: id,
    provider: gateway.id,
    group: 'default',
    endpoint_type: 'openai'
  } satisfies Model,
  settings: { streamOutput: true }
})

function buildOrderRow(index: number): string {
  const num = String(index).padStart(2, '0')
  return `| ORD-${num} | Item ${num} | Paid |`
}

function makeHttp2DisconnectError(): Error {
  const error = new Error('Upstream HTTP/2 stream failed')
  error.name = 'AI_ProviderSpecificError'
  return error
}

describe('stream disconnect classifier and overlap stitcher', () => {
  it('matches confirmed transient transport/stream disconnect errors', () => {
    for (const err of [
      makeHttp2DisconnectError(),
      new Error('read ECONNRESET'),
      new Error('connect ETIMEDOUT'),
      new Error('write EPIPE'),
      { name: 'TypeError', message: 'terminated', cause: { code: 'UND_ERR_SOCKET' } },
      new Error('socket hang up'),
      new Error('Premature close'),
      new Error('network error while reading body'),
      new Error('upstream stream closed unexpectedly'),
      new Error('stream disconnected before finish')
    ]) {
      expect(isTransientStreamDisconnectError(err)).toBe(true)
    }
  })

  it('strictly excludes aborts, 4xx, quota, context capacity, and content filters', () => {
    for (const err of [
      new DOMException('Request was aborted.', 'AbortError'),
      { statusCode: 400, message: 'Upstream HTTP/2 stream failed' },
      { statusCode: 401, message: 'Unauthorized' },
      { statusCode: 402, message: 'Payment required' },
      { statusCode: 403, message: 'Forbidden' },
      { statusCode: 404, message: 'Model not found' },
      { statusCode: 413, message: 'Payload too large' },
      { statusCode: 422, message: 'Unprocessable entity' },
      { statusCode: 429, message: 'rate limit exceeded' },
      { statusCode: 403, responseBody: '{"error":{"code":"model_daily_token_limit_exceeded"}}' },
      { message: 'context_length_exceeded: maximum context length reached' },
      { name: 'provider.content-filter', message: 'Provider blocked the response' },
      { message: 'Response blocked by safety content_filter' }
    ]) {
      expect(isTransientStreamDisconnectError(err)).toBe(false)
    }
  })

  it('deduplicates overlapping prefix cleanly without corrupting short matches', () => {
    expect(findStreamResumeOverlap('| ORD-14 | Item 14 | Paid |\n| ORD-', '| ORD-15 | Item 15 | Paid |')).toBe(6)
    expect(findStreamResumeOverlap('| ORD-14 | Item 14 | Paid |\n| ORD-', 'ORD-15 | Item 15 | Paid |')).toBe(4)
    expect(findStreamResumeOverlap('Total: 100', '00 USD')).toBe(0)

    const stitcher = createStreamResumeStitcher('| ORD-14 | Item 14 | Paid |\n| ORD-', 20)
    expect(stitcher.pushDelta({ type: ChunkType.TEXT_DELTA, text: '| ORD-15' })).toBeUndefined()
    const flushed = stitcher.finishText({
      type: ChunkType.TEXT_COMPLETE,
      text: '| ORD-15 | Item 15 | Paid |'
    })
    expect(flushed.text).toBe('| ORD-14 | Item 14 | Paid |\n| ORD-15 | Item 15 | Paid |')
    expect(stitcher.getDedupedChars()).toBe(6)
  })
})

describe('fetchChatCompletion three-layer stream disconnect recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    const storage = new Map<string, unknown>()
    vi.stubGlobal('keyv', {
      get: (key: string) => storage.get(key),
      set: (key: string, value: unknown) => storage.set(key, value)
    })
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
    )
    vi.mocked(assistantService.getProviderByModel).mockReturnValue(gateway)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('Layer 1: silently retries once on zero-output transient disconnect without emitting an error chunk', async () => {
    const diagnosticId = 'diag-layer1-success'
    beginDiagnostic(diagnosticId, { topicId: 'topic-l1' })
    const complete = vi
      .spyOn(AiProvider.prototype, 'completions')
      .mockImplementationOnce(async () => {
        throw makeHttp2DisconnectError()
      })
      .mockImplementationOnce(async (_model, _params, config) => {
        await config.onChunk?.({ type: ChunkType.TEXT_START })
        await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: 'Recovered reply after silent retry.' })
        await config.onChunk?.({ type: ChunkType.TEXT_COMPLETE, text: 'Recovered reply after silent retry.' })
        await config.onChunk?.({
          type: ChunkType.LLM_RESPONSE_COMPLETE,
          response: { text: 'Recovered reply after silent retry.' }
        })
        return { getText: () => 'Recovered reply after silent retry.' }
      })

    const received: Chunk[] = []
    const promise = fetchChatCompletion({
      assistant: fixtureAssistant(),
      messages: [{ role: 'user', content: 'Hello' }],
      topicId: 'topic-l1',
      requestOptions: { headers: { [DIAGNOSTIC_OPERATION_HEADER]: diagnosticId } },
      onChunkReceived: (chunk) => {
        received.push(chunk)
      }
    })

    await vi.runAllTimersAsync()
    await promise

    expect(complete).toHaveBeenCalledTimes(2)
    expect(received.some((c) => c.type === ChunkType.ERROR)).toBe(false)
    expect(
      received.some((c) => c.type === ChunkType.TEXT_COMPLETE && c.text === 'Recovered reply after silent retry.')
    ).toBe(true)
    expect(
      getDiagnosticEvidence(diagnosticId)?.events.some((e) => e.stage === 'response' && e.event === 'stream-retry')
    ).toBe(true)
  })

  it('Layer 1: throws after the second failure and never attempts a third call', async () => {
    const err = makeHttp2DisconnectError()
    const complete = vi.spyOn(AiProvider.prototype, 'completions').mockRejectedValue(err)

    const promise = fetchChatCompletion({
      assistant: fixtureAssistant(),
      messages: [{ role: 'user', content: 'Hello' }],
      topicId: 'topic-l1-fail',
      onChunkReceived: vi.fn()
    })
    const handled = expect(promise).rejects.toBe(err)
    await vi.runAllTimersAsync()
    await handled

    expect(complete).toHaveBeenCalledTimes(2)
  })

  it('Layer 2: seamlessly resumes mid-table disconnect into a single MAIN_TEXT block with overlap dedup', async () => {
    const diagnosticId = 'diag-layer2-table'
    const topicId = 'topic-l2-table'
    const assistantMsgId = 'msg-l2-table'
    beginDiagnostic(diagnosticId, { topicId })

    // Prepare Redux state for BlockManager + StreamProcessingService end-to-end verification.
    const assistantMsg = {
      id: assistantMsgId,
      role: 'assistant',
      assistantId: 'stream-recovery-fixture',
      topicId,
      createdAt: new Date().toISOString(),
      status: AssistantMessageStatus.PENDING,
      blocks: []
    } as unknown as Message
    store.dispatch(newMessagesActions.addMessage({ topicId, message: assistantMsg }))

    const blockManager = new BlockManager({
      dispatch: store.dispatch,
      getState: store.getState,
      assistantMsgId,
      topicId,
      saveUpdatedBlockToDB: vi.fn().mockResolvedValue(undefined),
      saveUpdatesToDB: vi.fn().mockResolvedValue(undefined),
      throttledBlockUpdate: (id, changes) => {
        store.dispatch(updateOneBlock({ id, changes }))
      },
      cancelThrottledBlockUpdate: vi.fn()
    })
    const textCallbacks = createTextCallbacks({
      blockManager,
      getState: store.getState,
      assistantMsgId,
      getCitationBlockId: () => null,
      getCitationBlockIdFromTool: () => null
    })
    const thinkingCallbacks = createThinkingCallbacks({ blockManager, assistantMsgId })
    let completedStatus: AssistantMessageStatus | undefined
    const processor = createStreamProcessor({
      onLLMResponseCreated: async () => {
        const placeholder = {
          id: 'placeholder-l2',
          messageId: assistantMsgId,
          type: MessageBlockType.UNKNOWN,
          createdAt: new Date().toISOString(),
          status: MessageBlockStatus.PROCESSING
        }
        await blockManager.handleBlockTransition(placeholder, MessageBlockType.UNKNOWN)
      },
      onTextStart: textCallbacks.onTextStart,
      onTextChunk: textCallbacks.onTextChunk,
      onTextComplete: textCallbacks.onTextComplete,
      onThinkingStart: thinkingCallbacks.onThinkingStart,
      onThinkingChunk: thinkingCallbacks.onThinkingChunk,
      onThinkingComplete: thinkingCallbacks.onThinkingComplete,
      onComplete: (status) => {
        completedStatus = status
      }
    })

    const header = '| Order | Name | Status |\n| --- | --- | --- |'
    const first14Rows = Array.from({ length: 14 }, (_, i) => buildOrderRow(i + 1)).join('\n')
    const partialAttempt1 = `${header}\n${first14Rows}\n| ORD-`
    const remainingRows = Array.from({ length: 10 }, (_, i) => buildOrderRow(i + 15)).join('\n')
    const expectedFullTable = `${header}\n${Array.from({ length: 24 }, (_, i) => buildOrderRow(i + 1)).join('\n')}`

    const complete = vi
      .spyOn(AiProvider.prototype, 'completions')
      .mockImplementationOnce(async (_model, _params, config) => {
        await config.onChunk?.({ type: ChunkType.TEXT_START })
        await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: `${header}\n${buildOrderRow(1)}` })
        await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: partialAttempt1 })
        throw makeHttp2DisconnectError()
      })
      .mockImplementationOnce(async (_model, params, config) => {
        // Verify resume messages append partial assistant text + continuation instruction.
        const msgs = params.messages as Array<{ role: string; content: string }>
        expect(msgs[msgs.length - 2]).toEqual({ role: 'assistant', content: partialAttempt1 })
        expect(msgs[msgs.length - 1].role).toBe('user')

        // Simulate noisy Attempt 2 emitting THINKING + TEXT_START + overlapping prefix "| ORD-15 ..."
        await config.onChunk?.({ type: ChunkType.THINKING_START })
        await config.onChunk?.({ type: ChunkType.THINKING_DELTA, text: 'Continuing table...' })
        await config.onChunk?.({ type: ChunkType.THINKING_COMPLETE, text: 'Continuing table...' })
        await config.onChunk?.({ type: ChunkType.TEXT_START })
        await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: '| ORD-15 | Item 15 | Paid |' })
        await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: remainingRows })
        await config.onChunk?.({ type: ChunkType.TEXT_COMPLETE, text: remainingRows })
        await config.onChunk?.({
          type: ChunkType.LLM_RESPONSE_COMPLETE,
          response: { text: remainingRows }
        })
        return { getText: () => remainingRows }
      })

    const promise = fetchChatCompletion({
      assistant: fixtureAssistant(),
      messages: [{ role: 'user', content: 'Summarize all 24 orders in a Markdown table.' }],
      topicId,
      requestOptions: { headers: { [DIAGNOSTIC_OPERATION_HEADER]: diagnosticId } },
      onChunkReceived: async (chunk) => {
        await processor(chunk)
      }
    })

    await vi.runAllTimersAsync()
    await promise
    await processor.drain()

    expect(complete).toHaveBeenCalledTimes(2)
    expect(completedStatus).toBe(AssistantMessageStatus.SUCCESS)

    const msgInStore = store.getState().messages.entities[assistantMsgId]
    const blocks = (msgInStore?.blocks ?? []).map((id) => store.getState().messageBlocks.entities[id]).filter(Boolean)
    const mainTextBlocks = blocks.filter((b) => b?.type === MessageBlockType.MAIN_TEXT)
    const thinkingBlocks = blocks.filter((b) => b?.type === MessageBlockType.THINKING)

    // Single uninterrupted MAIN_TEXT block, no stray THINKING block, exact deduplicated 24-row table.
    expect(mainTextBlocks).toHaveLength(1)
    expect(thinkingBlocks).toHaveLength(0)
    expect((mainTextBlocks[0] as { content?: string }).content).toBe(expectedFullTable)
    expect(mainTextBlocks[0]?.status).toBe(MessageBlockStatus.SUCCESS)

    // Diagnostic event records stats without leaking body text.
    const resumeEvent = getDiagnosticEvidence(diagnosticId)?.events.find(
      (e) => e.stage === 'response' && e.event === 'stream-auto-resume'
    )
    expect(resumeEvent).toBeDefined()
    expect(resumeEvent?.details).toMatchObject({
      success: true,
      existingChars: partialAttempt1.length,
      dedupedChars: 6
    })
    expect(JSON.stringify(resumeEvent)).not.toContain('ORD-01')
  })

  it('Safety Lock: forbids auto-resume after MCP or web search side-effect events', async () => {
    const err = makeHttp2DisconnectError()
    const complete = vi
      .spyOn(AiProvider.prototype, 'completions')
      .mockImplementationOnce(async (_model, _params, config) => {
        await config.onChunk?.({ type: ChunkType.MCP_TOOL_IN_PROGRESS, responses: [] })
        await config.onChunk?.({ type: ChunkType.TEXT_START })
        await config.onChunk?.({
          type: ChunkType.TEXT_DELTA,
          text: 'Here is a long enough partial response after tool call.'
        })
        throw err
      })

    const promise = fetchChatCompletion({
      assistant: fixtureAssistant(),
      messages: [{ role: 'user', content: 'Run tool and summarize' }],
      topicId: 'topic-lock-tool',
      onChunkReceived: vi.fn()
    })
    const handled = expect(promise).rejects.toBe(err)
    await vi.runAllTimersAsync()
    await handled

    expect(complete).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: '400 Bad Request', error: { statusCode: 400, message: 'Bad request' } },
    { label: '401 Unauthorized', error: { statusCode: 401, message: 'Invalid API key' } },
    { label: '429 Rate Limit', error: { statusCode: 429, message: 'Rate limit exceeded' } },
    {
      label: 'Daily Quota Exceeded',
      error: { statusCode: 403, responseBody: '{"error":{"code":"model_daily_token_limit_exceeded"}}' }
    },
    { label: 'Content Filter', error: { name: 'provider.content-filter', message: 'Provider blocked the response' } },
    { label: 'User Abort', error: new DOMException('Request was aborted.', 'AbortError') }
  ])('Safety Lock: forbids retry or resume on $label', async ({ error }) => {
    const complete = vi.spyOn(AiProvider.prototype, 'completions').mockRejectedValue(error)

    const promise = fetchChatCompletion({
      assistant: fixtureAssistant(),
      messages: [{ role: 'user', content: 'Hello' }],
      topicId: 'topic-lock-nontransient',
      onChunkReceived: vi.fn()
    })
    const handled = expect(promise).rejects.toBe(error)
    await vi.runAllTimersAsync()
    await handled

    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('Safety Lock: never triggers a second resume if the first auto-resume also disconnects', async () => {
    const err1 = makeHttp2DisconnectError()
    const err2 = makeHttp2DisconnectError()
    const partial = 'This is a valid partial output with more than twenty characters.'
    const received: Chunk[] = []

    const complete = vi
      .spyOn(AiProvider.prototype, 'completions')
      .mockImplementationOnce(async (_model, _params, config) => {
        await config.onChunk?.({ type: ChunkType.TEXT_START })
        await config.onChunk?.({ type: ChunkType.TEXT_DELTA, text: partial })
        throw err1
      })
      .mockImplementationOnce(async () => {
        throw err2
      })

    const promise = fetchChatCompletion({
      assistant: fixtureAssistant(),
      messages: [{ role: 'user', content: 'Write a report' }],
      topicId: 'topic-lock-resume-once',
      onChunkReceived: (chunk) => {
        received.push(chunk)
      }
    })
    const handled = expect(promise).rejects.toBe(err2)
    await vi.runAllTimersAsync()
    await handled

    expect(complete).toHaveBeenCalledTimes(2)
    // Partial content emitted during Attempt 1 was preserved and never overwritten with empty text.
    const textDeltas = received.filter((c) => c.type === ChunkType.TEXT_DELTA)
    expect(textDeltas).toEqual([{ type: ChunkType.TEXT_DELTA, text: partial }])
  })
})
