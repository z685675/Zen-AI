import type {
  ImageCanvasProvider,
  ImageCanvasVisionModel,
  ImageCanvasVisionProtocol
} from '@shared/config/imageCanvas'

import { imageEndpoint } from '../protocol'

export const VISION_TIMEOUT_MS = 45_000
export const VISION_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const VISION_MAX_EDGE = 1024
export const VISION_JPEG_QUALITY = 82
export const VISION_ANALYSIS_VERSION = 2

export type VisionProtocolCapability = {
  protocol: ImageCanvasVisionProtocol
  thinkingMode: 'omit' | 'enable-thinking-false' | 'thinking-disabled'
  outputFormat: 'prompt-only' | 'native-json'
  maxTokens: number
}

const QWEN3_VL_REGEX = /(?:^|\/)qwen3-vl(?:[-_.]|$)/i
const ZHIPU_GLM4V_THINKING_REGEX = /(?:^|\/)glm-4\.[56]v/i

export function resolveVisionCapability(
  protocol: ImageCanvasVisionProtocol,
  modelId: string
): VisionProtocolCapability {
  if (protocol === 'gemini') {
    return {
      protocol: 'gemini',
      thinkingMode: 'omit',
      outputFormat: 'native-json',
      maxTokens: 2048
    }
  }
  const trimmed = modelId.trim()
  if (QWEN3_VL_REGEX.test(trimmed)) {
    return {
      protocol: 'chat',
      thinkingMode: 'enable-thinking-false',
      outputFormat: 'prompt-only',
      maxTokens: 2048
    }
  }
  if (ZHIPU_GLM4V_THINKING_REGEX.test(trimmed)) {
    return {
      protocol: 'chat',
      thinkingMode: 'thinking-disabled',
      outputFormat: 'prompt-only',
      maxTokens: 2048
    }
  }
  return {
    protocol: 'chat',
    thinkingMode: 'omit',
    outputFormat: 'prompt-only',
    maxTokens: 2048
  }
}

export function extractVisionApiKey(apiKey: string): string {
  const key = apiKey
    .split(/(?<!\\),|\r?\n/)
    .map((value) => value.trim().replace(/\\,/g, ','))
    .find(Boolean)
  if (!key) throw new Error('provider_key_missing')
  return key
}

const STRIPPED_VISION_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'authorization',
  'x-goog-api-key',
  'x-api-key',
  'x-image-studio',
  'x-zen-model-turn',
  'x-zen-model-turn-mode'
])

export function buildVisionHeaders(provider: ImageCanvasProvider, protocol: ImageCanvasVisionProtocol): Headers {
  const key = extractVisionApiKey(provider.apiKey)
  const headers = new Headers()
  if (provider.headers) {
    for (const [name, value] of Object.entries(provider.headers)) {
      const lower = name.toLowerCase()
      if (
        STRIPPED_VISION_HEADERS.has(lower) ||
        lower.startsWith('x-image-studio') ||
        lower.startsWith('x-zen-model-turn')
      ) {
        continue
      }
      headers.set(name, value)
    }
  }
  headers.set('Content-Type', 'application/json')
  if (protocol === 'gemini') {
    headers.set('x-goog-api-key', key)
  } else {
    headers.set('Authorization', `Bearer ${key}`)
  }
  return headers
}

export function buildVisionRequest(
  provider: ImageCanvasProvider,
  model: ImageCanvasVisionModel,
  jpegBase64: string,
  systemPrompt: string,
  userPrompt: string
): { url: string; init: RequestInit } {
  const capability = resolveVisionCapability(model.protocol, model.id)
  const headers = buildVisionHeaders(provider, model.protocol)

  if (model.protocol === 'gemini') {
    const url = imageEndpoint(provider.apiHost, 'gemini', `/models/${encodeURIComponent(model.id)}:generateContent`)
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/jpeg', data: jpegBase64 } },
            { text: userPrompt }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: capability.maxTokens,
        responseMimeType: 'application/json'
      }
    }
    return {
      url,
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        credentials: 'omit'
      }
    }
  }

  const url = imageEndpoint(provider.apiHost, 'chat', '/chat/completions')
  const body: Record<string, unknown> = {
    model: model.id,
    temperature: 0.1,
    max_tokens: capability.maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
          { type: 'text', text: userPrompt }
        ]
      }
    ]
  }
  if (capability.thinkingMode === 'enable-thinking-false') {
    body.enable_thinking = false
  } else if (capability.thinkingMode === 'thinking-disabled') {
    body.thinking = { type: 'disabled' }
  }
  return {
    url,
    init: {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      credentials: 'omit'
    }
  }
}
