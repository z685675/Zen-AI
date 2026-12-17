import type { Model, Provider } from '@renderer/types'
import { CLIENT_CONNECTION_ORIGIN } from '@shared/clientConnections'
import { beforeEach, expect, it, vi } from 'vitest'

import { configurePairedProvider, syncPairedModels } from '../ProviderImportService'
const mocks = vi.hoisted(() => ({
  state: { providers: [] as Provider[], defaultModel: undefined as Model | undefined },
  fetch: vi.fn()
}))
vi.mock('@renderer/store', () => ({
  persistor: { flush: vi.fn() },
  default: { getState: () => ({ llm: mocks.state }), dispatch: vi.fn() }
}))
vi.mock('@renderer/store/llm', () => ({
  addProvider: (v: Provider) => mocks.state.providers.unshift(v),
  updateProviders: (v: Provider[]) => {
    mocks.state.providers = v
  },
  updateProvider: (v: Provider) => Object.assign(mocks.state.providers.find((p) => p.id === v.id) ?? {}, v),
  setDefaultModel: ({ model }: { model: Model }) => {
    mocks.state.defaultModel = model
  }
}))
vi.mock('../ApiService', () => ({ fetchModels: mocks.fetch }))
vi.mock('../RemoteModelPolicyService', () => ({ reconcileRemoteModelPolicyDefaults: vi.fn() }))
vi.mock('@renderer/utils/modelAvailability', () => ({
  getAvailableChatModels: (ps: Provider[]) => ps.flatMap((p) => p.models)
}))
vi.mock('../ProviderModelSyncUtils', () => ({
  getProviderModelSyncFingerprint: (p: Provider) => p.apiHost + p.apiKey,
  mergeSyncedProviderModels: (p: Provider, models: Model[]) => ({
    ...p,
    models,
    modelSync: { remoteModelIds: models.map((m) => m.id) }
  })
}))
const data = {
  id: 'new-api-token-7',
  type: 'new-api',
  apiKey: 'sk-' + 'a'.repeat(48),
  baseUrl: CLIENT_CONNECTION_ORIGIN,
  name: 'test',
  source: 'new-api'
} as const
beforeEach(() => {
  mocks.state.providers = []
  mocks.state.defaultModel = undefined
  mocks.fetch.mockReset()
})
it('keeps other providers, is idempotent and requires explicit replacement without old headers', () => {
  const other = { id: 'other', enabled: true } as Provider
  mocks.state.providers.push(other)
  expect(configurePairedProvider(data)).toBe('saved')
  expect(configurePairedProvider(data)).toBe('saved')
  expect(mocks.state.providers).toHaveLength(2)
  mocks.state.providers[0].extra_headers = { custom: 'old' }
  const next = { ...data, apiKey: data.apiKey + 'b' }
  expect(configurePairedProvider(next)).toBe('replace')
  expect(configurePairedProvider(next, true)).toBe('saved')
  expect(mocks.state.providers[0].apiKey).toBe(next.apiKey)
  expect(mocks.state.providers[0].extra_headers).toBeUndefined()
  expect(mocks.state.providers[1]).toBe(other)
  mocks.state.providers[0].apiHost = 'https://other.invalid'
  expect(configurePairedProvider(next, true)).toBe('conflict')
})
it('retains credentials on empty sync, retries only listing and excludes video from defaults', async () => {
  configurePairedProvider(data)
  mocks.fetch.mockResolvedValueOnce([]).mockResolvedValueOnce([
    { id: 'sora-2', provider: data.id },
    { id: 'chat', provider: data.id }
  ])
  expect(await syncPairedModels(data)).toBe(0)
  expect(mocks.state.providers[0].apiKey).toBe(data.apiKey)
  expect(await syncPairedModels(data)).toBe(2)
  expect(mocks.state.defaultModel?.id).toBe('chat')
})
it('discards stale sync on concurrent key change', async () => {
  configurePairedProvider(data)
  mocks.fetch.mockImplementation(() => {
    mocks.state.providers[0].apiKey = 'changed'
    return [{ id: 'chat' }]
  })
  expect(await syncPairedModels(data)).toBe(0)
  expect(mocks.state.providers[0].models).toHaveLength(0)
})
