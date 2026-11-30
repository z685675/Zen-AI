import { OpenCodeEventParser } from './eventParser'
import {
  type HistoryEntry,
  type NativeForm,
  type NativeHistoryRow,
  type NativePermission,
  type NativePrompt,
  type NativeSession,
  type OpenCodeEvent,
  projectHistory,
  type SubagentJob
} from './protocol'

const responseMediaType = (response: Response) =>
  response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()

export type { OpenCodeEvent } from './protocol'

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

  private sessionPath(id: string) {
    return '/api/session/' + encodeURIComponent(id)
  }

  async createSession(title: string, signal?: AbortSignal) {
    const { data } = await this.request<{ data: NativeSession }>(
      '/api/session',
      'POST',
      { title, location: { directory: this.directory } },
      signal
    )
    if (typeof data?.id !== 'string') throw new Error('OpenCode returned an invalid session')
    return data
  }

  async getSession(id: string, signal?: AbortSignal) {
    const { data } = await this.request<{ data: NativeSession }>(this.sessionPath(id), 'GET', undefined, signal)
    if (data?.id !== id) throw new Error('OpenCode returned an invalid session')
    return data
  }

  async activeSessions(signal?: AbortSignal) {
    const { data } = await this.request<{ data: Record<string, { type: 'running' }> }>(
      '/api/session/active',
      'GET',
      undefined,
      signal
    )
    return data
  }

  async messages(id: string, signal?: AbortSignal): Promise<HistoryEntry[]> {
    const rows: NativeHistoryRow[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const query = new URLSearchParams({ limit: '200', ...(cursor ? { cursor } : { order: 'asc' }) })
      const page: { data: NativeHistoryRow[]; cursor: { next?: string } } = await this.request(
        this.sessionPath(id) + '/message?' + query,
        'GET',
        undefined,
        signal
      )
      if (!Array.isArray(page.data) || !page.cursor) throw new Error('OpenCode returned an invalid history page')
      rows.push(...page.data)
      cursor = page.cursor.next
      if (cursor && seen.has(cursor)) throw new Error('OpenCode repeated a history cursor')
      if (cursor) seen.add(cursor)
    } while (cursor)
    return projectHistory(rows)
  }

  prompt(id: string, body: NativePrompt, signal?: AbortSignal) {
    return this.request(this.sessionPath(id) + '/prompt', 'POST', body, signal)
  }

  synthetic(id: string, body: Omit<NativePrompt, 'files'> & { description?: string }, signal?: AbortSignal) {
    return this.request(this.sessionPath(id) + '/synthetic', 'POST', body, signal)
  }

  switchAgent(id: string, agent: string, signal?: AbortSignal) {
    return this.request<void>(this.sessionPath(id) + '/agent', 'POST', { agent }, signal)
  }

  switchModel(id: string, model: { providerID: string; id: string; variant?: string }, signal?: AbortSignal) {
    return this.request<void>(this.sessionPath(id) + '/model', 'POST', { model }, signal)
  }

  interrupt(id: string, signal?: AbortSignal) {
    return this.request(this.sessionPath(id) + '/interrupt', 'POST', undefined, signal)
  }

  setInstructions(id: string, key: string, value: string, signal?: AbortSignal) {
    return this.request(
      '/api/experimental/session/' + encodeURIComponent(id) + '/instructions/entries/' + encodeURIComponent(key),
      'PUT',
      { value },
      signal
    )
  }

  async inbox(id: string, signal?: AbortSignal) {
    const { data } = await this.request<{
      data: Array<{
        id: string
        type?: string
        payload?: { text?: string; metadata?: Record<string, unknown> }
      }>
    }>(this.sessionPath(id) + '/inbox', 'GET', undefined, signal)
    return data
  }

  async permissions(signal?: AbortSignal) {
    const { data } = await this.request<{ data: NativePermission[] }>(
      '/api/permission/request',
      'GET',
      undefined,
      signal
    )
    return data
  }

  replyPermission(
    id: string,
    rid: string,
    decision: 'once' | 'always' | 'reject',
    message?: string,
    signal?: AbortSignal
  ) {
    return this.request<void>(
      this.sessionPath(id) + '/permission/' + encodeURIComponent(rid) + '/reply',
      'POST',
      { decision, message },
      signal
    )
  }

  async forms(signal?: AbortSignal) {
    const { data } = await this.request<{ data: NativeForm[] }>('/api/form', 'GET', undefined, signal)
    return data
  }

  replyForm(id: string, fid: string, answer: Record<string, string | string[]>, signal?: AbortSignal) {
    return this.request<void>(
      this.sessionPath(id) + '/form/' + encodeURIComponent(fid) + '/reply',
      'POST',
      { answer },
      signal
    )
  }

  cancelForm(id: string, fid: string, signal?: AbortSignal) {
    return this.request<void>(this.sessionPath(id) + '/form/' + encodeURIComponent(fid), 'DELETE', undefined, signal)
  }

  async fork(id: string, before?: string, signal?: AbortSignal) {
    const { data } = await this.request<{ data: NativeSession }>(
      this.sessionPath(id) + '/fork',
      'POST',
      { before },
      signal
    )
    return data
  }

  async revert(id: string, messageID: string, signal?: AbortSignal) {
    await this.request(this.sessionPath(id) + '/revert/stage', 'POST', { messageID, files: false }, signal)
    await this.request(this.sessionPath(id) + '/revert/commit', 'POST', undefined, signal)
  }

  waitForIdle(id: string, signal?: AbortSignal) {
    return this.request<void>(
      '/api/experimental/session/' + encodeURIComponent(id) + '/wait',
      'POST',
      undefined,
      signal
    )
  }

  async subagentJobs(id: string, signal?: AbortSignal) {
    const { data } = await this.request<{ data: SubagentJob[] }>(
      '/api/experimental/job?' + new URLSearchParams({ sessionID: id, kind: 'subagent' }),
      'GET',
      undefined,
      signal
    )
    return data
  }

  cancelJob(id: string, signal?: AbortSignal) {
    return this.request<void>('/api/experimental/job/' + encodeURIComponent(id) + '/cancel', 'POST', undefined, signal)
  }

  async exportSession(id: string, signal?: AbortSignal) {
    const { data } = await this.request<{ data: { info: NativeSession; messages: NativeHistoryRow[] } }>(
      '/api/experimental/session/' + encodeURIComponent(id) + '/export',
      'GET',
      undefined,
      signal
    )
    return data
  }

  async importSession(info: NativeSession, messages: NativeHistoryRow[], signal?: AbortSignal) {
    const { data } = await this.request<{ data: NativeSession }>(
      '/api/experimental/session/import',
      'POST',
      { info, messages, location: { directory: this.directory } },
      signal
    )
    return data
  }

  async *events(signal: AbortSignal): AsyncGenerator<OpenCodeEvent> {
    const handshake = new AbortController()
    const timer = setTimeout(() => handshake.abort(new Error('OpenCode event handshake timed out')), 15_000)
    const streamSignal = AbortSignal.any([signal, handshake.signal])
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const response = await fetch(`${this.url}/api/event`, {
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
