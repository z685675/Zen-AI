import { CLIENT_CONNECTION_ORIGIN } from '@shared/clientConnections'
import { net } from 'electron'

import type { ConnectionRecord } from './connection'
import type {
  ClientConnectionRouter,
  ManagedWebSocketOutcome,
  ManagedWebSocketRoute,
  ManagedWebSocketService
} from './routes'
import { currentTaskRoute } from './taskRoute'

export type { ManagedWebSocketOutcome, ManagedWebSocketRoute, ManagedWebSocketService } from './routes'

let router: ClientConnectionRouter | undefined
export const installClientConnectionRouter = (value: ClientConnectionRouter) => {
  router = value
}
export function routeManagedFetch(native: typeof fetch, record?: ConnectionRecord): typeof fetch {
  return (input, init) => (router ? router.fetch(input, init, native, record, currentTaskRoute()) : native(input, init))
}
export const managedApiFetch = routeManagedFetch((input, init) =>
  net.fetch(input instanceof URL ? input.href : input, init)
)

export async function resolveManagedWebSocketRoute(
  service: ManagedWebSocketService,
  signal?: AbortSignal
): Promise<ManagedWebSocketRoute> {
  if (router) {
    return router.resolveWebSocketRoute(service, signal)
  }
  signal?.throwIfAborted()
  const fallback = new URL('/v1/audio/stream', CLIENT_CONNECTION_ORIGIN)
  fallback.protocol = 'wss:'
  return {
    url: fallback.href,
    routeId: 'cloudflare',
    policyVersion: 0,
    epoch: 0,
    origin: CLIENT_CONNECTION_ORIGIN,
    failureEpoch: 0,
    successEpoch: 0
  }
}

export function reportManagedWebSocketOutcome(
  route: ManagedWebSocketRoute,
  outcome: ManagedWebSocketOutcome
): void {
  router?.reportWebSocketOutcome(route, outcome)
}
