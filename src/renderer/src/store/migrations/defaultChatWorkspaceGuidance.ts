import { DEFAULT_AI_CHAT_SYSTEM_PROMPT, DEFAULT_AI_CHAT_WORKSPACE_GUIDANCE } from '@renderer/config/prompts'
import type { Assistant } from '@renderer/types'

type ChatPromptTarget = Partial<Pick<Assistant, 'prompt'>>

const previousBuiltInPrompt = DEFAULT_AI_CHAT_SYSTEM_PROMPT.replace(
  `\n${DEFAULT_AI_CHAT_WORKSPACE_GUIDANCE}`,
  ''
).trim()

export function addDefaultChatWorkspaceGuidance<
  T extends { assistants?: { defaultAssistant?: ChatPromptTarget; assistants?: (ChatPromptTarget & { id: string })[] } }
>(state: T): T {
  const defaults = [
    state.assistants?.defaultAssistant,
    ...(state.assistants?.assistants?.filter((item) => item.id === 'default') ?? [])
  ]
  for (const assistant of defaults) {
    if (!assistant) continue
    const trimmed = assistant.prompt?.trim()
    if (!trimmed || trimmed === previousBuiltInPrompt) {
      assistant.prompt = DEFAULT_AI_CHAT_SYSTEM_PROMPT
    }
  }
  return state
}
