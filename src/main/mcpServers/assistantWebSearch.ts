import { createHash } from 'node:crypto'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { containsSensitiveSearchContent, refusesWebSearch, sanitizeWebSearchQuery } from '@shared/searchIntent'
import PQueue from 'p-queue'

import { boundedResponse, ManagedRateLimitError, type ManagedSearch, managedSearch } from '../services/managedWebSearch'

export const SEARCH_ENDPOINT = 'https://mcp.exa.ai/mcp?tools=web_search_exa'
// Network tool capacity is independent of the assistant conversation limit.
const searchQueue = new PQueue({ concurrency: 4, intervalCap: 1, interval: 1000 })
const MAX_QUEUED_SEARCHES = 32
const SEARCH_QUEUE_WAIT_MS = 60_000
const cooldowns = new Map<string, number>()
const publicScope = 'public'
const remaining = (scope: string) => Math.max(0, (cooldowns.get(scope) ?? 0) - Date.now())
const coolingDown = new Error('Public search is cooling down')
const waitingSearches = new Map<AbortController, string>()
const cachedSearches = new Map<
  string,
  {
    until: number
    result: Awaited<ReturnType<typeof executeSearch>> | NonNullable<Awaited<ReturnType<typeof managedSearch>>>
  }
>()
class SearchRateLimitError extends Error {
  constructor(readonly scope: string) {
    super('Search rate limited')
  }
}

function searchUnavailable(scope: string, networkAttempted = false) {
  return {
    status: 'unavailable' as const,
    service: scope === publicScope ? 'Exa public MCP' : 'Zen API',
    reason: 'rate_limit',
    retry_after_ms: remaining(scope),
    executed: false,
    network_attempted: networkAttempted,
    ...(networkAttempted ? { upstream_http_status: 429 } : {}),
    automatic_retry: false,
    guidance:
      'Search is temporarily rate limited. Do not resubmit this batch or wait in a retry loop. Use sources already returned, open public source pages, or explain the remaining evidence gap.'
  }
}

export function parseSearchSources(text: string) {
  const sources: Array<{ title: string; url: string; published: string | null; excerpt: string }> = []
  for (const block of text
    .slice(0, 80_000)
    .split(/(?=^Title:\s)/m)
    .slice(0, 12)) {
    const title = /^Title:\s*(.+)$/m.exec(block)?.[1]
    const url = /^URL:\s*(\S+)/m.exec(block)?.[1]
    if (!title || !url) continue
    try {
      const parsed = new URL(url)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) continue
      sources.push({
        title: title.slice(0, 300),
        url: parsed.href,
        published: /^Published(?: Date)?:\s*(.+)$/m.exec(block)?.[1]?.slice(0, 100) ?? null,
        excerpt: block.slice(0, 2000)
      })
    } catch {
      /* Never manufacture a URL for malformed/unstructured output. */
    }
  }
  return sources.slice(0, 8)
}

export type { ManagedSearch } from '../services/managedWebSearch'

/** Lazy, bounded, no credential inheritance and no startup/network probe. */
export async function searchAssistantWeb(
  query: unknown,
  count: unknown,
  callerSignal?: AbortSignal,
  managed?: ManagedSearch,
  freshness?: unknown
) {
  if (typeof query !== 'string' || !query.trim() || Array.from(query).length > 1500)
    throw new Error('Search query must contain 1–1500 characters')
  if (count !== undefined && (!Number.isInteger(count) || Number(count) < 1 || Number(count) > 8))
    throw new Error('Search count must be an integer between 1 and 8')
  callerSignal?.throwIfAborted()
  if (
    freshness !== undefined &&
    (typeof freshness !== 'string' || !['day', 'week', 'month', 'year'].includes(freshness))
  )
    throw new Error('Invalid search freshness')
  if (managed && query.includes(managed.apiKey)) throw new Error('Search query contains credentials')
  if (refusesWebSearch(query) || containsSensitiveSearchContent(query))
    throw new Error('Search blocked by privacy settings. Do not retry with private details.')
  const publicQuery = sanitizeWebSearchQuery(query)
  const scope = managed
    ? createHash('sha256')
        .update(JSON.stringify([managed.baseURL, managed.apiKey]))
        .digest('hex')
    : publicScope
  const cacheKey = JSON.stringify([scope, freshness, query.trim().replace(/\s+/g, ' '), count ?? 5])
  const cached = cachedSearches.get(cacheKey)
  if (cached && cached.until > Date.now()) return { ...cached.result, cached: true }
  if (remaining(scope)) return searchUnavailable(scope)
  if (searchQueue.size >= MAX_QUEUED_SEARCHES)
    throw new Error('Search queue is full; finish the pending searches before submitting another batch')
  const waiting = new AbortController()
  waitingSearches.set(waiting, scope)
  const waitTimer = setTimeout(
    () => waiting.abort(new Error('Search waited for capacity for 60 seconds; reduce the search batch')),
    SEARCH_QUEUE_WAIT_MS
  )
  const signal = callerSignal ? AbortSignal.any([callerSignal, waiting.signal]) : waiting.signal
  let onAbort: () => void = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const queued = searchQueue.add(
      async () => {
        waitingSearches.delete(waiting)
        clearTimeout(waitTimer)
        signal.throwIfAborted()
        // A previous queued request may have received a real upstream 429.
        if (remaining(scope)) return searchUnavailable(scope)
        try {
          const hit = cachedSearches.get(cacheKey)
          if (hit && hit.until > Date.now()) return { ...hit.result, cached: true }
          const gateway =
            managed &&
            (await managedSearch(managed, publicQuery, Number(count ?? 5), freshness, callerSignal, (response) => {
              startCooldown(response, scope)
            }))
          if (!gateway && remaining(publicScope)) return searchUnavailable(publicScope)
          const result = gateway ?? (await executeSearch(publicQuery, count, callerSignal))
          cachedSearches.delete(cacheKey)
          cachedSearches.set(cacheKey, { until: Date.now() + 120_000, result })
          while (cachedSearches.size > 64) cachedSearches.delete(cachedSearches.keys().next().value!)
          return result
        } catch (error) {
          callerSignal?.throwIfAborted()
          if (error instanceof ManagedRateLimitError) return searchUnavailable(scope, true)
          if (error instanceof SearchRateLimitError) return searchUnavailable(error.scope, true)
          throw error
        }
      },
      { signal, throwOnTimeout: true }
    )
    return await Promise.race([queued, aborted])
  } catch (error) {
    callerSignal?.throwIfAborted()
    if (signal.reason === coolingDown) return searchUnavailable(scope)
    if (signal.aborted) throw signal.reason
    throw error
  } finally {
    waitingSearches.delete(waiting)
    signal.removeEventListener('abort', onAbort)
    clearTimeout(waitTimer)
  }
}

