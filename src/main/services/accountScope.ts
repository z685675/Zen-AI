import { createHash, createHmac, randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

export type ScopeChange =
  | { reason: 'account-switch' | 'logout' | 'provider-change' }
  | { reason: 'root-revoked'; sessionId: string }
type TrustedScopeInput = { serviceOrigin?: string; credential?: string; workspaceRoot?: string; sessionId?: string }
export type ScopeStamp = Readonly<{ sessionId?: string; generation: number; revision: number }>
export type ScopeLease = ScopeStamp &
  Readonly<{ owner: Readonly<{ serviceOrigin: string; accountKey: string; workspaceKey: string }>; ownerKey: string }>
// Session-only fallback. Never persist a credential hash or use this for durable account ownership.
const salt = randomBytes(32)
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
let generation = 0
const revisions = new Map<string, number>()
const listeners = new Set<(change: ScopeChange) => void>()
export function scopeStamp(sessionId?: string): ScopeStamp {
  return Object.freeze({ sessionId, generation, revision: revisions.get(sessionId ?? '') ?? 0 })
}
export function assertCurrent(lease: ScopeStamp) {
  if (lease.generation !== generation || lease.revision !== (revisions.get(lease.sessionId ?? '') ?? 0))
    throw new Error('Runtime authorization expired')
}
export async function captureScope(input: TrustedScopeInput): Promise<ScopeLease> {
  const stamp = scopeStamp(input.sessionId)
  const service = input.serviceOrigin ? new URL(input.serviceOrigin) : undefined
  const serviceOrigin = service ? service.origin + service.pathname.replace(/\/+$/, '') : 'local'
  const root = input.workspaceRoot ? await realpath(path.resolve(input.workspaceRoot)) : ''
  assertCurrent(stamp)
  const owner = Object.freeze({
    serviceOrigin,
    accountKey: createHmac('sha256', salt)
      .update(input.credential || 'local')
      .digest('hex'),
    workspaceKey: root ? hash(process.platform === 'win32' ? root.toLowerCase() : root) : 'personal'
  })
  return Object.freeze({
    ...stamp,
    owner,
    ownerKey: hash(JSON.stringify([1, serviceOrigin, owner.accountKey, owner.workspaceKey]))
  })
}
export function onScopeInvalidated(fn: (change: ScopeChange) => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function invalidateScope(change: ScopeChange) {
  if (change.reason === 'root-revoked') revisions.set(change.sessionId, scopeStamp(change.sessionId).revision + 1)
  else {
    generation++
    revisions.clear()
  }
  for (const listener of [...listeners]) {
    try {
      listener(change)
    } catch {
      /* One retired runtime must not prevent revocation of other leases. */
    }
  }
}
