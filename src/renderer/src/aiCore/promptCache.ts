/**
 * Utilities for keeping prompt-cache requests compatible with both native
 * OpenAI SDK providers and OpenAI-compatible providers.
 *
 * Native OpenAI SDK providers accept `promptCacheKey` in providerOptions and
 * serialize it as `prompt_cache_key`. The generic OpenAI-compatible adapter
 * forwards unknown provider options as-is, so it must receive the snake_case
 * field directly.
 */
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { stableHash } from '@shared/utils/stableHash'
import type { JSONValue } from 'ai'
import { v5 as uuidv5 } from 'uuid'

import { getErrorStatusCode, getErrorText } from '../services/chatKeyFailover'

export type PromptCacheProviderOptions = Record<string, Record<string, JSONValue | undefined>>
export const CACHE_EXTENSIONS = ['no_prompt_cache_retention', 'no_anthropic_1h_ttl'] as const
export type CacheExtension = (typeof CACHE_EXTENSIONS)[number]

export type CacheExtensionAttempt = {
  disabled: ReadonlySet<CacheExtension>
  used: Set<CacheExtension>
}

export interface PromptCacheAttachmentContext {
  runtimeProviderId: string
  actualProviderId: string
  modelId: string
  modelEndpointType?: string
  isOpenAIModel?: boolean
  allowExtendedRetention?: boolean
  /**
   * Stable service identity used to keep caches isolated when the same
   * provider id is pointed at a different API service.
   */
  apiHost?: string
}

export interface PromptCacheAttachmentResult {
  providerOptions: PromptCacheProviderOptions
  scope: string
  field: 'promptCacheKey' | 'prompt_cache_key'
  promptCacheKey: string
}

const NATIVE_OPENAI_PROVIDER_IDS = new Set(['openai', 'openai-chat', 'azure', 'azure-responses'])

export function buildPromptCacheKey(
  topicId: string,
  providerId: string,
  modelId: string,
  serviceScope?: string
): string {
  const baseKey = `${topicId}:${providerId}:${modelId}`
  if (!serviceScope) {
    return baseKey
  }

  return `${baseKey}:svc-${stableHash(serviceScope)}`
}

export { stableHash }

export function supportsExtendedPromptCacheRetention(modelId: string, endpointType?: string): boolean {
  if (endpointType && endpointType !== 'openai' && endpointType !== 'openai-response') return false
  const name = modelId.toLowerCase().split('/').at(-1) ?? ''
  return /^gpt-(?:5\.[1-9]\d*|(?:[6-9]|\d{2,})(?:\.\d+)?)(?:$|[-_.])/.test(name)
}

function cacheExtensionKey(providerId: string, modelId: string, extension: CacheExtension): string {
  return `prompt-cache:${JSON.stringify([providerId, modelId])}:${extension}`
}

export function readDisabledCacheExtensions(providerId: string, modelId: string): Set<CacheExtension> {
  if (typeof window === 'undefined') return new Set()
  return new Set(
    CACHE_EXTENSIONS.filter((extension) => window.keyv?.get(cacheExtensionKey(providerId, modelId, extension)) === true)
  )
}

export function downgradeRejectedCacheExtension(
  error: unknown,
  visibleOutput: boolean,
  used: ReadonlySet<CacheExtension>,
  disabled: Set<CacheExtension>,
  providerId: string,
  modelId: string
): CacheExtension | undefined {
  if (visibleOutput || getErrorStatusCode(error) !== 400) return
  const text = getErrorText(error)
  const extension = CACHE_EXTENSIONS.find(
    (candidate) =>
      used.has(candidate) &&
      !disabled.has(candidate) &&
      (candidate === 'no_prompt_cache_retention'
        ? /prompt[_\s-]?cache[_\s-]?retention|unknown parameter|unrecognized|unsupported parameter/.test(text)
        : /\bttl\b|cache[_\s-]?control/.test(text))
  )
  if (!extension) return
  disabled.add(extension)
  if (typeof window !== 'undefined') {
    window.keyv?.set(cacheExtensionKey(providerId, modelId, extension), true, {
      expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    })
  }
  return extension
}

export function attachZenSessionHeader(
  headers: Record<string, string | undefined> | undefined,
  topicId: string | undefined,
  context: PromptCacheAttachmentContext
): Record<string, string | undefined> | undefined {
  if (
    !topicId ||
    (context.runtimeProviderId !== 'newapi' &&
      context.actualProviderId !== 'new-api' &&
      context.actualProviderId !== 'newapi' &&
      !isZenManagedApiHost(context.apiHost))
  ) {
    return headers
  }

  return {
    ...Object.fromEntries(Object.entries(headers ?? {}).filter(([key]) => key.toLowerCase() !== 'x-zen-session-id')),
    'X-Zen-Session-Id': `zen-${stableHash(`${topicId}|${context.modelId}`)}`
  }
}

