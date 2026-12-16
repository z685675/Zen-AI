import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ connect: vi.fn(), call: vi.fn(), close: vi.fn(), transports: [] as any[] }))
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = mocks.connect
    callTool = mocks.call
    close = mocks.close
  }
}))
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL, options: any) {
      mocks.transports.push({ url, options })
    }
  }
}))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.transports.length = 0
  mocks.connect.mockResolvedValue(undefined)
  mocks.close.mockResolvedValue(undefined)
  mocks.call.mockResolvedValue({
    content: [
      {
        type: 'text',
        text: 'Title: Policy\nURL: https://example.org/policy\nPublished: 2026-10-01\nHighlights: Current rules'
      }
    ]
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('lazy public search', () => {
  it('completes a burst of 16 queries through independent bounded capacity without rejecting busy searches', async () => {
    vi.useFakeTimers()
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    let active = 0
    let peak = 0
    mocks.call.mockImplementation(async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 3500))
      active--
      return { content: [{ type: 'text', text: 'Title: Paper\nURL: https://example.org/paper' }] }
    })
    const pending = Promise.all(Array.from({ length: 16 }, (_, i) => searchAssistantWeb(`query ${i}`, 1)))
    await vi.advanceTimersByTimeAsync(1)
    expect(mocks.call).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(mocks.call).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(20_000)
    const results = await pending
    expect(results).toHaveLength(16)
    expect(results.every((result) => result && 'sources' in result && result.sources.length === 1)).toBe(true)
    expect(peak).toBeGreaterThan(2)
    expect(peak).toBeLessThanOrEqual(4)
    expect(mocks.call).toHaveBeenCalledTimes(16)
  })

  it('removes a cancelled queued search before it can send query data', async () => {
    vi.useFakeTimers()
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    let release!: () => void
    const blocker = new Promise<void>((resolve) => (release = resolve))
    mocks.call.mockImplementation(async () => {
      await blocker
      return { content: [{ type: 'text', text: 'Title: Paper\nURL: https://example.org/paper' }] }
    })
    const running = Array.from({ length: 4 }, (_, i) => searchAssistantWeb(`running ${i}`, 1))
    await vi.advanceTimersByTimeAsync(3000)
    expect(mocks.call).toHaveBeenCalledTimes(4)
    const abort = new AbortController()
    const cancelled = searchAssistantWeb('cancel this queued query', 1, abort.signal).catch((error) => error)
    abort.abort(new Error('user stopped'))
    expect(await cancelled).toMatchObject({ message: 'user stopped' })
    // Cancellation returns promptly, and the queued callback is skipped later.
    release()
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.all(running)
    expect(mocks.call).toHaveBeenCalledTimes(4)
  })

  it('honors real upstream rate limits for searches already waiting in the queue', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('limited', { status: 429 }))
    )
    mocks.connect.mockImplementation(async () => {
      const item = mocks.transports.at(-1)
      await item.options.fetch(item.url, {})
      throw Object.assign(new Error('limited'), { code: 429 })
    })
    const results = await Promise.all(Array.from({ length: 29 }, (_, i) => searchAssistantWeb(`query ${i}`, 1)))
    expect(results.every((result) => result && 'status' in result && result.status === 'unavailable')).toBe(true)
    expect(
      results.filter((result) => result && 'network_attempted' in result && result.network_attempted)
    ).toHaveLength(1)
    expect(mocks.connect).toHaveBeenCalledOnce()
    expect(mocks.call).not.toHaveBeenCalled()
  })

  it('module discovery does not connect, and sends only the explicit query/count on demand', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    expect(mocks.connect).not.toHaveBeenCalled()
    const result = await searchAssistantWeb('public policy', 3)
    expect(mocks.call).toHaveBeenCalledWith(
      { name: 'web_search_exa', arguments: { query: 'public policy', numResults: 3 } },
      undefined,
      expect.objectContaining({ timeout: 20_000 })
    )
    expect(result && 'sources' in result && result.sources).toEqual([
      expect.objectContaining({ title: 'Policy', url: 'https://example.org/policy', published: '2026-10-01' })
    ])
    expect(mocks.transports[0].url.href).toBe('https://mcp.exa.ai/mcp?tools=web_search_exa')
    expect(mocks.transports[0].options.authProvider).toBeUndefined()
    expect(mocks.close).toHaveBeenCalledOnce()
  })
  it('leaves missing dates unknown and excludes unsafe URL schemes', async () => {
    const { parseSearchSources } = await import('../assistantWebSearch')
    expect(
      parseSearchSources('Title: Good\nURL: https://example.org\nText: content\nTitle: Bad\nURL: javascript:alert(1)')
    ).toEqual([expect.objectContaining({ title: 'Good', published: null })])
    expect(parseSearchSources('Title: Private\nURL: https://key:secret@example.org')).toEqual([])
  })
  it('validates input before making any request', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    for (const [query, count] of [
      ['', 1],
      ['q'.repeat(1501), 1],
      ['q', 9],
      ['q', 1.5]
    ])
      await expect(searchAssistantWeb(query, count)).rejects.toThrow()
    expect(mocks.connect).not.toHaveBeenCalled()
  })
  it('returns explicit service failure for tool errors, not a fabricated empty successful search', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    mocks.call.mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'secret remote error' }] })
    await expect(searchAssistantWeb('q', 1)).rejects.toThrow('Web search unavailable')
    expect(mocks.close).toHaveBeenCalledOnce()
  })
  it('caps unstructured extracts and labels the parsing limitation', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    mocks.call.mockResolvedValue({ content: [{ type: 'text', text: 'x'.repeat(50_000) }] })
    const result = await searchAssistantWeb('q', 1)
    expect(result && 'result_text' in result && result.result_text).toHaveLength(24_000)
    expect(result && 'truncated' in result && result.truncated).toBe(true)
    expect(result && 'sources' in result && result.sources).toEqual([])
  })
  it('covers initialization with the total timeout and supports cancellation', async () => {
    vi.useFakeTimers()
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    mocks.connect.mockImplementation(
      (_transport, { signal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    )
    const outcome = searchAssistantWeb('q', 1).catch((error: Error) => error.message)
    await vi.advanceTimersByTimeAsync(20_001)
    expect(await outcome).toContain('20 seconds')
    expect(mocks.call).not.toHaveBeenCalled()
    const abort = new AbortController()
    abort.abort(new Error('user stopped'))
    await expect(searchAssistantWeb('q', 1, abort.signal)).rejects.toThrow('user stopped')
  })
  it('respects 429 cooldown without another request or credentials', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    const fetcher = vi.fn(async () => new Response('limited', { status: 429, headers: { 'retry-after': '120' } }))
    vi.stubGlobal('fetch', fetcher)
    mocks.connect.mockImplementation(async () => {
      const item = mocks.transports.at(-1)
      await item.options.fetch(item.url, {})
      throw Object.assign(new Error('limited'), { code: 429 })
    })
    await expect(searchAssistantWeb('q', 1)).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'rate_limit',
      executed: false
    })
    await expect(searchAssistantWeb('q', 1)).resolves.toMatchObject({ status: 'unavailable', automatic_retry: false })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'error' })
  })
  it('reuses a recent identical public search without resending the query', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    await searchAssistantWeb('public policy', 3)
    const result = await searchAssistantWeb('public   policy', 3)
    expect(result).toMatchObject({ cached: true })
    expect(mocks.call).toHaveBeenCalledOnce()
  })
})

