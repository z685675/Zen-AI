import { CLIENT_CONNECTION_ORIGIN as CF, type ClientConnectionPolicy } from '@shared/clientConnections'
import { describe, expect, it, vi } from 'vitest'

import { ClientConnectionRouter } from '../routes'

const IP = 'https://47.103.91.113'
const policy: ClientConnectionPolicy = {
  schemaVersion: 1,
  version: 2,
  mode: 'auto',
  directOrigin: IP,
  fallbackOrigin: CF,
  deploymentId: 'a'.repeat(32),
  updatedAt: '2026-11-17T00:00:00Z'
}
const json = (data: unknown) => new Response(JSON.stringify(data))
function setup(cached: unknown = policy) {
  let time = 1000
  let current = policy
  const check = vi.fn(async () => json({ schemaVersion: 1, deploymentId: policy.deploymentId }))
  const metadata = vi.fn(async (url: RequestInfo | URL) =>
    String(url).endsWith('/connections') ? json({ data: current }) : check()
  )
  const save = vi.fn()
  const router = new ClientConnectionRouter({ fetch: metadata, load: () => cached, save, now: () => time })
  const send = vi.fn<typeof fetch>(async () => new Response('answer'))
  return {
    router,
    send,
    check,
    metadata,
    save,
    advance: (ms: number) => {
      time += ms
    },
    publish: (p: ClientConnectionPolicy) => {
      current = p
    }
  }
}
const url = CF + '/v1/chat/completions'
const options = { method: 'POST', body: 'prompt', headers: { Authorization: 'Bearer secret' } }

