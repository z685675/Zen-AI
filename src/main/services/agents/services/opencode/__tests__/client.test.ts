import { afterEach, describe, expect, it, vi } from 'vitest'

import { OpenCodeClient } from '../client'

afterEach(() => vi.unstubAllGlobals())
const eventResponse = (body: BodyInit) => new Response(body, { headers: { 'content-type': 'text/event-stream' } })

describe('OpenCode HTTP/SSE client', () => {
  it('receives the reported 9,875,510-byte PDF event across network chunks and continues to the final answer', async () => {
    const pdf = Buffer.alloc(9_875_510, 65).toString('base64')
    const attachment = {
      id: 'evt_attachment',
      created: 1,
      type: 'session.tool.success',
      data: {
        part: {
          type: 'tool',
          state: { attachments: [{ mime: 'application/pdf', url: `data:application/pdf;base64,${pdf}` }] }
        }
      }
    }
    const bytes = Buffer.from(
      `data: ${JSON.stringify(attachment)}\r\n\r\ndata: {"id":"evt_fixture","created":1,"type":"session.execution.succeeded","data":{}}\r\n\r\n`
    )
    let offset = 0
    let cancelled = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        eventResponse(
          new ReadableStream({
            pull(stream) {
              if (offset >= bytes.length) return
              stream.enqueue(bytes.subarray(offset, offset + 16_381))
              offset += 16_381
            },
            cancel() {
              cancelled = true
            }
          })
        )
      )
    )
    const signal = new AbortController()
    const events = []
    for await (const event of new OpenCodeClient('http://127.0.0.1:1', 'password', '/workspace').events(
      signal.signal
    )) {
      events.push(event)
      if (event.type === 'session.execution.succeeded') break
    }
    expect(events).toHaveLength(2)
    expect(events[0].data.part.state.attachments[0].url.length).toBe(pdf.length + 28)
    expect(cancelled).toBe(true)
  })
  it('stops promptly when cancelled even if buffered events are still available', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        eventResponse(
          'data: {"id":"evt_fixture","created":1,"type":"server.connected","data":{}}\n\ndata: {"id":"evt_fixture","created":1,"type":"later","data":{}}\n\n'
        )
      )
    )
    const signal = new AbortController()
    const events = []
    for await (const event of new OpenCodeClient('http://127.0.0.1:1', 'password', '/workspace').events(
      signal.signal
    )) {
      events.push(event)
      signal.abort()
    }
    expect(events).toHaveLength(1)
  })
  it('parses CRLF across byte boundaries and multibyte Chinese text', async () => {
    const encoder = new TextEncoder()
    const bytes = encoder.encode(
      'data: {"id":"evt_fixture","created":1,"type":"server.connected","data":{}}\r\n\r\ndata: {"id":"evt_fixture","created":1,"type":"test","data":{"text":"你好"}}\r\n\r\n'
    )
    const controller = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        eventResponse(
          new ReadableStream({
            start(stream) {
              for (const byte of bytes) stream.enqueue(new Uint8Array([byte]))
              stream.close()
            }
          })
        )
      )
    )
    const events = []
    for await (const event of new OpenCodeClient('http://127.0.0.1:1', 'password', '/workspace').events(
      controller.signal
    )) {
      events.push(event)
      if (events.length === 2) controller.abort()
    }
    expect(events[1]).toMatchObject({ data: { text: '你好' } })
  })
  it('treats event EOF as a failure, not task completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => eventResponse(''))
    )
    const iterate = async () => {
      for await (const event of new OpenCodeClient('http://127.0.0.1:1', 'password', '/workspace').events(
        new AbortController().signal
      )) {
        expect(event).toBeDefined()
      }
    }
    await expect(iterate()).rejects.toThrow('disconnected')
  })
  it('rejects the HTML fallback on a successful JSON request without echoing its body', async () => {
    const fetch = vi.fn(
      async () => new Response('<html>private body</html>', { headers: { 'content-type': 'text/html' } })
    )
    vi.stubGlobal('fetch', fetch)
    const client = new OpenCodeClient('http://127.0.0.1:1', 'password', '/中文 workspace')
    await expect(client.request('/api/config?private=query')).rejects.toThrow(
      'OpenCode GET /api/config did not return JSON'
    )
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:1/api/config?private=query',
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'application/json',
          Authorization: `Basic ${Buffer.from('opencode:password').toString('base64')}`,
          'x-opencode-directory': encodeURIComponent('/中文 workspace')
        })
      })
    )
  })

  it('follows opaque history cursors in oldest-first order and keeps turn boundaries across pages', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          data: [{ type: 'user', id: 'msg_user', text: 'Question', time: { created: 1 } }],
          cursor: { next: 'opaque+' }
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [
            { type: 'assistant', id: 'msg_answer', content: [], time: { created: 2, completed: 3 } },
            { type: 'idle', id: 'msg_idle', outcome: 'succeeded', time: { created: 4 } }
          ],
          cursor: {}
        })
      )
    vi.stubGlobal('fetch', fetch)
    const client = new OpenCodeClient('http://127.0.0.1:1', 'password', '/workspace')
    const history = await client.messages('ses_example')
    expect(history.map(({ row }) => row.type)).toEqual(['user', 'assistant', 'idle'])
    expect(history[1].info.parentID).toBe('msg_user')
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('order')).toBe('asc')
    expect(new URL(fetch.mock.calls[1][0]).searchParams.get('cursor')).toBe('opaque+')
    expect(new URL(fetch.mock.calls[1][0]).searchParams.has('order')).toBe(false)
  })

  it('accepts JSON media type parameters and a bodyless 204', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"version":"2.4.2"}', { headers: { 'content-type': 'application/json; charset=utf-8' } })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const client = new OpenCodeClient('http://127.0.0.1:1', 'password', '/workspace')
    await expect(client.request('/api/info')).resolves.toEqual({ version: '2.4.2' })
    await expect(client.request('/api/example', 'DELETE')).resolves.toBeUndefined()
  })

  it('does not echo credentials or provider response bodies in local HTTP errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('private API-key', { status: 401 }))
    )
    await expect(new OpenCodeClient('http://127.0.0.1:1', 'password', '/workspace').request('/config')).rejects.toThrow(
      'HTTP 401'
    )
  })
})
