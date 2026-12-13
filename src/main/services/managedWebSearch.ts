import type { ManagedSearchResponse } from '@shared/managedSearch'
import { sanitizeWebSearchQuery } from '@shared/searchIntent'
import * as z from 'zod'

import { managedApiFetch } from './modelTransport/apiFetch'

export class ManagedRateLimitError extends Error {}

const requestSchema = z
  .object({
    baseURL: z
      .string()
      .trim()
      .max(4096)
      .regex(/^https?:\/\/[^/\\?#\s@]+(?:\/[^?#]*)?$/i),
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .regex(/^[\x21-\x7e]+$/),
    query: z.string().trim().min(1).max(1500),
    count: z.number().int().min(1).max(8).default(5),
    freshness: z.enum(['day', 'week', 'month', 'year']).optional()
  })
  .strict()

export async function searchManagedGateway(input: unknown): Promise<ManagedSearchResponse> {
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return { status: 'invalid' }
  const request = parsed.data
  try {
    const result = await managedSearch(
      request,
      sanitizeWebSearchQuery(request.query),
      request.count,
      request.freshness,
      undefined
    )
    return result ? { status: 'ok', sources: result.sources } : { status: 'not_configured' }
  } catch (error) {
    return { status: error instanceof ManagedRateLimitError ? 'rate_limited' : 'unavailable' }
  }
}

export type ManagedSearch = Readonly<{ baseURL: string; apiKey: string }>
export async function managedSearch(
  config: ManagedSearch,
  query: string,
  count: number,
  freshness: unknown,
  caller: AbortSignal | undefined,
  onRateLimit?: (response: Response) => void
) {
  const timeout = AbortSignal.timeout(15_000)
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout
  try {
    const endpoint = new URL('/v1/web-search', config.baseURL)
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || !config.apiKey)
      throw new Error()
    const response = await managedApiFetch(endpoint.href, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, count, freshness }),
      signal,
      redirect: 'error',
      credentials: 'omit'
    })
    if (response.status === 429) {
      onRateLimit?.(response)
      throw new ManagedRateLimitError('Rate limited')
    }
    if (response.status === 404) return
    if (!response.body) throw new Error()
    const result = await boundedResponse(response).json()
    if (response.status === 503 && result?.error?.code === 'search_not_configured') return
    if (
      !response.ok ||
      !Array.isArray(result?.sources) ||
      !['bocha', 'tavily', 'exa', 'searxng'].includes(result.service)
    )
      throw new Error()
    const sources: Extract<ManagedSearchResponse, { status: 'ok' }>['sources'] = []
    for (const item of result.sources) {
      if (
        typeof item?.url !== 'string' ||
        item.url.length > 8192 ||
        typeof item.title !== 'string' ||
        !item.title.trim()
      )
        continue
      try {
        const url = new URL(item.url)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
        sources.push({
          title: item.title.slice(0, 300),
          url: url.href,
          published: typeof item.published === 'string' ? item.published.slice(0, 100) : null,
          excerpt: typeof item.excerpt === 'string' ? item.excerpt.slice(0, 2000) : ''
        })
        if (sources.length === count) break
      } catch {
        continue
      }
    }
    if (!sources.length) throw new Error()
    const safe = {
      service: String(result.service),
      cached: result.cached === true,
      searched_at: typeof result.searched_at === 'string' ? result.searched_at.slice(0, 50) : new Date().toISOString(),
      sources,
      evidence: 'Verify claims and dates on the original pages.'
    }
    if (JSON.stringify(safe).includes(config.apiKey)) throw new Error()
    return safe
  } catch (error) {
    caller?.throwIfAborted()
    if (error instanceof ManagedRateLimitError) throw error
    throw new Error('Managed web search unavailable. Use existing sources or try later.')
  }
}
export function boundedResponse(response: Response) {
  if (!response.body) return response
  let bytes = 0
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (bytes > 2 * 1024 * 1024) throw new Error('Search response exceeded 2 MiB')
        controller.enqueue(chunk)
      }
    })
  )
  return new Response(bounded, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
}
