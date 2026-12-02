/**
 * Anthropic prompt caching with fixed system/memory anchors and a rolling tail.
 */
import type { LanguageModelV3Message, SharedV3ProviderOptions } from '@ai-sdk/provider'
import { definePlugin } from '@cherrystudio/ai-core/core/plugins'
import { estimateTextTokens } from '@renderer/services/TokenService'
import type { AnthropicCacheControlSettings } from '@renderer/types/provider'
import type { LanguageModelMiddleware } from 'ai'

import type { CacheExtensionAttempt } from '../promptCache'

export const ANTHROPIC_EXTENDED_TTL_MIN_TOKENS = 16_384
const CACHE_EXTENSION = 'no_anthropic_1h_ttl'

function estimatePromptTokens(prompt: LanguageModelV3Message[]): number {
  return prompt.reduce((total, message) => {
    if (message.role === 'system') return total + estimateTextTokens(message.content)
    return (
      total +
      message.content.reduce((sum, part) => {
        if (part.type === 'text') return sum + estimateTextTokens(part.text)
        if (part.type === 'tool-call') return sum + estimateTextTokens(JSON.stringify(part.input) ?? '')
        if (part.type === 'tool-result') return sum + estimateTextTokens(JSON.stringify(part.output))
        return sum
      }, 0)
    )
  }, 0)
}

function lastCacheablePart(message: Exclude<LanguageModelV3Message, { role: 'system' }>): number {
  return message.content.findLastIndex(
    (part) =>
      (part.type === 'text' && part.text.trim() !== '') ||
      part.type === 'file' ||
      part.type === 'tool-call' ||
      part.type === 'tool-result'
  )
}

export function selectAnthropicCacheBreakpointIndices(
  prompt: LanguageModelV3Message[],
  settings: AnthropicCacheControlSettings,
  tokens = estimatePromptTokens(prompt)
): number[] {
  if (!settings.tokenThreshold) return []

  let systemIndex = -1
  let memoryIndex = -1
  let index = 0
  for (; index < prompt.length; index++) {
    const message = prompt[index]
    if (message.role !== 'system') break
    if (/^<(?:context-checkpoint-instructions|user-confirmed-conversation-memory)>/.test(message.content.trimStart())) {
      memoryIndex = index
    } else if (settings.cacheSystemMessage && message.content.trim()) {
      systemIndex = index
    }
  }

  const indices = [systemIndex, memoryIndex].filter((index) => index >= 0)
  if (tokens >= settings.tokenThreshold) {
    const tail: number[] = []
    for (; index < prompt.length; index++) {
      const message = prompt[index]
      if (message.role !== 'system' && lastCacheablePart(message) >= 0) tail.push(index)
    }
    const last = tail.at(-1)
    if (last !== undefined) {
      // The preceding user is normally the last cached turn. During a tool
      // loop the preceding assistant/tool message can be the stable edge.
      const previousUser =
        prompt[last].role === 'user'
          ? tail.slice(-3, -1).find((i) => last - i <= 2 && prompt[i].role === 'user')
          : undefined
      const previous = previousUser ?? tail.at(-2)
      if (previous !== undefined && last - previous <= 2) indices.push(previous)
      indices.push(last)
    }
  }
  return indices.sort((a, b) => a - b)
}

function withoutCacheControl(
  options?: SharedV3ProviderOptions,
  scope = 'anthropic'
): SharedV3ProviderOptions | undefined {
  const anthropic = options?.[scope]
  if (!anthropic || (!('cacheControl' in anthropic) && !('cache_control' in anthropic))) return options
  const other = { ...anthropic }
  delete other.cacheControl
  delete other.cache_control
  return { ...options, [scope]: other }
}

export function applyAnthropicPromptCaching(
  prompt: LanguageModelV3Message[],
  settings: AnthropicCacheControlSettings,
  cacheExtensionAttempt?: CacheExtensionAttempt,
  toolTokens = 0
): LanguageModelV3Message[] {
  if (!settings.tokenThreshold) return prompt
  const tokens = estimatePromptTokens(prompt) + toolTokens
  const indices = selectAnthropicCacheBreakpointIndices(prompt, settings, tokens)
  const extended =
    indices.length > 0 &&
    tokens >= ANTHROPIC_EXTENDED_TTL_MIN_TOKENS &&
    !!cacheExtensionAttempt &&
    !cacheExtensionAttempt.disabled.has(CACHE_EXTENSION)
  if (extended) cacheExtensionAttempt.used.add(CACHE_EXTENSION)
  const cacheControl = extended ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
  const withCache = (providerOptions?: SharedV3ProviderOptions) => ({
    ...providerOptions,
    anthropic: { ...providerOptions?.anthropic, cacheControl }
  })

  return prompt.map((message, index) => {
    const providerOptions = withoutCacheControl(message.providerOptions)
    const selected = indices.includes(index)
    if (message.role === 'system') {
      return { ...message, providerOptions: selected ? withCache(providerOptions) : providerOptions }
    }
    const last = selected ? lastCacheablePart(message) : -1
    const content = message.content.map((part, partIndex) => {
      const options = withoutCacheControl(part.providerOptions)
      return { ...part, providerOptions: partIndex === last ? withCache(options) : options }
    })
    return { ...message, content, providerOptions } as LanguageModelV3Message
  })
}

function anthropicCacheMiddleware(
  settings: AnthropicCacheControlSettings,
  cacheExtensionAttempt?: CacheExtensionAttempt
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ model, params }) => {
      if (!settings.tokenThreshold || params.prompt.length === 0) return params
      // Intentional breakpoints live on messages only, so tool definitions
      // cannot introduce a preceding 5m marker or consume one of four slots.
      const tools = params.tools?.map((tool) => {
        if (tool.type !== 'function') return tool
        const providerOptions = withoutCacheControl(tool.providerOptions)
        return providerOptions === tool.providerOptions ? tool : { ...tool, providerOptions }
      })
      return {
        ...params,
        tools,
        providerOptions: withoutCacheControl(withoutCacheControl(params.providerOptions), model.provider.split('.')[0]),
        prompt: applyAnthropicPromptCaching(
          params.prompt,
          settings,
          cacheExtensionAttempt,
          tools?.length ? estimateTextTokens(JSON.stringify(tools)) : 0
        )
      }
    }
  }
}

export const createAnthropicCachePlugin = (
  settings: AnthropicCacheControlSettings,
  cacheExtensionAttempt?: CacheExtensionAttempt
) =>
  definePlugin({
    name: 'anthropicCache',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(anthropicCacheMiddleware(settings, cacheExtensionAttempt))
    }
  })
