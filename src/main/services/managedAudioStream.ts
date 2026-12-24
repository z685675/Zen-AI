import type { IncomingMessage } from 'node:http'

import { AUDIO_STREAM_MAX_FRAME_BYTES } from '@shared/audio/pcmFrameBuffer'
import type { NormalizedSentence } from '@shared/audio/transcriptReducer'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import type {
  AudioStreamChunkPayload,
  AudioStreamClientEvent,
  AudioStreamStartRequest,
  AudioStreamStartResponse
} from '@shared/managedAudio'
import WebSocket, { type ClientOptions } from 'ws'
import * as z from 'zod'

import {
  type ManagedWebSocketOutcome,
  type ManagedWebSocketRoute,
  reportManagedWebSocketOutcome,
  resolveManagedWebSocketRoute
} from './modelTransport/apiFetch'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_UNEXPECTED_BODY_BYTES = 8 * 1024
const MAX_INFLIGHT_FRAMES = 16
const MAX_BUFFERED_AMOUNT_BYTES = 256 * 1024
const ACK_BATCH_INTERVAL = 4
const HANDSHAKE_TIMEOUT_MS = 8_000

const startRequestSchema = z
  .object({
    sessionId: z.string().regex(UUID_REGEX),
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
    language: z.string().trim().min(1).max(16).optional(),
    accountRevision: z.number().int().nonnegative().optional()
  })
  .strict()

export interface StreamOwner {
  readonly sessionId: string
  readonly webContentsId: number
  readonly frameGeneration: number
  readonly accountRevision: number
}

export interface StreamLifecycleTarget {
  readonly id: number
  once(event: 'destroyed' | 'render-process-gone', listener: () => void): void
  on(
    event: 'did-start-navigation',
    listener: (_event: unknown, _url: string, _isInPlace: boolean, isMainFrame: boolean) => void
  ): void
}

export interface ManagedAudioStreamDeps {
  readonly resolveRoute?: (service: 'audio-stream', signal?: AbortSignal) => Promise<ManagedWebSocketRoute>
  readonly reportOutcome?: (route: ManagedWebSocketRoute, outcome: ManagedWebSocketOutcome) => void
  readonly createWebSocket?: (url: string, options: ClientOptions) => WebSocket
  readonly allowInsecureTestUrl?: boolean
  readonly maxBufferedBytes?: number
  readonly maxInflightFrames?: number
}

interface ActiveStreamSession {
  readonly owner: StreamOwner
  readonly apiKey: string
  readonly language?: string
  readonly emit: (event: AudioStreamClientEvent) => void
  readonly abortController: AbortController
  route?: ManagedWebSocketRoute
  ws?: WebSocket
  upgraded: boolean
  ready: boolean
  stopped: boolean
  closed: boolean
  cancelled: boolean
  lastSeq: number
  ackedSeq: number
  unackedCount: number
  sinceLastAck: number
}

function sanitizeMessage(raw: string | undefined, apiKey: string): string | undefined {
  if (!raw) return undefined
  const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 240)
  if (!clean) return undefined
  return apiKey ? clean.split(apiKey).join('[redacted]') : clean
}

function ownersMatch(a: StreamOwner, b: StreamOwner): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.webContentsId === b.webContentsId &&
    a.frameGeneration === b.frameGeneration &&
    a.accountRevision === b.accountRevision
  )
}

function readBoundedIncomingMessage(res: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    res.on('data', (chunk: Buffer) => {
      if (done) return
      const remaining = maxBytes - total
      if (remaining <= 0) {
        res.destroy()
        finish()
        return
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      chunks.push(slice)
      total += slice.length
      if (total >= maxBytes) {
        res.destroy()
        finish()
      }
    })
    res.once('end', finish)
    res.once('error', finish)
    res.once('close', finish)
  })
}

export class ManagedAudioStreamManager {
  private readonly resolveRoute: (service: 'audio-stream', signal?: AbortSignal) => Promise<ManagedWebSocketRoute>
  private readonly reportOutcome: (route: ManagedWebSocketRoute, outcome: ManagedWebSocketOutcome) => void
  private readonly createWebSocket: (url: string, options: ClientOptions) => WebSocket
  private readonly allowInsecureTestUrl: boolean
  private readonly maxBufferedBytes: number
  private readonly maxInflightFrames: number

