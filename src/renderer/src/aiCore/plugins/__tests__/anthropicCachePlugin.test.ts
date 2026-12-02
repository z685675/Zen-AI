import type { LanguageModelV3Message } from '@ai-sdk/provider'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type CacheExtension, downgradeRejectedCacheExtension } from '../../promptCache'
import { createNewApi } from '../../provider/custom/newapi-provider'
import { applyAnthropicPromptCaching, selectAnthropicCacheBreakpointIndices } from '../anthropicCachePlugin'

vi.mock('@renderer/services/TokenService', () => ({
  estimateTextTokens: (text: string) => text.length
}))

const settings = { tokenThreshold: 100, cacheSystemMessage: true }
const user = (text: string): LanguageModelV3Message => ({ role: 'user', content: [{ type: 'text', text }] })
const system = (content: string): LanguageModelV3Message => ({ role: 'system', content })
const prefix = [
  system('First instruction'),
  system('Last instruction'),
  system('<context-checkpoint-instructions>\nCheckpoint'),
  system('<user-confirmed-conversation-memory>\nUser correction')
]

afterEach(() => vi.unstubAllGlobals())

describe('Anthropic cache breakpoints', () => {
  it('keeps the system and memory anchors fixed as ten turns append', () => {
    const prompt = [...prefix, user('first question'.repeat(10))]
    for (let turn = 0; turn < 10; turn++) {
      const last = prompt.length - 1
      prompt.push({ role: 'assistant', content: [{ type: 'text', text: 'previous answer' }] }, user(`question ${turn}`))
      expect(selectAnthropicCacheBreakpointIndices(prompt, settings)).toEqual([1, 3, last, last + 2])
    }
  })

  it('marks a short system even below the threshold and honors its setting', () => {
    expect(selectAnthropicCacheBreakpointIndices([system('A'), user('B')], settings)).toEqual([0])
    expect(
      selectAnthropicCacheBreakpointIndices([system('A'), user('B')], { ...settings, cacheSystemMessage: false })
    ).toEqual([])
    const result = applyAnthropicPromptCaching([system('A'), user('B')], settings)
    expect(result[0].providerOptions?.anthropic?.cacheControl).toEqual({ type: 'ephemeral' })
  })

  it('serializes every breakpoint including a tool result with 1h and retries with 5m', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'Unsupported cache_control.ttl' } },
        { status: 400 }
      )
    )
    const model = createNewApi({
      endpointType: 'anthropic',
      apiKey: 'offline-fixture',
      fetch: fetchMock,
      baseURL: 'https://fixture.example.test/v1'
    }).languageModel('claude-sonnet-4-6')
    const prompt: LanguageModelV3Message[] = [
      ...prefix,
      user('u'.repeat(16_384)),
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'toolu_fixture', toolName: 'fixture', input: '{}' }]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'toolu_fixture',
            toolName: 'fixture',
            output: { type: 'text', value: 'result' }
          }
        ]
      }
    ]
    const disabled = new Set<CacheExtension>()
    const used = new Set<CacheExtension>()
    vi.stubGlobal('keyv', { set: vi.fn() })
    const attempt = () =>
      model.doGenerate({ prompt: applyAnthropicPromptCaching(prompt, settings, { disabled, used }) })
    const error = await attempt().catch((error: unknown) => error)
    expect(downgradeRejectedCacheExtension(error, false, used, disabled, 'new-api', model.modelId)).toBe(
      'no_anthropic_1h_ttl'
    )
    type WirePart = { type: string; cache_control?: { type: string; ttl?: string } }
    type WireBody = { system: WirePart[]; messages: { content: WirePart[] }[] }
    const original = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as WireBody
    const controls = (body: WireBody) =>
      [...body.system, ...body.messages.flatMap((message) => message.content)].filter((part) => part.cache_control)
    expect(controls(original).map((part) => part.cache_control?.ttl)).toEqual(['1h', '1h', '1h', '1h'])
    expect(controls(original).at(-1)?.type).toBe('tool_result')

    used.clear()
    await expect(attempt()).rejects.toMatchObject({ statusCode: 400 })
    const replay = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(controls(replay).map((part) => part.cache_control)).toEqual(Array(4).fill({ type: 'ephemeral' }))
    expect(used.size).toBe(0)
  })
})
