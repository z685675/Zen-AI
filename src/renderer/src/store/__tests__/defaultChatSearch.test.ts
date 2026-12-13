import { DEFAULT_AI_CHAT_SYSTEM_PROMPT } from '@renderer/config/prompts'
import { getDefaultAssistant, getDefaultTopic } from '@renderer/services/AssistantService'
import { createMigrate } from 'redux-persist'
import { describe, expect, it, vi } from 'vitest'

import { enableDefaultChatSearch } from '../migrations/defaultChatSearch'
vi.mock('@renderer/store', () => ({ default: {} }))
vi.mock('@renderer/store/assistants', () => ({}))
vi.mock('@renderer/hooks/useStore', () => ({}))
vi.mock('@renderer/i18n', () => ({ default: { t: (key: string) => key } }))
describe('topic search defaults', () => {
  it('enables only built-in default chat on creation', () => {
    const assistant = getDefaultAssistant()
    expect(assistant).toMatchObject({ enableWebSearch: true, webSearchProviderId: 'auto-free' })
    expect(assistant.topics[0].enableWebSearch).toBe(true)
    expect(getDefaultTopic('custom').enableWebSearch).toBe(false)
    expect(assistant.prompt).not.toContain('invoke it before answering')
  })
  it('upgrades once, replaces only the old built-in prompt and preserves explicit topic choices', async () => {
    const old = DEFAULT_AI_CHAT_SYSTEM_PROMPT.replace(
      /- If web search is available,.*$/m,
      '- Web search is explicitly enabled for individual requests. If a web-search tool is available, the user enabled it for this request: invoke it before answering. If no web-search tool is available, do not attempt or claim online verification.'
    )
    const state = {
      _persist: { version: 228, rehydrated: true },
      assistants: {
        defaultAssistant: { prompt: old },
        assistants: [
          {
            id: 'default',
            prompt: 'custom instructions',
            enableWebSearch: false,
            topics: [{ enableWebSearch: false }, {}]
          },
          { id: 'custom', enableWebSearch: false }
        ]
      }
    }
    const migrate = createMigrate({ '229': enableDefaultChatSearch as any })
    const result: any = await migrate(state, 229)
    expect(result.assistants.defaultAssistant).toMatchObject({
      enableWebSearch: true,
      webSearchProviderId: 'auto-free',
      prompt: DEFAULT_AI_CHAT_SYSTEM_PROMPT
    })
    const [builtin, custom] = result.assistants.assistants
    expect(builtin).toMatchObject({
      enableWebSearch: true,
      webSearchProviderId: 'auto-free',
      prompt: 'custom instructions',
      topics: [{ enableWebSearch: false }, { enableWebSearch: true }]
    })
    expect(custom).toEqual({ id: 'custom', enableWebSearch: false })
    result._persist.version = 229
    builtin.enableWebSearch = false
    await migrate(result, 229)
    expect(builtin.enableWebSearch).toBe(false)
  })
  it.each(['tavily', 'bocha', 'searxng'] as const)('keeps %s and user settings', (webSearchProviderId) => {
    const item = { webSearchProviderId, enableWebSearch: false, id: 'default' }
    const state = { assistants: { defaultAssistant: { ...item }, assistants: [{ ...item }] } }
    enableDefaultChatSearch(state)
    expect(state.assistants.defaultAssistant).toEqual(item)
    expect(state.assistants.assistants[0]).toEqual(item)
  })
})

it('preserves providers and switches even when upgrading across 221/222', async () => {
  const { default: migrate } = await import('../migrate')
  const item = {
    id: 'default',
    prompt: 'my prompt',
    webSearchProviderId: 'bocha',
    enableWebSearch: false,
    topics: [{ enableWebSearch: true }]
  }
  const state = {
    _persist: { version: 220, rehydrated: true },
    settings: { fontSize: 14 },
    websearch: {},
    assistants: {
      defaultAssistant: { ...item },
      assistants: [{ ...item }, { id: 'custom', enableWebSearch: true, topics: [{ enableWebSearch: true }] }]
    }
  }
  const result: any = await migrate(state, 229)
  expect(result.assistants.defaultAssistant).toMatchObject(item)
  expect(result.assistants.assistants[0]).toMatchObject(item)
  expect(result.assistants.assistants[1]).toMatchObject({ enableWebSearch: true, topics: [{ enableWebSearch: true }] })
}, 20000)
