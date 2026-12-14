import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'

import { isRoutableApiRequest } from '@shared/clientConnections'
import { listenOnLoopback } from '@shared/utils/loopbackServer'
import {
  MODEL_DAILY_QUOTA_ERROR_HEADER,
  MODEL_DAILY_TURN_INLINE_MODE,
  MODEL_DAILY_TURN_MODE_HEADER
} from '@shared/utils/modelDailyQuotaTurn'
import { stableHash } from '@shared/utils/stableHash'

import { managedApiFetch } from '../../../modelTransport/apiFetch'
import { modelApiTransport } from '../../../modelTransport/transport'
import { OpenCodeDailyQuota } from './dailyQuota'
import { ToolArgumentAuditScope, type ToolArgumentWireAudit } from './toolArgumentAudit'
import { ToolInputProgress } from './toolInputProgress'
import { OpenCodeUsageObserver } from './usageObservation'

export type TransportEvent = (operationId: string | undefined, event: string, details: Record<string, unknown>) => void

type CacheSession = { sessionId: string; modelId: string }
const unsupportedKeys = new Set<string>()

function withPromptCacheKey(body: Buffer, key: string) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)
    const json: unknown = JSON.parse(text)
    if (!json || typeof json !== 'object' || Array.isArray(json) || Object.hasOwn(json, 'prompt_cache_key')) return body
    // Splice only the new field. Reserializing would change large integers and escape sequences.
    const end = body.lastIndexOf('}')
    const field = `${Object.keys(json).length ? ',' : ''}"prompt_cache_key":"${key}"`
    return Buffer.concat([body.subarray(0, end), Buffer.from(field), body.subarray(end)])
  } catch {
    return body
  }
}

function rememberUnsupportedKey(scope: string, error: string) {
  // Inspect the error only. A diagnostic echo of the request is not a rejection of the key.
  let detail = error
  try {
    const parsed = JSON.parse(error)
    detail = JSON.stringify(parsed?.error ?? parsed?.detail ?? parsed?.message ?? '')
  } catch {
    // Some upstreams return plain text.
  }
  if (
    !/\bprompt_cache_key\b/i.test(detail) ||
    !/(?:unknown|unrecognized|unsupported|unexpected|not (?:supported|allowed|permitted)|extra_forbidden|does not support)/i.test(
      detail
    )
  )
    return
  if (unsupportedKeys.size >= 512) unsupportedKeys.delete(unsupportedKeys.values().next().value!)
  unsupportedKeys.add(scope)
}

/** Local forwarding: native SDK keeps its protocol/Agent loop.
 * Reuses Zen's proxy-aware fetch and attaches per-turn diagnostics without
 * restarting OpenCode or writing provider credentials into project files.
 */
