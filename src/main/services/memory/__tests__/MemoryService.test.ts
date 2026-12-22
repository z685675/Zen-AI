import type { MemoryConfig } from '@types'
import { expect, it, vi } from 'vitest'

import MemoryService from '../MemoryService'

const sdk = vi.hoisted(() => ({
  init: vi.fn(async () => undefined),
  embedQuery: vi.fn(async () => [0.25, 0.75])
}))

// Keep the real knowledge Embeddings wrapper, replacing only the provider and external I/O.
vi.mock('@main/knowledge/embedjs/embeddings/EmbeddingsFactory', () => ({ default: { create: () => sdk } }))
vi.mock('@main/config', () => ({ DATA_PATH: '' }))
vi.mock('@main/utils', () => ({ makeSureDirExists: vi.fn() }))
vi.mock('@libsql/client', () => ({ createClient: vi.fn() }))

it('keeps legacy memory embeddings working without the retired MCP memory server', async () => {
  const memory = MemoryService.reload()
  memory.setConfig({ embeddingModel: { id: 'fixture' }, embeddingApiClient: {} } as MemoryConfig)
  const vector = await memory['generateEmbedding']('offline sample')
  expect(sdk.init).toHaveBeenCalledOnce()
  expect(sdk.embedQuery).toHaveBeenCalledWith('offline sample')
  expect(vector).toHaveLength(1536)
  expect(vector.slice(0, 3)).toEqual([0.25, 0.75, 0])
  MemoryService.reload()
})