describe('centrally managed client connection routes', () => {
  it('keeps the logical provider unchanged and sends once to a verified HTTPS IP', async () => {
    const s = setup()
    const record = vi.fn()
    expect(await (await s.router.fetch(url, options, s.send, record)).text()).toBe('answer')
    expect(s.send).toHaveBeenCalledExactlyOnceWith(IP + '/v1/chat/completions', expect.objectContaining(options))
    expect(s.check).toHaveBeenCalledOnce()
    expect(JSON.stringify(s.metadata.mock.calls)).not.toContain('secret')
    expect(record).toHaveBeenCalledWith(
      'connection-route',
      expect.objectContaining({ route: 'nas-direct', originNode: 'nas' })
    )
  })

  it('falls back before POST submission if the identity check fails', async () => {
    const s = setup()
    s.check.mockResolvedValue(json({ deploymentId: 'wrong' }))
    await s.router.fetch(url, options, s.send)
    expect(s.send).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining(options))
  })

  it('does not replay a submitted POST and uses CF on the next request', async () => {
    const s = setup()
    s.send.mockRejectedValueOnce(new Error('socket reset'))
    await expect(s.router.fetch(url, options, s.send)).rejects.toThrow('socket reset')
    expect(s.send).toHaveBeenCalledOnce()
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[1][0]).toBe(url)
  })

  it('surfaces a midstream error, preserves partial bytes and marks direct unhealthy', async () => {
    const s = setup()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    s.send.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(c) {
            stream = c
          }
        })
      )
    )
    const response = await s.router.fetch(url, options, s.send)
    const reader = response.body!.getReader()
    stream.enqueue(new TextEncoder().encode('partial'))
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('partial')
    stream.error(new Error('broken connection'))
    await expect(reader.read()).rejects.toThrow('broken connection')
    expect(s.send).toHaveBeenCalledOnce()
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[1][0]).toBe(url)
  })

  it('returns to direct immediately after cooldown once health check succeeds', async () => {
    const s = setup()
    s.check.mockRejectedValueOnce(new Error('offline'))
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[0][0]).toBe(url)
    // First failure uses a 30s stepped cooldown so brief blips recover fast without stalling.
    s.advance(30_001)
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[1][0]).toBe(IP + '/v1/chat/completions')
  })

  it('backs off cooldown 30s -> 60s -> 120s on consecutive failures and routes new gateway endpoints', async () => {
    const s = setup()
    s.check.mockRejectedValueOnce(new Error('blip-1'))
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[0][0]).toBe(url)

    s.advance(30_001)
    s.check.mockRejectedValueOnce(new Error('blip-2'))
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[1][0]).toBe(url)

    // Still inside 60s cooldown at +35s -> stays on fallback without re-probing
    s.advance(35_000)
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[2][0]).toBe(url)
    expect(s.check).toHaveBeenCalledTimes(2)

    // After 60s total cooldown -> recovers to direct and routes /v1/audio/transcribe & /v1/skills/catalog
    s.advance(25_001)
    await s.router.fetch(CF + '/v1/audio/transcribe', { method: 'POST' }, s.send)
    expect(s.send.mock.calls[3][0]).toBe(IP + '/v1/audio/transcribe')
    await s.router.fetch(CF + '/v1/skills/catalog', { method: 'GET' }, s.send)
    expect(s.send.mock.calls[4][0]).toBe(IP + '/v1/skills/catalog')
  })

  it('renews health on gateway responses and does not mark direct unhealthy on upstream stream errors', async () => {
    const s = setup()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    s.send.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(c) {
            stream = c
          }
        }),
        { headers: { 'x-oneapi-request-id': '20261214063000123456' } }
      )
    )
    const response = await s.router.fetch(url, options, s.send)
    const reader = response.body!.getReader()
    stream.error(new Error('upstream model reset'))
    await expect(reader.read()).rejects.toThrow('upstream model reset')
    // Advancing 120s is still within the 5-minute renewed health window and must stay on direct without re-probing.
    s.advance(120_000)
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[1][0]).toBe(IP + '/v1/chat/completions')
    expect(s.check).toHaveBeenCalledOnce()
  })

  it('accepts forced CF and discovers a changed IP through the stable domain', async () => {
    const s = setup()
    s.publish({ ...policy, version: 3, mode: 'cloudflare' })
    await s.router.refresh()
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[0][0]).toBe(url)
    s.advance(60_001)
    s.publish({ ...policy, version: 4, directOrigin: 'https://8.8.4.4' })
    await s.router.refresh()
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[1][0]).toBe('https://8.8.4.4/v1/chat/completions')
    expect(s.metadata.mock.calls[0][0]).toBe(CF + '/api/client/connections')
    s.advance(60_001)
    s.publish({ ...policy, version: 5, directOrigin: 'https://direct.925636.xyz:36843' })
    await s.router.refresh()
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[2][0]).toBe('https://direct.925636.xyz:36843/v1/chat/completions')
    expect(s.metadata).toHaveBeenLastCalledWith(
      'https://direct.925636.xyz:36843/api/client/connection-health',
      expect.anything()
    )
  })

  it('uses its cache during a policy outage and rejects private origins and version rollback', async () => {
    const s = setup()
    s.metadata.mockRejectedValueOnce(new Error('CF offline'))
    await s.router.refresh()
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[0][0]).toBe(IP + '/v1/chat/completions')
    s.advance(60_001)
    s.publish({ ...policy, version: 9, directOrigin: 'https://127.0.0.1' })
    await s.router.refresh()
    s.advance(60_001)
    s.publish({ ...policy, version: 1, mode: 'cloudflare' })
    await s.router.refresh()
    expect(s.save).not.toHaveBeenCalled()
  })

  it('does not change browser sites, download origins, third-party APIs or input Requests', async () => {
    const s = setup()
    for (const target of [
      'https://example.com/v1/chat/completions',
      'https://download.925636.xyz/app.exe',
      CF + '/admin'
    ]) {
      await s.router.fetch(target, undefined, s.send)
      expect(s.send).toHaveBeenLastCalledWith(target, undefined)
    }
    expect(s.metadata).not.toHaveBeenCalled()
  })

  it('does not submit after cancellation while waiting for a health check', async () => {
    const s = setup()
    const controller = new AbortController()
    s.check.mockImplementationOnce(async () => {
      controller.abort()
      return json({ schemaVersion: 1, deploymentId: policy.deploymentId })
    })
    await expect(s.router.fetch(url, { ...options, signal: controller.signal }, s.send)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(s.send).not.toHaveBeenCalled()
  })

  it('preserves image resume headers and reads an existing job after direct failure', async () => {
    const s = setup()
    s.send.mockRejectedValueOnce(new Error('download disconnected'))
    const asset = CF + '/api/image-studio/assets/' + 'f'.repeat(64)
    const headers = { Authorization: 'Bearer secret', Range: 'bytes=123-', 'If-Range': 'immutable-etag' }
    await expect(s.router.fetch(asset, { headers }, s.send)).rejects.toThrow('download disconnected')
    await s.router.fetch(asset, { headers }, s.send)
    expect(s.send.mock.calls[1]).toEqual([asset, expect.objectContaining({ headers })])
    await s.router.fetch(CF + '/api/image-studio/jobs/by-submission/task-123', undefined, s.send)
    expect(String(s.send.mock.calls[2][0])).toContain(CF + '/api/image-studio/jobs/')
    expect(s.send.mock.calls.every(([, init]) => !init?.body)).toBe(true)
  })

  it('does not mark a user-cancelled stream as an unhealthy route', async () => {
    const s = setup()
    const controller = new AbortController()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    s.send.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(c) {
            stream = c
          }
        })
      )
    )
    const response = await s.router.fetch(url, { ...options, signal: controller.signal }, s.send)
    controller.abort()
    stream.error(controller.signal.reason)
    await expect(response.text()).rejects.toMatchObject({ name: 'AbortError' })
    await s.router.fetch(url, options, s.send)
    expect(s.send.mock.calls[1][0]).toBe(IP + '/v1/chat/completions')
  })

  it('confirms a stalled download independently even when its reader is cancelled', async () => {
    const s = setup()
    const controller = new AbortController()
    s.send.mockResolvedValueOnce(new Response(new ReadableStream({})))
    const asset = CF + '/api/image-studio/assets/' + 'a'.repeat(64)
    const response = await s.router.fetch(asset, { signal: controller.signal }, s.send)
    controller.abort(new DOMException('idle-timeout', 'TimeoutError'))
    await response.body!.cancel()
    await s.router.fetch(asset, undefined, s.send)
    expect(s.check).toHaveBeenCalledTimes(2)
    expect(s.send.mock.calls[1][0]).toBe(IP + new URL(asset).pathname)
  })
})