export async function createOpenCodeGateway(
  baseURL: string,
  record: TransportEvent,
  dailyModel?: string,
  session?: CacheSession
) {
  const target = new URL(baseURL)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password)
    throw new Error('Unsupported new assistant Provider address')
  const token = randomBytes(32).toString('hex')
  const affinity = session ? 'zen-' + stableHash(session.sessionId + '|' + session.modelId) : undefined
  const scope = session ? JSON.stringify([target.origin, session.modelId]) : undefined
  const key = session
    ? 'zen-' +
      createHash('sha256')
        .update(JSON.stringify([session.sessionId, session.modelId, target.origin]))
        .digest('hex')
        .slice(0, 32)
    : undefined
  const active = new Set<AbortController>()
  const activePermits = new Map<string, number>()
  const deferredClosers = new Map<string, () => Promise<unknown>>()
  const quota = dailyModel
    ? new OpenCodeDailyQuota(baseURL, dailyModel, (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        return isRoutableApiRequest(url, init?.method) ? managedApiFetch(input, init) : fetch(input, init)
      })
    : undefined
  let operationId: string | undefined
  const newAudit = (id: string | undefined): ToolArgumentAuditScope =>
    new ToolArgumentAuditScope((event, details) => emit(id, event, details))
  let audit: ToolArgumentAuditScope
  let taskId = `task_${randomUUID()}`
  const emit = (id: string | undefined, event: string, details: Record<string, unknown>) => {
    try {
      record(id, event, details)
    } catch {
      /* Diagnostic failures never break generation. */
    }
  }
  audit = newAudit(undefined)
  const server = createServer(async (req, res) => {
    if (req.headers['x-zen-runtime-token'] !== token) {
      res.writeHead(401).end()
      return
    }
    const controller = new AbortController()
    active.add(controller)
    const id = operationId
    const transportRequestId = randomUUID()
    const toolAudit = audit.wire(transportRequestId)
    const transport = (event: string, details: Record<string, unknown>) =>
      emit(id, event, { transportRequestId, ...details })
    const requestTaskId = taskId
    let started = Date.now()
    const phase = 'provider'
    let upstreamStatus: number | undefined
    let activePermit: string | undefined
    let usageObserver: OpenCodeUsageObserver | undefined
    let bodyComplete = false
    let receivedBytes = 0
    let lastDataAt: string | undefined
    let lastForwardedAt: string | undefined
    let toolInputCharacters = 0
    let lastToolInputAt: string | undefined
    const activity = () => ({ receivedBytes, lastDataAt, lastForwardedAt, toolInputCharacters, lastToolInputAt })
    const upstream = new URL(req.url || '/', target.origin)
    const requestUrl = `${upstream.origin}${upstream.pathname}`
    if (upstream.origin !== target.origin || !upstream.pathname.startsWith(target.pathname.replace(/\/$/, '') + '/')) {
      if (activePermit) {
        const remaining = (activePermits.get(activePermit) ?? 1) - 1
        if (remaining > 0) {
          activePermits.set(activePermit, remaining)
        } else {
          activePermits.delete(activePermit)
          const closeDeferred = deferredClosers.get(activePermit)
          if (closeDeferred) {
            deferredClosers.delete(activePermit)
            void closeDeferred()
          }
        }
      }
      active.delete(controller)
      res.writeHead(400).end()
      return
    }
    const abort = () => {
      if (!res.writableFinished) controller.abort('Native client disconnected')
    }
    req.once('aborted', abort)
    res.once('close', abort)
    try {
      const headers = new Headers()
      for (const [name, value] of Object.entries(req.headers)) {
        if (
          [
            'host',
            'connection',
            'content-length',
            'transfer-encoding',
            'x-zen-runtime-token',
            'x-zen-model-turn',
            'x-zen-model-turn-mode',
            'x-zen-task-id',
            'x-zen-session-id',
            'x-zen-diagnostic-operation'
          ].includes(name) ||
          value === undefined
        )
          continue
        headers.set(name, Array.isArray(value) ? value.join(', ') : value)
      }
      if (affinity) headers.set('X-Zen-Session-Id', affinity)
      if (id) headers.set('X-Zen-Diagnostic-Operation', id)
      headers.set('X-Zen-Task-Id', requestTaskId)
      const permit = await quota?.getPermit(headers, controller.signal)
      if (permit) {
        activePermit = permit
        activePermits.set(permit, (activePermits.get(permit) ?? 0) + 1)
        headers.set('X-Zen-Model-Turn', permit)
        headers.set(MODEL_DAILY_TURN_MODE_HEADER, MODEL_DAILY_TURN_INLINE_MODE)
      }
      started = Date.now()
      transport('request-started', {
        runtime: 'opencode',
        url: upstream.href,
        method: req.method,
        contentEncoding: headers.get('content-encoding') || 'identity'
      })
      let body = req.method === 'GET' || req.method === 'HEAD' ? undefined : boundedBody(req, toolAudit)
      let injected = false
      if (
        key &&
        scope &&
        !unsupportedKeys.has(scope) &&
        body &&
        req.method === 'POST' &&
        /^\/v1\/(?:responses|chat\/completions)\/?$/.test(upstream.pathname) &&
        headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json' &&
        !headers.has('content-encoding')
      ) {
        const original = await buffer(body)
        const payload = withPromptCacheKey(original, key)
        injected = payload !== original
        body = Readable.from([payload])
      }
      const response = await modelApiTransport.fetch(
        upstream,
        {
          method: req.method,
          headers,
          ...(!body ? {} : { body: Readable.toWeb(body), duplex: 'half' as const }),
          signal: controller.signal,
          redirect: 'manual'
        } as RequestInit,
        (event, details) => transport(event, { runtime: 'opencode', ...details })
      )
      const requestId = response.headers.get('x-oneapi-request-id') || response.headers.get('x-request-id')
      toolAudit.headers(requestId)
      upstreamStatus = response.status
      const toolInput = new ToolInputProgress()
      usageObserver = new OpenCodeUsageObserver(response.headers.get('content-type') ?? '', (body) => {
        if (!response.ok) return
        toolAudit.frame(body)
        const characters = toolInput.characters(body)
        if (!characters) return
        toolInputCharacters += characters
        lastToolInputAt = new Date().toISOString()
        // The gateway also measures argument growth at the provider boundary. This control
        // signal observes their growth without changing its execution loop.
        transport('tool-input-progress', { runtime: 'opencode', requestId, characters, ...activity() })
      })
      transport('headers-received', {
        runtime: 'opencode',
        url: upstream.href,
        status: response.status,
        requestId,
        traceId: response.headers.get('x-zen-trace-id'),
        gateway: Boolean(response.headers.get('x-oneapi-request-id')),
        durationMs: Date.now() - started
      })
      res.statusCode = response.status
      response.headers.forEach((value, name) => {
        // fetch already decoded gzip; preserve body bytes, not stale encoding.
        if (!['connection', 'transfer-encoding', 'content-length', 'content-encoding', 'set-cookie'].includes(name))
          if (!(name === 'location' && response.status >= 300 && response.status < 400))
            // Do not let the native client's automatic redirect escape this
            // authenticated bridge and carry custom headers to another origin.
            res.setHeader(name, value)
      })
      res.flushHeaders()
      if (response.body) {
        let rejection = ''
        let firstBytes = true
        for await (const chunk of Readable.fromWeb(response.body as any)) {
          if (injected && response.status === 400 && rejection.length < 16384)
            rejection += chunk.subarray(0, 16384 - rejection.length).toString('utf8')
          receivedBytes += chunk.length
          lastDataAt = new Date().toISOString()
          if (firstBytes) {
            firstBytes = false
            transport('first-bytes', { runtime: 'opencode', requestId, durationMs: Date.now() - started })
          }
          try {
            usageObserver.push(chunk)
          } catch {
            /* Observation cannot interrupt forwarding. */
          }
          if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal })
          lastForwardedAt = new Date().toISOString()
          // Keep the in-memory last-byte timestamp exact. The process layer
          // throttles persisted observations; bytes alone never reset a deadline.
          transport('body-progress', { runtime: 'opencode', requestId, ...activity() })
        }
        if (scope && rejection) rememberUnsupportedKey(scope, rejection)
      }
      res.end()
      bodyComplete = true
      transport('body-complete', {
        runtime: 'opencode',
        status: response.status,
        durationMs: Date.now() - started,
        ...activity()
      })
      const quotaError = response.headers.get(MODEL_DAILY_QUOTA_ERROR_HEADER)
      if (
        !response.ok &&
        quotaError &&
        /^model_daily_(token_limit_(exceeded|pending)|turn_invalid|quota_unavailable)$/.test(quotaError)
      ) {
        if (quotaError === 'model_daily_turn_invalid') {
          quota?.invalidate(activePermit)
        }
        transport('quota-refused', {
          runtime: 'opencode',
          phase,
          url: requestUrl,
          status: response.status,
          receivedResponse: true,
          error: { code: quotaError },
          durationMs: Date.now() - started
        })
      }
    } catch (error) {
      transport(controller.signal.aborted ? 'cancelled' : 'failed', {
        runtime: 'opencode',
        phase,
        error,
        url: requestUrl,
        receivedResponse: upstreamStatus !== undefined,
        ...(upstreamStatus !== undefined ? { status: upstreamStatus } : {}),
        durationMs: Date.now() - started,
        ...activity()
      })
      if (!res.headersSent) res.writeHead(502).end('Zen AI could not connect to the model service')
      else res.destroy()
    } finally {
      try {
        if (phase === 'provider') {
          const observation = usageObserver?.finish(bodyComplete) ?? { usage: {}, format: 'unknown', complete: false }
          toolAudit.finish(observation.complete)
          emit(id, 'usage-observed', observation)
        }
      } catch {
        /* Observations must not interrupt transport cleanup. */
      }
      if (activePermit) {
        const remaining = (activePermits.get(activePermit) ?? 1) - 1
        if (remaining > 0) {
          activePermits.set(activePermit, remaining)
        } else {
          activePermits.delete(activePermit)
          const closeDeferred = deferredClosers.get(activePermit)
          if (closeDeferred) {
            deferredClosers.delete(activePermit)
            void closeDeferred()
          }
        }
      }
      active.delete(controller)
      req.off('aborted', abort)
      res.off('close', abort)
    }
  })
  const port = await listenOnLoopback(server)
  return {
    baseURL: `http://127.0.0.1:${port}${target.pathname.replace(/\/$/, '')}`,
    token,
    finishTurn: () => {
      if (!quota) return Promise.resolve(undefined)
      const current = quota.currentPermit
      if (current && (activePermits.get(current) ?? 0) > 0) {
        const closeDeferred = quota.detachForDeferredClose()
        if (closeDeferred) {
          deferredClosers.set(current, closeDeferred)
          return Promise.resolve(undefined)
        }
      }
      return quota.finish()
    },
    observeNativeToolArguments: (toolCallId: string, toolName: string, input: unknown, nativeToolCallId?: string) =>
      audit.native(toolCallId, toolName, input, nativeToolCallId),
    observeNestedToolArguments: (parentToolCallId: string, index: number, toolName: string, input: unknown) =>
      audit.nativeNested(parentToolCallId, index, toolName, input),
    observeExecutionArguments: (toolName: string, input: unknown, requestId: string) =>
      audit.execution(toolName, input, requestId),
    setOperation: (value: string | undefined) => {
      if (operationId !== value) audit = newAudit(value)
      operationId = value
      taskId = value || `task_${randomUUID()}`
    },
    stop: () => {
      for (const closeDeferred of deferredClosers.values()) void closeDeferred()
      deferredClosers.clear()
      void quota?.finish()
      for (const controller of active) controller.abort('Runtime stopped')
      server.closeAllConnections()
      server.close()
    }
  }
}

function boundedBody(req: IncomingMessage, audit: ToolArgumentWireAudit): Readable {
  return Readable.from(
    (async function* () {
      let bytes = 0
      let complete = false
      try {
        for await (const chunk of req) {
          bytes += chunk.length
          if (bytes > 64 * 1024 * 1024) throw new Error('New assistant request exceeded 64 MiB safety limit')
          audit.request(chunk)
          yield chunk
        }
        complete = true
      } finally {
        audit.requestFinished(complete)
      }
    })()
  )
}
