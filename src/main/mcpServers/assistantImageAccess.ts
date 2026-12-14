import { createHash } from 'node:crypto'

import type { ImageFetch } from '@main/services/imageCanvas/protocol'
import { studioModels } from '@main/services/imageCanvas/studio'
import { ImageStudioRequestError } from '@main/services/imageCanvas/studioRequest'
import { managedApiFetch } from '@main/services/modelTransport/apiFetch'
import type { ImageCanvasProvider } from '@shared/config/imageCanvas'

export const assistantImageModels = { fast: 'grok-imagine-image-2.0', high: 'gpt-image-2.6' } as const
export type AssistantImageModel = (typeof assistantImageModels)[keyof typeof assistantImageModels]

const cache = new Map<string, { access: Promise<AssistantImageModel[] | undefined>; expires: number }>()
const TIMEOUT_MS = 3000

export function probeAssistantImageAccess(
  provider: ImageCanvasProvider,
  request: ImageFetch = (url, init) => managedApiFetch(url instanceof URL ? url.href : url, init)
): Promise<AssistantImageModel[] | undefined> {
  const endpoint = URL.parse(provider.apiHost)
  if (!endpoint || !['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)
    return Promise.resolve(undefined)
  const key = createHash('sha256')
    .update(JSON.stringify([endpoint.origin, provider.apiKey]))
    .digest('hex')
  const now = Date.now()
  const cached = cache.get(key)
  if (cached && cached.expires > now) return cached.access
  for (const [id, entry] of cache) if (entry.expires <= now) cache.delete(id)

  const models = Object.values(assistantImageModels)
  const candidates: ImageCanvasProvider = {
    ...provider,
    models: models.map((id) => ({ id, name: id, protocol: 'openai' }))
  }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(undefined)
    }, TIMEOUT_MS)
  })
  const lookup = studioModels(candidates, (url, init) => {
    controller.signal.throwIfAborted()
    const signal = init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal
    return request(url, { ...init, signal })
  })
    .then((available) => models.filter((id) => available.some((model) => model.id === id)))
    .catch((error: unknown) => {
      if (error instanceof ImageStudioRequestError && [401, 403].includes(error.failure.httpStatus ?? 0)) return []
      return undefined
    })
  const access = Promise.race([lookup, timeout]).then((result) => {
    clearTimeout(timer)
    const entry = cache.get(key)
    if (entry?.access === access) entry.expires = Date.now() + (result === undefined ? 30_000 : 300_000)
    return result
  })
  cache.set(key, { access, expires: now + TIMEOUT_MS })
  return access
}
