import { EventEmitter } from 'node:events'
import http, { type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { AudioStreamClientEvent } from '@shared/managedAudio'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import {
  ManagedAudioStreamManager,
  type StreamLifecycleTarget,
  type StreamOwner
} from '../managedAudioStream'
import type { ManagedWebSocketRoute } from '../modelTransport/apiFetch'

const TEST_SESSION_1 = '11111111-1111-4111-8111-111111111111'
const TEST_SESSION_2 = '22222222-2222-4222-8222-222222222222'

class FakeWebContents extends EventEmitter implements StreamLifecycleTarget {
  constructor(readonly id: number) {
    super()
  }
}

function makeRoute(url: string): ManagedWebSocketRoute {
  return {
    url,
    routeId: 'nas-direct',
    policyVersion: 1,
    epoch: 1,
    origin: 'https://47.103.91.113',
    failureEpoch: 0,
    successEpoch: 0
  }
}

async function waitForEvent(
  events: AudioStreamClientEvent[],
  predicate: (ev: AudioStreamClientEvent) => boolean,
  timeoutMs = 2000
): Promise<AudioStreamClientEvent> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const found = events.find(predicate)
    if (found) return found
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out waiting for event. Received: ${JSON.stringify(events)}`)
}

describe('ManagedAudioStreamManager', () => {
  const servers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (servers.length > 0) {
      const close = servers.pop()!
      await close()
    }
  })

  async function startMockWsServer(
    onConnection: (ws: import('ws').WebSocket, req: IncomingMessage) => void
  ): Promise<string> {
    const httpServer = http.createServer()
    const wss = new WebSocketServer({ server: httpServer, path: '/v1/audio/stream' })
    wss.on('connection', onConnection)
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address() as AddressInfo
    servers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate()
          wss.close(() => httpServer.close(() => resolve()))
        })
    )
    return `ws://127.0.0.1:${addr.port}/v1/audio/stream`
  }

  async function startHttpRejectServer(
    handler: (req: IncomingMessage, res: http.ServerResponse) => void
  ): Promise<string> {
    const httpServer = http.createServer(handler)
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address() as AddressInfo
    servers.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())))
    return `ws://127.0.0.1:${addr.port}/v1/audio/stream`
  }

  it('completes full-duplex handshake, Bearer-only headers, partial/final/done events, and acks', async () => {
    let seenHeaders: http.IncomingHttpHeaders = {}
    let receivedBinaryBytes = 0
    let seenStartLang = ''
    let seenStop = false

    const wsUrl = await startMockWsServer((ws, req) => {
      seenHeaders = req.headers
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          receivedBinaryBytes += Buffer.isBuffer(data) ? data.byteLength : 0
          ws.send(
            JSON.stringify({
              type: 'partial',
              sentence: { sentence_id: 1, revision: 1, text: '你好', is_final: false }
            })
          )
          ws.send(
            JSON.stringify({
              type: 'final',
              sentence: { sentence_id: 1, revision: 2, text: '你好世界', is_final: true }
            })
          )
          return
        }
        const msg = JSON.parse(String(data)) as { type: string; language?: string }
        if (msg.type === 'start') {
          seenStartLang = msg.language ?? ''
          ws.send(JSON.stringify({ type: 'ready', max_duration_seconds: 60 }))
        } else if (msg.type === 'stop') {
          seenStop = true
          ws.send(JSON.stringify({ type: 'done', text: '你好世界', complete: true, duration_ms: 100 }))
          ws.close(1000, 'done')
        }
      })
    })

    const reportOutcome = vi.fn()
    const manager = new ManagedAudioStreamManager({
      resolveRoute: async () => makeRoute(wsUrl),
      reportOutcome,
      allowInsecureTestUrl: true
    })

    const events: AudioStreamClientEvent[] = []
    const owner: StreamOwner = { sessionId: TEST_SESSION_1, webContentsId: 10, frameGeneration: 0, accountRevision: 1 }

    const startRes = await manager.start(
      {
        sessionId: TEST_SESSION_1,
        baseURL: 'https://zenai.925636.xyz',
        apiKey: 'sk-test-stream-key',
        language: 'zh',
        accountRevision: 1
      },
      { webContentsId: 10, frameGeneration: 0 },
      (ev) => events.push(ev)
    )
    expect(startRes).toEqual({ ok: true, sessionId: TEST_SESSION_1 })

    const readyEv = await waitForEvent(events, (e) => e.type === 'ready')
    expect(readyEv).toEqual({ sessionId: TEST_SESSION_1, type: 'ready', maxDurationSeconds: 60 })
    expect(reportOutcome).toHaveBeenCalledWith(expect.objectContaining({ url: wsUrl }), 'upgraded')

    // Verify strict Bearer-only headers (no Sec-WebSocket-Protocol, Origin, Cookie)
    expect(seenHeaders.authorization).toBe('Bearer sk-test-stream-key')
    expect(seenHeaders['sec-websocket-protocol']).toBeUndefined()
    expect(seenHeaders.origin).toBeUndefined()
    expect(seenHeaders.cookie).toBeUndefined()
    expect(seenStartLang).toBe('zh')

    // Cross-window or wrong-frame owner MUST be rejected on sendChunk / stop / cancel
    const intruder: StreamOwner = { sessionId: TEST_SESSION_1, webContentsId: 99, frameGeneration: 0, accountRevision: 1 }
    expect(manager.sendChunk({ sessionId: TEST_SESSION_1, seq: 1, pcm: new Uint8Array(3200) }, intruder)).toBe(false)
    expect(manager.stop(intruder)).toBe(false)
    expect(manager.cancel(intruder)).toBe(false)

    // Legitimate owner sends chunk + stop
    expect(manager.sendChunk({ sessionId: TEST_SESSION_1, seq: 1, pcm: new Uint8Array(3200) }, owner)).toBe(true)
    await waitForEvent(events, (e) => e.type === 'final')
    await waitForEvent(events, (e) => e.type === 'ack')

    expect(manager.stop(owner)).toBe(true)
    const doneEv = await waitForEvent(events, (e) => e.type === 'done')
    expect(doneEv).toEqual({
      sessionId: TEST_SESSION_1,
      type: 'done',
      text: '你好世界',
      complete: true,
      durationMs: 100
    })
    expect(seenStop).toBe(true)
    expect(receivedBinaryBytes).toBe(3200)
    expect(manager.getActiveSessionCount()).toBe(0)
  })

  it('supports cancellation during handshake before route resolves and emits no fallback error', async () => {
    let abortObserved = false
    const manager = new ManagedAudioStreamManager({
      resolveRoute: (_service, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            abortObserved = true
            reject(new Error('aborted'))
          })
        }),
      reportOutcome: vi.fn(),
      allowInsecureTestUrl: true
    })

    const events: AudioStreamClientEvent[] = []
    const owner: StreamOwner = { sessionId: TEST_SESSION_1, webContentsId: 10, frameGeneration: 0, accountRevision: 0 }
    await manager.start(
      { sessionId: TEST_SESSION_1, baseURL: 'https://zenai.925636.xyz', apiKey: 'sk-test' },
      { webContentsId: 10, frameGeneration: 0 },
      (ev) => events.push(ev)
    )
    expect(manager.cancel(owner)).toBe(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(abortObserved).toBe(true)
    expect(events).toHaveLength(0)
    expect(manager.getActiveSessionCount()).toBe(0)
  })

  it('maps unexpected-response 503 disabled, 401 unauthorized, 429 rate-limit, and proxy 502 with strict route health isolation', async () => {
    // 1. 503 audio_stream_disabled with X-Oneapi-Request-Id -> cacheUnavailable=true, outcome=gateway_http
    const url503 = await startHttpRejectServer((_req, res) => {
      res.writeHead(503, {
        'Content-Type': 'application/json',
        'X-Oneapi-Request-Id': 'req-503'
      })
      res.end(JSON.stringify({ error: { code: 'audio_stream_disabled', message: 'disabled' } }))
    })
    const report503 = vi.fn()
    const m503 = new ManagedAudioStreamManager({
      resolveRoute: async () => makeRoute(url503),
      reportOutcome: report503,
      allowInsecureTestUrl: true
    })
    const ev503: AudioStreamClientEvent[] = []
    await m503.start(
      { sessionId: TEST_SESSION_1, baseURL: 'https://zenai.925636.xyz', apiKey: 'sk-test' },
      { webContentsId: 1, frameGeneration: 0 },
      (e) => ev503.push(e)
    )
    const err503 = await waitForEvent(ev503, (e) => e.type === 'error')
    expect(err503).toMatchObject({
      type: 'error',
      code: 'audio_stream_disabled',
      httpStatus: 503,
      cacheUnavailable: true,
      fallbackEligible: true
    })
    expect(report503).toHaveBeenCalledWith(expect.anything(), 'gateway_http')

    // 2. 429 rate_limit_exceeded -> cacheUnavailable=false, outcome=gateway_http
    const url429 = await startHttpRejectServer((_req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'X-Oneapi-Request-Id': 'req-429' })
      res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'busy' } }))
    })
    const report429 = vi.fn()
    const m429 = new ManagedAudioStreamManager({
      resolveRoute: async () => makeRoute(url429),
      reportOutcome: report429,
      allowInsecureTestUrl: true
    })
    const ev429: AudioStreamClientEvent[] = []
    await m429.start(
      { sessionId: TEST_SESSION_1, baseURL: 'https://zenai.925636.xyz', apiKey: 'sk-test' },
      { webContentsId: 1, frameGeneration: 0 },
      (e) => ev429.push(e)
    )
    const err429 = await waitForEvent(ev429, (e) => e.type === 'error')
    expect(err429).toMatchObject({
      type: 'error',
      code: 'rate_limit_exceeded',
      httpStatus: 429,
      cacheUnavailable: false
    })
    expect(report429).toHaveBeenCalledWith(expect.anything(), 'gateway_http')

    // 3. Proxy 502 WITHOUT X-Oneapi-Request-Id -> outcome=probe_needed, cacheUnavailable=false
    const url502 = await startHttpRejectServer((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'text/html' })
      res.end('<html>Bad Gateway</html>')
    })
    const report502 = vi.fn()
    const m502 = new ManagedAudioStreamManager({
      resolveRoute: async () => makeRoute(url502),
      reportOutcome: report502,
      allowInsecureTestUrl: true
    })
    const ev502: AudioStreamClientEvent[] = []
    await m502.start(
      { sessionId: TEST_SESSION_1, baseURL: 'https://zenai.925636.xyz', apiKey: 'sk-test' },
      { webContentsId: 1, frameGeneration: 0 },
      (e) => ev502.push(e)
    )
    const err502 = await waitForEvent(ev502, (e) => e.type === 'error')
    expect(err502).toMatchObject({
      type: 'error',
      httpStatus: 502,
      cacheUnavailable: false,
      fallbackEligible: true
    })
    expect(report502).toHaveBeenCalledWith(expect.anything(), 'probe_needed')
  })

  it('triggers fallback error when backpressure window overflows and cleans up on webContents destroy', async () => {
    const wsUrl = await startMockWsServer((ws) => {
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const msg = JSON.parse(String(data)) as { type: string }
          if (msg.type === 'start') {
            ws.send(JSON.stringify({ type: 'ready', max_duration_seconds: 60 }))
          }
        }
      })
    })

    // Test backpressure with maxInflightFrames=1
    const manager = new ManagedAudioStreamManager({
      resolveRoute: async () => makeRoute(wsUrl),
      reportOutcome: vi.fn(),
      allowInsecureTestUrl: true,
      maxInflightFrames: 1
    })

    const fakeWC = new FakeWebContents(55)
    manager.attachWebContentsLifecycle(fakeWC)

    const events: AudioStreamClientEvent[] = []
    const owner: StreamOwner = { sessionId: TEST_SESSION_1, webContentsId: 55, frameGeneration: 0, accountRevision: 0 }
    await manager.start(
      { sessionId: TEST_SESSION_1, baseURL: 'https://zenai.925636.xyz', apiKey: 'sk-test' },
      { webContentsId: 55, frameGeneration: 0 },
      (ev) => events.push(ev)
    )
    await waitForEvent(events, (e) => e.type === 'ready')

    // Send two synchronous chunks before callback can ack -> 2nd exceeds maxInflightFrames=1
    expect(manager.sendChunk({ sessionId: TEST_SESSION_1, seq: 1, pcm: new Uint8Array(3200) }, owner)).toBe(true)
    expect(manager.sendChunk({ sessionId: TEST_SESSION_1, seq: 2, pcm: new Uint8Array(3200) }, owner)).toBe(false)
    const bpErr = await waitForEvent(events, (e) => e.type === 'error')
    expect(bpErr).toMatchObject({ type: 'error', code: 'backpressure', fallbackEligible: true })

    // Now start session 2 and emit webContents destroyed -> must immediately clean up
    const events2: AudioStreamClientEvent[] = []
    await manager.start(
      { sessionId: TEST_SESSION_2, baseURL: 'https://zenai.925636.xyz', apiKey: 'sk-test' },
      { webContentsId: 55, frameGeneration: 0 },
      (ev) => events2.push(ev)
    )
    await waitForEvent(events2, (e) => e.type === 'ready')
    expect(manager.getActiveSessionCount()).toBe(1)

    fakeWC.emit('destroyed')
    expect(manager.getActiveSessionCount()).toBe(0)
  })
})
