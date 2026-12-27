import { createHash } from 'node:crypto'

import { invalidateScope } from '../accountScope'

export type VisionOcrProviderBinding = {
  providerId: string
  authFingerprint: string
  modelId: string
}

type RegisteredScope = {
  sessionId: string
  revoke: () => void
  binding?: VisionOcrProviderBinding
}

const PROVIDER_AUTH_KEYS = new Set([
  'apiKey',
  'apiHost',
  'anthropicApiHost',
  'enabled',
  'type',
  'apiVersion',
  'extra_headers'
])

let accountGeneration = 0
let authorizationGeneration = 0
const scopes = new Map<() => void, RegisteredScope>()
// Include text-only and plan runtimes before the first full provider sync.
const initialAuth = new Map<string, string>()
export function rememberRuntimeProvider(provider: Record<string, unknown>) {
  if (!lastProviderAuth && typeof provider.id === 'string')
    initialAuth.set(provider.id, computeVisionProviderAuthFingerprint(provider))
}
let lastProviderAuth: Map<string, string> | undefined

export const getVisionOcrAccountGeneration = () => accountGeneration
export const getVisionOcrAuthorizationGeneration = () => authorizationGeneration

function stableExtraHeaders(headers: unknown): Array<[string, string]> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return []
  return Object.entries(headers as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .sort(([a], [b]) => a.localeCompare(b))
}

export function computeVisionProviderAuthFingerprint(provider: Record<string, unknown>): string {
  const payload = JSON.stringify([
    typeof provider.id === 'string' ? provider.id : '',
    provider.enabled !== false,
    typeof provider.type === 'string' ? provider.type : '',
    typeof provider.apiKey === 'string' ? provider.apiKey : '',
    typeof provider.apiHost === 'string' ? provider.apiHost : '',
    typeof provider.anthropicApiHost === 'string' ? provider.anthropicApiHost : '',
    typeof provider.apiVersion === 'string' ? provider.apiVersion : '',
    stableExtraHeaders(provider.extra_headers)
  ])
  return createHash('sha256').update(payload).digest('hex')
}

export function registerVisionOcrScope(sessionId: string, revoke: () => void, binding?: VisionOcrProviderBinding) {
  scopes.set(revoke, { sessionId, revoke, binding })
  return () => scopes.delete(revoke)
}

export function invalidateVisionOcrSession(sessionId: string) {
  authorizationGeneration++
  invalidateScope({ reason: 'root-revoked', sessionId })
  for (const [revoke, entry] of scopes) if (entry.sessionId === sessionId) revoke()
}

export function invalidateVisionOcrAccount() {
  invalidateScope({ reason: 'provider-change' })
  accountGeneration++
  authorizationGeneration++
  lastProviderAuth = undefined
  initialAuth.clear()
  for (const revoke of [...scopes.keys()]) revoke()
}

export function isVisionOcrProviderChange(action: string) {
  return /^llm\/(?:addProvider|updateProviders?|removeProvider|addModel|removeModel|updateModel)$/.test(action)
}

function mapsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false
  }
  return true
}

function modelStillAllowsVision(provider: Record<string, unknown>, modelId: string): boolean {
  const models = provider.models
  if (!Array.isArray(models) || models.length === 0) return true
  const matched = models.find((entry): entry is Record<string, unknown> =>
    Boolean(entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === modelId)
  )
  if (!matched) return false
  const modalities = (matched.capabilities as Record<string, unknown> | undefined)?.input_modalities
  if (Array.isArray(modalities) && !modalities.includes('image')) return false
  return true
}

/**
 * Invalidate Vision OCR account state only when a Redux LLM store sync action
 * actually changes credentials, routing endpoints, enabled status, or removes
 * a bound provider/model. Routine background model-list refreshes (`models` /
 * `modelSync` updates with identical provider auth) must NOT abort in-flight OCR.
 */
export function handleVisionOcrStoreAction(action: { type: string; payload?: unknown }): void {
  if (!isVisionOcrProviderChange(action.type)) return

  if (action.type === 'llm/removeProvider' || action.type === 'llm/removeModel' || action.type === 'llm/updateModel') {
    invalidateVisionOcrAccount()
    return
  }

  if (action.type === 'llm/addModel') {
    return
  }

  if (action.type === 'llm/addProvider') {
    const provider = action.payload as Record<string, unknown> | undefined
    const id = typeof provider?.id === 'string' ? provider.id : ''
    if (!provider || !id) return
    const nextFp = computeVisionProviderAuthFingerprint(provider)
    const prevFp = lastProviderAuth?.get(id) ?? initialAuth.get(id)
    if (prevFp !== undefined && prevFp !== nextFp) {
      invalidateVisionOcrAccount()
    } else if (lastProviderAuth) {
      lastProviderAuth.set(id, nextFp)
    }
    return
  }

  if (action.type === 'llm/updateProvider') {
    const patch = action.payload as Record<string, unknown> | undefined
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      invalidateVisionOcrAccount()
      return
    }
    const touchesAuth = Object.keys(patch).some((key) => PROVIDER_AUTH_KEYS.has(key))
    if (touchesAuth) {
      invalidateVisionOcrAccount()
    }
    return
  }

  if (action.type === 'llm/updateProviders') {
    if (!Array.isArray(action.payload)) {
      invalidateVisionOcrAccount()
      return
    }
    const nextAuth = new Map<string, string>()
    const nextById = new Map<string, Record<string, unknown>>()
    for (const item of action.payload) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      if (typeof record.id !== 'string' || !record.id) continue
      nextAuth.set(record.id, computeVisionProviderAuthFingerprint(record))
      nextById.set(record.id, record)
    }

    if (lastProviderAuth) {
      const authChanged = !mapsEqual(lastProviderAuth, nextAuth)
      const boundModelInvalidated = [...scopes.values()].some((entry) => {
        if (!entry.binding) return false
        const updated = nextById.get(entry.binding.providerId)
        return !updated || !modelStillAllowsVision(updated, entry.binding.modelId)
      })
      if (authChanged || boundModelInvalidated) {
        invalidateVisionOcrAccount()
      }
      lastProviderAuth = nextAuth
      return
    }

    // First snapshot since startup/reset: check active scopes against the incoming
    // provider auth state instead of blindly revoking on routine background sync.
    const anyScopeMismatch = [...scopes.values()].some((entry) => {
      if (!entry.binding) return true
      const updated = nextById.get(entry.binding.providerId)
      if (!updated) return true
      if (nextAuth.get(entry.binding.providerId) !== entry.binding.authFingerprint) return true
      return !modelStillAllowsVision(updated, entry.binding.modelId)
    })
    const runtimeChanged = [...initialAuth].some(([id, fingerprint]) => nextAuth.get(id) !== fingerprint)
    initialAuth.clear()
    if (runtimeChanged || anyScopeMismatch) {
      invalidateVisionOcrAccount()
    }
    lastProviderAuth = nextAuth
  }
}