it('does not let an earlier renewal clear a more recent direct failure', async () => {
  const s = setup()
  await s.router.fetch(url, options, s.send)
  s.advance(541000)
  let finish!: (response: Response) => void
  s.check.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  s.send.mockRejectedValueOnce(new Error('offline'))
  await expect(s.router.fetch(url, options, s.send)).rejects.toThrow('offline')
  finish(json({ schemaVersion: 1, deploymentId: policy.deploymentId }))
  await new Promise((resolve) => setTimeout(resolve, 10))
  await s.router.fetch(url, options, s.send)
  expect(s.send.mock.calls.at(-1)?.[0]).toBe(url)
})

it('ignores an old renewal failure after a direct response', async () => {
  const s = setup()
  await s.router.fetch(url, options, s.send)
  s.advance(541000)
  let finish!: (r: Response) => void
  s.check.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  s.send.mockResolvedValueOnce(new Response('ok', { headers: { 'x-oneapi-request-id': 'id' } }))
  await s.router.fetch(url, options, s.send)
  finish(new Response(null, { status: 503 }))
  await new Promise((resolve) => setTimeout(resolve, 10))
  await s.router.fetch(url, options, s.send)
  expect(s.send.mock.calls.at(-1)?.[0]).toBe(IP + '/v1/chat/completions')
})
it.each(['refresh', 'probe'])('cancels one caller during first %s without blocking another', async (stage) => {
  const s = setup(stage === 'refresh' ? null : policy)
  let release!: (value: Response) => void
  const pending = new Promise<Response>((resolve) => {
    release = resolve
  })
  if (stage === 'refresh') s.metadata.mockReturnValueOnce(pending)
  else s.check.mockReturnValueOnce(pending)
  const controller = new AbortController()
  const a = s.router.fetch(url, { ...options, signal: controller.signal }, s.send)
  const b = s.router.fetch(url, options, s.send)
  controller.abort()
  await expect(a).rejects.toMatchObject({ name: 'AbortError' })
  expect(s.send).not.toHaveBeenCalled()
  release(json(stage === 'refresh' ? { data: policy } : { schemaVersion: 1, deploymentId: policy.deploymentId }))
  await b
  expect(s.send).toHaveBeenCalledExactlyOnceWith(IP + '/v1/chat/completions', expect.objectContaining(options))
})

it.each([true, false])('ignores stale business results after a newer request (success=%s)', async (success) => {
  const s = setup()
  await s.router.fetch(url, options, s.send)
  const delayed = Promise.withResolvers<Response>()
  const healthy = () => new Response('ok', { headers: { 'x-oneapi-request-id': 'gateway' } })
  s.send.mockImplementationOnce(() => delayed.promise)
  const first = s.router.fetch(url, options, s.send)
  await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(2))
  if (!success) s.check.mockRejectedValueOnce(new Error('confirmation failed'))
  s.send.mockImplementationOnce(async () => (success ? healthy() : new Response(null, { status: 503 })))
  await s.router.fetch(url, options, s.send)
  if (!success) {
    // Wait for the independent check to actually confirm the newer failure.
    expect(s.check).toHaveBeenCalledTimes(2)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  delayed.resolve(success ? new Response(null, { status: 503 }) : healthy())
  await first
  await s.router.fetch(url, options, s.send)
  expect(s.send.mock.calls.at(-1)?.[0]).toBe(success ? IP + '/v1/chat/completions' : url)
})

