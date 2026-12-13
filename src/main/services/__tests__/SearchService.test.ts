import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  close: vi.fn(),
  executeJavaScript: vi.fn(),
  isDestroyed: vi.fn(),
  loadURL: vi.fn(),
  netFetch: vi.fn(),
  managed: vi.fn(),
  log: vi.fn(),
  on: vi.fn(),
  show: vi.fn(),
  stop: vi.fn(),
  webContents: {
    executeJavaScript: vi.fn(),
    stop: vi.fn(),
    userAgent: ''
  }
}))

vi.mock('../modelTransport/apiFetch', () => ({ managedApiFetch: mocks.managed }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ debug: mocks.log, info: mocks.log, warn: mocks.log, error: mocks.log })
  }
}))
vi.mock('electron', () => ({
  BrowserWindow: class {
    constructor() {
      return {
        close: mocks.close,
        isDestroyed: mocks.isDestroyed,
        loadURL: mocks.loadURL,
        on: mocks.on,
        show: mocks.show,
        webContents: mocks.webContents
      }
    }
  },
  net: {
    fetch: mocks.netFetch
  }
}))

import { isAllowedSearchResourceUrl, SEARCH_PAGE_LOAD_TIMEOUT_MS, SearchService } from '../SearchService'

describe('SearchService', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    mocks.isDestroyed.mockReturnValue(false)
    mocks.loadURL.mockResolvedValue(undefined)
    mocks.webContents.executeJavaScript.mockResolvedValue('<html><body>ready</body></html>')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('extracts content shortly after loadURL completes without a second load wait', async () => {
    const service = new SearchService()
    const resultPromise = service.openUrlInSearchWindow('search-1', 'https://example.com')

    await vi.advanceTimersByTimeAsync(350)

    await expect(resultPromise).resolves.toBe('<html><body>ready</body></html>')
    expect(mocks.loadURL).toHaveBeenCalledWith('https://example.com')
    expect(mocks.webContents.executeJavaScript).toHaveBeenCalledWith('document.documentElement.outerHTML')
  })

  it('stops a page that exceeds the hard load timeout', async () => {
    mocks.loadURL.mockReturnValue(new Promise(() => {}))
    const service = new SearchService()
    const resultPromise = service.openUrlInSearchWindow('search-2', 'https://slow.example.com')
    const rejection = expect(resultPromise).rejects.toThrow(`timed out after ${SEARCH_PAGE_LOAD_TIMEOUT_MS}ms`)

    await vi.advanceTimersByTimeAsync(SEARCH_PAGE_LOAD_TIMEOUT_MS)

    await rejection
    expect(mocks.webContents.stop).toHaveBeenCalledOnce()
  })

  it('fetches an allowlisted structured search resource through Electron net', async () => {
    mocks.netFetch.mockResolvedValue(
      new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )
    const service = new SearchService()

    await expect(service.fetchSearchResource('https://api.open-meteo.com/v1/forecast')).resolves.toMatchObject({
      body: '{"ok":true}',
      contentType: 'application/json',
      ok: true,
      status: 200
    })
    expect(mocks.netFetch).toHaveBeenCalledOnce()
  })

  it('rejects non-HTTPS and non-allowlisted structured search resources', async () => {
    const service = new SearchService()

    expect(isAllowedSearchResourceUrl('http://api.open-meteo.com/v1/forecast')).toBe(false)
    expect(isAllowedSearchResourceUrl('https://example.com/private')).toBe(false)
    await expect(service.fetchSearchResource('https://example.com/private')).rejects.toThrow('not allowed')
    expect(mocks.netFetch).not.toHaveBeenCalled()
  })
})

describe('SearchService managed gateway', () => {
  const input = {
    baseURL: 'https://chat.example/v1',
    apiKey: 'test-private-key',
    query: 'model news',
    count: 3,
    freshness: 'week'
  }
  const search = (patch: Record<string, unknown> = {}) =>
    SearchService.getInstance().searchManagedGateway({ ...input, ...patch })
  beforeEach(() => {
    mocks.managed.mockReset()
    mocks.log.mockClear()
  })
  afterEach(() => expect(JSON.stringify(mocks.log.mock.calls)).not.toContain(input.apiKey))

  it('uses the router and passes only bounded public fields to chat', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mocks.managed.mockResolvedValue(
      Response.json({
        service: 'searxng',
        sources: [
          { title: 'x', url: 'javascript:void(0)' },
          { title: 'x', url: 'https://a:b@example.org' },
          { title: 5, url: 'https://example.org' },
          {
            title: 'valid',
            url: 'https://example.org',
            published: 'today',
            excerpt: 'x'.repeat(5000),
            secret: input.apiKey
          }
        ]
      })
    )
    const result = await search()
    expect(mocks.managed).toHaveBeenCalledWith('https://chat.example/v1/web-search', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + input.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: input.query, count: 3, freshness: 'week' }),
      signal: expect.any(AbortSignal),
      redirect: 'error',
      credentials: 'omit'
    })
    expect(timeout).toHaveBeenCalledWith(15000)
    timeout.mockRestore()
    expect(result).toEqual({
      status: 'ok',
      sources: [{ title: 'valid', url: 'https://example.org/', published: 'today', excerpt: 'x'.repeat(2000) }]
    })
  })
  it.each([
    'ftp://example.org',
    'https://user:pass@example.org',
    'file:///private',
    'about:blank',
    'https://@example.org'
  ])('rejects %s before transport', async (baseURL) => {
    expect(await search({ baseURL })).toEqual({ status: 'invalid' })
    expect(mocks.managed).not.toHaveBeenCalled()
  })
  it.each([
    [404, 'not_configured'],
    [503, 'not_configured'],
    [429, 'rate_limited'],
    [500, 'unavailable']
  ] as const)('maps %i without returning upstream errors', async (status, expected) => {
    mocks.managed.mockResolvedValue(
      Response.json({ error: { code: 'search_not_configured', message: input.apiKey } }, { status })
    )
    expect(await search()).toEqual({ status: expected })
  })
  it('masks timeouts, echoed secrets, malformed and oversized responses', async () => {
    mocks.managed.mockRejectedValueOnce(new DOMException(input.apiKey, 'TimeoutError'))
    for (const title of [input.apiKey, 'x'.repeat(2 * 1024 * 1024)])
      mocks.managed.mockResolvedValueOnce(
        Response.json({ service: 'exa', sources: [{ title, url: 'https://example.org' }] })
      )
    mocks.managed.mockResolvedValueOnce(new Response(input.apiKey))
    for (let i = 0; i < 4; i++) expect(await search()).toEqual({ status: 'unavailable' })
  })
})
