import { createHash } from 'node:crypto'

import {
  CLIENT_CONNECTION_HEALTH,
  CLIENT_CONNECTION_ORIGIN,
  CLIENT_CONNECTION_PATH,
  type ClientConnectionPolicy,
  isRoutableApiRequest,
  parseClientConnectionPolicy
} from '@shared/clientConnections'

import type { ConnectionRecord } from './connection'
import type { BusinessNode, TaskRoute } from './taskRoute'

const REFRESH_MS = 60_000
const PROBE_MS = 30_000
const PROBE_TIMEOUT_MS = 3_000
const COOLDOWN_STEPS_MS = [30_000, 60_000, 120_000] as const
const LEASE_MS = 30 * 60_000
const REFRESH_RETRIES = [5000, 15000, 30000, REFRESH_MS]
const ROUTE_BUDGET = 2500

export type ManagedWebSocketService = 'audio-stream'
export type ManagedWebSocketOutcome = 'upgraded' | 'network_error' | 'gateway_http' | 'probe_needed'

export interface ManagedWebSocketRoute {
  readonly url: string
  readonly routeId: 'nas-direct' | 'cloud-direct' | 'cloudflare'
  readonly policyVersion: number
  readonly epoch: number
  readonly origin: string
  readonly failureEpoch: number
  readonly successEpoch: number
}

const WS_SERVICE_PATHS: Record<ManagedWebSocketService, string> = {
  'audio-stream': '/v1/audio/stream'
}

type RouteMetadata = {
  route: 'nas-direct' | 'cloud-direct' | 'cloudflare'
  originNode: BusinessNode
  policyVersion?: number
}
class DirectRouteState {
  healthyUntil = 0
  failedUntil = 0
  lastProbe = -Infinity
  lastBusinessSuccess = -Infinity
  failureEpoch = 0
  successEpoch = 0
  consecutiveFailures = 0
  probePending?: Promise<boolean>
  confirming = false
  businessConfirmation = false
  recovered = false
  probeMs = 0
  constructor(
    readonly origin: string,
    readonly epoch: number,
    readonly node: BusinessNode
  ) {}
}

const turnDigest = (value: string) => createHash('sha256').update(value).digest('hex')
const isPermit = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function turnIdentity(url: URL, init?: RequestInit): { key: string; close?: boolean; begin?: boolean } | undefined {
  if (init?.method?.toUpperCase() !== 'POST') return
  const headers = new Headers(init.headers)
  const permit = headers.get('X-Zen-Model-Turn')
  if (
    /^\/api\/usage\/token\/model-daily\/turn(?:\/state)?\/?$/.test(url.pathname) &&
    typeof init.body === 'string' &&
    init.body.length <= 8192
  ) {
    try {
      const data = JSON.parse(init.body)
      if (isPermit(data.permit)) return { key: turnDigest(data.permit), close: data.close === true }
      if (/\/turn\/?$/.test(url.pathname) && typeof data.task_id === 'string' && typeof data.model === 'string') {
        // Legacy admission assigns the permit in the reply. Bind concurrent opens by their task scope.
        return {
          key: turnDigest(JSON.stringify([headers.get('authorization'), data.model, data.task_id])),
          begin: true
        }
      }
    } catch {
      return
    }
  }
  return isPermit(permit) ? { key: turnDigest(permit) } : undefined
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) return
  let timer: ReturnType<typeof setTimeout> | number | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

const responseRoutes = new WeakMap<Response, RouteMetadata>()
export const clientResponseRoute = (response: Response) => responseRoutes.get(response)

interface Dependencies {
  fetch: typeof fetch
  load: () => unknown
  save: (policy: ClientConnectionPolicy, receivedAt: number) => void
  now?: () => number
}

