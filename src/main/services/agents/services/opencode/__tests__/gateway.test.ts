import { createServer } from 'node:http'

import { listenOnLoopback } from '@shared/utils/loopbackServer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { captureScope, invalidateScope } from '../../../../accountScope'
import { modelApiTransport } from '../../../../modelTransport/transport'
import { admitRoot, beginRoot } from '../../../turnContext'
import type { TransportEvent } from '../gateway'
import { createOpenCodeGateway } from '../gateway'
import type { Protocol } from '../runtimeSecrets'

async function fixture(
  baseURL: string,
  record: TransportEvent,
  dailyModel?: string,
  session?: { sessionId: string; modelId: string },
  protocol: Protocol = 'openai-compatible'
) {
  const scope = await captureScope({ sessionId: 's' })
  const apiKey = dailyModel === 'document-model' ? 'selected-key' : 'mock-key'
  const gateway = await createOpenCodeGateway({
    binding: {
      baseURL,
      protocol,
      model: dailyModel ?? session?.modelId ?? 'test',
      scope,
      auth: 'bearer',
      apiKey,
      extraHeaders: {}
    },
    dailyModel,
    record,
    session
  })
  const start = () => gateway.beginTurn(beginRoot(admitRoot('s'), scope, new AbortController().signal))
  start()
  return { ...gateway, start }
}

const cleanup: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const stop of cleanup.splice(0)) stop()
})
async function upstream(handler: Parameters<typeof createServer>[0]) {
  const server = createServer(handler)
  await listenOnLoopback(server)
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}
describe('OpenCode OCR turn accounting', () => {
  it('blocks new OCR admission after a native daily quota refusal', async () => {
    const url = await upstream((req, res) => {
      if (req.url?.endsWith('/turn/state')) return res.end('{}')
      res.writeHead(403, { 'X-Zen-Model-Quota-Error': 'model_daily_token_limit_exceeded' }).end('{}')
    })
    const gateway = await fixture(url, () => {}, 'document-model')
    cleanup.push(gateway.stop)
    gateway.beginVisionTurn()
    const run = gateway.captureVisionTurn()
    const response = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'document-model' }),
      headers: { 'x-zen-runtime-token': gateway.token, Authorization: 'Bearer selected-key' }
    })
    expect(response.status).toBe(403)
    await response.text()
    const execute = vi.fn()
    await expect(run('selected-key', new AbortController().signal, execute)).rejects.toMatchObject({
      code: 'turn_invalid'
    })
    expect(execute).not.toHaveBeenCalled()
    await gateway.finishTurn()
  })

  it('shares the native permit and waits for OCR before closing it', async () => {
    const native: string[] = []
    const closed: string[] = []
    const url = await upstream(async (req, res) => {
      if (req.url?.endsWith('/turn/state')) {
        let raw = ''
        for await (const chunk of req) raw += chunk
        closed.push(JSON.parse(raw).permit)
      } else {
        native.push(String(req.headers['x-zen-model-turn']))
      }
      res.end('{}')
    })
    const gateway = await fixture(url, () => {}, 'document-model')
    cleanup.push(gateway.stop)
    gateway.beginVisionTurn()
    const run = gateway.captureVisionTurn()
    const request = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'document-model' }),
      headers: { 'x-zen-runtime-token': gateway.token, Authorization: 'Bearer selected-key' }
    })
    await request.text()
    const active = Promise.withResolvers<string | null>()
    const done = Promise.withResolvers<void>()
    const page = run('selected-key', new AbortController().signal, async (headers) => {
      expect(headers.get('X-Zen-Model-Turn-Mode')).toBe('inline-v1')
      expect(headers.has('X-Zen-Context-Compaction')).toBe(false)
      active.resolve(headers.get('X-Zen-Model-Turn'))
      await done.promise
      return 'ocr'
    })
    expect(await active.promise).toBe(native[0])
    await gateway.finishTurn('success', 0)
    expect(closed).toEqual([])
    await expect(run('selected-key', new AbortController().signal, async () => 'bad')).rejects.toMatchObject({
      code: 'turn_invalid'
    })
    done.resolve()
    await expect(page).resolves.toBe('ocr')
    await vi.waitFor(() => expect(closed).toEqual(native))
  })
})

