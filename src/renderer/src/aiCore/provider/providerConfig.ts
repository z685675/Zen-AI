import { formatPrivateKey, hasProviderConfig, type StringKeys } from '@cherrystudio/ai-core/provider'
import { loggerService } from '@logger'
import type { AppProviderId, AppProviderSettingsMap } from '@renderer/aiCore/types'
import { getEffectiveModelEndpointType } from '@renderer/config/models'
import {
  getAwsBedrockAccessKeyId,
  getAwsBedrockApiKey,
  getAwsBedrockAuthType,
  getAwsBedrockRegion,
  getAwsBedrockSecretAccessKey
} from '@renderer/hooks/useAwsBedrock'
import { createVertexProvider, isVertexAIConfigured } from '@renderer/hooks/useVertexAI'
import { getProviderByModel } from '@renderer/services/AssistantService'
import { recordDiagnostic } from '@renderer/services/DiagnosticEvidenceService'
import { getProviderById } from '@renderer/services/ProviderService'
import store from '@renderer/store'
import { type EndpointType, type Model, type Provider, SystemProviderIds } from '@renderer/types'
import {
  formatApiHost,
  formatOllamaApiHost,
  formatVertexApiHost,
  isWithTrailingSharp,
  routeToEndpoint
} from '@renderer/utils/api'
import {
  isAnthropicProvider,
  isAzureOpenAIProvider,
  isCherryAIProvider,
  isGeminiProvider,
  isOllamaProvider,
  isPerplexityProvider,
  isSupportStreamOptionsProvider,
  isVertexProvider
} from '@renderer/utils/provider'
import { isVideoOnlyEndpointModel } from '@shared/config/videoGeneration'
import { diagnosticFetch } from '@shared/diagnostics'
import { defaultAppHeaders } from '@shared/utils'
import { cloneDeep, isEmpty } from 'lodash'

import { createZenTraceId, runClientConnectivityCheck, ZEN_TRACE_HEADER } from '../../utils/clientErrorDiagnosis'
import { getZenClientHeaders } from '../../utils/zenClientHeaders'
import type { ProviderConfig } from '../types'
import { COPILOT_DEFAULT_HEADERS } from './constants'
import { getAiSdkProviderId } from './factory'
import { managedEndpointFallback, prefersManagedGemini } from './managedGemini'
import { managedModelFetch } from './modelTransport'

const logger = loggerService.withContext('ProviderConfig')

// === Types ===

interface BaseConfig {
  baseURL: string
  apiKey: string
}

interface BuilderContext {
  actualProvider: Provider
  model: Omit<Model, 'endpoint_type'> & { endpoint_type?: Exclude<EndpointType, 'openai-video'> }
  baseConfig: BaseConfig
  endpoint?: string
  aiSdkProviderId: AppProviderId
}

// === Host Formatting ===

type HostFormatter = {
  match: (provider: Provider) => boolean
  format: (provider: Provider, appendApiVersion: boolean) => string
}

// WARNING: if any changes are made here, please sync it to src/main/aiCore/provider/providerConfig.ts:formatProviderApiHost
export function formatProviderApiHost(provider: Provider): Provider {
  const formatted = { ...provider }
  const appendApiVersion = !isWithTrailingSharp(provider.apiHost)

  if (formatted.anthropicApiHost) {
    formatted.anthropicApiHost = formatApiHost(formatted.anthropicApiHost, appendApiVersion)
  }

  // Anthropic is special: uses anthropicApiHost as source and syncs both fields
  if (isAnthropicProvider(provider)) {
    const baseHost = formatted.anthropicApiHost || formatted.apiHost
    formatted.apiHost = formatApiHost(baseHost, appendApiVersion)
    if (!formatted.anthropicApiHost) {
      formatted.anthropicApiHost = formatted.apiHost
    }
    return formatted
  }

  const formatters: HostFormatter[] = [
    {
      match: (p) => p.id === SystemProviderIds.copilot || p.id === SystemProviderIds.github,
      format: (p) => formatApiHost(p.apiHost, false)
    },
    { match: isCherryAIProvider, format: (p) => formatApiHost(p.apiHost, false) },
    { match: isPerplexityProvider, format: (p) => formatApiHost(p.apiHost, false) },
    { match: isOllamaProvider, format: (p) => formatOllamaApiHost(p.apiHost) },
    { match: isGeminiProvider, format: (p, av) => formatApiHost(p.apiHost, av, 'v1beta') },
    { match: isAzureOpenAIProvider, format: (p) => formatApiHost(p.apiHost, false) },
    { match: isVertexProvider, format: (p) => formatVertexApiHost(p as Parameters<typeof formatVertexApiHost>[0]) }
  ]

  const formatter = formatters.find((f) => f.match(provider))
  formatted.apiHost = formatter
    ? formatter.format(formatted, appendApiVersion)
    : formatApiHost(formatted.apiHost, appendApiVersion)

  return formatted
}

