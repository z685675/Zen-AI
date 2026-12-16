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

// Keep saved preferences intact. Only a nonempty authoritative catalog
// can revoke a previously valid choice for this runtime request.
export function managedEndpointFallback(
  provider: Provider,
  model: Model
): Exclude<Model['endpoint_type'], 'openai-video'> {
  if (!isZenManagedApiHost(provider.apiHost) || !model.endpoint_type) return
  const supported = (provider.models?.find((entry) => entry.id === model.id) ?? model).supported_endpoint_types
  if (!supported?.length || supported.includes(model.endpoint_type)) return
  if (supported.includes('openai')) return 'openai'
  for (const endpoint of supported) {
    if (endpoint === 'openai-video') continue
    if (endpoint === 'gemini' && !prefersManagedGemini(provider, { ...model, endpoint_type: 'gemini' })) continue
    return endpoint
  }
  throw new Error('The managed catalog no longer supports this chat endpoint')
}
