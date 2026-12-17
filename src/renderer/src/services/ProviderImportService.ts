import store, { persistor } from '@renderer/store'
import { addProvider, setDefaultModel, updateProvider, updateProviders } from '@renderer/store/llm'
import type { Provider } from '@renderer/types'
import { getAvailableChatModels } from '@renderer/utils/modelAvailability'
import { isVideoEndpointModel } from '@shared/config/videoGeneration'
import { type PairingProvider, parsePairingProvider } from '@shared/providerPairing'
import { mutate } from 'swr'

import { fetchModels } from './ApiService'
import { getProviderModelSyncFingerprint, mergeSyncedProviderModels } from './ProviderModelSyncUtils'
import { reconcileRemoteModelPolicyDefaults } from './RemoteModelPolicyService'

export async function syncImportModels(provider: Provider, merge = true) {
  const models = await fetchModels(provider)
  return {
    models,
    provider: merge && models.length ? mergeSyncedProviderModels({ ...provider, models: [] }, models) : provider
  }
}
const find = (id: string) => store.getState().llm.providers.find((p) => p.id === id)

export function configurePairedProvider(payload: PairingProvider, replace = false) {
  const data = parsePairingProvider(payload)
  if (!data) return 'conflict'
  const { id, name, apiKey, type, baseUrl } = data
  const old = find(id)
  if (old && (old.type !== type || old.apiHost !== baseUrl || old.isSystem)) return 'conflict'
  const same = old?.apiKey === apiKey
  if (old && !same && !replace) return 'replace'
  const clean: Provider = {
    id,
    name: name.trim() || id,
    type,
    enabled: true,
    isSystem: false,
    apiHost: baseUrl,
    anthropicApiHost: baseUrl,
    apiKey,
    models: []
  }
  if (!old) store.dispatch(addProvider(clean))
  else if (same) {
    store.dispatch(updateProvider({ id, enabled: true, anthropicApiHost: baseUrl }))
  } else {
    // Replace the whole entry so old auth overrides and request headers cannot survive a key change.
    store.dispatch(updateProviders(store.getState().llm.providers.map((p) => (p.id === id ? clean : p))))
  }
  return 'saved'
}

export async function syncPairedModels(payload: PairingProvider) {
  const stored = find(payload.id)
  if (!stored || stored.apiKey !== payload.apiKey || stored.type !== payload.type || stored.apiHost !== payload.baseUrl)
    return 0
  const fingerprint = getProviderModelSyncFingerprint(stored)
  await persistor.flush()
  const { models } = await syncImportModels(stored, false)
  const latest = find(payload.id)
  if (
    !models.length ||
    !latest?.enabled ||
    latest.apiKey !== payload.apiKey ||
    getProviderModelSyncFingerprint(latest) !== fingerprint
  )
    return 0
  const merged = mergeSyncedProviderModels(latest, models)
  const count = merged.modelSync?.remoteModelIds?.length ?? 0
  if (!count) return 0
  store.dispatch(updateProvider({ id: latest.id, models: merged.models, modelSync: merged.modelSync }))
  const chats = () => getAvailableChatModels(store.getState().llm.providers).filter((m) => !isVideoEndpointModel(m))
  const valid = () =>
    chats().some(
      (m) =>
        m.id === store.getState().llm.defaultModel?.id && m.provider === store.getState().llm.defaultModel?.provider
    )
  if (!valid()) {
    reconcileRemoteModelPolicyDefaults()
    const fallback = chats().find((m) => m.provider === latest.id) ?? chats()[0]
    if (!valid() && fallback) store.dispatch(setDefaultModel({ model: fallback }))
  }
  return count
}
export async function initializePairedAssistant() {
  await window.api.agentLifecycle.bootstrapBuiltins(true)
  await mutate((key) => typeof key === 'string' && key.endsWith('/agents'))
}