describe('native Provider byte-transparent diagnostic bridge', () => {
  it('uses the shared model transport once and forwards its connection evidence without changing the response', async () => {
    const body = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n'
    const url = await upstream((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(body)
    })
    const original = modelApiTransport.fetch.bind(modelApiTransport)
    const send = vi.spyOn(modelApiTransport, 'fetch').mockImplementation((input, init, record, native) => {
      record?.('request-write-started', { addressFamily: 'IPv4', connectionReused: true })
      return original(input, init, record, native)
    })
    const events: Array<{ event: string; details: Record<string, unknown> }> = []
    const gateway = await fixture(url, (_id, event, details) => events.push({ event, details }))
    cleanup.push(gateway.stop)
    const response = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: '{"stream":true}',
      headers: { 'x-zen-runtime-token': gateway.token }
    })
    expect(await response.text()).toBe(body)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][1]).toMatchObject({ method: 'POST', signal: expect.any(AbortSignal), duplex: 'half' })
    expect(events).toContainEqual({
      event: 'request-write-started',
      details: expect.objectContaining({
        runtime: 'opencode',
        addressFamily: 'IPv4',
        connectionReused: true
      })
    })
  })
  it('audits request schema, wire, native and MCP arguments in one private scope while forwarding exact bytes', async () => {
    const requestBody = JSON.stringify({
      model: 'test',
      messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }],
      tools: [
        {
          type: 'function',
          function: { name: 'mcp__assistant__create_file', parameters: { type: 'object', required: ['file_path'] } }
        }
      ]
    })
    let receivedBody = ''
    const responseBody =
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-a","function":{"name":"mcp__assistant__create_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
    const url = await upstream(async (req, res) => {
      for await (const chunk of req) receivedBody += chunk.toString()
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-oneapi-request-id': 'server-request-a' })
      res.end(responseBody)
    })
    const events: Array<{ event: string; details: Record<string, unknown> }> = []
    const gateway = await fixture(url, (_id, event, details) => events.push({ event, details }))
    cleanup.push(gateway.stop)
    gateway.setOperation('operation-a')
    const response = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: requestBody,
      headers: { 'x-zen-runtime-token': gateway.token, 'Content-Type': 'application/json' }
    })
    expect(await response.text()).toBe(responseBody)
    expect(receivedBody).toBe(requestBody)
    expect(events.find((entry) => entry.event === 'context-sources')?.details).toMatchObject({
      requestBytes: Buffer.byteLength(requestBody),
      contextAuditVersion: 1,
      coverage: 'complete',
      categories: { user: { items: 1, jsonCharacters: JSON.stringify('PRIVATE_PROMPT').length } }
    })
    gateway.observeNativeToolArguments('session:call-a', 'mcp__assistant__create_file', {})
    gateway.observeExecutionArguments('mcp__assistant__create_file', {}, 'rpc-a')
    const audit = events.filter((entry) => entry.event === 'tool-arguments').map((entry) => entry.details)
    const wire = audit.find((entry) => entry.phase === 'provider-wire')
    expect(wire).toMatchObject({
      requestId: 'server-request-a',
      requiredKeys: 1,
      missingRequiredKeys: 1,
      argumentComplete: true
    })
    expect(audit.find((entry) => entry.phase === 'native-decoded')?.argumentFingerprint).toBe(wire?.argumentFingerprint)
    expect(audit.find((entry) => entry.phase === 'mcp-execution')?.argumentFingerprint).toBe(wire?.argumentFingerprint)
    gateway.setOperation('operation-b')
    gateway.observeNativeToolArguments('session:call-a', 'mcp__assistant__create_file', {})
    expect(events.at(-1)?.details.argumentFingerprint).not.toBe(wire?.argumentFingerprint)
    expect(JSON.stringify(events)).not.toContain('PRIVATE_PROMPT')
  })
  it('reports parameter progress and final byte times without changing the stream or recording argument content', async () => {
    const body =
      ': ping\n\ndata: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"PRIVATE_ARGS"}}]}}]}\n\ndata: [DONE]\n\n'
    const url = await upstream((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(body)
    })
    const events: Array<{ event: string; details: Record<string, unknown> }> = []
    const gateway = await fixture(url, (_id, event, details) => events.push({ event, details }))
    cleanup.push(gateway.stop)
    const response = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token }
    })
    expect(await response.text()).toBe(body)
    expect(events.filter((e) => e.event === 'tool-input-progress')).toHaveLength(1)
    expect(events.find((e) => e.event === 'body-complete')?.details).toMatchObject({
      receivedBytes: Buffer.byteLength(body),
      toolInputCharacters: 12,
      lastDataAt: expect.any(String),
      lastForwardedAt: expect.any(String),
      lastToolInputAt: expect.any(String)
    })
    expect(JSON.stringify(events)).not.toContain('PRIVATE_ARGS')
  })
  it('sends the first model request directly even when the old quota endpoint times out', async () => {
    let modelCalls = 0
    const permits: string[] = []
    const url = await upstream((req, res) => {
      if (req.url === '/api/usage/token/model-daily/turn/state') return res.end('{}')
      modelCalls++
      permits.push(String(req.headers['x-zen-model-turn']))
      expect(req.headers['x-zen-model-turn-mode']).toBe('inline-v1')
      res.end('{"choices":[]}')
    })
    const original = globalThis.fetch
    const oldEndpoint = new URL(url).origin + '/api/usage/token/model-daily/turn'
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) =>
        String(input) === oldEndpoint
          ? Promise.reject(new DOMException('timeout', 'TimeoutError'))
          : original(input, init)
      )
    const events: string[] = []
    const gateway = await fixture(url, (_id, event) => events.push(event), 'premium')
    cleanup.push(gateway.stop)
    const response = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token, Authorization: 'Bearer key' }
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(modelCalls).toBe(1)
    expect(permits[0]).toMatch(/^[a-f0-9]{64}$/)
    expect(fetchMock.mock.calls.some(([input]) => String(input) === oldEndpoint)).toBe(false)
    expect(events).not.toContain('quota-check-started')
    expect(events).not.toContain('failed')
    await gateway.finishTurn()
  })
  it('shares one admitted capability across model calls, but gives the next question a fresh capability', async () => {
    let preflights = 0
    let closes = 0
    const permits: string[] = []
    const url = await upstream((req, res) => {
      if (req.url === '/api/usage/token/model-daily/turn') {
        preflights++
        return res.writeHead(503).end()
      }
      if (req.url === '/api/usage/token/model-daily/turn/state') {
        closes++
        return res.end('{}')
      }
      permits.push(String(req.headers['x-zen-model-turn']))
      expect(req.headers['x-zen-model-turn-mode']).toBe('inline-v1')
      res.end('{"choices":[]}')
    })
    const gateway = await fixture(url, () => {}, 'premium')
    cleanup.push(gateway.stop)
    const ask = async () => {
      const response = await fetch(gateway.baseURL + '/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'premium' }),
        headers: {
          'x-zen-runtime-token': gateway.token,
          Authorization: 'Bearer key',
          'X-Zen-Model-Turn': 'forged',
          'X-Zen-Model-Turn-Mode': 'forged'
        }
      })
      expect(response.status).toBe(200)
      await response.text()
    }
    gateway.setOperation('first-question')
    await ask()
    await ask()
    expect(permits[0]).toMatch(/^[a-f0-9]{64}$/)
    expect(permits[1]).toBe(permits[0])
    await gateway.finishTurn()
    expect(closes).toBe(1)
    gateway.start()
    gateway.setOperation('next-question')
    await ask()
    expect(permits[2]).not.toBe(permits[0])
    expect(preflights).toBe(0)
    await gateway.finishTurn()
  })
  it('forwards an API quota refusal from the formal request without retrying or calling an admission endpoint', async () => {
    let calls = 0
    const body =
      '{"error":{"code":"model_daily_token_limit_exceeded","message":"该模型额度已达到日限额，请切换其他模型使用。"}}'
    const url = await upstream((req, res) => {
      if (req.url === '/api/usage/token/model-daily/turn/state') return res.end('{}')
      calls++
      res
        .writeHead(403, {
          'Content-Type': 'application/json',
          'X-Zen-Model-Quota-Error': 'model_daily_token_limit_exceeded'
        })
        .end(body)
    })
    const events: Array<{ event: string; details: Record<string, unknown> }> = []
    const gateway = await fixture(url, (_id, event, details) => events.push({ event, details }), 'premium')
    cleanup.push(gateway.stop)
    const response = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token, Authorization: 'Bearer key' }
    })
    expect(response.status).toBe(403)
    expect(await response.text()).toBe(body)
    expect(calls).toBe(1)
    expect(events.find((entry) => entry.event === 'quota-refused')?.details).toMatchObject({
      phase: 'provider',
      status: 403,
      receivedResponse: true,
      error: { code: 'model_daily_token_limit_exceeded' }
    })
    expect(events.some((entry) => entry.event === 'quota-check-started' || entry.event === 'failed')).toBe(false)
    await gateway.finishTurn()
  })
  it('defers closing an active turn permit while an in-flight request is still using it and invalidates dead permits on turn_invalid', async () => {
    const closedPermits: string[] = []
    let releaseSlow!: () => void
    const slowReady = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let slowStarted!: () => void
    const waitSlowStarted = new Promise<void>((resolve) => {
      slowStarted = resolve
    })
    const seenPermits: string[] = []
    let callCount = 0
    const url = await upstream((req, res) => {
      if (req.url === '/api/usage/token/model-daily/turn/state') {
        let body = ''
        req.on('data', (c) => (body += c))
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body)
            if (parsed.close && parsed.permit) closedPermits.push(parsed.permit)
          } catch {}
          res.end('{}')
        })
        return
      }
      callCount++
      const permit = String(req.headers['x-zen-model-turn'] || '')
      seenPermits.push(permit)
      if (callCount === 1) {
        slowStarted()
        void slowReady.then(() => res.end('{"choices":[]}'))
        return
      }
      if (callCount === 2) {
        res
          .writeHead(403, {
            'Content-Type': 'application/json',
            'X-Zen-Model-Quota-Error': 'model_daily_turn_invalid'
          })
          .end('{"error":{"code":"model_daily_turn_invalid"}}')
        return
      }
      res.end('{"choices":[]}')
    })
    const gateway = await fixture(url, () => {}, 'premium')
    cleanup.push(gateway.stop)
    const inflight = fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token, Authorization: 'Bearer key' }
    })
    await waitSlowStarted
    // Closing the turn while request #1 is still active must NOT close permit #1 prematurely.
    await gateway.finishTurn('success', 0)
    expect(closedPermits).toEqual([])
    releaseSlow()
    const r1 = await inflight
    expect(r1.status).toBe(200)
    await r1.text()
    // After request #1 settles, permit #1 is closed asynchronously.
    await gateway.waitForPendingQuotaCloses(3000)
    expect(closedPermits).toEqual([seenPermits[0]])

    // Request #2 gets a fresh permit and receives 403 turn_invalid -> permit must be invalidated so #3 gets a brand-new permit.
    gateway.start()
    const r2 = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token, Authorization: 'Bearer key' }
    })
    expect(r2.status).toBe(403)
    await r2.text()
    const r3 = await fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token, Authorization: 'Bearer key' }
    })
    expect(r3.status).toBe(200)
    await r3.text()
    expect(seenPermits[1]).not.toBe(seenPermits[0])
    expect(seenPermits[2]).not.toBe(seenPermits[1])
    await gateway.finishTurn()
  })
  it('observes only numeric usage without changing fragmented response bytes or making another request', async () => {
    let calls = 0
    const body =
      'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\ndata: {"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":80}}}\r\n\r\ndata: [DONE]\r\n\r\n'
    const url = await upstream((_req, res) => {
      calls++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(body.slice(0, 17))
      res.end(body.slice(17))
    })
    const records: any[] = []
    const gateway = await fixture(url, (_id, event, details) => records.push({ event, details }))
    cleanup.push(gateway.stop)
    const response = await fetch(`${gateway.baseURL}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token }
    })
    expect(await response.text()).toBe(body)
    expect(calls).toBe(1)
    expect(records.filter((entry) => entry.event === 'usage-observed')).toEqual([
      {
        event: 'usage-observed',
        details: { complete: true, format: 'openai', usage: { input: 100, output: 20, cacheRead: 80 } }
      }
    ])
    expect(JSON.stringify(records)).not.toContain('你好')
    const attempts = records.filter((entry) =>
      ['request-started', 'headers-received', 'first-bytes', 'body-complete'].includes(entry.event)
    )
    expect(attempts.map((entry) => entry.event)).toEqual([
      'request-started',
      'headers-received',
      'first-bytes',
      'body-complete'
    ])
    expect(new Set(attempts.map((entry) => entry.details.transportRequestId)).size).toBe(1)
    expect(attempts[0].details.transportRequestId).toEqual(expect.any(String))
  })
  it('records a DNS/TLS failure before HTTP instead of confusing its synthetic 502 with upstream status', async () => {
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
      String(input).startsWith('https://local-fixture.invalid/')
        ? Promise.reject(Object.assign(new Error('fetch failed'), { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } }))
        : originalFetch(input, init)
    )
    const records: any[] = []
    const gateway = await fixture('https://local-fixture.invalid/v1', (_id, event, details) =>
      records.push({ event, details })
    )
    cleanup.push(gateway.stop)
    const response = await fetch(`${gateway.baseURL}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token }
    })
    expect(response.status).toBe(502)
    await response.text()
    expect(records).toContainEqual({
      event: 'failed',
      details: expect.objectContaining({
        receivedResponse: false,
        url: 'https://local-fixture.invalid/v1/chat/completions',
        error: expect.objectContaining({ cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } })
      })
    })
    expect(records.some((item) => item.event === 'headers-received')).toBe(false)
  })
  it('forwards the body/protocol once, links each turn and removes loopback credentials', async () => {
    const received: any[] = []
    const url = await upstream(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString(), url: req.url })
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Oneapi-Request-Id': 'request-test' })
      res.end('data: {"text":"你好"}\n\ndata: [DONE]\n\n')
    })
    const records: any[] = []
    const gateway = await fixture(url, (id, event, details) => records.push({ id, event, details }))
    cleanup.push(gateway.stop)
    const body = JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hello' }] })
    for (const id of ['turn-one', 'turn-two']) {
      gateway.setOperation(id)
      const response = await fetch(`${gateway.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'x-zen-runtime-token': gateway.token,
          'X-Zen-Task-Id': 'stale-provider-marker',
          Authorization: 'Bearer native-placeholder',
          Cookie: 'must-not-pass',
          'Content-Type': 'application/json'
        },
        body
      })
      expect(await response.text()).toContain('你好')
    }
    expect(received).toHaveLength(2)
    expect(received.map((item) => item.body)).toEqual([body, body])
    expect(received[0].headers['x-zen-runtime-token']).toBeUndefined()
    expect(received[0].headers.cookie).toBeUndefined()
    expect(received[0].headers.authorization).toBe('Bearer mock-key')
    expect(received.map((item) => item.headers['x-zen-diagnostic-operation'])).toEqual(['turn-one', 'turn-two'])
    expect(received.map((item) => item.headers['x-zen-task-id'])).toEqual(['turn-one', 'turn-two'])
    expect(records).toContainEqual(
      expect.objectContaining({
        id: 'turn-one',
        event: 'headers-received',
        details: expect.objectContaining({ requestId: 'request-test', status: 200 })
      })
    )
  })
  it('requires the owned token and does not follow redirects away from the configured service', async () => {
    let calls = 0
    const url = await upstream((_req, res) => {
      calls++
      res.writeHead(302, { Location: 'https://other.example/' }).end()
    })
    const gateway = await fixture(url, () => {})
    cleanup.push(gateway.stop)
    expect((await fetch(`${gateway.baseURL}/chat/completions`)).status).toBe(401)
    expect(calls).toBe(0)
    const response = await fetch(`${gateway.baseURL}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token },
      redirect: 'manual'
    })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBeNull()
    expect(calls).toBe(1)
  })
  it('preserves upstream status rather than claiming a routing outage is success', async () => {
    const url = await upstream((_req, res) => res.writeHead(503).end('{"error":{"message":"no channel"}}'))
    const gateway = await fixture(url, () => {})
    cleanup.push(gateway.stop)
    const response = await fetch(`${gateway.baseURL}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'premium' }),
      headers: { 'x-zen-runtime-token': gateway.token }
    })
    expect(response.status).toBe(503)
    expect(await response.text()).toContain('no channel')
  })
})

describe('managed cache identity', () => {
  it('pins session and model across operations, refuses inbound spoofing and preserves original JSON bytes', async () => {
    const seen: Array<{ session?: string; body: string }> = []
    const url = await upstream(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      seen.push({ session: req.headers['x-zen-session-id'] as string, body })
      res.end('{}')
    })
    const start = async (sessionId?: string, modelId = 'model') => {
      return async (path: string, body = '{"id":99999999999999999}', mime = 'application/json') => {
        const g = await fixture(
          url,
          vi.fn(),
          undefined,
          sessionId ? { sessionId, modelId } : undefined,
          path.endsWith('/responses') ? 'openai' : 'openai-compatible'
        )
        cleanup.push(g.stop)
        g.setOperation('turn-' + seen.length)
        await (
          await fetch(g.baseURL.slice(0, -3) + path, {
            method: 'POST',
            body,
            headers: { 'x-zen-session-id': 'forged', 'x-zen-runtime-token': g.token, 'content-type': mime }
          })
        ).text()
        return seen.at(-1)!
      }
    }
    const send = await start('one')
    const first = await send('/v1/responses')
    expect(first.session).toMatch(/^zen-[0-9a-f]{8}$/)
    expect(first.body).toContain('99999999999999999')
    expect(JSON.parse(first.body).prompt_cache_key).toMatch(/^zen-/)
    expect(await send('/v1/chat/completions')).toEqual(first)
    for (const path of ['/v1/messages', '/v1beta/models/gemini:generateContent', '/v1/responses/compact']) {
      const previous = seen.length
      await send(path, '{ }')
      expect(seen).toHaveLength(previous)
    }
    for (const body of [' [1] ', '{broken', '{"prompt_cache_key": "vendor"}']) {
      expect((await send('/v1/responses', body)).body).toBe(body)
    }
    expect((await send('/v1/responses', '{}', 'multipart/form-data')).body).toBe('{}')
    for (const other of [await start('two'), await start('one', 'other')]) {
      const next = await other('/v1/responses')
      expect(next.session).not.toBe(first.session)
      expect(next.body).not.toBe(first.body)
    }
    expect(await (await start())('/v1/responses', '{}')).toEqual({ session: undefined, body: '{}' })
  })
  it('disables only the rejected model on an explicit HTTP 400 without replay', async () => {
    const keys: string[] = []
    const url = await upstream(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      keys.push(JSON.parse(body).prompt_cache_key)
      res
        .writeHead(400)
        .end(
          keys.length === 1
            ? '{"error":{"message":"unsupported field: other"},"request":{"prompt_cache_key":"sample"}}'
            : 'Unsupported parameter: prompt_cache_key'
        )
    })
    for (const modelId of ['a', 'a', 'a', 'b']) {
      const g = await fixture(url, vi.fn(), undefined, { sessionId: 's', modelId }, 'openai')
      cleanup.push(g.stop)
      await (
        await fetch(g.baseURL + '/responses', {
          method: 'POST',
          body: '{}',
          headers: { 'x-zen-runtime-token': g.token, 'content-type': 'application/json' }
        })
      ).text()
    }
    expect(keys).toEqual([expect.any(String), keys[0], undefined, expect.any(String)])
  })
})

it('seals admission on cancellation and closes only the in-flight permit', async () => {
  const started = Promise.withResolvers<void>()
  const upstreamCalls: string[] = []
  const url = await upstream((req, res) => {
    if (req.url?.endsWith('/turn/state')) {
      upstreamCalls.push('close')
      res.end('{}')
      return
    }
    upstreamCalls.push('model')
    started.resolve()
    res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders()
  })
  const gateway = await fixture(url, () => {}, 'premium')
  cleanup.push(gateway.stop)
  const post = (model = 'premium') =>
    fetch(gateway.baseURL + '/chat/completions', {
      method: 'POST',
      headers: { 'x-zen-runtime-token': gateway.token },
      body: JSON.stringify({ model })
    })
  expect((await post('other')).status).toBe(400)
  const pending = post()
    .then((r) => r.text())
    .catch(() => undefined)
  await started.promise
  const report = await gateway.finishTurn('cancel')
  expect(report?.items).toEqual([{ state: 'unknown', reason: 'invalid' }])
  expect((await post()).status).toBe(401)
  await pending
  expect(upstreamCalls).toEqual(['model', 'close'])
  gateway.start()
  expect((await gateway.finishTurn())?.items).toEqual([])
})

it('rejects a stale gateway even if its context id is reused', async () => {
  const hit = vi.fn()
  const url = await upstream((_req, res) => {
    hit()
    res.end('{}')
  })
  const gateway = await fixture(url, () => {})
  cleanup.push(gateway.stop)
  invalidateScope({ reason: 'account-switch' })
  const result = await fetch(gateway.baseURL + '/chat/completions', {
    method: 'POST',
    headers: { 'x-zen-runtime-token': gateway.token }
  })
  expect(result.status).toBe(401)
  expect(hit).not.toHaveBeenCalled()
})
