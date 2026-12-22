import type { ImageCanvasProvider } from '@shared/config/imageCanvas'
import { isVideoEndpointModel, type VideoCatalog, type VideoModel } from '@shared/config/videoGeneration'

import { getVideoAvailability, pendingAvailability } from '../ModelAvailabilityService'

// Only identities come from the canvas. Neither provider settings nor renderer IPC
// can supply the capabilities used to authorize a paid request.
export function videoProvider(provider: ImageCanvasProvider): VideoCatalog[number] {
  const { id, name } = provider
  const source = getVideoAvailability(provider)
  const first = source?.models
  const models = new Map<string, VideoModel>()
  for (const { id, name } of provider.videoModels ?? []) {
    const blocked = first === null ? 'video_key_invalid' : first && !first.has(id) ? 'model_unavailable' : undefined
    models.set(id, { id, name, blocked })
  }
  if (first && provider.videoModels) {
    for (const model of first.values()) {
      const video = model.model_capabilities?.video
      if (!video && !isVideoEndpointModel(model)) continue
      models.set(model.id, { id: model.id, name: models.get(model.id)?.name || model.name || model.id, video })
    }
  }
  return { id, name, sourceId: source?.sourceId, invalidKey: first === null, models: [...models.values()] }
}

export async function videoCatalog(providers: ImageCanvasProvider[]): Promise<VideoCatalog> {
  // Join the existing refresh, never issue a catalog request per view/model.
  await Promise.all(providers.map(pendingAvailability))
  return providers.map(videoProvider).filter((item) => item.models.length || item.invalidKey)
}
