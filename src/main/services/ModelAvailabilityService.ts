import { createHash, randomUUID } from 'node:crypto'

import { loggerService } from '@logger'
import {
  type AvailableModelDescriptor,
  type ModelAvailabilitySnapshot,
  parseAvailableModels
} from '@shared/config/modelAvailability'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { intersectModelCapabilities, setProviderModelCapabilities } from '@shared/modelCapabilities'
import { discardResponseBody } from '@shared/modelTransport'
import { splitApiKeyString } from '@shared/utils/apiKeys'
import type { Provider } from '@types'

import { managedApiFetch } from './modelTransport/apiFetch'

const logger = loggerService.withContext('ModelAvailabilityService')
const snapshots = new Map<string, ModelAvailabilitySnapshot>()
const pending = new Map<string, Promise<ModelAvailabilitySnapshot | undefined>>()
type Identity = Pick<Provider, 'id' | 'apiHost' | 'apiKey'>
type Source = {
  fingerprint: string
  id: string
  // undefined: no authoritative response yet. null: Key 0 explicitly rejected.
  video?: Map<string, AvailableModelDescriptor> | null
}
const requestedSources = new Map<string, Source>()

function validProvider(provider: Identity): boolean {
  if (
    !provider ||
    typeof provider.id !== 'string' ||
    !provider.id ||
    provider.id.length > 256 ||
    typeof provider.apiHost !== 'string' ||
    typeof provider.apiKey !== 'string' ||
    provider.apiKey.length > 64_000
  )
    return false
  try {
    const url = new URL(provider.apiHost)
    return url.protocol === 'https:' && !url.username && !url.password && isZenManagedApiHost(provider.apiHost)
  } catch {
    return false
  }
}

export const availabilityFingerprint = (provider: Identity): string =>
  createHash('sha256').update(`${provider.id}\n${provider.apiHost}\n${provider.apiKey}`).digest('hex')

export function getVideoAvailability(provider: Identity) {
  if (!validProvider(provider)) return
  const source = requestedSources.get(provider.id)
  if (source && source.fingerprint === availabilityFingerprint(provider))
    return { sourceId: source.id, models: source.video }
  return undefined
}

export function rejectVideoKey(provider: Identity, sourceId: string) {
  const source = requestedSources.get(provider.id)
  if (source?.id === sourceId && source.fingerprint === availabilityFingerprint(provider)) source.video = null
}

export function pendingAvailability(provider: Identity) {
  const source = getVideoAvailability(provider)
  return source && pending.get(source.sourceId)
}

export function getCachedModelAvailability(provider: Identity): ModelAvailabilitySnapshot | undefined {
  const value = snapshots.get(provider.id)
  return value?.fingerprint === availabilityFingerprint(provider) ? value : undefined
}

export async function refreshModelAvailability(
  provider: Identity & Pick<Provider, 'enabled'>,
  force = false
): Promise<ModelAvailabilitySnapshot | undefined> {
  if (!validProvider(provider)) return undefined
  if (!provider.enabled || !provider.apiKey.trim()) {
    requestedSources.delete(provider.id)
    snapshots.delete(provider.id)
    setProviderModelCapabilities(provider.id, [])
    return undefined
  }
  const fingerprint = availabilityFingerprint(provider)
  let current = requestedSources.get(provider.id)
  if (!current || current.fingerprint !== fingerprint) {
    setProviderModelCapabilities(provider.id, [])
    snapshots.delete(provider.id)
    current = { fingerprint, id: randomUUID() }
    requestedSources.set(provider.id, current)
  }
  const source = current
  const cached = getCachedModelAvailability(provider)
  if (!force && cached && Date.now() - cached.fetchedAt < 60_000) return cached
  const key = source.id
  const existing = pending.get(key)
  if (existing) return existing
  const keys = [...new Set(splitApiKeyString(provider.apiKey))]
  if (!keys.length || keys.length > 32) return undefined
  const task = (async () => {
    try {
      const settled = await Promise.allSettled(
        keys.map(async (apiKey) => {
          const response = await managedApiFetch(new URL('/api/client/models', provider.apiHost).toString(), {
            headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(8_000),
            redirect: 'error'
          })
          if (!response.ok || response.headers.get('X-Zen-Models-Authoritative') !== '1') {
            discardResponseBody(response)
            if (response.status === 401) return null
            throw new Error(`model_availability_http_${response.status}`)
          }
          return parseAvailableModels(await response.json())
        })
      )
      if (requestedSources.get(provider.id) !== source) return undefined
      const first = settled[0]
      if (first.status === 'fulfilled') {
        source.video = first.value && new Map(first.value.map((model) => [model.id, model]))
      }
      // A failed secondary key still prevents a partial rotation snapshot.
      const results = settled.map((result) => {
        if (result.status === 'rejected') throw result.reason
        return result.value
      })
      const modelsByKey = results.filter((models) => models !== null)
      if (!modelsByKey.length) throw new Error('model_availability_no_authorized_keys')
      // Rotation must be safe for every authorized key, not grant the union of
      // permissions and fail when the next request happens to choose another key.
      const models = (modelsByKey[0] ?? []).filter((model) =>
        modelsByKey.every((list) => list.some((candidate) => candidate.id === model.id))
      )
      const safeModels = models.map((entry) => ({
        ...entry,
        model_capabilities: intersectModelCapabilities(
          modelsByKey.map((list) => list.find((m) => m.id === entry.id)?.model_capabilities)
        )
      }))
      const snapshot = { providerId: provider.id, fingerprint, fetchedAt: Date.now(), models: safeModels }
      snapshots.set(provider.id, snapshot)
      setProviderModelCapabilities(provider.id, snapshot.models)
      return snapshot
    } catch (error) {
      logger.warn('Availability refresh failed; retaining last complete snapshot', { providerId: provider.id, error })
      return requestedSources.get(provider.id) === source ? cached : undefined
    } finally {
      pending.delete(key)
    }
  })()
  pending.set(key, task)
  return task
}
