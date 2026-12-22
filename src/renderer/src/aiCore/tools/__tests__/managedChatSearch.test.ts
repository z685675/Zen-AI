import ExaMcpProvider from '@renderer/providers/WebSearchProvider/ExaMcpProvider'
import service from '@renderer/services/WebSearchService'
import type { Provider } from '@renderer/types'
import { expect, it, vi } from 'vitest'

import { webSearchToolWithPreExtractedKeywords } from '../WebSearchTool'

const trace = vi.hoisted(() => vi.fn((fn, _, inputs) => fn(inputs)))
vi.mock('@renderer/services/SpanManagerService', () => ({ withSpanResult: trace }))
vi.mock('@renderer/services/KnowledgeService', () => ({}))
it('keeps independent active model credentials through the service/factory and outside traces', async () => {
  const state = {
    providers: [
      { id: 'auto-free', name: 'Auto' },
      { id: 'bocha', apiKey: 'third-party-test' }
    ],
    searchWithTime: true,
    maxResults: 12,
    excludeDomains: [],
    subscribeSources: [],
    compressionConfig: { method: 'rag', embeddingModel: { id: 'old-embedding' } }
  }
  vi.spyOn(service as any, 'getWebSearchState').mockReturnValue(state)
  vi.spyOn(service as any, 'setWebSearchStatus').mockResolvedValue(undefined)
  const rag = vi.spyOn(service as any, 'compressWithSearchBase')
  const exa = vi.spyOn(ExaMcpProvider.prototype, 'search').mockRejectedValue(new Error('unexpected public request'))
  const ipc = vi.fn().mockResolvedValue({
    status: 'ok',
    sources: [{ title: 'Example', url: 'https://example.org/', excerpt: 'evidence', published: '2026' }]
  })
  const original = window.api.searchService
  try {
    window.api.searchService = { ...original, searchManagedGateway: ipc }
    const providers = ['first', 'second'].map(
      (name) =>
        ({
          type: 'new-api',
          enabled: true,
          apiHost: 'https://' + name + '.example/v1',
          apiKey: name + '-test-key'
        }) as Provider
    )
    const tools = providers.map((provider) =>
      webSearchToolWithPreExtractedKeywords('auto-free', { question: ['private message'] }, provider.apiHost, provider)
    )
    for (const i of [1, 0]) {
      const output = await tools[i].execute(
        { query: 'DeepSeek specs', freshness: 'month' },
        { messages: [], toolCallId: 'test' }
      )
      expect(output.results).toEqual([{ title: 'Example', url: 'https://example.org/', content: 'evidence\n2026' }])
      expect(ipc).toHaveBeenLastCalledWith({
        baseURL: providers[i].apiHost,
        apiKey: providers[i].apiKey,
        query: 'DeepSeek specs',
        count: 8,
        freshness: 'month'
      })
    }
    expect(ipc).toHaveBeenCalledTimes(2)
    expect(rag).not.toHaveBeenCalled()
    expect(exa).not.toHaveBeenCalled()
    expect(JSON.stringify(trace.mock.calls)).not.toMatch(/third-party-test|test-key|private message/)
  } finally {
    window.api.searchService = original
    vi.restoreAllMocks()
  }
})
