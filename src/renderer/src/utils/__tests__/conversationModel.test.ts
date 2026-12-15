import { modelRecoveryIntents } from '@renderer/services/modelRecoveryIntents'
import type { Assistant, Model, Topic } from '@renderer/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getAssistantConversationModel,
  getNewConversationModel,
  getTopicConversationAssistant,
  getTopicConversationModel,
  isSameModel,
  shouldPersistConversationModelAsDefault
} from '../conversationModel'

const oldModel = { id: 'gpt-5.4', provider: 'zen', name: 'GPT 5.4', group: 'OpenAI' } satisfies Model
const lunaModel = {
  id: 'gpt-5.6-luna',
  provider: 'zen',
  name: 'GPT 5.6 Luna',
  group: 'OpenAI'
} satisfies Model
const customModel = { id: 'claude-opus-4-6', provider: 'zen', name: 'Claude', group: 'Anthropic' } satisfies Model

const createAssistant = (overrides: Partial<Assistant> = {}): Assistant => ({
  id: 'default',
  name: 'Default',
  prompt: '',
  topics: [],
  type: 'assistant',
  model: oldModel,
  ...overrides
})

const createTopic = (model?: Model): Topic => ({
  id: 'topic-1',
  assistantId: 'default',
  name: 'Topic',
  createdAt: '2026-07-22T00:00:00.000Z',
  updatedAt: '2026-07-22T00:00:00.000Z',
  messages: [],
  model
})

describe('conversation model policy', () => {
  beforeEach(() => {
    for (const slot of ['global:chat', 'assistant:default:model', 'assistant:default:defaultModel', 'topic:topic-1'])
      modelRecoveryIntents.set(slot, undefined)
  })
  it('uses the current global default for a new default-assistant conversation', () => {
    expect(getNewConversationModel(createAssistant(), lunaModel)).toBe(lunaModel)
  })

  it('keeps an explicitly configured model for a specialized assistant', () => {
    const assistant = createAssistant({ id: 'writer', model: customModel })

    expect(getNewConversationModel(assistant, lunaModel)).toBe(customModel)
  })

  it('keeps a historical topic model while a new topic can use Luna', () => {
    const assistant = createAssistant()

    expect(getTopicConversationModel(createTopic(oldModel), assistant, lunaModel)).toBe(oldModel)
    expect(getTopicConversationModel(createTopic(lunaModel), assistant, oldModel)).toBe(lunaModel)
  })

  it('falls back to the historical assistant model for topics created before model snapshots existed', () => {
    expect(getTopicConversationModel(createTopic(), createAssistant(), lunaModel)).toBe(oldModel)
  })

  it('does not escape exhausted configured fallbacks into an unrelated global model', () => {
    const thirdParty = { ...customModel, provider: 'third-party' }
    modelRecoveryIntents.set('topic:topic-1', { preferred: 'zen:A', actual: null })
    expect(getTopicConversationModel(createTopic(), createAssistant(), thirdParty)).toBeUndefined()
    modelRecoveryIntents.set('assistant:default:model', { preferred: 'zen:A', actual: null })
    expect(getAssistantConversationModel(createAssistant({ model: undefined }), thirdParty)).toBeUndefined()
    modelRecoveryIntents.set('global:chat', { preferred: 'zen:A', actual: null })
    expect(getNewConversationModel(createAssistant(), undefined)).toBeUndefined()
  })

  it('compares both provider and model id', () => {
    expect(isSameModel(lunaModel, { ...lunaModel })).toBe(true)
    expect(isSameModel(lunaModel, { ...lunaModel, provider: 'other' })).toBe(false)
  })

  it('persists a model selected on a loaded blank conversation as the new default', () => {
    expect(shouldPersistConversationModelAsDefault(true, 0)).toBe(true)
  })

  it('keeps model changes inside an existing or still-loading conversation', () => {
    expect(shouldPersistConversationModelAsDefault(true, 1)).toBe(false)
    expect(shouldPersistConversationModelAsDefault(false, 0)).toBe(false)
  })

  it('keeps external search disabled when the topic has not opted in', () => {
    const assistant = getTopicConversationAssistant(createTopic(lunaModel), createAssistant())

    expect(assistant.webSearchProviderId).toBeUndefined()
    expect(assistant.enableWebSearch).toBe(false)
  })

  it('maps an opted-in topic to the free search provider', () => {
    const assistant = getTopicConversationAssistant(
      { ...createTopic(lunaModel), enableWebSearch: true },
      createAssistant()
    )

    expect(assistant.webSearchProviderId).toBe('auto-free')
    expect(assistant.enableWebSearch).toBe(true)
  })

  it('respects explicit topic opt-out and preserves the chosen search engine', () => {
    const original = createAssistant({ enableWebSearch: true, webSearchProviderId: 'tavily' })
    expect(getTopicConversationAssistant({ ...createTopic(), enableWebSearch: false }, original)).toMatchObject({
      enableWebSearch: false,
      webSearchProviderId: undefined
    })
    expect(
      getTopicConversationAssistant({ ...createTopic(), enableWebSearch: true }, original).webSearchProviderId
    ).toBe('tavily')
  })
})

vi.mock('@renderer/config/models/websearch', () => ({
  isMandatoryWebSearchModel: (model: Model) => model.provider === 'perplexity'
}))
it('temporarily suppresses optional search without rewriting topic preferences', () => {
  const topic = { ...createTopic({ ...oldModel, provider: 'perplexity' }), enableWebSearch: true }
  expect(getTopicConversationAssistant(topic, createAssistant()).enableWebSearch).toBe(false)
  expect(topic.enableWebSearch).toBe(true)
  expect(getTopicConversationAssistant({ ...topic, model: oldModel }, createAssistant()).enableWebSearch).toBe(true)
})
