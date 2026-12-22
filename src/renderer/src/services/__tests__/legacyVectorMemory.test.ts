import { memorySearchTool } from '@renderer/aiCore/tools/MemorySearchTool'
import queue from '@renderer/queue/KnowledgeQueue'
import {
  getGlobalMemoryEnabled,
  initialState,
  selectChatProfileEnabled,
  selectGlobalMemoryEnabled
} from '@renderer/store/memory'
import { expect, it, vi } from 'vitest'

import { MemoryProcessor } from '../MemoryProcessor'

const spies = vi.hoisted(() => ({ llm: vi.fn(), service: vi.fn(), embed: vi.fn(), store: vi.fn() }))
vi.mock('../ApiService', () => ({ fetchGenerate: spies.llm }))
vi.mock('../MemoryService', () => ({ default: { getInstance: spies.service } }))
vi.mock('../KnowledgeService', () => ({ getKnowledgeBaseParams: spies.embed }))
vi.mock('@renderer/store', () => ({ default: { getState: spies.store } }))
vi.mock('@renderer/hooks/useModel', () => ({ getModel: vi.fn() }))
vi.mock('@renderer/hooks/useSettings', () => ({ getStoreSetting: vi.fn() }))
vi.mock('@renderer/services/NotificationService', () => ({ NotificationService: {} }))
vi.mock('@renderer/databases', () => ({ default: {} }))
vi.mock('@renderer/utils', () => ({ uuid: vi.fn() }))

it('ignores restored legacy flags and makes zero LLM, database and embedding calls', async () => {
  const memoryConfig = { llmModel: { id: 'llm', provider: 'old' }, embeddingModel: { id: 'embed', provider: 'old' } }
  const state = {
    memory: {
      ...initialState,
      chatProfileEnabled: undefined,
      globalMemoryEnabled: true,
      memoryConfig: { ...initialState.memoryConfig, ...memoryConfig }
    }
  }
  spies.store.mockReturnValue(state)
  expect(selectGlobalMemoryEnabled(state)).toBe(false)
  expect(getGlobalMemoryEnabled(state)).toBe(false)
  expect(selectChatProfileEnabled(state)).toBe(true)
  expect(state.memory.globalMemoryEnabled).toBe(true)
  expect(selectChatProfileEnabled({ memory: { ...state.memory, chatProfileEnabled: false } })).toBe(false)
  const processor = new MemoryProcessor()
  const config = { memoryConfig: state.memory.memoryConfig }
  const messages = [
    { role: 'user', content: 'private words' },
    { role: 'assistant', content: 'other words' }
  ] as const
  expect(await processor.extractFacts([...messages], config)).toEqual([])
  expect(await processor.updateMemories(['fact'], config)).toEqual([])
  expect(await processor.processConversation([...messages], config)).toEqual({ facts: [], operations: [] })
  expect(await processor.searchRelevantMemories('query', config)).toEqual([])
  expect(
    await memorySearchTool('old').execute!({ query: 'query', limit: 5 }, { messages: [], toolCallId: 'id' })
  ).toEqual([])
  expect(spies.llm).not.toHaveBeenCalled()
  expect(spies.service).not.toHaveBeenCalled()
})
it('does not resume pending or failed knowledge items on startup or manual queue entry', async () => {
  spies.store.mockReturnValue({
    knowledge: { bases: [{ id: 'old', items: [{ processingStatus: 'pending' }, { processingStatus: 'failed' }] }] }
  })
  const process = vi.spyOn(queue, 'processQueue')
  await queue.checkAllBases()
  expect(process).not.toHaveBeenCalled()
  await queue.processQueue('old')
  expect(spies.store).not.toHaveBeenCalled()
  expect(spies.embed).not.toHaveBeenCalled()
})
