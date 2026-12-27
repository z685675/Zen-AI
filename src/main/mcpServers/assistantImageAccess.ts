import { createHash } from 'node:crypto'

import type { ImageFetch } from '@main/services/imageCanvas/protocol'
import { type Capability, fetchImageStudioBootstrap, type StudioBootstrap } from '@main/services/imageCanvas/studio'
import { managedApiFetch } from '@main/services/modelTransport/apiFetch'
import type { ImageCanvasProvider } from '@shared/config/imageCanvas'

import { assertCurrent, onScopeInvalidated, type ScopeLease } from '../services/accountScope'

const cache = new Map<string, { access: Promise<StudioBootstrap | undefined>; expires: number }>()
onScopeInvalidated(() => cache.clear())
const TIMEOUT_MS = 3000
export function probeAssistantImageAccess(
  provider: ImageCanvasProvider,
  lease: ScopeLease,
  request: ImageFetch = (url, init) => managedApiFetch(url instanceof URL ? url.href : url, init)
): Promise<StudioBootstrap | undefined> {
  assertCurrent(lease)
  const endpoint = URL.parse(provider.apiHost)
  if (!endpoint || !['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)
    return Promise.resolve(undefined)
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        endpoint.href,
        lease.ownerKey,
        lease.generation,
        lease.revision,
        createHash('sha256').update(provider.apiKey).digest('hex'),
        'bootstrap:v2'
      ])
    )
    .digest('hex')
  const now = Date.now()
  const cached = cache.get(key)
  if (cached && cached.expires > now) return cached.access
  for (const [id, entry] of cache) if (entry.expires <= now) cache.delete(id)

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(undefined)
    }, TIMEOUT_MS)
  })
  const lookup = fetchImageStudioBootstrap(provider, request, controller.signal)
    .then((result) => {
      assertCurrent(lease)
      return result
    })
    .catch(() => undefined)
  const access = Promise.race([lookup, timeout]).then((result) => {
    clearTimeout(timer)
    const entry = cache.get(key)
    if (entry?.access === access) entry.expires = Date.now() + (result === undefined ? 5_000 : 30_000)
    return result
  })
  cache.set(key, { access, expires: now + TIMEOUT_MS })
  return access
}

export function imageChoices(c: Capability) {
  const sizes = Array.isArray(c.sizes) ? c.sizes : []
  const ratios =
    c.protocol === 'gemini' && Array.isArray(c.aspect_ratios)
      ? c.aspect_ratios.filter((v) =>
          ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'].includes(v)
        )
      : []
  const resolutions = sizes.filter((v): v is '1K' | '2K' => c.protocol === 'gemini' && (v === '1K' || v === '2K'))
  const area = (v: string) =>
    v
      .split('x')
      .map(Number)
      .reduce((x, y) => x * y)
  // Include the studio's 2560x1440 2K landscape and portrait presets, never 4K.
  const pixels =
    c.protocol === 'gemini'
      ? []
      : sizes
          .filter(
            (v) =>
              /^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(v) &&
              Math.max(...v.split('x').map(Number)) <= 2560 &&
              area(v) <= 2048 * 2048
          )
          .sort((a, b) => area(a) - area(b))
  const dimensions = pixels.map((size) => {
    const [x, y] = size.split('x').map(Number)
    const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)
    const d = gcd(x, y)
    return { size, ratio: x / d + ':' + y / d }
  })
  return {
    model: c.id,
    ratios: [...new Set([...ratios, ...dimensions.map((d) => d.ratio)])],
    resolutions,
    dimensions,
    min: c.min_references ?? 0,
    max: c.max_references ?? 0,
    mask: c.supports_mask === true,
    auto: !sizes.length || sizes.includes('auto')
  }
}
export function candidates(bootstrap?: StudioBootstrap) {
  if (!bootstrap?.submissionLookup) return []
  return bootstrap.models
    .filter(
      (c) =>
        Array.isArray(c.sizes) &&
        c.sizes.every((size) => typeof size === 'string') &&
        c.priced !== false &&
        c.max_images >= 1 &&
        Number.isInteger(c.max_references) &&
        c.max_references >= 0 &&
        Number.isInteger(c.min_references ?? 0) &&
        (c.min_references ?? 0) >= 0 &&
        (c.min_references ?? 0) <= c.max_references
    )
    .map(imageChoices)
    .filter((c) => c.auto || c.dimensions.length || c.resolutions.length)
}
export function chooseImage(
  bootstrap: StudioBootstrap,
  input: { model?: string; quality?: 'fast' | 'high'; resolution?: '1K' | '2K'; aspect_ratio?: string },
  count: number,
  mask: boolean
) {
  const choices = candidates(bootstrap)
  const compatible = choices.filter(
    (c) =>
      (!input.model || input.model === c.model) &&
      count >= c.min &&
      count <= c.max &&
      (!mask || (count === 1 && c.mask)) &&
      (!input.aspect_ratio || c.ratios.includes(input.aspect_ratio)) &&
      (!input.resolution || c.resolutions.includes(input.resolution))
  )
  const order = [bootstrap.assistantDefaultModel, ...(bootstrap.recommendedModels ?? [])]
  const c = order.map((id) => compatible.find((m) => m.model === id)).find(Boolean) ?? compatible[0]
  if (!c) throw Error('Unsupported image parameters. Available combinations: ' + JSON.stringify(choices))
  const resolution =
    input.resolution ??
    (input.quality === 'high' && c.resolutions.includes('2K')
      ? '2K'
      : c.resolutions.includes('1K')
        ? '1K'
        : c.resolutions[0])
  const dimensions = c.dimensions.filter((d) => !input.aspect_ratio || d.ratio === input.aspect_ratio)
  const fixed = input.quality === 'high' ? dimensions.at(-1) : dimensions[0]
  const size = input.aspect_ratio || !c.auto || input.quality ? (fixed?.size ?? input.aspect_ratio ?? 'auto') : 'auto'
  return { modelId: c.model, size, resolution, aspect: input.aspect_ratio }
}
