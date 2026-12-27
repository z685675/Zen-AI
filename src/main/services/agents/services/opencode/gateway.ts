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

import { assertCurrent } from '../../../accountScope'
import { managedApiFetch } from '../../../modelTransport/apiFetch'
import { modelApiTransport } from '../../../modelTransport/transport'
import { VisionOcrError } from '../../../vision/visionOcrError'
import type { VisionOcrCredentials, VisionTurnRunner } from '../../../vision/visionOcrService'
import type { TurnContext } from '../../turnContext'
import { OpenCodeDailyQuota } from './dailyQuota'
import { type GatewayBinding, matchEndpoint, upstreamHeaders } from './runtimeSecrets'
import { ToolArgumentAuditScope, type ToolArgumentWireAudit } from './toolArgumentAudit'
import { ToolInputProgress } from './toolInputProgress'
import { TurnClose } from './turnClose'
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
export type GatewayOptions = {
  previewDirectory?: string
  binding: GatewayBinding
  approvedModels?: readonly string[]
  record: TransportEvent
  dailyModel?: string
  session?: CacheSession
  visionCredentials?: () => VisionOcrCredentials | undefined
}
export async function createOpenCodeGateway({
  binding,
  previewDirectory,
  approvedModels,
  record,
  dailyModel,
  session,
  visionCredentials
}: GatewayOptions) {
  const { baseURL } = binding
  assertCurrent(binding.scope)
  const target = new URL(baseURL)
  if (
    !['http:', 'https:'].includes(target.protocol) ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  )
    throw new Error('Unsupported new assistant Provider address')
  const previewToken = randomBytes(32).toString('hex')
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
  type Round = {
    ctx: TurnContext
    close: TurnClose
    active: Set<AbortController>
    quotas: Map<string, OpenCodeDailyQuota>
  }
  let current: Round | undefined
  const pendingCloses = new Set<TurnClose>()
  const beginTurn = (ctx: TurnContext) => {
    assertCurrent(binding.scope)
    assertCurrent(ctx.scope)
    ctx.signal.throwIfAborted()
    if (
      stopped ||
      current?.close.open ||
      ctx.scope.ownerKey !== binding.scope.ownerKey ||
      ctx.scope.sessionId !== binding.scope.sessionId ||
      ctx.sessionId !== binding.scope.sessionId ||
      ctx.deadlineAt <= Date.now()
    )
      throw Error('Invalid gateway turn')
    const active = new Set<AbortController>()
    const close = new TurnClose(
      ctx.turnId,
      (reason) => {
        for (const controller of active) controller.abort(reason)
        active.clear()
      },
      ctx.deadlineAt
    )
    const abort = () => close.abort('Cancelled')
    ctx.signal.addEventListener('abort', abort, { once: true })
    const deadline = setTimeout(abort, Math.min(2147483647, ctx.deadlineAt - Date.now()))
    deadline.unref()
    turnGeneration++
    visionTurnOpen = false
    current = { ctx, close, active, quotas: new Map() }
    pendingCloses.add(close)
    const diagnosticId = operationId
    void close.done.then((report) => {
      for (const controller of active) controller.abort('Turn closed')
      active.clear()
      if (report.items.length)
        emit(diagnosticId, 'quota-close-complete', {
          turnId: report.turnId,
          states: report.items.map((item) => item.state)
        })
      clearTimeout(deadline)
      ctx.signal.removeEventListener('abort', abort)
      pendingCloses.delete(close)
    })
    return close
  }
  const check = (round: Round) => {
    assertCurrent(round.ctx.scope)
    if (
      stopped ||
      round !== current ||
      !round.close.open ||
      round.ctx.signal.aborted ||
      Date.now() >= round.ctx.deadlineAt
    )
      throw Error('Expired turn')
  }
  let turnGeneration = 0
  let visionTurnOpen = false
  let visionAdmission = new AbortController()
  let stopped = false
  const quotaFetch: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return isRoutableApiRequest(url, init?.method) ? managedApiFetch(input, init) : fetch(input, init)
  }
  const acquirePermit = async (round: Round, headers: Headers, signal: AbortSignal, quotaModel = dailyModel) => {
    check(round)
    signal.throwIfAborted()
    const quotas = round.quotas
    const key =
      headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
      headers.get('x-api-key') ||
      headers.get('x-goog-api-key')
    if (!quotaModel || !key) return {}
    const scope = quotaModel + ':' + createHash('sha256').update(key).digest('hex')
    let quota = quotas.get(scope)
    if (!quota) {
      quota = new OpenCodeDailyQuota(baseURL, quotaModel, quotaFetch)
      quotas.set(scope, quota)
    }
    const pending = quota.getPermit(headers, signal)
    const allocated = quota.currentPermit
    const release = allocated
      ? round.close.retain(allocated, () => (quota.currentPermit === allocated ? quota.detachReceipt() : undefined))
      : undefined
    try {
      const permit = await pending
      if (permit) {
        headers.set('X-Zen-Model-Turn', permit)
        headers.set(MODEL_DAILY_TURN_MODE_HEADER, MODEL_DAILY_TURN_INLINE_MODE)
      }
      return { quota, permit, release }
    } catch (error) {
      release?.()
      throw error
    }
  }
  const finishTurn = async (reason: Parameters<TurnClose['finish']>[0] = 'success', waitMs?: number) =>
    current?.close.finish(reason, waitMs)
  const waitForPendingQuotaCloses = (ms: number) =>
    Promise.all([...pendingCloses].filter((c) => !c.open).map((c) => c.wait(ms)))
  const blockVisionTurn = (generation: number, admission: AbortController) => {
    if (generation === turnGeneration) visionTurnOpen = false
    admission.abort(new VisionOcrError('turn_invalid'))
  }
  const captureVisionTurn = (): VisionTurnRunner => {
    const generation = turnGeneration
    const admission = visionAdmission
    return async (key, externalSignal, run) => {
      const round = current
      if (!round || !round.close.open || stopped || !visionTurnOpen || generation !== turnGeneration)
        throw new VisionOcrError('turn_invalid')
      const controller = new AbortController()
      round.active.add(controller)
      const signal = AbortSignal.any([controller.signal, externalSignal, admission.signal])
      let release: (() => void) | undefined
      try {
        const credentials = new Headers({ Authorization: `Bearer ${key}` })
        const result = await acquirePermit(round, credentials, signal)
        release = result.release
        check(round)
        const headers = new Headers()
        for (const name of ['X-Zen-Model-Turn', MODEL_DAILY_TURN_MODE_HEADER]) {
          const value = credentials.get(name)
          if (value) headers.set(name, value)
        }
        signal.throwIfAborted()
        return await run(headers, signal)
      } catch (error) {
        if (
          error instanceof VisionOcrError &&
          ['turn_invalid', 'daily_quota_exhausted', 'quota_unavailable'].includes(error.code)
        ) {
          blockVisionTurn(generation, admission)
        }
        throw error
      } finally {
        release?.()
        round.active.delete(controller)
      }
    }
  }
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
    const round = current
    try {
      assertCurrent(binding.scope)
    } catch {
      res.writeHead(401).end()
      return
    }
    if (req.url?.startsWith('/zen-preview') || req.headers['x-zen-preview'] !== undefined) {
      if (
        req.url !== '/zen-preview' ||
        !round ||
        !previewDirectory ||
        req.method !== 'POST' ||
        req.headers['x-zen-preview'] !== previewToken
      ) {
        res.writeHead(401).end()
        return
      }
      try {
        check(round)
        const chunks: Buffer[] = []
        let size = 0
        for await (const piece of req) {
          size += piece.length
          if (size > 131072) throw Error('Oversize preview request')
          chunks.push(piece)
        }
        const list = JSON.parse(Buffer.concat(chunks).toString())
        if (!Array.isArray(list) || list.length > 256) throw Error('Invalid preview batch')
        const { reconcilePreview } = await import('../../imagePreviews')
        check(round)
        const answer = await Promise.all(list.map((e) => reconcilePreview(previewDirectory, round.ctx, e)))
        check(round)
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer))
      } catch {
        res.writeHead(400).end()
      }
      return
    }
    if (!round || !round.close.open || stopped || req.headers['x-zen-runtime-token'] !== token) {
      res.writeHead(401).end()
      return
    }
    const controller = new AbortController()
    round.active.add(controller)
    const id = operationId
    const transportRequestId = randomUUID()
    const toolAudit = audit.wire(transportRequestId)
    const transport = (event: string, details: Record<string, unknown>) =>
      emit(id, event, { transportRequestId, ...details })
    const requestTaskId = taskId
    const requestVisionGeneration = turnGeneration
    const requestVisionAdmission = visionAdmission
    let started = Date.now()
    const phase = 'provider'
    let upstreamStatus: number | undefined
    let release: (() => void) | undefined
    let activePermit: string | undefined
    let usageObserver: OpenCodeUsageObserver | undefined
    let bodyComplete = false
    let receivedBytes = 0
    let lastDataAt: string | undefined
    let lastForwardedAt: string | undefined
    let toolInputCharacters = 0
    let lastToolInputAt: string | undefined
    const activity = () => ({ receivedBytes, lastDataAt, lastForwardedAt, toolInputCharacters, lastToolInputAt })
    let upstream: URL
    try {
      upstream = new URL(req.url || '/', target.origin)
      if (req.method !== 'POST' || !matchEndpoint(binding, target, upstream) || req.headers['content-encoding'])
        throw Error('Unexpected provider endpoint')
    } catch {
      round.active.delete(controller)
      res.writeHead(400).end()
      return
    }
    const requestUrl = upstream.origin + upstream.pathname
    const abort = () => {
      if (!res.writableFinished) controller.abort('Native client disconnected')
    }
    const stopReading = () => {
      if (!req.complete) req.destroy()
    }
    controller.signal.addEventListener('abort', stopReading, { once: true })
    req.once('aborted', abort)
    res.once('close', abort)
    try {
      assertCurrent(binding.scope)
      const headers = upstreamHeaders(binding, req, visionCredentials?.()?.current().key)
      if (affinity) headers.set('X-Zen-Session-Id', affinity)
      if (id) headers.set('X-Zen-Diagnostic-Operation', id)
      headers.set('X-Zen-Task-Id', requestTaskId)
      let payload: Buffer = await buffer(boundedBody(req, toolAudit))
      let quotaModel = dailyModel
      if (dailyModel) {
        const model = payload.length ? JSON.parse(payload.toString('utf8')).model : undefined
        if (binding.protocol !== 'google' && model !== binding.model && !approvedModels?.includes(model)) {
          res.writeHead(400).end('Unapproved model')
          return
        }
        if (binding.protocol !== 'google') quotaModel = model
      }
      assertCurrent(binding.scope)
      controller.signal.throwIfAborted()
      const { quota, permit, release: done } = await acquirePermit(round, headers, controller.signal, quotaModel)
      release = done
      check(round)
      activePermit = permit
      started = Date.now()
      transport('request-started', {
        runtime: 'opencode',
        url: requestUrl,
        method: req.method,
        contentEncoding: headers.get('content-encoding') || 'identity'
      })
      let injected = false
      if (
        key &&
        scope &&
        !unsupportedKeys.has(scope) &&
        ['openai', 'openai-compatible'].includes(binding.protocol) &&
        headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
      ) {
        const original = payload
        payload = withPromptCacheKey(original, key)
        injected = payload !== original
      }
      assertCurrent(binding.scope)
      controller.signal.throwIfAborted()
      const body = Readable.from([payload])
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
        url: requestUrl,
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
        blockVisionTurn(requestVisionGeneration, requestVisionAdmission)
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
      release?.()
      round.active.delete(controller)
      controller.signal.removeEventListener('abort', stopReading)
      req.off('aborted', abort)
      res.off('close', abort)
    }
  })
  const port = await listenOnLoopback(server)
  return {
    previewBridge: previewDirectory
      ? { url: 'http://127.0.0.1:' + port + '/zen-preview', token: previewToken }
      : undefined,
    baseURL: `http://127.0.0.1:${port}${target.pathname.replace(/\/$/, '')}`,
    token,
    beginTurn,
    finishTurn,
    waitForPendingQuotaCloses,
    captureVisionTurn,
    beginVisionTurn: () => {
      turnGeneration++
      visionTurnOpen = true
      visionAdmission = new AbortController()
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
      stopped = true
      for (const close of pendingCloses) void close.finish('stop', 0)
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
