import {
  isDedicatedImageModel,
  isEmbeddingModel,
  isImageGenerationEndpointModel,
  isRerankModel,
  isVisionModel
} from '@renderer/config/models'
import type { Model, Provider } from '@renderer/types'
import type {
  ImageCanvasProtocol,
  ImageCanvasProvider,
  ImageCanvasVisionModel,
  ImageCanvasVisionProtocol
} from '@shared/config/imageCanvas'
import { isVideoEndpointModel } from '@shared/config/videoGeneration'
import { isZenManagedApiHost } from '@shared/config/zenProvider'

const GEMINI_NATIVE_IMAGE_MODEL_REGEX = /(?:gemini.*image|nano[-_.]?banana)/i
const NON_VISION_IMAGE_GEN_REGEX =
  /(?:gpt-image|gptimage|dall-e|seedream|grok-imagine-image|qwen.*image|wan.*(?:t2i|i2i|image))/i

function resolveVisionProtocol(model: Model, provider: Provider, nativeGemini: boolean): ImageCanvasVisionProtocol | undefined {
  if (
    isDedicatedImageModel(model) ||
    isImageGenerationEndpointModel(model, provider) ||
    isVideoEndpointModel(model) ||
    isEmbeddingModel(model) ||
    isRerankModel(model) ||
    GEMINI_NATIVE_IMAGE_MODEL_REGEX.test(model.id) ||
    NON_VISION_IMAGE_GEN_REGEX.test(model.id) ||
    !isVisionModel(model)
  ) {
    return undefined
  }
  if (nativeGemini) return 'gemini'
  if (
    model.endpoint_type === 'gemini' &&
    (!model.supported_endpoint_types?.length || model.supported_endpoint_types.includes('gemini'))
  ) {
    return 'gemini'
  }
  if (provider.type === 'openai-response') {
    const supportsChat =
      model.endpoint_type === 'openai' || Boolean(model.supported_endpoint_types?.includes('openai'))
    return supportsChat ? 'chat' : undefined
  }
  if (model.endpoint_type === 'openai-response' && !model.supported_endpoint_types?.includes('openai')) {
    return undefined
  }
  return 'chat'
}

export function imageCanvasProviders(providers: Provider[]): ImageCanvasProvider[] {
  return providers
    .filter(
      (provider) =>
        provider.enabled &&
        provider.authType !== 'oauth' &&
        !provider.isVertex &&
        ['openai', 'openai-response', 'new-api', 'gateway', 'gemini'].includes(provider.type) &&
        provider.apiHost
    )
    .map((provider): ImageCanvasProvider | undefined => {
      const nativeGemini = provider.type === 'gemini' && !provider.isVertex
      let hostname = ''
      try {
        hostname = new URL(provider.apiHost.replace(/#$/, '')).hostname
      } catch {
        return undefined
      }
      const nativeSeedream = /(?:^|\.)volces\.com$/.test(hostname) || provider.id === 'volcengine'
      const nativeDashscope =
        /(?:^|\.)(?:dashscope(?:-intl|-us)?\.aliyuncs\.com|dashscope\.[a-z-]+\.aliyuncs\.com|[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com)$/.test(
          hostname
        )
      let protocol: ImageCanvasProtocol = 'openai'
      if (nativeGemini) protocol = 'gemini'
      else if (nativeSeedream) protocol = 'seedream'
      else if (nativeDashscope) protocol = 'dashscope'
      const visionModels: ImageCanvasVisionModel[] = []
      for (const model of provider.models) {
        const visionProtocol = resolveVisionProtocol(model, provider, nativeGemini)
        if (visionProtocol) {
          visionModels.push({ id: model.id, name: model.name || model.id, protocol: visionProtocol })
        }
      }
      return {
        id: provider.id,
        name: provider.name,
        apiHost: provider.apiHost,
        apiKey: provider.apiKey,
        headers: provider.extra_headers,
        ...(visionModels.length ? { visionModels } : {}),
        ...(!nativeGemini && {
          videoModels: provider.models.filter(isVideoEndpointModel).map(({ id, name }) => ({ id, name: name || id }))
        }),
        models: provider.models
          .filter(
            (model) =>
              isImageGenerationEndpointModel(model, provider) ||
              (nativeGemini
                ? GEMINI_NATIVE_IMAGE_MODEL_REGEX.test(model.id)
                : /(?:gpt-image|gptimage|dall-e|seedream|grok-imagine-image|qwen.*image|wan.*(?:t2i|i2i|image))/i.test(
                    model.id
                  ) || GEMINI_NATIVE_IMAGE_MODEL_REGEX.test(model.id))
          )
          .map((model) => {
            const preferGemini =
              model.endpoint_type === 'gemini' ||
              (model.endpoint_type !== 'image-generation' &&
                !nativeSeedream &&
                !nativeDashscope &&
                GEMINI_NATIVE_IMAGE_MODEL_REGEX.test(model.id) &&
                (!model.supported_endpoint_types?.length || model.supported_endpoint_types.includes('gemini')))
            return {
              id: model.id,
              name: model.name || model.id,
              protocol: preferGemini
                ? ('gemini' as const)
                : model.endpoint_type === 'image-generation' && nativeGemini
                  ? ('openai' as const)
                  : protocol
            }
          })
      }
    })
    .filter(
      (provider): provider is ImageCanvasProvider =>
        !!provider &&
        !!(
          provider.models.length ||
          provider.visionModels?.length ||
          provider.videoModels?.length ||
          (isZenManagedApiHost(provider.apiHost) && (Boolean(provider.apiKey?.trim()) || Boolean(provider.videoModels)))
        )
    )
}
