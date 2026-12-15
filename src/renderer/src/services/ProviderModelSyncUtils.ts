import { getEffectiveModelEndpointType, isNotSupportTextDeltaModel } from '@renderer/config/models'
import type { Model, Provider } from '@renderer/types'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { uniqBy } from 'lodash'

const normalizeSyncSourceValue = (value: string | undefined) => (value ?? '').trim().replace(/\/+$/, '')

const hashSyncSourceValue = (value: string | undefined): string => {
  const input = value ?? ''
  let hash = 2166136261

  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }

  return (hash >>> 0).toString(36)
}

export const getProviderModelSyncFingerprint = (provider: Provider): string =>
  JSON.stringify({
    id: provider.id,
    type: provider.type,
    apiHost: normalizeSyncSourceValue(provider.apiHost),
    anthropicApiHost: normalizeSyncSourceValue(provider.anthropicApiHost),
    apiVersion: normalizeSyncSourceValue(provider.apiVersion),
    authType: provider.authType ?? '',
    apiKeyHash: hashSyncSourceValue(provider.apiKey)
  })

/**
 * Fingerprint the Provider fields that affect local context-model health.
 * Model routing groups are included because changing a model from svip to
 * default (or vice versa) changes which API-panel route the probe exercises.
 */
export const getProviderContextHealthFingerprint = (provider: Provider): string =>
  JSON.stringify({
    sync: getProviderModelSyncFingerprint(provider),
    models: (provider.models ?? [])
      .map((model) => ({ id: model.id.trim().toLowerCase(), group: (model.group ?? '').trim().toLowerCase() }))
      .sort((left, right) => left.id.localeCompare(right.id) || left.group.localeCompare(right.group))
  })

export const normalizeSyncedModel = (provider: Provider, model: Model): Model => {
  const endpoint = getEffectiveModelEndpointType(model, provider)
  // Do not persist a guessed Chat default as a user selection on a multi-protocol gateway.
  const autoSelect =
    provider.type === 'new-api' &&
    !model.endpoint_type &&
    (endpoint === 'openai' || model.supported_endpoint_types?.length !== 1) &&
    endpoint !== 'image-generation' &&
    endpoint !== 'openai-video'
  return {
    ...model,
    provider: provider.id,
    endpoint_type: autoSelect ? undefined : endpoint,
    supported_text_delta: !isNotSupportTextDeltaModel(model)
  }
}

const mergeExistingModelMetadata = (
  existingModel: Model,
  remoteModel: Model,
  remoteDeclaresEndpoint: boolean,
  provider: Provider
): Model => {
  // Legacy profiles have no selection provenance. Preserve a stored text endpoint
  // rather than resetting a manual choice when the remote list changes order.
  const keepSelection =
    provider.type === 'new-api' &&
    existingModel.endpoint_type &&
    ['openai', 'openai-response', 'gemini', 'anthropic'].includes(existingModel.endpoint_type) &&
    remoteModel.endpoint_type !== 'image-generation' &&
    remoteModel.endpoint_type !== 'openai-video'
  const preserveUserCapacity = existingModel.contextCapacitySource === 'user'
  return {
    ...remoteModel,
    capabilities: existingModel.capabilities ?? remoteModel.capabilities,
    endpoint_type:
      remoteDeclaresEndpoint && !keepSelection
        ? (remoteModel.endpoint_type ?? existingModel.endpoint_type)
        : (existingModel.endpoint_type ?? remoteModel.endpoint_type),
    supported_endpoint_types:
      remoteModel.supported_endpoint_types ??
      (isZenManagedApiHost(provider.apiHost) && /^gemini-/i.test(remoteModel.id)
        ? undefined
        : existingModel.supported_endpoint_types),
    contextWindowTokens: preserveUserCapacity
      ? (existingModel.contextWindowTokens ?? remoteModel.contextWindowTokens)
      : (remoteModel.contextWindowTokens ?? existingModel.contextWindowTokens),
    maxOutputTokens: preserveUserCapacity
      ? (existingModel.maxOutputTokens ?? remoteModel.maxOutputTokens)
      : (remoteModel.maxOutputTokens ?? existingModel.maxOutputTokens),
    contextCapacitySource: preserveUserCapacity
      ? existingModel.contextCapacitySource
      : (remoteModel.contextCapacitySource ?? existingModel.contextCapacitySource),
    contextCapacityConfidence: preserveUserCapacity
      ? existingModel.contextCapacityConfidence
      : (remoteModel.contextCapacityConfidence ?? existingModel.contextCapacityConfidence)
  }
}

