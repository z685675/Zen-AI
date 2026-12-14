import { afterEach, expect, it, vi } from 'vitest'

import { assistantImageModels, probeAssistantImageAccess } from '../assistantImageAccess'

const { fast, high } = assistantImageModels
const provider = (key: string) => ({
  id: 'zen',
  name: 'Zen',
  apiHost: 'https://mock.invalid/v1',
  apiKey: key,
  models: []
})
const catalog = (ids: string[], submission_lookup = true) =>
  Response.json({
    success: true,
    data: { submission_lookup, models: ids.map((id) => ({ id, protocol: 'images' })) }
  })

afterEach(() => vi.useRealTimers())

it.each([
  { ids: [], expected: [] },
  { ids: [fast], expected: [fast] },
  { ids: [high], expected: [high] },
  { ids: [high, fast, 'other-model'], expected: [fast, high] }
])('filters the Bootstrap catalog to $expected', async ({ ids, expected }) => {
  const request = vi.fn(async () => catalog(ids))
  await expect(probeAssistantImageAccess(provider(ids.join(',') || 'empty'), request)).resolves.toEqual(expected)
  expect(request).toHaveBeenCalledExactlyOnceWith(
    'https://mock.invalid/api/image-studio/bootstrap',
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  )
})

it.each([401, 403, 404])('degrades HTTP %i without blocking startup', async (status) => {
  await expect(
    probeAssistantImageAccess(provider(String(status)), async () => new Response(null, { status }))
  ).resolves.toEqual(status === 404 ? undefined : [])
})

it('treats older Bootstrap responses without job lookup as unconfirmed', async () => {
  await expect(
    probeAssistantImageAccess(provider('legacy'), async () => catalog([fast], false))
  ).resolves.toBeUndefined()
})

it('caps the wait at three seconds even if a transport ignores cancellation', async () => {
  vi.useFakeTimers()
  const request = vi.fn<typeof fetch>(() => new Promise(() => {}))
  const result = probeAssistantImageAccess(provider('slow'), request)
  await vi.advanceTimersByTimeAsync(3000)
  await expect(result).resolves.toBeUndefined()
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
})

it('shares probes per origin and credential, then refreshes after five minutes', async () => {
  vi.useFakeTimers()
  const source = provider('cache')
  const request = vi.fn(async () => catalog([fast]))
  const first = probeAssistantImageAccess(source, request)
  const second = probeAssistantImageAccess({ ...source, apiHost: 'https://mock.invalid/other' }, request)
  expect(second).toBe(first)
  await first
  await probeAssistantImageAccess({ ...source, apiKey: 'other' }, request)
  await probeAssistantImageAccess({ ...source, apiHost: 'https://other.invalid/v1' }, request)
  expect(request).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(300_001)
  await probeAssistantImageAccess(source, request)
  expect(request).toHaveBeenCalledTimes(4)
})
