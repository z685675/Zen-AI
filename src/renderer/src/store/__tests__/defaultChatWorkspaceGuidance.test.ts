import { DEFAULT_AI_CHAT_SYSTEM_PROMPT, DEFAULT_AI_CHAT_WORKSPACE_GUIDANCE } from '@renderer/config/prompts'
import { createMigrate } from 'redux-persist'
import { describe, expect, it } from 'vitest'

import { addDefaultChatWorkspaceGuidance } from '../migrations/defaultChatWorkspaceGuidance'

describe('default chat workspace handoff guidance migration (230)', () => {
  it('includes Smart Assistant handoff guidance in the default chat prompt', () => {
    expect(DEFAULT_AI_CHAT_SYSTEM_PROMPT).toContain('Hand off to Smart Assistant')
    expect(DEFAULT_AI_CHAT_SYSTEM_PROMPT).toContain('转交智能助手')
    expect(DEFAULT_AI_CHAT_SYSTEM_PROMPT).toContain('智能助手')
  })

  it('refreshes the previous built-in prompt while preserving custom prompts', async () => {
    const previousPrompt = DEFAULT_AI_CHAT_SYSTEM_PROMPT.replace(`\n${DEFAULT_AI_CHAT_WORKSPACE_GUIDANCE}`, '')
    const state = {
      _persist: { version: 229, rehydrated: true },
      assistants: {
        defaultAssistant: { prompt: previousPrompt },
        assistants: [
          { id: 'default', prompt: previousPrompt },
          { id: 'custom', prompt: previousPrompt }
        ]
      }
    }

    const migrate = createMigrate({ '230': addDefaultChatWorkspaceGuidance as any })
    const result: any = await migrate(state, 230)

    expect(result.assistants.defaultAssistant.prompt).toBe(DEFAULT_AI_CHAT_SYSTEM_PROMPT)
    expect(result.assistants.assistants[0].prompt).toBe(DEFAULT_AI_CHAT_SYSTEM_PROMPT)
    expect(result.assistants.assistants[1].prompt).toBe(previousPrompt)
  })

  it('preserves user-customized default assistant prompt', () => {
    const state = {
      assistants: {
        defaultAssistant: { prompt: 'My custom default prompt' },
        assistants: [{ id: 'default', prompt: 'My custom built-in prompt' }]
      }
    }

    addDefaultChatWorkspaceGuidance(state)

    expect(state.assistants.defaultAssistant.prompt).toBe('My custom default prompt')
    expect(state.assistants.assistants[0].prompt).toBe('My custom built-in prompt')
  })
})

it('migrates only an exact built-in prompt, never a custom prefix, blank or other role', async () => {
  const { V232_SYSTEM_PROMPT: old, migrateDefaultPrompt233 } = await import('../migrations/defaultPrompt233')
  const data = {
    assistants: {
      defaultAssistant: { prompt: old },
      assistants: [
        { id: 'default', prompt: old + ' ' },
        { id: 'default', prompt: '' },
        { id: 'custom', prompt: old },
        { id: 'default', prompt: old }
      ]
    }
  }
  migrateDefaultPrompt233(data)
  expect(data.assistants.defaultAssistant.prompt).toBe(DEFAULT_AI_CHAT_SYSTEM_PROMPT)
  expect(data.assistants.assistants.map((a) => a.prompt)).toEqual([old + ' ', '', old, DEFAULT_AI_CHAT_SYSTEM_PROMPT])
  expect(DEFAULT_AI_CHAT_SYSTEM_PROMPT.split(/\s+/).length).toBeLessThanOrEqual(150)
})