// === SDK Config Building ===

type ConfigBuilderEntry = {
  match: (provider: Provider, aiSdkProviderId: AppProviderId) => boolean
  build: (ctx: BuilderContext) => ProviderConfig | Promise<ProviderConfig>
}

export function providerToAiSdkConfig(
  actualProvider: Provider,
  model: Model
): ProviderConfig | Promise<ProviderConfig> {
  const endpointType = model.endpoint_type
  if (endpointType === 'openai-video' || isVideoOnlyEndpointModel(model))
    throw new Error('Open Video Generation to use this model.')
  const aiSdkProviderId = getAiSdkProviderId(actualProvider, model)
  const { baseURL, endpoint } = routeToEndpoint(actualProvider.apiHost)

  const ctx: BuilderContext = {
    actualProvider,
    model: { ...model, endpoint_type: endpointType },
    baseConfig: { baseURL, apiKey: actualProvider.apiKey },
    endpoint,
    aiSdkProviderId
  }

  const builders: ConfigBuilderEntry[] = [
    { match: (p) => p.id === SystemProviderIds.copilot, build: buildCopilotConfig },
    { match: (p) => p.id === 'cherryai', build: buildCherryAIConfig },
    { match: (p) => p.id === 'anthropic' && p.authType === 'oauth', build: buildAnthropicConfig },
    { match: (p) => isOllamaProvider(p), build: buildOllamaConfig },
    { match: (p) => isAzureOpenAIProvider(p), build: buildAzureConfig },
    { match: (_, id) => id === 'bedrock', build: buildBedrockConfig },
    { match: (_, id) => id === 'google-vertex', build: buildVertexConfig },
    { match: (_, id) => id === 'cherryin', build: buildCherryinConfig },
    { match: (_, id) => id === 'newapi', build: buildNewApiConfig },
    { match: (_, id) => id === 'aihubmix', build: buildAiHubMixConfig }
  ]

  const builder = builders.find((b) => b.match(actualProvider, aiSdkProviderId))
  if (builder) {
    return builder.build(ctx)
  }

  // SDK-supported provider → generic config; otherwise → openai-compatible fallback
  if (hasProviderConfig(aiSdkProviderId) && aiSdkProviderId !== 'openai-compatible') {
    return buildGenericProviderConfig(ctx)
  }
  return buildOpenAICompatibleConfig(ctx)
}

// === Public API ===

export function getActualProvider(model: Model): Provider {
  return adaptProvider({ provider: getProviderByModel(model), model })
}

export function adaptProvider({ provider }: { provider: Provider; model?: Model }): Provider {
  return formatProviderApiHost(cloneDeep(provider))
}

export function isModernSdkSupported(provider: Provider): boolean {
  return hasProviderConfig(getAiSdkProviderId(provider))
}

// === Config Builders ===

function buildCommonOptions(ctx: BuilderContext) {
  const options: Record<string, any> = {
    headers: {
      ...defaultAppHeaders(),
      ...getZenClientHeaders(ctx.baseConfig.baseURL),
      ...ctx.actualProvider.extra_headers
    },
    fetch: withZenTraceFetch()
  }
  if (ctx.aiSdkProviderId === 'openai') {
    options.headers['X-Api-Key'] = ctx.baseConfig.apiKey
  }
  return options
}

export function withZenTraceFetch(baseFetch: typeof fetch = fetch): typeof fetch {
  const transportFetch = managedModelFetch(baseFetch)
  const observedFetch = diagnosticFetch(transportFetch, recordDiagnostic)
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const traceId = createZenTraceId()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set(ZEN_TRACE_HEADER, traceId)

    try {
      const response = await observedFetch(input, { ...init, headers })
      if (!response.ok) {
        logger.warn('Provider request returned an HTTP error', {
          traceId,
          requestUrl: getSafeRequestUrl(input),
          status: response.status,
          upstreamRequestId:
            response.headers.get('x-oneapi-request-id') ??
            response.headers.get('x-request-id') ??
            response.headers.get('request-id'),
          request: summarizeProviderRequest(init),
          upstream: await summarizeProviderError(response)
        })
      }
      return response
    } catch (error) {
      if (error && typeof error === 'object') {
        ;(error as Record<string, unknown>).zenTraceId = traceId
        ;(error as Record<string, unknown>).zenRequestUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (!isAbortedRequest(error, input, init)) {
          ;(error as Record<string, unknown>).zenConnectivityCheck = await runClientConnectivityCheck(
            input,
            { ...init, headers },
            transportFetch
          )
        }
      }
      throw error
    }
  }
}