// Cancelling one waiter must not cancel the shared refresh or health probe.
async function waitForRoute<T>(pending: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return pending
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([pending, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Selection happens before submission. This class never replays an HTTP request. */
export class ClientConnectionRouter {
  private policy?: ClientConnectionPolicy
  private refreshPending?: Promise<void>
  private primary?: DirectRouteState
  private secondary?: DirectRouteState
  private orderedSlots?: DirectRouteState[]
  private policyEpoch = 0
  private receivedAt = -Infinity
  private nextRefresh = -Infinity
  private refreshFailures = 0
  private activeUntil = 0
  private inFlight = 0
  private readonly turns = new Map<string, { node: BusinessNode; expiresAt: number }>()
  private readonly selecting = new Map<string, Promise<DirectRouteState | undefined>>()
  private readonly now: () => number

  constructor(private deps: Dependencies) {
    this.now = deps.now ?? Date.now
    const cached = deps.load()
    const policy = parseClientConnectionPolicy(cached)
    if (policy) {
      this.install(policy)
      const receivedAt = (cached as { receivedAt?: number }).receivedAt
      if (typeof receivedAt === 'number' && Number.isSafeInteger(receivedAt) && receivedAt <= this.now())
        this.receivedAt = receivedAt
    }
  }

  private install(next: ClientConnectionPolicy) {
    const reset =
      this.policy?.mode !== next.mode ||
      this.policy?.deploymentId !== next.deploymentId ||
      Boolean(this.policy?.origins?.length) !== Boolean(next.origins?.length)
    this.policyEpoch++
    if (next.origins?.length) {
      const prevSlots = this.orderedSlots ?? []
      const primaryNode: BusinessNode = next.origins[0] === CLIENT_CONNECTION_ORIGIN ? 'cloud' : 'nas'
      const backupNode: BusinessNode = primaryNode === 'cloud' ? 'nas' : 'cloud'
      this.orderedSlots = next.origins.map((origin, idx) => {
        const node: BusinessNode = idx === 0 ? primaryNode : backupNode
        const existing = !reset ? prevSlots.find((s) => s.origin === origin && s.node === node) : undefined
        return existing ?? new DirectRouteState(origin, this.policyEpoch, node)
      })
      this.primary = this.orderedSlots[0]
      this.secondary = this.orderedSlots[1]
      this.policy = next
      return
    }
    this.orderedSlots = undefined
    const slot = (old: DirectRouteState | undefined, origin: string | undefined, node: BusinessNode) => {
      if (next.mode !== 'auto' || !origin) return
      return !reset && old?.origin === origin ? old : new DirectRouteState(origin, this.policyEpoch, node)
    }
    this.primary = slot(this.primary, next.directOrigin, 'nas')
    this.secondary = slot(this.secondary, next.secondaryDirectOrigin, 'cloud')
    this.policy = next
  }

  private isPrimarySlot(state: DirectRouteState) {
    return this.orderedSlots ? this.orderedSlots[0] === state : state.node === 'nas'
  }

  private authorized(state: DirectRouteState) {
    if (this.orderedSlots) {
      return this.orderedSlots.some((slot) => slot.epoch === state.epoch && slot.origin === state.origin)
    }
    // The slot's epoch changes only when this origin is replaced, including A → B → A.
    const slot = state.node === 'nas' ? this.primary : this.secondary
    if (slot?.epoch !== state.epoch || slot.origin !== state.origin) return false
    if (state.node === 'nas') return true
    const age = this.now() - this.receivedAt
    return age >= 0 && age < LEASE_MS
  }

  maintain(resume = false) {
    void this.refresh()
    const now = this.now()
    for (const [key, turn] of this.turns) if (turn.expiresAt <= now) this.turns.delete(key)
    const nas = this.primary
    if (!nas || (!resume && now >= this.activeUntil && !this.inFlight)) return
    if (nas.healthyUntil > now && !nas.confirming) return
    if (resume || now >= Math.min(nas.failedUntil, nas.lastProbe + 60000)) void this.probe(nas, true, resume)
  }

  async refresh(): Promise<void> {
    if (this.refreshPending) return this.refreshPending
    if (this.now() < this.nextRefresh) return
    let accepted = false
    this.refreshPending = (async () => {
      // Only the original HTTPS origin can authorize credential routing.
      try {
        const response = await this.deps.fetch(CLIENT_CONNECTION_ORIGIN + CLIENT_CONNECTION_PATH, {
          signal: AbortSignal.timeout(3500),
          redirect: 'error',
          credentials: 'omit',
          headers: { Accept: 'application/json' },
          cache: 'no-store'
        })
        if (!response.ok) {
          await response.body?.cancel()
          return
        }
        const payload = (await this.readJSON(response)) as { data?: unknown }
        const next = parseClientConnectionPolicy(payload.data)
        if (!next || (this.policy && next.version < this.policy.version)) return
        if (next.version === this.policy?.version) {
          // Both objects have the same canonical field order after parsing.
          if (JSON.stringify(next) !== JSON.stringify(this.policy)) return
        } else this.install(next)
        this.receivedAt = this.now()
        accepted = true
        this.deps.save(next, this.receivedAt)
      } catch {
        // No response payload, credentials or network errors in logs.
      }
    })().finally(() => {
      if (accepted) this.refreshFailures = 0
      this.nextRefresh = this.now() + (accepted ? REFRESH_MS : REFRESH_RETRIES[Math.min(this.refreshFailures++, 3)])
      this.refreshPending = undefined
    })
    return this.refreshPending
  }

  private async readJSON(response: Response): Promise<unknown> {
    if (!response.body) throw new Error('Empty connection metadata')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    let bytes = 0
    try {
      while (true) {
        const item = await reader.read()
        if (item.done) return JSON.parse(text + decoder.decode())
        bytes += item.value.byteLength
        if (bytes > 8192) throw new Error('Connection metadata is too large')
        text += decoder.decode(item.value, { stream: true })
      }
    } finally {
      void reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }

  private healthy(state: DirectRouteState) {
    return this.authorized(state) && state.healthyUntil > this.now()
  }

  private succeed(state: DirectRouteState) {
    if (state.consecutiveFailures) state.recovered = true
    state.consecutiveFailures = 0
    state.confirming = false
    state.failedUntil = 0
    state.healthyUntil = this.now() + (this.isPrimarySlot(state) ? 600000 : 120000)
  }

  private fail(state: DirectRouteState) {
    const cooldown = COOLDOWN_STEPS_MS[Math.min(state.consecutiveFailures++, 2)]
    state.failureEpoch++
    state.confirming = false
    state.recovered = false
    state.healthyUntil = 0
    state.failedUntil = this.now() + cooldown
    state.lastProbe = this.now()
  }

  private async probe(state: DirectRouteState, background = false, force = false): Promise<boolean> {
    if (!this.authorized(state)) return false
    if (state.probePending) return state.probePending
    const start = this.now()
    if (!force && ((!background && start < state.failedUntil) || start - state.lastProbe < PROBE_MS)) return false
    const { failureEpoch, successEpoch } = state
    const current = () => this.authorized(state) && failureEpoch === state.failureEpoch
    state.lastProbe = start
    state.probePending = (async () => {
      let transient = false
      const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS)
      try {
        const response = await this.deps.fetch(state.origin + CLIENT_CONNECTION_HEALTH, {
          signal,
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store'
        })
        if (!response.ok) {
          transient = response.status >= 500 || response.status === 429
          await response.body?.cancel()
          throw new Error('Health check failed')
        }
        const health = (await this.readJSON(response)) as { schemaVersion?: number; deploymentId?: string }
        if (health.schemaVersion !== 1 || health.deploymentId !== this.policy?.deploymentId)
          throw new Error('Service identity mismatch')
        if (!current()) return false
        this.succeed(state)
        return true
      } catch (error) {
        if (current() && successEpoch === state.successEpoch) {
          const timeout = signal.aborted || (error instanceof Error && error.name === 'TimeoutError')
          if (
            background &&
            !state.businessConfirmation &&
            this.isPrimarySlot(state) &&
            this.healthy(state) &&
            !state.confirming &&
            start - state.lastBusinessSuccess <= 600000 &&
            (transient || timeout)
          ) {
            state.confirming = true
          } else this.fail(state)
        }
        return false
      }
    })().finally(() => {
      state.probeMs = this.now() - start
      state.businessConfirmation = false
      state.probePending = undefined
    })
    return state.probePending
  }

  private ready(state: DirectRouteState) {
    if (!this.healthy(state)) return this.probe(state)
    if (state.healthyUntil - this.now() <= (this.isPrimarySlot(state) ? 60000 : 30000)) void this.probe(state, true)
    return Promise.resolve(true)
  }

  private async select(owner?: BusinessNode) {
    const deadline = this.now() + ROUTE_BUDGET
    if (!this.policy) await within(this.refresh(), 1400)
    else void this.refresh()
    const remaining = () => deadline - this.now()
    if (this.orderedSlots?.length) {
      const candidates = owner ? this.orderedSlots.filter((s) => s.node === owner) : this.orderedSlots
      if (!candidates.length) return
      const pickHealthy = () => candidates.find((s) => this.healthy(s))
      const first = candidates[0]
      const firstProbe = this.ready(first)
      const hasFallback = candidates.length > 1
      const result = await within(firstProbe, hasFallback ? Math.min(700, remaining()) : remaining())
      const early = pickHealthy()
      if (early) return early
      if (result === undefined && hasFallback) {
        const second = candidates[1]
        const secondProbe = this.ready(second)
        await within(
          Promise.race([firstProbe.then((ok) => ok || secondProbe), secondProbe.then((ok) => ok || firstProbe)]),
          remaining()
        )
        const raced = pickHealthy()
        if (raced) return raced
      }
      for (const candidate of candidates.slice(1)) {
        if (remaining() <= 0) break
        await within(this.ready(candidate), remaining())
        const found = pickHealthy()
        if (found) return found
      }
      return pickHealthy()
    }
    const primary = owner === 'cloud' ? undefined : this.primary
    const secondary = owner === 'nas' ? undefined : this.secondary
    const available = secondary && this.authorized(secondary)
    if (primary) {
      const first = this.ready(primary)
      const result = await within(first, available ? Math.min(700, remaining()) : remaining())
      if (this.healthy(primary)) return primary
      if (result === undefined && available) {
        // Hedge only the unauthenticated probes. Keep waiting if either probe fails first.
        const second = this.ready(secondary)
        await within(Promise.race([first.then((ok) => ok || second), second.then((ok) => ok || first)]), remaining())
        if (this.healthy(primary)) return primary
        if (this.healthy(secondary)) return secondary
        return
      }
    }
    if (available && remaining() > 0) {
      await within(this.ready(secondary), remaining())
      if (primary && this.healthy(primary)) return primary
      if (this.healthy(secondary)) return secondary
    }
    return
  }

  private selectTurn(key: string) {
    const binding = this.turns.get(key)
    if (binding && binding.expiresAt > this.now()) {
      binding.expiresAt = this.now() + LEASE_MS
      return this.select(binding.node)
    }
    this.turns.delete(key)
    let pending = this.selecting.get(key)
    if (!pending) {
      pending = this.select().finally(() => this.selecting.delete(key))
      this.selecting.set(key, pending)
    }
    return pending
  }

  private findDirectState(origin: string, epoch: number): DirectRouteState | undefined {
    if (this.orderedSlots) {
      return this.orderedSlots.find((s) => s.origin === origin && s.epoch === epoch)
    }
    if (this.primary && this.primary.origin === origin && this.primary.epoch === epoch) return this.primary
    if (this.secondary && this.secondary.origin === origin && this.secondary.epoch === epoch) return this.secondary
    return undefined
  }

  /**
   * Resolves a managed WebSocket URL (wss://) for main-process audio streaming using the active
   * ClientConnectionRouter policy, health leases, and epoch tracking.
   */
  async resolveWebSocketRoute(
    service: ManagedWebSocketService,
    signal?: AbortSignal
  ): Promise<ManagedWebSocketRoute> {
    signal?.throwIfAborted()
    const path = WS_SERVICE_PATHS[service]
    const started = this.now()
    this.activeUntil = started + 120000
    const selected = await waitForRoute(this.select(), signal)
    signal?.throwIfAborted()
    const direct = selected && this.healthy(selected) ? selected : undefined
    const chosenOrigin = direct?.origin ?? this.orderedSlots?.[0]?.origin ?? CLIENT_CONNECTION_ORIGIN
    const target = new URL(path, chosenOrigin)
    target.protocol = 'wss:'
    const routeId: ManagedWebSocketRoute['routeId'] = direct
      ? direct.node === 'nas'
        ? 'nas-direct'
        : 'cloud-direct'
      : 'cloudflare'
    return {
      url: target.href,
      routeId,
      policyVersion: this.policy?.version ?? 0,
      epoch: direct?.epoch ?? this.policyEpoch,
      origin: chosenOrigin,
      failureEpoch: direct?.failureEpoch ?? 0,
      successEpoch: direct?.successEpoch ?? 0
    }
  }

  /**
   * Reports the transport outcome of a managed WebSocket handshake.
   * - `upgraded`: records success and refreshes health lease.
   * - `gateway_http`: gateway responded with 401/403/429/disabled/business error -> NEVER penalizes route health.
   * - `network_error`: DNS/TLS/TCP failure -> penalizes matching epoch slot.
   * - `probe_needed`: proxy 502/504 without X-Oneapi-Request-Id -> triggers forced health probe on matching epoch.
   */
  reportWebSocketOutcome(route: ManagedWebSocketRoute, outcome: ManagedWebSocketOutcome): void {
    if (outcome === 'gateway_http') return
    const slot = this.findDirectState(route.origin, route.epoch)
    if (!slot || !this.authorized(slot) || slot.failureEpoch !== route.failureEpoch) return
    if (outcome === 'upgraded') {
      slot.successEpoch++
      slot.lastBusinessSuccess = this.now()
      this.succeed(slot)
      return
    }
    if (slot.successEpoch !== route.successEpoch) return
    if (outcome === 'probe_needed') {
      slot.businessConfirmation = true
      void this.probe(slot, false, true)
    } else if (outcome === 'network_error') {
      this.fail(slot)
    }
  }

  async fetch(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    send: typeof fetch,
    record: ConnectionRecord = () => {},
    context?: TaskRoute
  ): Promise<Response> {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : undefined
    if (!url || !isRoutableApiRequest(url, init?.method)) return send(input, init)
    const signal = init?.signal
    signal?.throwIfAborted()
    const started = this.now()
    this.activeUntil = started + 120000
    const target = new URL(url)
    const turn = context?.ownerNode ? undefined : turnIdentity(target, init)
    const selected = await waitForRoute(turn ? this.selectTurn(turn.key) : this.select(context?.ownerNode), signal)
    signal?.throwIfAborted()
    const owner = turn ? this.turns.get(turn.key)?.node : context?.ownerNode
    const direct = selected && this.healthy(selected) ? selected : undefined
    const originNode = direct?.node ?? (this.orderedSlots?.[0]?.node ?? 'cloud')
    if (owner && owner !== originNode) throw new Error('Task owner unavailable')
    if (direct) target.host = new URL(direct.origin).host
    else if (this.orderedSlots?.[0]) target.host = new URL(this.orderedSlots[0].origin).host
    // A cancelled waiter must not pin an unsubmitted turn.
    if (turn && !owner) this.turns.set(turn.key, { node: originNode, expiresAt: this.now() + LEASE_MS })
    context?.selected?.(originNode)
    const route = direct ? (direct.node === 'nas' ? 'nas-direct' : 'cloud-direct') : 'cloudflare'
    const meta: RouteMetadata = { route, originNode, policyVersion: this.policy?.version }
    try {
      record('connection-route', {
        ...meta,
        entryRoute: route,
        routeReason: owner
          ? 'bound'
          : direct && this.isPrimarySlot(direct)
            ? 'preferred'
            : !this.orderedSlots && this.policy?.mode === 'cloudflare'
              ? 'forced'
              : 'fallback',
        probeMs: (direct ?? this.primary)?.probeMs ?? 0,
        routeWaitMs: this.now() - started,
        routeRecovered: direct?.recovered ?? false
      })
      if (direct) direct.recovered = false
    } catch {
      /* diagnostics only */
    }
    const options = { ...init, redirect: 'error' as const, credentials: 'omit' as const }
    const failureEpoch = direct?.failureEpoch
    const successEpoch = direct?.successEpoch
    const current = () => direct && this.authorized(direct) && failureEpoch === direct.failureEpoch
    // A timed-out signal can reach both the abort listener and the reader/catch.
    let handled = false
    const failed = (error?: unknown, ambiguous = false) => {
      if (
        handled ||
        !direct ||
        !current() ||
        successEpoch !== direct.successEpoch ||
        (signal?.aborted && signal.reason?.name !== 'TimeoutError')
      )
        return
      handled = true
      if (
        ambiguous ||
        signal?.reason?.name === 'TimeoutError' ||
        (error instanceof Error && error.name === 'TimeoutError')
      ) {
        // Force bypasses probe throttling, but still shares probePending. The
        // probe owns its deadline, generation checks and cooldown transition.
        direct.businessConfirmation = true
        void this.probe(direct, false, true)
      } else if (!(error instanceof Error && error.name === 'AbortError')) {
        this.fail(direct)
      }
    }
    const cleanup = () => signal?.removeEventListener('abort', aborted)
    const aborted = () => {
      if (signal?.reason?.name === 'TimeoutError') failed()
      cleanup()
    }
    if (direct) signal?.addEventListener('abort', aborted, { once: true })
    const tag = (response: Response) => {
      responseRoutes.set(response, meta)
      return response
    }
    this.inFlight++
    try {
      const response = await send(target.href, options)
      if ((turn?.close || turn?.begin) && response.ok) {
        // A pending settlement is polled again with this same permit.
        const reply = (await this.readJSON(response.clone()).catch(() => undefined)) as
          | { success?: boolean; data?: { pending?: boolean; permit?: unknown } }
          | undefined
        const binding = this.turns.get(turn.key)
        if (binding && reply?.success) {
          if (turn.begin && isPermit(reply.data?.permit)) {
            this.turns.set(turnDigest(reply.data.permit), binding)
          } else if (turn.close && reply.data?.pending !== true) {
            for (const [key, value] of this.turns) if (value === binding) this.turns.delete(key)
          }
        }
      }
      const gatewayResponded =
        response.headers.has('x-oneapi-request-id') || (response.status >= 400 && response.status < 500)
      if (direct && gatewayResponded && current()) {
        direct.successEpoch++
        direct.lastBusinessSuccess = this.now()
        this.succeed(direct)
        cleanup()
      } else if (direct && [502, 503, 504].includes(response.status)) {
        failed(undefined, true)
      }
      if (!direct || !response.body || gatewayResponded) {
        cleanup()
        return tag(response)
      }
      const reader = response.body.getReader()
      const body = new ReadableStream<Uint8Array>(
        {
          pull: async (controller) => {
            try {
              const item = await reader.read()
              if (item.done) {
                cleanup()
                controller.close()
              } else controller.enqueue(item.value)
            } catch (error) {
              failed(error)
              cleanup()
              controller.error(error)
            }
          },
          cancel: (reason) => {
            cleanup()
            return reader.cancel(reason)
          }
        },
        { highWaterMark: 0 }
      )
      return tag(
        new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
      )
    } catch (error) {
      failed(error)
      cleanup()
      throw error
    } finally {
      this.inFlight--
    }
  }
}
