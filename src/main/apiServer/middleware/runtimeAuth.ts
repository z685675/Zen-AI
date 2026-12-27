import { randomBytes, timingSafeEqual } from 'node:crypto'

import type { RequestHandler } from 'express'

import { assertCurrent, onScopeInvalidated, type ScopeLease } from '../../services/accountScope'

export type Purpose = 'assistant' | 'browser' | 'desktop' | 'file-change' | 'ready' | { integrationId: string }
type RuntimeIdentity = { runtimeId: string; contextId: string; scope: ScopeLease }
export type CapabilitySet = { bearer(purpose: Purpose): string; revoke(): void; renew?(): void }
type Entry =
  | { mode: 'legacy'; owner: 'dsh' | 'codex' }
  | { mode: 'scoped'; id: RuntimeIdentity; tokens: Map<string, string>; expires: number }
const contexts = new Map<string, Entry>()
const ttl = 6 * 60_000
const key = (p: Purpose) => (typeof p === 'string' ? p : 'integration:' + p.integrationId)

export function registerLegacyRuntime(contextId: string, owner: 'dsh' | 'codex') {
  if (contexts.has(contextId)) throw Error('Runtime already registered')
  const entry: Entry = { mode: 'legacy', owner }
  contexts.set(contextId, entry)
  return () => {
    if (contexts.get(contextId) === entry) contexts.delete(contextId)
  }
}
export function revokeRuntime(runtimeId: string) {
  for (const [context, entry] of contexts)
    if (entry.mode === 'scoped' && entry.id.runtimeId === runtimeId) {
      entry.tokens.clear()
      contexts.delete(context)
    }
}
onScopeInvalidated((change) => {
  for (const entry of contexts.values())
    if (entry.mode === 'scoped' && (change.reason !== 'root-revoked' || change.sessionId === entry.id.contextId))
      revokeRuntime(entry.id.runtimeId)
})
export function issueRuntimeCapabilities(id: RuntimeIdentity, allowed: readonly Purpose[]): CapabilitySet {
  assertCurrent(id.scope)
  if (contexts.has(id.contextId) || (id.scope.sessionId && id.scope.sessionId !== id.contextId))
    throw Error('Invalid runtime context')
  const tokens = new Map(allowed.map((p) => [key(p), randomBytes(32).toString('hex')]))
  const entry: Entry = { mode: 'scoped', id, tokens, expires: Date.now() + ttl }
  contexts.set(id.contextId, entry)
  return {
    bearer(purpose) {
      assertCurrent(id.scope)
      const token = tokens.get(key(purpose))
      if (!token || entry.expires <= Date.now()) throw Error('Runtime capability unavailable')
      return token
    },
    renew() {
      assertCurrent(id.scope)
      if (entry.expires <= Date.now()) throw Error('Runtime expired')
      entry.expires = Date.now() + ttl
    },
    revoke: () => revokeRuntime(id.runtimeId)
  }
}
export function requireRuntimeAuth(purpose: Purpose, legacy?: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const contextId = String(req.params.contextId)
    const entry = contexts.get(contextId)
    const deny = () => {
      res.status(401).end()
    }
    if (!entry) return deny()
    if (entry.mode === 'legacy') {
      if (!legacy || (purpose !== 'assistant' && purpose !== 'browser')) return deny()
      return legacy(req, res, (err) => (err ? next(err) : contexts.get(contextId) === entry ? next() : deny()))
    }
    try {
      assertCurrent(entry.id.scope)
    } catch {
      return deny()
    }
    const ip = req.socket.remoteAddress
    if (
      !ip ||
      !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip) ||
      entry.expires <= Date.now() ||
      req.get('x-api-key')
    )
      return deny()
    const expected = entry.tokens.get(key(purpose))
    const value = req.get('authorization') ?? ''
    if (
      !expected ||
      !/^Bearer [a-f0-9]{64}$/.test(value) ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(value.slice(7)))
    )
      return deny()
    if (purpose === 'ready') entry.tokens.delete('ready')
    return next()
  }
}
