import { createHash, createHmac, randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

export type ScopeChange =
  | { reason: 'account-switch' | 'logout' | 'provider-change' }
  | { reason: 'root-revoked'; sessionId: string }
export type TrustedScopeInput = {
  memberId?: string
  serviceOrigin?: string
  credential?: string
  workspaceRoot?: string
  sessionId?: string
}
export type ScopeStamp = Readonly<{ sessionId?: string; generation: number; revision: number }>
export type ScopeLease = ScopeStamp &
  Readonly<{ owner: Readonly<{ serviceOrigin: string; accountKey: string; workspaceKey: string }>; ownerKey: string }>
// Runtime-only fallback for locked keychains and non-Electron smoke clients.
const temporary = randomBytes(32)
let seed: Promise<Buffer> | undefined
async function installationKey() {
  if (!process.versions.electron) return temporary
  return (seed ??= import('./protectedStorage').then((m) => m.installationKey()).catch(() => temporary))
}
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
  const salt = await installationKey()
  if (service && !input.credential && !input.memberId) throw Error('Cannot determine cloud account')
  assertCurrent(stamp)
  const owner = Object.freeze({
    serviceOrigin,
    accountKey: input.memberId
      ? hash(JSON.stringify(['member', input.memberId]))
      : createHmac('sha256', salt)
          .update(JSON.stringify(input.credential ? ['credential', input.credential] : ['installation']))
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

// The renderer supplies no owner key. Use only the managed account, never a third-party model ID.
export async function captureAccount(sessionId?: string, workspaceRoot?: string) {
  const stamp = scopeStamp(sessionId)
  if (!process.versions.electron) return captureScope({ sessionId, workspaceRoot })
  const [{ reduxService }, { isZenManagedApiHost }] = await Promise.all([
    import('./ReduxService'),
    import('@shared/config/zenProvider')
  ])
  const providers =
    await reduxService.select<Array<{ id: string; apiKey?: string; apiHost?: string; enabled?: boolean }>>(
      'state.llm.providers'
    )
  if (!Array.isArray(providers)) throw Error('Account unavailable')
  const managed = providers.filter((p) => isZenManagedApiHost(p.apiHost) && p.apiKey?.trim())
  const active = managed.filter((p) => p.enabled !== false)
  const candidates = active.length ? active : managed
  if (new Set(candidates.map((p) => JSON.stringify([p.apiHost, p.apiKey]))).size > 1)
    throw Error('Ambiguous managed account')
  const chosen = candidates[0]
  const { rememberRuntimeProvider } = await import('./vision/visionOcrLifecycle')
  assertCurrent(stamp)
  for (const p of providers) rememberRuntimeProvider({ ...p })
  assertCurrent(stamp)
  return captureScope({ sessionId, workspaceRoot, serviceOrigin: chosen?.apiHost, credential: chosen?.apiKey })
}