async function executeSearch(query: string, count: unknown, callerSignal?: AbortSignal) {
  let rateLimited = false
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new Error('Search timed out after 20 seconds')), 20_000)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout.signal]) : timeout.signal
  const client = new Client({ name: 'zen-web-search', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(SEARCH_ENDPOINT), {
    reconnectionOptions: {
      maxRetries: 0,
      maxReconnectionDelay: 1000,
      initialReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1
    },
    fetch: async (url, init) => {
      // Only the selected public endpoint; never follow a redirect carrying query data.
      const response = await fetch(url, { ...init, signal, redirect: 'error' })
      if (response.status === 429) {
        rateLimited = true
        startCooldown(response, publicScope)
      }
      return boundedResponse(response)
    }
  })
  try {
    signal.throwIfAborted()
    await client.connect(transport, { signal, timeout: 20_000 })
    const result = await client.callTool(
      { name: 'web_search_exa', arguments: { query: query.trim(), numResults: count ?? 5 } },
      undefined,
      { signal, timeout: 20_000 }
    )
    if (result.isError)
      throw new Error('Search service could not complete the query; use browser search or explain the limitation')
    const texts = (result.content as Array<{ type: string; text?: string }>)
      .filter((item) => item.type === 'text')
      .map((item) => item.text ?? '')
    const text = texts.join('\n')
    if (!text.trim()) throw new Error('Search service returned no usable text')
    const sources = parseSearchSources(text)
    return {
      service: 'Exa public MCP',
      searched_at: new Date().toISOString(),
      sources,
      ...(sources.length
        ? {}
        : { result_text: text.slice(0, 24_000), parsing: 'unstructured-extract; source fields could not be verified' }),
      truncated: text.length > 24_000,
      evidence: 'Search extracts only. Open relevant original pages to verify claims/dates. Missing dates are unknown.',
      privacy:
        'The wrapper sends only the explicit query and result count; it does not attach conversation history, files or Provider keys. Do not put private information in the query. The third-party service may retain queries/use them for training.'
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (rateLimited) throw new SearchRateLimitError(publicScope)
    // Do not log/echo query, remote response or URL credentials in service errors.
    throw new Error(
      `Web search unavailable${typeof (error as { code?: unknown })?.code === 'number' ? ` (HTTP ${(error as { code: number }).code})` : ''}; ordinary chat is unaffected. Try the browser or retry later.`
    )
  } finally {
    clearTimeout(timer)
    timeout.abort('Search finished')
    await client.close().catch(() => undefined)
  }
}

function startCooldown(response: Response, scope: string) {
  const retry = response.headers.get('retry-after')
  const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : retry ? (Date.parse(retry) - Date.now()) / 1000 : 60
  if (cooldowns.size >= 64) cooldowns.delete(cooldowns.keys().next().value!)
  cooldowns.set(
    scope,
    Date.now() + Math.min(300_000, Math.max(1000, Number.isFinite(seconds) ? seconds * 1000 : 60_000))
  )
  // Release the queued batch immediately; these queries were never sent.
  for (const [waiting, owner] of waitingSearches) if (owner === scope) waiting.abort(coolingDown)
}