const managedFetch = vi.hoisted(() => vi.fn())
vi.mock('../../services/modelTransport/apiFetch', () => ({ managedApiFetch: managedFetch }))
describe('managed search', () => {
  const managed = { baseURL: 'https://gateway.test/v1beta', apiKey: 'private-test-only' }
  it('prefers the gateway and filters malformed results without public traffic', async () => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    managedFetch.mockResolvedValueOnce(
      Response.json({
        service: 'searxng',
        sources: [
          { title: 'bad', url: 'https://u:p@site.test' },
          { title: 'Good', url: 'https://site.test' }
        ]
      })
    )
    const result = await searchAssistantWeb('weather', 2, undefined, managed, 'day')
    expect(result).toMatchObject({ service: 'searxng', sources: [{ title: 'Good' }] })
    expect(managedFetch).toHaveBeenCalledWith(
      'https://gateway.test/v1/web-search',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer ' + managed.apiKey }),
        redirect: 'error',
        body: JSON.stringify({ query: 'weather', count: 2, freshness: 'day' })
      })
    )
    expect(await searchAssistantWeb('weather', 2, undefined, managed, 'day')).toMatchObject({ cached: true })
    expect(managedFetch).toHaveBeenCalledOnce()
    expect(mocks.connect).not.toHaveBeenCalled()
  })
  it('keeps a managed 429 local to its gateway credentials and never uses public search to evade it', async () => {
    vi.useFakeTimers()
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    managedFetch
      .mockResolvedValueOnce(new Response('limited', { status: 429 }))
      .mockResolvedValueOnce(
        Response.json({ service: 'tavily', sources: [{ title: 'Result', url: 'https://example.test' }] })
      )
    expect(await searchAssistantWeb('a', 1, undefined, managed)).toMatchObject({
      service: 'Zen API',
      upstream_http_status: 429
    })
    expect(await searchAssistantWeb('b', 1, undefined, managed)).toMatchObject({ network_attempted: false })
    const other = searchAssistantWeb('c', 1, undefined, { ...managed, apiKey: 'second-test-key' })
    await vi.advanceTimersByTimeAsync(1100)
    expect(await other).toMatchObject({ service: 'tavily' })
    expect(mocks.connect).not.toHaveBeenCalled()
  })
  it.each([404, 503])('falls back without forwarding credentials on %s', async (status) => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    managedFetch.mockResolvedValueOnce(Response.json({ error: { code: 'search_not_configured' } }, { status }))
    const send = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', send)
    mocks.connect.mockImplementationOnce(async () => {
      const item = mocks.transports.at(-1)
      await item.options.fetch(item.url, {})
    })
    expect(await searchAssistantWeb('weather', 1, undefined, managed)).toMatchObject({ service: 'Exa public MCP' })
    expect(send).toHaveBeenCalledOnce()
    expect(JSON.stringify([send.mock.calls, mocks.call.mock.calls])).not.toContain(managed.apiKey)
    expect(new Headers((send.mock.calls as unknown as [URL, RequestInit][])[0][1].headers).has('Authorization')).toBe(
      false
    )
  })
  it.each([401, 503])('keeps other gateway failures private on %s', async (status) => {
    const { searchAssistantWeb } = await import('../assistantWebSearch')
    managedFetch.mockResolvedValueOnce(Response.json({ error: { code: managed.apiKey } }, { status }))
    await expect(searchAssistantWeb('query', 1, undefined, managed)).rejects.toThrow('Managed web search unavailable')
    expect(mocks.connect).not.toHaveBeenCalled()
  })
})

it.each([
  '订单号 TEST-20261215-001',
  'https://example.org/a?sig=secret',
  '别联网查天气',
  '快递单号 123456789012',
  'https://files.invalid/?Auth%5FKey=FIXTURE'
])('blocks private or declined queries before public fallback %s', async (query) => {
  const { searchAssistantWeb } = await import('../assistantWebSearch')
  await expect(searchAssistantWeb(query, 3)).rejects.toThrow('privacy')
  expect(mocks.connect).not.toHaveBeenCalled()
})