const NAS = 'https://direct.925636.xyz:36843'
const CLOUD = 'https://cloud.925636.xyz'
const triple = { ...policy, directOrigin: NAS, secondaryDirectOrigin: CLOUD }
const health = () => json({ schemaVersion: 1, deploymentId: policy.deploymentId })
function layers(cold = false) {
  let time = 10000
  const source = vi.fn(async () => json({ data: triple }))
  const nas = vi.fn(async () => health())
  const cloud = vi.fn(async () => health())
  const metadata = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input))
    if (init?.credentials !== 'omit' || init.redirect !== 'error' || new Headers(init.headers).has('authorization'))
      throw new Error('unsafe metadata')
    if (u.pathname.endsWith('/connections')) {
      if (u.origin !== CF) throw new Error('untrusted authority')
      return source()
    }
    return u.origin === NAS ? nas() : cloud()
  })
  const save = vi.fn()
  const router = new ClientConnectionRouter({
    fetch: metadata,
    load: () => (cold ? null : { ...triple, receivedAt: time }),
    save,
    now: () => time
  })
  const send = vi.fn<typeof fetch>(async () => new Response('ok', { headers: { 'x-oneapi-request-id': 'test' } }))
  const record = vi.fn()
  const call = (init: RequestInit = options, ownerNode?: 'nas' | 'cloud') =>
    router.fetch(url, init, send, record, { ownerNode })
  const last = () => new URL(String(send.mock.calls.at(-1)?.[0])).origin
  return {
    router,
    call,
    last,
    source,
    save,
    send,
    metadata,
    nas,
    cloud,
    record,
    advance: (ms: number) => {
      time += ms
    }
  }
}

