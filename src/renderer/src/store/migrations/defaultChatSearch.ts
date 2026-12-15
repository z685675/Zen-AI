import { DEFAULT_AI_CHAT_SYSTEM_PROMPT, DEFAULT_AI_CHAT_WORKSPACE_GUIDANCE } from '@renderer/config/prompts'
import type { Assistant } from '@renderer/types'

type ChatDefaults = Partial<Pick<Assistant, 'prompt' | 'webSearchProviderId' | 'enableWebSearch' | 'topics'>>
const oldSearchRule =
  '- Web search is explicitly enabled for individual requests. If a web-search tool is available, the user enabled it for this request: invoke it before answering. If no web-search tool is available, do not attempt or claim online verification.'
const newSearchRule =
  '- If web search is available, use it only for time-sensitive questions, external fact checks or explicit requests to search. Otherwise answer directly. Never claim online verification without evidence.'

const previousPrompts = new Set([
  DEFAULT_AI_CHAT_SYSTEM_PROMPT.replace(newSearchRule, oldSearchRule).trim(),
  DEFAULT_AI_CHAT_SYSTEM_PROMPT.replace(`\n${DEFAULT_AI_CHAT_WORKSPACE_GUIDANCE}`, '')
    .replace(newSearchRule, oldSearchRule)
    .trim()
])

export function enableDefaultChatSearch<
  T extends { assistants?: { defaultAssistant?: ChatDefaults; assistants?: (ChatDefaults & { id: string })[] } }
>(state: T): T {
  const defaults = [
    state.assistants?.defaultAssistant,
    ...(state.assistants?.assistants?.filter((item) => item.id === 'default') ?? [])
  ]
  for (const assistant of defaults) {
    if (!assistant) continue
    if (assistant.prompt && previousPrompts.has(assistant.prompt.trim()))
      assistant.prompt = DEFAULT_AI_CHAT_SYSTEM_PROMPT
    if (assistant.webSearchProviderId && assistant.webSearchProviderId !== 'auto-free') continue
    assistant.webSearchProviderId = 'auto-free'
    assistant.enableWebSearch = true
    // A stored false may be a deliberate opt-out. Never erase topic choices.
    for (const topic of assistant.topics ?? []) topic.enableWebSearch ??= true
  }
  return state
}