export const mergeSyncedProviderModels = (
  provider: Provider,
  fetchedModels: Model[],
  options?: {
    preserveModelIds?: string[]
    addFetchedModels?: boolean
    syncedAt?: number
    sourceFingerprint?: string
    attemptedAt?: number
    authoritativeEmpty?: boolean
  }
): Provider => {
  const remoteModels = uniqBy(
    fetchedModels
      .filter((model) => model.id?.trim() && model.name?.trim())
      .map((model) => normalizeSyncedModel(provider, model)),
    'id'
  )

  if (remoteModels.length === 0 && !options?.authoritativeEmpty) {
    return provider
  }

  const previousRemoteIds = new Set(provider.modelSync?.remoteModelIds ?? [])
  const nextRemoteIds = new Set(remoteModels.map((model) => model.id))
  const trackedRemoteIds =
    options?.addFetchedModels === false
      ? new Set(Array.from(previousRemoteIds).filter((id) => nextRemoteIds.has(id)))
      : nextRemoteIds
  const preserveModelIds = new Set(options?.preserveModelIds ?? [])
  const remoteModelById = new Map(remoteModels.map((model) => [model.id, model]))
  const remoteEndpointDeclarations = new Map(
    fetchedModels.map((model) => [
      model.id,
      Boolean(model.endpoint_type || (model.supported_endpoint_types && model.supported_endpoint_types.length > 0))
    ])
  )

  const keptExistingModels = provider.models
    .filter((model) => {
      if (preserveModelIds.has(model.id)) {
        return true
      }

      if (!previousRemoteIds.has(model.id)) {
        return true
      }

      return nextRemoteIds.has(model.id)
    })
    .map((model) => {
      const remoteModel = remoteModelById.get(model.id)
      return remoteModel
        ? mergeExistingModelMetadata(
            model,
            remoteModel,
            remoteEndpointDeclarations.get(remoteModel.id) === true,
            provider
          )
        : model
    })

  const mergedModels = uniqBy(
    [...keptExistingModels, ...(options?.addFetchedModels === false ? [] : remoteModels)],
    'id'
  )

  return {
    ...provider,
    models: mergedModels,
    modelSync: {
      remoteModelIds: Array.from(trackedRemoteIds),
      syncedAt: options?.syncedAt ?? Date.now(),
      sourceFingerprint: options?.sourceFingerprint ?? getProviderModelSyncFingerprint(provider),
      lastAttemptAt: options?.attemptedAt ?? options?.syncedAt ?? Date.now(),
      lastSuccessAt: options?.syncedAt ?? Date.now(),
      lastFailureAt: provider.modelSync?.lastFailureAt
    }
  }
}

export const markProviderModelSyncFailed = (
  provider: Provider,
  options: {
    sourceFingerprint: string
    attemptedAt: number
  }
): Provider => ({
  ...provider,
  modelSync: {
    remoteModelIds: provider.modelSync?.remoteModelIds ?? [],
    syncedAt: provider.modelSync?.syncedAt ?? 0,
    sourceFingerprint: options.sourceFingerprint,
    lastAttemptAt: options.attemptedAt,
    lastSuccessAt: provider.modelSync?.lastSuccessAt,
    lastFailureAt: options.attemptedAt
  }
})