function getSafeRequestUrl(input: RequestInfo | URL): string {
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

  try {
    const url = new URL(rawUrl)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return rawUrl.split(/[?#]/, 1)[0]
  }
}

function summarizeProviderRequest(init?: RequestInit): Record<string, unknown> | undefined {
  if (typeof init?.body !== 'string') return undefined

  try {
    const body = JSON.parse(init.body) as Record<string, unknown>
    return {
      fields: Object.keys(body).sort(),
      model: typeof body.model === 'string' ? body.model : undefined,
      stream: typeof body.stream === 'boolean' ? body.stream : undefined,
      messageCount: Array.isArray(body.messages) ? body.messages.length : undefined,
      inputCount: Array.isArray(body.input) ? body.input.length : undefined,
      toolCount: Array.isArray(body.tools) ? body.tools.length : undefined
    }
  } catch {
    return { bodyType: 'non-json-string' }
  }
}

async function summarizeProviderError(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const rawText = await response.clone().text()
    if (!rawText) return undefined

    const payload = JSON.parse(rawText) as Record<string, unknown>
    const nestedError =
      payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>) : payload

    return {
      type: toShortDiagnosticText(nestedError.type),
      code: toShortDiagnosticText(nestedError.code),
      param: toShortDiagnosticText(nestedError.param),
      message: toShortDiagnosticText(nestedError.message)
    }
  } catch {
    return { message: 'Upstream returned a non-JSON error response' }
  }
}

function toShortDiagnosticText(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  return value.slice(0, 512)
}

function isAbortedRequest(error: unknown, input: RequestInfo | URL, init?: RequestInit): boolean {
  // Fetch may reject with TimeoutError, a cross-realm DOMException or a custom
  // signal reason. An intentional deadline/stop is not a connectivity failure.
  const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined
  if (signal?.aborted) return true
  const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined
  if (name === 'AbortError' || name === 'TimeoutError') return true
  const message = error instanceof Error ? error.message : String(error)
  return message.toLowerCase().includes('aborted')
}

async function buildCopilotConfig(ctx: BuilderContext): Promise<ProviderConfig<'github-copilot-openai-compatible'>> {
  const storedHeaders = store.getState().copilot.defaultHeaders ?? {}
  const headers = { ...COPILOT_DEFAULT_HEADERS, ...storedHeaders }
  const { token } = await window.api.copilot.getToken(headers)

  return {
    providerId: 'github-copilot-openai-compatible',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      apiKey: token,
      headers: { ...headers, ...ctx.actualProvider.extra_headers },
      name: ctx.actualProvider.id
    }
  }
}

function buildOllamaConfig(ctx: BuilderContext): ProviderConfig<'ollama'> {
  const headers: ProviderConfig<'ollama'>['providerSettings']['headers'] = {
    ...defaultAppHeaders(),
    ...getZenClientHeaders(ctx.baseConfig.baseURL),
    ...ctx.actualProvider.extra_headers
  }
  if (!isEmpty(ctx.baseConfig.apiKey)) {
    headers.Authorization = `Bearer ${ctx.baseConfig.apiKey}`
  }

  return {
    providerId: 'ollama',
    endpoint: ctx.endpoint,
    providerSettings: { ...ctx.baseConfig, headers }
  }
}

function buildBedrockConfig(ctx: BuilderContext): ProviderConfig<'bedrock'> {
  const authType = getAwsBedrockAuthType()
  const region = getAwsBedrockRegion()

  const base = { providerId: 'bedrock' as const, endpoint: ctx.endpoint }

  if (authType === 'apiKey') {
    return { ...base, providerSettings: { ...ctx.baseConfig, region, apiKey: getAwsBedrockApiKey() } }
  }
  return {
    ...base,
    providerSettings: {
      ...ctx.baseConfig,
      region,
      accessKeyId: getAwsBedrockAccessKeyId(),
      secretAccessKey: getAwsBedrockSecretAccessKey()
    }
  }
}

