import { managedEndpointFallback, prefersManagedGemini } from '@renderer/aiCore/provider/managedGemini'
import { getLowerBaseModelName } from '@renderer/utils/naming'
import { hasLearnedModelCapabilityFailure } from '@renderer/config/models/modelCapabilityMemory'
import type { Model, Provider } from '@renderer/types'
import { isAbortError } from '@renderer/utils/error'
import { resolveVisionModelProtocol, type VisionModelProtocol } from '@shared/agents/modelProtocol'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { getModelCapabilities } from '@shared/modelCapabilities'
import { splitApiKeyString } from '@shared/utils/apiKeys'
import { getModelDailyQuotaErrorKind } from '@shared/utils/modelDailyQuota'

import { getErrorStatusCode, getErrorText } from '../chatKeyFailover'

export type ChatVisionTarget = { model: Model; provider: Provider; protocol: VisionModelProtocol }
type Failure =
  | 'cancelled'
  | 'quota'
  | 'rate-limit'
  | 'payload'
  | 'file-format'
  | 'parameters'
  | 'credential'
  | 'unsupported'
  | 'other'

export function classifyChatVisionError(error: unknown): Failure {
  if (isAbortError(error)) return 'cancelled'
  if (getModelDailyQuotaErrorKind(error)) return 'quota'
  const status = getErrorStatusCode(error)
  if (status === 429) return 'rate-limit'
  if (status === 413) return 'payload'
  if (status === 401) return 'credential'
  let detail = ''
  try {
    detail = (getErrorText(error) || String(error)).slice(0, 16_384)
  } catch {
    return 'other'
  }
  if (
    status === 403 &&
    /invalid[_ -](?:api[_ -]?key|token|credentials?)|(?:api[_ -]?key|token|credentials?).{0,24}(?:invalid|expired|revoked)|authentication_error/i.test(
      detail
    )
  )
    return 'credential'
  if (
    status === 400 &&
    /reasoning[_ -]?effort|enable_thinking|thinking(?:[_ -](?:budget|level|config))?|temperature/i.test(detail) &&
    /unsupported|not support|not allowed|invalid|unrecognized|unknown|unexpected|extra_forbidden|must (?:be|equal)/i.test(
      detail
    )
  )
    return 'parameters'
  if (
    (status === undefined || [400, 415, 422].includes(status)) &&
    /(?:pdf|image\/webp|image\/png|image\/jpeg)/i.test(detail) &&
    /unsupported|not support|invalid media type/i.test(detail)
  )
    return 'file-format'
  if (
    (status === undefined || [400, 415, 422].includes(status)) &&
    /(?:unsupported|does not support|not supported|not enabled|not accept).{0,55}(?:vision|multimodal|image|input[_ -]image|pdf|file part|content part)|(?:vision|multimodal|image input|input[_ -]image|image_url|pdf|file part|content part).{0,55}(?:not supported|unsupported|not enabled|not allowed)|unsupported_(?:vision|image_input|content_type)/i.test(
      detail
    ) &&
    !/(?:image|pdf|file)(?: size| dimensions| resolution| format)|media type.*(?:jpeg|png|webp)|bytes|too large/i.test(
      detail
    )
  )
    return 'unsupported'
  return 'other'
}

const cooldown = new Map<string, number>()
const targetId = (target: ChatVisionTarget) =>
  JSON.stringify([target.provider.id, target.provider.apiHost, target.model.id, target.protocol])

export function recordChatVisionFailure(target: ChatVisionTarget, error: unknown) {
  const reason = classifyChatVisionError(error)
  if (reason !== 'unsupported' && reason !== 'other') return
  if (cooldown.size >= 256) cooldown.delete(cooldown.keys().next().value!)
  cooldown.set(targetId(target), Date.now() + 5 * 60_000)
}

export const isChatVisionCoolingDown = (target: ChatVisionTarget) => (cooldown.get(targetId(target)) ?? 0) > Date.now()

function mayUseProvider(current: Provider, candidate: Provider) {
  if (candidate.id === current.id)
    return candidate.apiHost === current.apiHost && candidate.anthropicApiHost === current.anthropicApiHost
  try {
    return Boolean(
      candidate.enabled &&
        isZenManagedApiHost(current.apiHost) &&
        isZenManagedApiHost(candidate.apiHost) &&
        new URL(current.apiHost).protocol === 'https:' &&
        new URL(current.apiHost).origin === new URL(candidate.apiHost).origin &&
        !current.anthropicApiHost &&
        !candidate.anthropicApiHost &&
        splitApiKeyString(candidate.apiKey).some((key) => splitApiKeyString(current.apiKey).includes(key))
    )
  } catch {
    return false
  }
}

export function resolveChatVisionAnalysisModel({
  providers,
  configuredModelIds,
  current,
  fallbackVision,
  excludeCurrent
}: {
  providers: Provider[]
  configuredModelIds?: string[]
  current: { model: Model; provider: Provider }
  fallbackVision: boolean
  excludeCurrent?: boolean
}): ChatVisionTarget | undefined {
  const allowed = [current.provider, ...providers.filter((provider) => provider.id !== current.provider.id)]
    .filter((provider) => mayUseProvider(current.provider, provider))
    .map((provider) =>
      provider.id === current.provider.id
        ? provider
        : {
            ...provider,
            apiKey: splitApiKeyString(provider.apiKey)
              .filter((key) => splitApiKeyString(current.provider.apiKey).includes(key))
              .map((key) => key.replaceAll(',', '\\,'))
              .join(',')
          }
    )
  const available = (model: Model, provider: Provider) => {
    let requestModel = model
    if (provider.type === 'new-api') {
      try {
        const fallback = managedEndpointFallback(provider, model)
        const endpoint = fallback === 'gemini' || prefersManagedGemini(provider, model) ? 'gemini' : fallback
        if (endpoint) requestModel = { ...model, endpoint_type: endpoint }
      } catch {
        return undefined
      }
    }
    const protocol = resolveVisionModelProtocol(provider, requestModel)
    if (
      !protocol ||
      (excludeCurrent && model.id === current.model.id && provider.id === current.provider.id) ||
      hasLearnedModelCapabilityFailure(model, 'vision')
    )
      return undefined
    const target = { model: requestModel, provider, protocol }
    return isChatVisionCoolingDown(target) ? undefined : target
  }
  for (const raw of configuredModelIds ?? []) {
    const id = raw.trim()
    if (!id) continue
    for (const provider of allowed) {
      const model =
        provider.models?.find((model) => model.id === id || provider.id + ':' + model.id === id) ??
        (!id.includes(':')
          ? provider.models?.find((model) => getLowerBaseModelName(model.id) === getLowerBaseModelName(id))
          : undefined)
      if (!model) continue
      const caps = getModelCapabilities(model)
      if (!caps?.input_modalities?.includes('image') || !caps.output_modalities?.includes('text')) continue
      const target = available(model, provider)
      if (target) return target
    }
  }
  return fallbackVision ? available(current.model, current.provider) : undefined
}

/** Two workers failing the same key advance the cursor only once. */
export class ChatVisionKeyCursor {
  private version = 0
  constructor(private readonly keys: readonly string[]) {}
  current() {
    return { key: this.keys[this.version] ?? '', version: this.version }
  }
  rotate(version: number) {
    if (version !== this.version) return this.current()
    if (this.version + 1 >= this.keys.length) return undefined
    this.version++
    return this.current()
  }
}
