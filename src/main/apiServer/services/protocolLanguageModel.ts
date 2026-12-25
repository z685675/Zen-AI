import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createXai } from '@ai-sdk/xai'
import type { VisionModelProtocol } from '@shared/agents/modelProtocol'
import type { Provider } from '@types'
import type { LanguageModel } from 'ai'

function normalizeGeminiBaseUrl(baseUrl: string) {
  return baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v\d+(?:alpha|beta)?$/i, '/v1beta')
}

export function createProtocolLanguageModel(
  provider: Pick<Provider, 'id' | 'apiKey' | 'apiHost' | 'extra_headers'>,
  modelId: string,
  target: VisionModelProtocol,
  fetch: typeof globalThis.fetch
): LanguageModel {
  const options = { apiKey: provider.apiKey, baseURL: provider.apiHost, headers: provider.extra_headers, fetch }
  const name = `zen-${provider.id}`
  switch (target) {
    case 'anthropic-messages':
      return createAnthropic(options)(modelId)
    case 'gemini':
      return createGoogleGenerativeAI({ ...options, baseURL: normalizeGeminiBaseUrl(provider.apiHost), name })(modelId)
    case 'xai-chat':
      return createXai(options).chat(modelId)
    case 'openai-responses':
      return createOpenAI({ ...options, name }).responses(modelId)
    case 'openai-chat':
      return createOpenAICompatible({ ...options, name, includeUsage: true }).chatModel(modelId)
  }
}