export function attachAnthropicSessionMetadata(
  providerOptions: PromptCacheProviderOptions,
  topicId: string
): PromptCacheProviderOptions {
  const anthropic = providerOptions.anthropic
  const value = anthropic?.metadata
  const metadata = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  if (metadata.userId !== undefined) return providerOptions
  return {
    ...providerOptions,
    anthropic: {
      ...anthropic,
      metadata: { ...metadata, userId: `zen-topic-${stableHash(topicId)}` }
    }
  }
}

function normalizeApiHost(apiHost?: string): string {
  if (!apiHost) return ''

  try {
    const url = new URL(apiHost)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '').toLowerCase()
  } catch {
    return apiHost.trim().replace(/\/$/, '').toLowerCase()
  }
}

export function isManagedChat(context: PromptCacheAttachmentContext): boolean {
  return (
    context.runtimeProviderId === 'newapi' &&
    (!context.modelEndpointType || context.modelEndpointType === 'openai') &&
    isZenManagedApiHost(context.apiHost)
  )
}

function isNativeOpenAIRequest(context: PromptCacheAttachmentContext): boolean {
  if (NATIVE_OPENAI_PROVIDER_IDS.has(context.runtimeProviderId)) {
    return true
  }

  // These gateway providers choose the concrete SDK at runtime.
  if (
    (context.runtimeProviderId === 'newapi' ||
      context.actualProviderId === 'newapi' ||
      context.actualProviderId === 'new-api') &&
    context.modelEndpointType === 'openai-response'
  ) {
    return true
  }
  if (context.actualProviderId === 'aihubmix' && context.isOpenAIModel) {
    return true
  }

  return false
}

function resolveProviderOptionsScope(
  providerOptions: PromptCacheProviderOptions,
  context: PromptCacheAttachmentContext,
  nativeOpenAI: boolean
): string {
  if (nativeOpenAI) {
    // OpenAI and gateway-native OpenAI models parse the `openai` scope. Azure
    // has its own scope in the SDK.
    return context.runtimeProviderId === 'azure' || context.runtimeProviderId === 'azure-responses' ? 'azure' : 'openai'
  }
  if (context.runtimeProviderId === 'newapi') return 'newapi'

  const candidates = [context.actualProviderId, context.runtimeProviderId].filter(Boolean)
  return (
    candidates.find((candidate) => Object.prototype.hasOwnProperty.call(providerOptions, candidate)) || candidates[0]
  )
}

export function attachPromptCacheKeyToProviderOptions(
  providerOptions: PromptCacheProviderOptions,
  topicId: string | undefined,
  context: PromptCacheAttachmentContext
): PromptCacheAttachmentResult | undefined {
  if (!topicId || context.modelEndpointType === 'anthropic' || context.modelEndpointType === 'gemini') {
    return undefined
  }

  const nativeOpenAI = isNativeOpenAIRequest(context)
  const scope = resolveProviderOptionsScope(providerOptions, context, nativeOpenAI)
  const field = nativeOpenAI ? 'promptCacheKey' : 'prompt_cache_key'
  const serviceScope = [
    normalizeApiHost(context.apiHost),
    context.runtimeProviderId,
    context.actualProviderId,
    context.modelEndpointType || ''
  ].join('|')
  // Bound managed Chat keys and avoid leaking raw topic IDs to account pools.
  const managedResponses =
    context.runtimeProviderId === 'newapi' &&
    context.modelEndpointType === 'openai-response' &&
    isZenManagedApiHost(context.apiHost)
  const promptCacheKey =
    isManagedChat(context) || managedResponses
      ? uuidv5(
          JSON.stringify([
            normalizeApiHost(context.apiHost),
            context.actualProviderId,
            ...(managedResponses ? [context.modelEndpointType] : []),
            context.modelId,
            topicId
          ]),
          uuidv5.URL
        )
      : buildPromptCacheKey(topicId, context.actualProviderId, context.modelId, serviceScope)
  const extendedRetention =
    context.allowExtendedRetention !== false &&
    nativeOpenAI &&
    supportsExtendedPromptCacheRetention(context.modelId, context.modelEndpointType)
  const scopedOptions = { ...providerOptions[scope] }
  if (context.allowExtendedRetention === false && scopedOptions.promptCacheRetention === '24h') {
    delete scopedOptions.promptCacheRetention
  }

  return {
    providerOptions: {
      ...providerOptions,
      [scope]: {
        ...scopedOptions,
        [field]: promptCacheKey,
        ...(extendedRetention ? { promptCacheRetention: '24h' } : {})
      }
    },
    scope,
    field,
    promptCacheKey
  }
}