function buildVertexConfig(
  ctx: BuilderContext
): ProviderConfig<'google-vertex'> | ProviderConfig<'google-vertex-anthropic'> {
  if (!isVertexAIConfigured()) {
    throw new Error('VertexAI is not configured. Please configure project, location and service account credentials.')
  }

  const { project, location, googleCredentials } = createVertexProvider(ctx.actualProvider)
  // Vertex 上的 Claude 模型走 google-vertex-anthropic variant
  const isAnthropic = ctx.aiSdkProviderId === 'google-vertex-anthropic' || ctx.model.id.startsWith('claude')
  const baseURL = ctx.baseConfig.baseURL + (isAnthropic ? '/publishers/anthropic/models' : '/publishers/google')
  const creds = { ...googleCredentials, privateKey: formatPrivateKey(googleCredentials.privateKey) }

  return {
    providerId: isAnthropic ? 'google-vertex-anthropic' : 'google-vertex',
    endpoint: ctx.endpoint,
    providerSettings: { ...ctx.baseConfig, baseURL, project, location, googleCredentials: creds }
  } as ProviderConfig<'google-vertex'> | ProviderConfig<'google-vertex-anthropic'>
}

function buildCherryinConfig(ctx: BuilderContext): ProviderConfig<'cherryin'> {
  const cherryinProvider = getProviderById(SystemProviderIds.cherryin)

  return {
    providerId: 'cherryin',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      endpointType: ctx.model.endpoint_type,
      anthropicBaseURL: cherryinProvider ? cherryinProvider.anthropicApiHost + '/v1' : undefined,
      geminiBaseURL: cherryinProvider ? cherryinProvider.apiHost + '/v1beta' : undefined,
      headers: {
        ...defaultAppHeaders(),
        ...getZenClientHeaders(ctx.baseConfig.baseURL),
        ...ctx.actualProvider.extra_headers
      }
    }
  }
}

async function buildCherryAIConfig(ctx: BuilderContext): Promise<ProviderConfig<'openai-compatible'>> {
  return {
    providerId: 'openai-compatible',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      name: ctx.actualProvider.id,
      headers: {
        ...defaultAppHeaders(),
        ...getZenClientHeaders(ctx.baseConfig.baseURL),
        ...ctx.actualProvider.extra_headers
      },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const traceId = createZenTraceId()
        const headers = new Headers(init?.headers)
        headers.set(ZEN_TRACE_HEADER, traceId)
        const signature = await window.api.cherryai.generateSignature({
          method: 'POST',
          path: '/chat/completions',
          query: '',
          body: init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined
        })
        for (const [key, value] of Object.entries(signature as Record<string, string>)) {
          headers.set(key, value)
        }
        try {
          return await fetch(input, { ...init, headers })
        } catch (error) {
          if (error && typeof error === 'object') {
            ;(error as Record<string, unknown>).zenTraceId = traceId
            ;(error as Record<string, unknown>).zenRequestUrl =
              typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
            if (!isAbortedRequest(error, input, init)) {
              ;(error as Record<string, unknown>).zenConnectivityCheck = await runClientConnectivityCheck(
                input,
                { ...init, headers },
                fetch
              )
            }
          }
          throw error
        }
      }
    }
  }
}

function formatAzureBaseURL(baseURL: string, forAnthropic: boolean): string {
  // Normalize: strip trailing /v1 and /openai that user may have included
  const normalized = baseURL.replace(/\/v1$/, '').replace(/\/openai$/, '')
  // Azure OpenAI endpoints need /openai suffix; Azure Anthropic does not
  return forAnthropic ? normalized : normalized + '/openai'
}