describe('three-layer route decisions', () => {
  it('uses only the canonical origin after a cold policy timeout and never resubmits on late refresh', async () => {
    vi.useFakeTimers()
    try {
      const s = layers(true)
      const pending = Promise.withResolvers<Response>()
      s.source.mockReturnValueOnce(pending.promise)
      const call = s.call()
      await vi.advanceTimersByTimeAsync(1399)
      expect(s.send).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await call
      expect(s.last()).toBe(CF)
      expect(s.metadata).toHaveBeenCalledOnce()
      pending.resolve(json({ data: triple }))
      await s.router.refresh()
      expect(s.send).toHaveBeenCalledOnce()
      await s.call()
      expect(s.last()).toBe(NAS)
    } finally {
      vi.useRealTimers()
    }
  })
  it('does not authorize a cached secondary without a receipt timestamp', async () => {
    const s = setup(triple)
    s.metadata.mockRejectedValue(new Error('offline'))
    await s.router.fetch(url, options, s.send, undefined, { ownerNode: 'cloud' })
    expect(s.metadata).toHaveBeenCalledOnce()
    expect(s.send.mock.calls[0][0]).toBe(url)
  })
  it('moves a cloud binding from IP to domain, then rechecks both slots when deployment changes', async () => {
    const s = layers()
    const reserve = IP + ':36843'
    s.source.mockResolvedValueOnce(json({ data: { ...triple, version: 3, secondaryDirectOrigin: reserve } }))
    await s.router.refresh()
    await s.call()
    await s.call(options, 'cloud')
    expect(s.last()).toBe(reserve)
    s.advance(60001)
    s.source.mockResolvedValueOnce(json({ data: { ...triple, version: 4 } }))
    await s.router.refresh()
    await s.call(options, 'cloud')
    expect(s.last()).toBe(CLOUD)
    await s.call()
    expect(s.nas).toHaveBeenCalledOnce()
    s.advance(60001)
    s.source.mockResolvedValueOnce(json({ data: { ...triple, version: 5, deploymentId: 'b'.repeat(32) } }))
    await s.router.refresh()
    await s.call()
    expect(s.last()).toBe(CF)
    expect(s.nas).toHaveBeenCalledTimes(2)
    expect(s.cloud).toHaveBeenCalledTimes(3)
  })
  it('backs off only failed policy refreshes, then returns to a minute', async () => {
    const s = layers(true)
    s.source.mockRejectedValue(new Error('offline'))
    for (const [index, delay] of [5000, 15000, 30000, 60000].entries()) {
      await s.router.refresh()
      s.advance(delay - 1)
      await s.router.refresh()
      expect(s.source).toHaveBeenCalledTimes(index + 1)
      s.advance(1)
    }
    s.source.mockResolvedValueOnce(json({ data: triple }))
    await s.router.refresh()
    s.advance(59999)
    await s.router.refresh()
    expect(s.source).toHaveBeenCalledTimes(5)
    expect(s.save).toHaveBeenCalledOnce()
  })
  it('never blocks a cached NAS on the slow domain or probes the reserve while NAS is healthy', async () => {
    const s = layers()
    s.source.mockReturnValueOnce(new Promise(() => {}))
    await s.call()
    expect(s.last()).toBe(NAS)
    expect(s.cloud).not.toHaveBeenCalled()
  })
  it('bounds foreground waits and shares hedged probes across 50 requests', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const pending = () => new Promise<Response>(() => {})
      const fetcher = vi.fn<typeof fetch>(async (input) =>
        String(input).endsWith('/connections') ? json({ data: triple }) : pending()
      )
      const router = new ClientConnectionRouter({ fetch: fetcher, load: () => null, save: vi.fn() })
      const send = vi.fn<typeof fetch>(async () => new Response('ok'))
      const batch = Promise.all(Array.from({ length: 50 }, () => router.fetch(url, options, send)))
      await vi.advanceTimersByTimeAsync(699)
      expect(fetcher).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1800)
      expect(fetcher).toHaveBeenCalledTimes(3)
      expect(send).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await batch
      expect(send).toHaveBeenCalledTimes(50)
      expect(send.mock.calls.every(([input]) => input === url)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
  it('prefers verified NAS during its priority window even if cloud is ready', async () => {
    const s = layers()
    await s.call(options, 'cloud')
    const probe = Promise.withResolvers<Response>()
    s.nas.mockReturnValueOnce(probe.promise)
    const call = s.call()
    probe.resolve(health())
    await call
    expect(s.last()).toBe(NAS)
  })
  it('shares one cold selection per layer and actively recovers NAS for new work', async () => {
    const s = layers(true)
    s.nas.mockRejectedValueOnce(new TypeError('refused'))
    await Promise.all(Array.from({ length: 50 }, () => s.call()))
    expect(s.source).toHaveBeenCalledOnce()
    expect(s.nas).toHaveBeenCalledOnce()
    expect(s.cloud).toHaveBeenCalledOnce()
    expect(s.send.mock.calls.every(([input]) => String(input).startsWith(CLOUD))).toBe(true)
    s.advance(30001)
    s.router.maintain()
    await vi.waitFor(() => expect(s.nas).toHaveBeenCalledTimes(2))
    await s.call()
    expect(s.last()).toBe(NAS)
    expect(s.record).toHaveBeenLastCalledWith(
      'connection-route',
      expect.objectContaining({
        entryRoute: 'nas-direct',
        originNode: 'nas',
        routeRecovered: true,
        policyVersion: 2,
        probeMs: expect.any(Number),
        routeWaitMs: expect.any(Number)
      })
    )
    await s.call(options, 'cloud')
    expect(s.last()).toBe(CLOUD)
  })
  it.each(['certificate', 'identity', 'offline'])(
    'degrades to CF on reserve %s failure without penalizing NAS',
    async (reason) => {
      const s = layers()
      await s.call()
      if (reason === 'identity') s.cloud.mockResolvedValueOnce(json({ deploymentId: 'incorrect', schemaVersion: 1 }))
      else s.cloud.mockRejectedValueOnce(new Error(reason))
      await s.call(options, 'cloud')
      expect(s.last()).toBe(CF)
      await s.call()
      expect(s.last()).toBe(NAS)
      expect(s.nas).toHaveBeenCalledOnce()
    }
  )
  it('uses the trusted source to renew the same version and expires after 30 minutes offline', async () => {
    const s = layers()
    s.advance(1700000)
    await s.router.refresh()
    s.source.mockRejectedValue(new Error('offline'))
    s.advance(200000)
    await s.call(options, 'cloud')
    expect(s.last()).toBe(CLOUD)
    s.advance(1600001)
    await s.call(options, 'cloud')
    expect(s.last()).toBe(CF)
    expect(s.cloud).toHaveBeenCalledOnce()
  })
  it('rejects same-version changes and rollback, and ignores revoked in-flight probes', async () => {
    const s = layers()
    await s.call()
    for (const version of [1, 2]) {
      s.advance(60001)
      s.source.mockResolvedValueOnce(json({ data: { ...triple, version, directOrigin: 'https://other.925636.xyz' } }))
      await s.router.refresh()
    }
    expect(s.save).toHaveBeenCalledOnce()
    const late = Promise.withResolvers<Response>()
    s.cloud.mockReturnValueOnce(late.promise)
    const call = s.call(options, 'cloud')
    await vi.waitFor(() => expect(s.cloud).toHaveBeenCalledOnce())
    s.advance(60001)
    s.source.mockResolvedValueOnce(json({ data: { ...triple, version: 3, secondaryDirectOrigin: '' } }))
    await s.router.refresh()
    late.resolve(health())
    await call
    expect(s.last()).toBe(CF)
    await s.call()
    expect(s.last()).toBe(NAS)
    expect(s.nas).toHaveBeenCalledOnce()
  })
  it('keeps a recent success through one transient renewal, then confirms failure', async () => {
    const s = layers()
    await s.call()
    s.advance(541000)
    s.nas.mockRejectedValue(new DOMException('busy', 'TimeoutError'))
    s.send.mockImplementation(async () => new Response('unmarked'))
    await s.call()
    await s.call()
    expect(s.last()).toBe(NAS)
    s.advance(31000)
    s.router.maintain()
    await vi.waitFor(() => expect(s.nas).toHaveBeenCalledTimes(3))
    await s.call()
    expect(s.last()).toBe(CLOUD)
  })
  it('does not cross nodes for unavailable NAS owners and coalesces wake probes', async () => {
    const s = layers()
    s.nas.mockRejectedValueOnce(new TypeError('offline'))
    await expect(s.call(options, 'nas')).rejects.toThrow('Task owner unavailable')
    expect(s.send).not.toHaveBeenCalled()
    s.router.maintain(true)
    s.router.maintain(true)
    await s.call(options, 'nas')
    expect(s.nas).toHaveBeenCalledTimes(2)
    expect(s.last()).toBe(NAS)
  })
  it('does not replay gateway failures, cancellations or rejected uploads', async () => {
    const s = layers()
    s.send.mockResolvedValueOnce(new Response(null, { status: 502, headers: { 'x-oneapi-request-id': 'test' } }))
    await s.router.fetch(CF + '/v1/videos', options, s.send)
    s.send.mockRejectedValueOnce(new DOMException('cancel', 'AbortError'))
    await expect(s.call()).rejects.toThrow('cancel')
    s.send.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await s.call()
    s.send.mockRejectedValueOnce(new TypeError('upload interrupted'))
    await expect(s.call({ ...options, body: 'a'.repeat(20 * 1024 * 1024) })).rejects.toThrow('upload interrupted')
    expect(s.send).toHaveBeenCalledTimes(4)
    expect(s.send.mock.calls.every(([u]) => String(u).startsWith(NAS))).toBe(true)
  })
  it('keeps an inline quota turn on cloud through NAS recovery and releases after settlement', async () => {
    const s = layers()
    const permit = 'f'.repeat(64)
    const input = { ...options, headers: { 'X-Zen-Model-Turn': permit, 'X-Zen-Model-Turn-Mode': 'inline-v1' } }
    s.nas.mockRejectedValueOnce(new TypeError('offline'))
    await Promise.all(Array.from({ length: 20 }, () => s.call(input)))
    expect(s.send.mock.calls.every(([u]) => String(u).startsWith(CLOUD))).toBe(true)
    s.advance(30000)
    await s.call()
    expect(s.last()).toBe(NAS)
    const state = (close: boolean) =>
      s.router.fetch(
        CF + '/api/usage/token/model-daily/turn/state',
        { method: 'POST', body: JSON.stringify({ model: 'm', permit, close }) },
        s.send
      )
    await state(false)
    expect(s.last()).toBe(CLOUD)
    s.send.mockResolvedValueOnce(json({ success: true, data: { pending: true } }))
    await state(true)
    await s.call(input)
    expect(s.last()).toBe(CLOUD)
    expect(JSON.stringify([s.save.mock.calls, s.record.mock.calls, s.metadata.mock.calls])).not.toContain(permit)
    s.send.mockResolvedValueOnce(json({ success: true, data: { pending: false } }))
    await state(true)
    expect(s.last()).toBe(CLOUD)
    await s.call(input)
    expect(s.last()).toBe(NAS)
  })
})

it('binds a legacy turn reply to its initial node and lets expired bindings go', async () => {
  const s = layers()
  const permit = 'd'.repeat(64)
  s.nas.mockRejectedValueOnce(new Error('offline'))
  s.send.mockResolvedValueOnce(json({ success: true, data: { permit } }))
  await s.router.fetch(
    CF + '/api/usage/token/model-daily/turn',
    { method: 'POST', body: JSON.stringify({ model: 'm', task_id: 'ab'.repeat(16) }) },
    s.send
  )
  expect(s.last()).toBe(CLOUD)
  s.advance(31000)
  await s.call()
  expect(s.last()).toBe(NAS)
  const init = { method: 'POST', headers: { 'X-Zen-Model-Turn': permit } }
  await s.call(init)
  expect(s.last()).toBe(CLOUD)
  s.advance(1800001)
  s.router.maintain()
  await s.call(init)
  expect(s.last()).toBe(NAS)
})
it('drops an invalid cached reserve and keeps NAS, then accepts a new reserve without resetting primary health', async () => {
  const s = layers()
  s.source.mockResolvedValueOnce(json({ data: { ...triple, version: 3, secondaryDirectOrigin: 'https://127.0.0.1' } }))
  await s.router.refresh()
  await s.call(options, 'cloud')
  expect(s.last()).toBe(CF)
  await s.call()
  expect(s.last()).toBe(NAS)
  s.advance(61000)
  s.source.mockResolvedValueOnce(json({ data: { ...triple, version: 4 } }))
  await s.router.refresh()
  await s.call()
  expect(s.nas).toHaveBeenCalledOnce()
  await s.call(options, 'cloud')
  expect(s.last()).toBe(CLOUD)
})

describe('independent business failure confirmation', () => {
  const videos = CF + '/v1/videos'
  it.each([true, false])('coalesces simultaneous 90s timeouts without replay (healthy=%s)', async (healthy) => {
    const s = layers()
    await s.call()
    const pending = Promise.withResolvers<Response>()
    s.nas.mockReturnValueOnce(pending.promise)
    const controllers = Array.from({ length: 8 }, () => new AbortController())
    s.send.mockImplementation(
      async (_, init) =>
        new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new DOMException('cancel', 'AbortError')), {
            once: true
          })
        })
    )
    const calls = Promise.allSettled(
      controllers.map((c) => s.router.fetch(videos, { ...options, signal: c.signal }, s.send))
    )
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(9))
    for (const c of controllers) c.abort(new DOMException('90s', 'TimeoutError'))
    expect((await calls).every((r) => r.status === 'rejected')).toBe(true)
    expect(s.nas).toHaveBeenCalledTimes(2)
    const [target, init] = s.metadata.mock.calls.at(-1)!
    expect(target).toBe(NAS + '/api/client/connection-health')
    expect(init?.signal?.aborted).toBe(false)
    expect(init?.credentials).toBe('omit')
    expect(init?.body).toBeUndefined()
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    pending.resolve(healthy ? health() : new Response(null, { status: 503 }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    s.send.mockResolvedValue(new Response('ok'))
    await s.call()
    expect(s.send).toHaveBeenCalledTimes(10)
    expect(s.last()).toBe(healthy ? NAS : CLOUD)
  })

  it.each([502, 503, 504])('checks a bare %i but trusts the gateway response ID', async (status) => {
    const s = layers()
    s.send.mockResolvedValueOnce(new Response(null, { status, headers: { 'x-oneapi-request-id': 'test' } }))
    await s.router.fetch(videos, options, s.send)
    await s.call()
    expect(s.last()).toBe(NAS)
    expect(s.nas).toHaveBeenCalledOnce()
    s.send.mockResolvedValueOnce(new Response(null, { status }))
    await s.router.fetch(videos, options, s.send)
    expect(s.nas).toHaveBeenCalledTimes(2)
    await s.call()
    expect(s.last()).toBe(NAS)
    expect(s.send).toHaveBeenCalledTimes(4)
  })

  it('does not let a late failed confirmation replace newer business success', async () => {
    const s = layers()
    await s.call()
    const pending = Promise.withResolvers<Response>()
    s.nas.mockReturnValueOnce(pending.promise)
    s.send.mockRejectedValueOnce(new DOMException('deadline', 'TimeoutError'))
    await expect(s.call()).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(s.nas).toHaveBeenCalledTimes(2)
    await s.call()
    expect(s.last()).toBe(NAS)
    pending.reject(new Error('late'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await s.call()
    expect(s.last()).toBe(NAS)
  })

  it('ignores a late confirmation after the policy replaces the NAS slot', async () => {
    const s = layers()
    await s.call()
    const late = Promise.withResolvers<Response>()
    s.nas.mockReturnValueOnce(late.promise)
    s.send.mockResolvedValueOnce(new Response(null, { status: 502 }))
    await s.call()
    expect(s.nas).toHaveBeenCalledTimes(2)
    const replacement = 'https://another.925636.xyz'
    s.advance(60001)
    s.source.mockResolvedValueOnce(json({ data: { ...triple, version: 3, directOrigin: replacement } }))
    await s.router.refresh()
    await s.call()
    expect(s.last()).toBe(replacement)
    late.reject(new Error('old policy'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await s.call()
    expect(s.last()).toBe(replacement)
  })

  it('checks L2 before cooling down and keeps a cloud owner on L3', async () => {
    const s = layers()
    await s.call(options, 'cloud')
    s.cloud.mockRejectedValueOnce(new Error('offline'))
    s.send.mockResolvedValueOnce(new Response(null, { status: 504 }))
    await s.call(options, 'cloud')
    expect(s.cloud).toHaveBeenCalledTimes(2)
    await s.call(options, 'cloud')
    expect(s.last()).toBe(CF)
  })

  it('keeps the task owner even if a permit was bound to NAS', async () => {
    const s = layers()
    const init = { ...options, headers: { 'X-Zen-Model-Turn': 'a'.repeat(64) } }
    await s.call(init)
    expect(s.last()).toBe(NAS)
    await s.router.fetch(videos, init, s.send, undefined, { ownerNode: 'cloud' })
    expect(s.last()).toBe(CLOUD)
    await s.call(init)
    expect(s.last()).toBe(NAS)
  })

  it('progressively fails over L1 (primary domain) -> L2 (standby) -> L3 and recovers to L1', async () => {
    let now = 1_000_000
    const L1 = CF
    const L2 = NAS
    const L3 = 'https://backup.925636.xyz'
    const orderedPolicy = {
      schemaVersion: 1 as const,
      version: 8,
      mode: 'cloudflare' as const,
      directOrigin: '',
      fallbackOrigin: CF,
      origins: [L1, L2, L3],
      deploymentId: policy.deploymentId,
      updatedAt: '2026-12-23T06:30:00Z'
    }
    let l1Ok = true
    let l2Ok = true
    const l3Ok = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = new URL(String(input))
      if (u.pathname === '/api/client/connections') return json({ data: orderedPolicy })
      if (u.origin === L1) return l1Ok ? health() : Promise.reject(new TypeError('l1 down'))
      if (u.origin === L2) return l2Ok ? health() : Promise.reject(new TypeError('l2 down'))
      if (u.origin === L3) return l3Ok ? health() : Promise.reject(new TypeError('l3 down'))
      throw new Error('unexpected ' + u.href)
    })
    const send = vi.fn(async () => new Response('ok', { headers: { 'x-oneapi-request-id': 'req-1' } }))
    const router = new ClientConnectionRouter({
      fetch: fetchMock as typeof fetch,
      load: () => ({ ...orderedPolicy, receivedAt: now }),
      save: () => {},
      now: () => now
    })

    // 1. L1 healthy -> routes to L1 (Rainyun primary domain)
    await router.fetch(CF + '/v1/chat/completions', options, send)
    expect(new URL(String(send.mock.calls.at(-1)?.[0])).origin).toBe(L1)

    // 2. L1 fails -> automatically shifts to L2 (Feiniu standby)
    l1Ok = false
    now += 610_000
    await router.fetch(CF + '/v1/chat/completions', options, send)
    expect(new URL(String(send.mock.calls.at(-1)?.[0])).origin).toBe(L2)

    // 3. L2 also fails -> shifts to L3
    l2Ok = false
    now += 130_000
    await router.fetch(CF + '/v1/chat/completions', options, send)
    expect(new URL(String(send.mock.calls.at(-1)?.[0])).origin).toBe(L3)

    // 4. L1 recovers -> maintain probes L1 and traffic returns to L1 automatically
    l1Ok = true
    now += 120_000
    router.maintain(true)
    await vi.waitFor(async () => {
      await router.fetch(CF + '/v1/chat/completions', options, send)
      expect(new URL(String(send.mock.calls.at(-1)?.[0])).origin).toBe(L1)
    })
  })

  it('routes POST /v1/vision/enhance-prompt and preserves route health on gateway 503 with X-Oneapi-Request-Id', async () => {
    const s = setup()
    const enhanceUrl = CF + '/v1/vision/enhance-prompt'

    // 1. POST /v1/vision/enhance-prompt is routed to healthy direct origin
    s.send.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'vision_service_disabled' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'x-oneapi-request-id': '20261223091200abcdef12' }
      })
    )
    const res503 = await s.router.fetch(enhanceUrl, { method: 'POST', body: '{}' }, s.send)
    expect(res503.status).toBe(503)
    expect(s.send.mock.calls[0][0]).toBe(IP + '/v1/vision/enhance-prompt')

    // 2. Gateway 503 with X-Oneapi-Request-Id must NOT mark the direct route unhealthy
    await s.router.fetch(enhanceUrl, { method: 'POST', body: '{}' }, s.send)
    expect(s.send.mock.calls[1][0]).toBe(IP + '/v1/vision/enhance-prompt')
    expect(s.check).toHaveBeenCalledOnce()

    // 3. GET /v1/vision/enhance-prompt is NOT in the POST-only whitelist -> passes through untouched
    await s.router.fetch(enhanceUrl, { method: 'GET' }, s.send)
    expect(s.send.mock.calls[2][0]).toBe(enhanceUrl)
  })

  it('resolves wss:// managed WebSocket route for audio-stream and isolates health score on gateway_http vs network_error', async () => {
    const s = setup()

    // 1. Resolves healthy direct origin as wss://{host}/v1/audio/stream
    const route1 = await s.router.resolveWebSocketRoute('audio-stream')
    expect(route1.url).toBe('wss://47.103.91.113/v1/audio/stream')
    expect(route1.routeId).toBe('nas-direct')
    expect(route1.policyVersion).toBe(2)

    // 2. Reporting gateway_http (401/403/429/disabled) must NOT penalize route health
    s.router.reportWebSocketOutcome(route1, 'gateway_http')
    const route2 = await s.router.resolveWebSocketRoute('audio-stream')
    expect(route2.url).toBe('wss://47.103.91.113/v1/audio/stream')
    expect(s.check).toHaveBeenCalledOnce()

    // 3. Reporting upgraded refreshes health lease
    s.router.reportWebSocketOutcome(route2, 'upgraded')

    // 4. Reporting network_error with a STALE successEpoch is ignored
    s.router.reportWebSocketOutcome(route1, 'network_error')
    const route3 = await s.router.resolveWebSocketRoute('audio-stream')
    expect(route3.url).toBe('wss://47.103.91.113/v1/audio/stream')

    // 5. Reporting network_error with CURRENT epoch/successEpoch marks direct unhealthy -> next resolves to CF fallback
    s.router.reportWebSocketOutcome(route3, 'network_error')
    const route4 = await s.router.resolveWebSocketRoute('audio-stream')
    expect(route4.url).toBe('wss://zenai.925636.xyz/v1/audio/stream')
    expect(route4.routeId).toBe('cloudflare')
  })
})
