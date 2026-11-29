import { OpenCodeEventParser } from './eventParser'

const responseMediaType = (response: Response) =>
  response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()

export type OpenCodeEvent = { type: string; properties: Record<string, any> }

export class OpenCodeClient {
  constructor(
    private url: string,
    private password: string,
    private directory: string
  ) {}

  private headers(accept = 'application/json') {
    return {
      Authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`,
      Accept: accept,
      'Content-Type': 'application/json',
      'x-opencode-directory': encodeURIComponent(this.directory)
    }
  }

  async request<T>(route: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.url}${route}`, {
      method,
      redirect: 'error',
      headers: this.headers(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
    })
    if (!response.ok) {
      // Do not echo config bodies, credentials or arbitrary provider text.
      throw Object.assign(new Error(`OpenCode ${method} ${route.split('?')[0]} returned HTTP ${response.status}`), {
        status: response.status,
        zenFailureStage: 'agent-runtime',
        zenRuntimeId: 'opencode'
      })
    }
    if (response.status === 204) return undefined as T
    const contentType = responseMediaType(response)
    if (!contentType || !/^application\/(?:json|[a-z\d!#$&^_.+-]+\+json)$/.test(contentType))
      throw Object.assign(new Error(`OpenCode ${method} ${route.split('?')[0]} did not return JSON`), {
        zenFailureStage: 'agent-runtime',
        zenRuntimeId: 'opencode'
      })
    return (await response.json()) as T
  }

  async skills(signal?: AbortSignal) {
    const result = await this.request<{ data: { id: string; description?: string; path: string }[] }>(
      '/api/skill',
      'GET',
      undefined,
      signal
    )
    return result.data.map(({ id, description, path }) => ({ name: id, description, location: path }))
  }

  async *events(signal: AbortSignal): AsyncGenerator<OpenCodeEvent> {
    const handshake = new AbortController()
    const timer = setTimeout(() => handshake.abort(new Error('OpenCode event handshake timed out')), 15_000)
    const streamSignal = AbortSignal.any([signal, handshake.signal])
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const response = await fetch(`${this.url}/event`, {
        headers: this.headers('text/event-stream'),
        redirect: 'error',
        signal: streamSignal
      })
      if (!response.ok || !response.body || responseMediaType(response) !== 'text/event-stream')
        throw new Error(`OpenCode event stream unavailable (${response.status})`)
      reader = response.body.getReader()
      const parser = new OpenCodeEventParser()
      while (!signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break
        for (const event of parser.push(value)) {
          if (signal.aborted) break
          clearTimeout(timer)
          yield event
        }
      }
      if (!signal.aborted) throw new Error('OpenCode event stream disconnected before task completion')
    } finally {
      clearTimeout(timer)
      await reader?.cancel().catch(() => undefined)
    }
  }
}
