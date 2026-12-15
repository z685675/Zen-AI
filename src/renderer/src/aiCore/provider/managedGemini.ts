import type { Model, Provider } from '@renderer/types'
import { isZenManagedApiHost } from '@shared/config/zenProvider'

// Only the newapi runtime calls this. A topic can hold model metadata older
// than the last authoritative catalog sync. Never promote on the name alone.
export function prefersManagedGemini(provider: Provider, model: Model): boolean {
  if (!isZenManagedApiHost(provider.apiHost) || !/^gemini-[a-z0-9][a-z0-9._-]*$/i.test(model.id)) return false
  if (/image|embed|audio|speech|tts|live|video|realtime|robotics|computer-use/i.test(model.id)) return false
  if (model.endpoint_type && !['openai', 'gemini'].includes(model.endpoint_type)) return false
  const catalog = provider.models?.find((entry) => entry.id === model.id) ?? model
  if (catalog.supported_endpoint_types?.some((type) => type === 'image-generation' || type === 'openai-video'))
    return false
  return catalog.supported_endpoint_types?.includes('gemini') ?? catalog.endpoint_type === 'gemini'
}