function buildAzureConfig(
  ctx: BuilderContext
): ProviderConfig<'azure'> | ProviderConfig<'azure-responses'> | ProviderConfig<'azure-anthropic'> {
  // Azure 上的 Claude 模型走 azure-anthropic variant（内部使用 Anthropic SDK）
  if (ctx.model.id.startsWith('claude')) {
    return {
      providerId: 'azure-anthropic',
      endpoint: ctx.endpoint,
      providerSettings: {
        ...ctx.baseConfig,
        baseURL: formatAzureBaseURL(ctx.baseConfig.baseURL, true),
        headers: {
          ...defaultAppHeaders(),
          ...getZenClientHeaders(ctx.baseConfig.baseURL),
          ...ctx.actualProvider.extra_headers
        }
      }
    }
  }

  const apiVersion = ctx.actualProvider.apiVersion?.trim()
  const useResponsesMode = apiVersion && ['preview', 'v1'].includes(apiVersion)

  const providerSettings: ProviderConfig<'azure'>['providerSettings'] = {
    ...ctx.baseConfig,
    baseURL: formatAzureBaseURL(ctx.baseConfig.baseURL, false),
    headers: {
      ...defaultAppHeaders(),
      ...getZenClientHeaders(ctx.baseConfig.baseURL),
      ...ctx.actualProvider.extra_headers
    }
  }

  if (apiVersion) {
    providerSettings.apiVersion = apiVersion
    if (!useResponsesMode) {
      providerSettings.useDeploymentBasedUrls = true
    }
  }

  return {
    providerId: useResponsesMode ? 'azure-responses' : 'azure',
    endpoint: ctx.endpoint,
    providerSettings
  } as ProviderConfig<'azure'> | ProviderConfig<'azure-responses'>
}

async function buildAnthropicConfig(ctx: BuilderContext): Promise<ProviderConfig<'anthropic'>> {
  const oauthToken: string = await window.api.anthropic_oauth.getAccessToken()

  return {
    providerId: 'anthropic',
    endpoint: ctx.endpoint,
    providerSettings: {
      baseURL: 'https://api.anthropic.com/v1',
      apiKey: '',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        Authorization: `Bearer ${oauthToken}`
      }
    }
  }
}

function buildOpenAICompatibleConfig(ctx: BuilderContext): ProviderConfig<'openai-compatible'> {
  const commonOptions = buildCommonOptions(ctx)
  const includeUsage = isSupportStreamOptionsProvider(ctx.actualProvider)
    ? store.getState().settings.openAI?.streamOptions?.includeUsage
    : undefined

  return {
    providerId: 'openai-compatible',
    endpoint: ctx.endpoint,
    providerSettings: { ...ctx.baseConfig, ...commonOptions, name: ctx.actualProvider.id, includeUsage }
  }
}

function buildGenericProviderConfig(ctx: BuilderContext): ProviderConfig {
  const commonOptions = buildCommonOptions(ctx)

  return {
    providerId: ctx.aiSdkProviderId as StringKeys<AppProviderSettingsMap>,
    endpoint: ctx.endpoint,
    providerSettings: { ...ctx.baseConfig, ...commonOptions }
  }
}

function buildAiHubMixConfig(ctx: BuilderContext): ProviderConfig<'aihubmix'> {
  return {
    providerId: 'aihubmix',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      headers: {
        ...defaultAppHeaders(),
        ...getZenClientHeaders(ctx.baseConfig.baseURL),
        ...ctx.actualProvider.extra_headers
      }
    }
  }
}

function formatNewApiBaseURL(baseURL: string, endpointType?: string): string {
  switch (endpointType) {
    case 'gemini':
      return formatApiHost(baseURL, true, 'v1beta')
    case 'anthropic':
      return formatApiHost(baseURL, false)
    default:
      return formatApiHost(baseURL, true)
  }
}

function buildNewApiConfig(ctx: BuilderContext): ProviderConfig<'newapi'> {
  const inferred = getEffectiveModelEndpointType(ctx.model, ctx.actualProvider)
  const fallback = managedEndpointFallback(ctx.actualProvider, ctx.model)
  const managedGemini = fallback === 'gemini' || prefersManagedGemini(ctx.actualProvider, ctx.model)
  const endpointType = managedGemini
    ? 'gemini'
    : (fallback ??
      ctx.model.endpoint_type ??
      (inferred === 'openai' || inferred === 'openai-response' || inferred === 'anthropic' || inferred === 'gemini'
        ? inferred
        : undefined))
  const baseURL = formatNewApiBaseURL(
    managedGemini ? ctx.baseConfig.baseURL.replace(/\/v1\/?$/, '') : ctx.baseConfig.baseURL,
    endpointType
  )
  const usesOpenAICompatibleChat = !endpointType || endpointType === 'openai' || endpointType === 'image-generation'

  return {
    providerId: 'newapi',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      baseURL,
      endpointType,
      includeUsage:
        usesOpenAICompatibleChat && isSupportStreamOptionsProvider(ctx.actualProvider)
          ? (store.getState().settings.openAI?.streamOptions?.includeUsage ?? true)
          : undefined,
      headers: { ...defaultAppHeaders(), ...getZenClientHeaders(baseURL), ...ctx.actualProvider.extra_headers },
      fetch: withZenTraceFetch()
    }
  }
}