  private readonly sessions = new Map<string, ActiveStreamSession>()
  private readonly attachedWebContents = new Set<number>()
  private readonly frameGenerations = new Map<number, number>()

  constructor(deps: ManagedAudioStreamDeps = {}) {
    this.resolveRoute = deps.resolveRoute ?? resolveManagedWebSocketRoute
    this.reportOutcome = deps.reportOutcome ?? reportManagedWebSocketOutcome
    this.createWebSocket = deps.createWebSocket ?? ((url, options) => new WebSocket(url, options))
    this.allowInsecureTestUrl = Boolean(deps.allowInsecureTestUrl)
    this.maxBufferedBytes = deps.maxBufferedBytes ?? MAX_BUFFERED_AMOUNT_BYTES
    this.maxInflightFrames = deps.maxInflightFrames ?? MAX_INFLIGHT_FRAMES
  }

  getFrameGeneration(webContentsId: number): number {
    return this.frameGenerations.get(webContentsId) ?? 0
  }

  bumpFrameGeneration(webContentsId: number): number {
    const next = this.getFrameGeneration(webContentsId) + 1
    this.frameGenerations.set(webContentsId, next)
    this.cancelAllForWebContents(webContentsId)
    return next
  }

  /**
   * Attaches destroyed / render-process-gone / main-frame navigation cleanup hooks once per webContents.
   */
  attachWebContentsLifecycle(target: StreamLifecycleTarget): void {
    if (this.attachedWebContents.has(target.id)) return
    this.attachedWebContents.add(target.id)
    const cleanup = () => {
      this.attachedWebContents.delete(target.id)
      this.frameGenerations.delete(target.id)
      this.cancelAllForWebContents(target.id)
    }
    target.once('destroyed', cleanup)
    target.once('render-process-gone', cleanup)
    target.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        this.bumpFrameGeneration(target.id)
      }
    })
  }

  async start(
    input: AudioStreamStartRequest | unknown,
    ownerBase: Omit<StreamOwner, 'sessionId' | 'accountRevision'>,
    emit: (event: AudioStreamClientEvent) => void
  ): Promise<AudioStreamStartResponse> {
    const parsed = startRequestSchema.safeParse(input)
    if (!parsed.success) {
      return { ok: false, code: 'invalid_request', message: 'Invalid audio stream start parameters' }
    }
    const req = parsed.data

    let validatedBase: URL
    try {
      validatedBase = new URL('/v1/audio/stream', req.baseURL)
    } catch {
      return { ok: false, code: 'invalid_request', message: 'Invalid gateway base URL' }
    }
    if (
      !this.allowInsecureTestUrl &&
      (validatedBase.protocol !== 'https:' ||
        !isZenManagedApiHost(validatedBase.href) ||
        validatedBase.username ||
        validatedBase.password)
    ) {
      return { ok: false, code: 'invalid_request', message: 'Untrusted audio stream gateway host' }
    }

    if (this.sessions.has(req.sessionId)) {
      return { ok: false, code: 'invalid_request', message: 'Duplicate stream sessionId' }
    }

    const owner: StreamOwner = {
      sessionId: req.sessionId,
      webContentsId: ownerBase.webContentsId,
      frameGeneration: ownerBase.frameGeneration,
      accountRevision: req.accountRevision ?? 0
    }

    const session: ActiveStreamSession = {
      owner,
      apiKey: req.apiKey,
      language: req.language,
      emit,
      abortController: new AbortController(),
      upgraded: false,
      ready: false,
      stopped: false,
      closed: false,
      cancelled: false,
      lastSeq: 0,
      ackedSeq: 0,
      unackedCount: 0,
      sinceLastAck: 0
    }
    this.sessions.set(owner.sessionId, session)

    // Launch route resolution + WebSocket connection asynchronously so start() returns immediately
    // and caller can cancel during handshake by sessionId.
    void this.connectSession(session)

    return { ok: true, sessionId: owner.sessionId }
  }

  private async connectSession(session: ActiveStreamSession): Promise<void> {
    let route: ManagedWebSocketRoute
    try {
      route = await this.resolveRoute('audio-stream', session.abortController.signal)
    } catch {
      if (session.cancelled || session.closed) return
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code: 'audio_stream_failed',
        message: 'Failed to resolve audio stream route',
        fallbackEligible: true
      })
      return
    }

    if (session.cancelled || session.closed) return

    try {
      const targetUrl = new URL(route.url)
      if (!this.allowInsecureTestUrl && targetUrl.protocol !== 'wss:') {
        throw new Error('Only wss:// protocol is permitted for audio stream')
      }
    } catch {
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code: 'invalid_request',
        message: 'Resolved audio stream URL is invalid',
        fallbackEligible: true
      })
      return
    }

    session.route = route

    let ws: WebSocket
    try {
      ws = this.createWebSocket(route.url, {
        followRedirects: false,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${session.apiKey}`
        }
      })
    } catch {
      if (session.cancelled || session.closed) return
      this.reportOutcome(route, 'network_error')
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code: 'audio_stream_failed',
        message: 'Failed to open audio stream socket',
        fallbackEligible: true
      })
      return
    }

    session.ws = ws
    let unexpectedResponseHandled = false

    ws.once('open', () => {
      if (session.cancelled || session.closed) {
        try {
          ws.close(1000, 'cancelled')
        } catch {
          ws.terminate()
        }
        return
      }
      session.upgraded = true
      this.reportOutcome(route, 'upgraded')

      const startMsg: Record<string, string> = { type: 'start' }
      if (session.language) {
        startMsg.language = session.language
      }
      try {
        ws.send(JSON.stringify(startMsg))
      } catch {
        this.terminateSession(session, {
          sessionId: session.owner.sessionId,
          type: 'error',
          code: 'audio_stream_failed',
          message: 'Failed to send start control frame',
          fallbackEligible: true
        })
      }
    })

    ws.once('unexpected-response', (_req, res) => {
      unexpectedResponseHandled = true
      void this.handleUnexpectedResponse(session, route, res)
    })

    ws.on('message', (data, isBinary) => {
      if (session.cancelled || session.closed || isBinary) return
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
      this.handleGatewayMessage(session, text)
    })

    ws.once('error', (err) => {
      if (unexpectedResponseHandled || session.cancelled || session.closed) return
      if (!session.upgraded) {
        this.reportOutcome(route, 'network_error')
      }
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code: 'audio_stream_failed',
        message: sanitizeMessage(err?.message, session.apiKey) ?? 'Audio stream connection error',
        fallbackEligible: true
      })
    })

    ws.once('close', (code, reasonBuf) => {
      if (unexpectedResponseHandled || session.cancelled || session.closed) {
        this.cleanupSession(session)
        return
      }
      const reason = sanitizeMessage(reasonBuf?.toString('utf8'), session.apiKey)
      this.cleanupSession(session)
      session.emit({
        sessionId: session.owner.sessionId,
        type: 'closed',
        code,
        reason
      })
    })
  }

  private async handleUnexpectedResponse(
    session: ActiveStreamSession,
    route: ManagedWebSocketRoute,
    res: IncomingMessage
  ): Promise<void> {
    const status = res.statusCode ?? 0
    const requestId = res.headers['x-oneapi-request-id']
    const hasRequestId = Boolean(
      typeof requestId === 'string' ? requestId.trim() : Array.isArray(requestId) && requestId.length > 0
    )
    const rawBody = await readBoundedIncomingMessage(res, MAX_UNEXPECTED_BODY_BYTES)
    if (session.cancelled || session.closed) {
      this.cleanupSession(session)
      return
    }

    let code = status === 401 || status === 403 ? 'unauthorized' : status === 429 ? 'rate_limit_exceeded' : 'audio_stream_failed'
    let message: string | undefined
    try {
      const parsed = JSON.parse(rawBody) as { error?: { code?: unknown; message?: unknown } }
      if (typeof parsed?.error?.code === 'string' && parsed.error.code.trim()) {
        code = parsed.error.code.trim()
      }
      if (typeof parsed?.error?.message === 'string') {
        message = sanitizeMessage(parsed.error.message, session.apiKey)
      }
    } catch {
      // Non-JSON proxy error page (e.g. Cloudflare 502/504)
    }

    // Strict route health isolation:
    // - Gateway HTTP response (has X-Oneapi-Request-Id or 4xx) -> NEVER penalizes route health
    // - Proxy 502/503/504 without X-Oneapi-Request-Id -> trigger probe_needed
    if (hasRequestId || (status >= 400 && status < 500)) {
      this.reportOutcome(route, 'gateway_http')
    } else if (status === 502 || status === 503 || status === 504) {
      this.reportOutcome(route, 'probe_needed')
    } else {
      this.reportOutcome(route, 'gateway_http')
    }

    const cacheUnavailable = code === 'audio_stream_disabled' || code === 'audio_stream_not_configured'
    this.terminateSession(session, {
      sessionId: session.owner.sessionId,
      type: 'error',
      code,
      message,
      httpStatus: status,
      cacheUnavailable,
      fallbackEligible: code !== 'unauthorized'
    })
  }

  private handleGatewayMessage(session: ActiveStreamSession, rawText: string): void {
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>
    } catch {
      return
    }
    const type = payload.type
    if (type === 'ready') {
      session.ready = true
      const maxDur =
        typeof payload.max_duration_seconds === 'number' && payload.max_duration_seconds > 0
          ? payload.max_duration_seconds
          : 60
      session.emit({
        sessionId: session.owner.sessionId,
        type: 'ready',
        maxDurationSeconds: maxDur
      })
      return
    }

    if (type === 'partial' || type === 'final') {
      const sentence = payload.sentence as NormalizedSentence | undefined
      if (sentence && typeof sentence.sentence_id === 'number' && typeof sentence.text === 'string') {
        session.emit({
          sessionId: session.owner.sessionId,
          type,
          sentence: {
            sentence_id: sentence.sentence_id,
            revision: typeof sentence.revision === 'number' ? sentence.revision : 1,
            begin_ms: typeof sentence.begin_ms === 'number' ? sentence.begin_ms : undefined,
            end_ms: typeof sentence.end_ms === 'number' ? sentence.end_ms : undefined,
            text: sentence.text,
            is_final: type === 'final' || Boolean(sentence.is_final)
          }
        })
      }
      return
    }

    if (type === 'done') {
      const text = typeof payload.text === 'string' ? payload.text : ''
      const complete = Boolean(payload.complete)
      const durationMs = typeof payload.duration_ms === 'number' ? payload.duration_ms : 0
      this.cleanupSession(session)
      session.emit({
        sessionId: session.owner.sessionId,
        type: 'done',
        text,
        complete,
        durationMs
      })
      return
    }

    if (type === 'error') {
      const code = typeof payload.code === 'string' && payload.code ? payload.code : 'audio_stream_failed'
      const message =
        typeof payload.message === 'string' ? sanitizeMessage(payload.message, session.apiKey) : undefined
      const cacheUnavailable = code === 'audio_stream_disabled' || code === 'audio_stream_not_configured'
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code,
        message,
        cacheUnavailable,
        fallbackEligible: true
      })
    }
  }

  sendChunk(payload: AudioStreamChunkPayload | unknown, owner: StreamOwner): boolean {
    if (!payload || typeof payload !== 'object') return false
    const p = payload as Partial<AudioStreamChunkPayload>
    if (typeof p.sessionId !== 'string' || typeof p.seq !== 'number' || !Number.isInteger(p.seq) || p.seq <= 0) {
      return false
    }
    const rawPcm: unknown = p.pcm
    const pcmBytes =
      rawPcm instanceof Uint8Array
        ? rawPcm
        : ArrayBuffer.isView(rawPcm)
          ? new Uint8Array(rawPcm.buffer, rawPcm.byteOffset, rawPcm.byteLength)
          : null
    if (!pcmBytes || pcmBytes.byteLength === 0 || pcmBytes.byteLength > AUDIO_STREAM_MAX_FRAME_BYTES) {
      return false
    }

    const session = this.sessions.get(p.sessionId)
    if (!session || !ownersMatch(session.owner, owner)) {
      return false
    }
    if (session.closed || session.cancelled || session.stopped || !session.ready || !session.ws) {
      return false
    }
    if (session.ws.readyState !== WebSocket.OPEN) {
      return false
    }
    // Enforce strictly monotonic seq
    if (p.seq !== session.lastSeq + 1) {
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code: 'invalid_request',
        message: 'Out-of-order audio chunk sequence',
        fallbackEligible: true
      })
      return false
    }

    // Backpressure check: never silently drop PCM frames and claim transcript is complete
    if (session.unackedCount >= this.maxInflightFrames || session.ws.bufferedAmount > this.maxBufferedBytes) {
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code: 'backpressure',
        message: 'Audio stream send buffer saturated; falling back to full transcription',
        fallbackEligible: true
      })
      return false
    }

    session.lastSeq = p.seq
    session.unackedCount++
    const seqNum = p.seq

    try {
      session.ws.send(Buffer.from(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength), (err) => {
        if (session.closed || session.cancelled) return
        if (err) {
          this.terminateSession(session, {
            sessionId: session.owner.sessionId,
            type: 'error',
            code: 'audio_stream_failed',
            message: 'Failed to transmit audio chunk',
            fallbackEligible: true
          })
          return
        }
        session.unackedCount = Math.max(0, session.unackedCount - 1)
        if (seqNum > session.ackedSeq) {
          session.ackedSeq = seqNum
        }
        session.sinceLastAck++
        if (session.sinceLastAck >= ACK_BATCH_INTERVAL || session.unackedCount === 0) {
          session.sinceLastAck = 0
          session.emit({
            sessionId: session.owner.sessionId,
            type: 'ack',
            ackedSeq: session.ackedSeq
          })
        }
      })
      return true
    } catch {
      this.terminateSession(session, {
        sessionId: session.owner.sessionId,
        type: 'error',
        code: 'audio_stream_failed',
        message: 'Failed to send audio chunk',
        fallbackEligible: true
      })
      return false
    }
  }

  stop(owner: StreamOwner): boolean {
    const session = this.sessions.get(owner.sessionId)
    if (!session || !ownersMatch(session.owner, owner)) return false
    if (session.closed || session.cancelled || session.stopped) return false
    session.stopped = true
    if (session.ws && session.ws.readyState === WebSocket.OPEN) {
      try {
        session.ws.send(JSON.stringify({ type: 'stop' }))
        return true
      } catch {
        this.terminateSession(session, {
          sessionId: session.owner.sessionId,
          type: 'error',
          code: 'audio_stream_failed',
          message: 'Failed to send stop control frame',
          fallbackEligible: true
        })
        return false
      }
    }
    return false
  }

  cancel(owner: StreamOwner): boolean {
    const session = this.sessions.get(owner.sessionId)
    if (!session || !ownersMatch(session.owner, owner)) return false
    this.cancelSessionInternal(session)
    return true
  }

  cancelAllForWebContents(webContentsId: number): void {
    for (const session of this.sessions.values()) {
      if (session.owner.webContentsId === webContentsId) {
        this.cancelSessionInternal(session)
      }
    }
  }

  getActiveSessionCount(): number {
    return this.sessions.size
  }

  private cancelSessionInternal(session: ActiveStreamSession): void {
    if (session.cancelled) return
    session.cancelled = true
    session.abortController.abort()
    if (session.ws) {
      try {
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.send(JSON.stringify({ type: 'cancel' }))
          session.ws.close(1000, 'cancelled')
        } else {
          session.ws.terminate()
        }
      } catch {
        try {
          session.ws.terminate()
        } catch {
          // ignore
        }
      }
    }
    this.cleanupSession(session)
  }

  private terminateSession(session: ActiveStreamSession, event: AudioStreamClientEvent): void {
    if (session.closed) return
    this.cleanupSession(session)
    if (session.ws) {
      try {
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.close(1000)
        } else if (session.ws.readyState === WebSocket.CONNECTING) {
          session.ws.terminate()
        }
      } catch {
        try {
          session.ws.terminate()
        } catch {
          // ignore
        }
      }
    }
    session.emit(event)
  }

  private cleanupSession(session: ActiveStreamSession): void {
    session.closed = true
    this.sessions.delete(session.owner.sessionId)
  }
}

export const managedAudioStreamManager = new ManagedAudioStreamManager()
