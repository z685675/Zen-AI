import type { Provider } from '@renderer/types'
import type { ExtractResults } from '@renderer/utils/extract'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getWebSearchProvider: vi.fn(),
  processWebsearch: vi.fn()
}))

vi.mock('@renderer/services/WebSearchService', () => ({
  default: {
    getWebSearchProvider: mocks.getWebSearchProvider,
    processWebsearch: mocks.processWebsearch
  }
}))

import { webSearchToolWithPreExtractedKeywords } from '../WebSearchTool'

describe('webSearchToolWithPreExtractedKeywords', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getWebSearchProvider.mockReturnValue({ id: 'auto-free', name: 'Auto Search' })
    mocks.processWebsearch.mockResolvedValue({ query: 'finance', results: [] })
  })

  it('cannot bypass a blocked turn with a rewritten public query', async () => {
    const tool = webSearchToolWithPreExtractedKeywords('auto-free', { question: ['private'], blocked: true }, 'r')
    expect(tool.description).toContain('supplied current date')
    await expect(tool.execute({ query: 'news' }, { messages: [], toolCallId: 'id' })).resolves.toEqual({
      query: '',
      results: [],
      reason: expect.stringContaining('privacy')
    })
    expect(mocks.processWebsearch).not.toHaveBeenCalled()
  })

  it('always preserves the prepared user query', async () => {
    const originalQuery = '请总结最近6小时内最值得关注的5条中国财经新闻，并说明发布时间和来源。'
    const webSearchTool = webSearchToolWithPreExtractedKeywords('auto-free', { question: [originalQuery] }, 'request-1')
    const nextTool = webSearchToolWithPreExtractedKeywords(
      'auto-free',
      { question: ['different question'] },
      'request-2'
    )
    expect(nextTool.description).toBe(webSearchTool.description)
    expect(webSearchTool.description).not.toContain(originalQuery)

    await webSearchTool.execute(
      {},
      {
        abortSignal: undefined,
        messages: [],
        toolCallId: 'tool-call-1'
      }
    )

    const extractResults = mocks.processWebsearch.mock.calls[0][1] as ExtractResults
    expect(extractResults.websearch?.question).toEqual([originalQuery])
    expect(mocks.processWebsearch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'auto-free' }),
      expect.any(Object),
      'request-1',
      undefined
    )
  })

  it('uses one public keyword and forwards freshness only via the selected provider callback', async () => {
    const provider = {
      type: 'new-api',
      apiHost: 'https://chosen.example/v1',
      apiKey: 'local-test-key',
      enabled: true
    } as Provider
    const tool = webSearchToolWithPreExtractedKeywords(
      'auto-free',
      { question: ['full private conversation'] },
      'id',
      provider
    )
    const gateway = vi.fn().mockResolvedValue({ status: 'unavailable' })
    const original = window.api.searchService
    try {
      window.api.searchService = { ...original, searchManagedGateway: gateway }
      await tool.execute(
        {
          query: 'model news',
          freshness: 'week'
        },
        { messages: [], toolCallId: 'id' }
      )
      const [, extract, , run] = mocks.processWebsearch.mock.calls[0]
      const query = extract.websearch.question[0]
      expect(query).toBe('model news')
      expect(JSON.stringify(mocks.processWebsearch.mock.calls)).not.toContain(provider.apiKey)
      await run(query, 4)
      expect(gateway).toHaveBeenCalledWith({
        query,
        count: 4,
        baseURL: provider.apiHost,
        apiKey: provider.apiKey,
        freshness: 'week'
      })
    } finally {
      window.api.searchService = original
    }
  })
  it.each([{ enabled: false }, { apiKey: '' }, { type: 'openai' }, { apiKey: 'one,two' }])(
    'blocks private fallback without borrowing a different key (%j)',
    async (overrides) => {
      const provider = {
        enabled: true,
        type: 'new-api',
        apiHost: 'https://chosen.example',
        apiKey: 'test-key',
        ...overrides
      } as Provider
      const tool = webSearchToolWithPreExtractedKeywords(
        'auto-free',
        { question: ['email@example.com ' + 'X'.repeat(600)] },
        'q',
        provider
      )
      for (const query of [' ', 'TEST-20261215-001', 'https://example.org/?sig=private']) {
        await expect(tool.execute({ query }, { messages: [], toolCallId: 'id' })).resolves.toMatchObject({
          reason: expect.stringContaining('privacy')
        })
      }
      expect(mocks.processWebsearch).not.toHaveBeenCalled()
    }
  )
})
