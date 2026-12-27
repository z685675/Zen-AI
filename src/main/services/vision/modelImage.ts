import { createHash } from 'node:crypto'

import type { ModelImage, ModelImageProtocol } from '@shared/modelImage'
import sharp from 'sharp'

import { assertCurrent, type ScopeLease } from '../accountScope'

export const MODEL_IMAGE_POLICY_VERSION = 1
const maxPixels = 40_000_000
const maxFileBytes = 32 * 1024 * 1024
const cache = new Map<string, { bytes: Buffer; mime: string }>()
let cacheBytes = 0
const limits: Record<ModelImageProtocol, number> = {
  anthropic: 5 * 1024 * 1024,
  gemini: 20 * 1024 * 1024,
  generic: maxFileBytes
}

function rasterMime(format: string | undefined) {
  switch (format) {
    case 'png':
      return 'image/png'
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'tiff':
      return 'image/tiff'
    case 'svg':
      return 'image/svg+xml'
    default:
      throw Error('Unsupported model image format')
  }
}

/** A conservative photo candidate, with flat regions and hard edges vetoing conversion. */
async function isContinuousTone(bytes: Buffer) {
  const { data, info } = await sharp(bytes, { limitInputPixels: maxPixels })
    .removeAlpha()
    .toColourspace('srgb')
    .resize(160, 160, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  let flat = 0,
    hard = 0,
    color = 0,
    samples = 0
  const colors = new Set<number>()
  for (let y = 0; y < info.height - 1; y++)
    for (let x = 0; x < info.width - 1; x++) {
      const i = (y * info.width + x) * 3
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2]
      colors.add((r >> 4) * 256 + (g >> 4) * 16 + (b >> 4))
      if (Math.max(r, g, b) - Math.min(r, g, b) > 16) color++
      for (const j of [i + 3, i + info.width * 3]) {
        const delta = Math.max(Math.abs(r - data[j]), Math.abs(g - data[j + 1]), Math.abs(b - data[j + 2]))
        if (delta < 3) flat++
        if (delta > 85) hard++
        samples++
      }
    }
  return colors.size >= 96 && flat < samples * 0.42 && hard < samples * 0.09 && color > samples * 0.12
}
export async function prepareModelImage(
  bytes: Buffer,
  policy: ModelImageProtocol,
  lease?: ScopeLease,
  pdfPage = false
) {
  if (!Object.hasOwn(limits, policy) || !bytes.length || bytes.length > maxFileBytes)
    throw Error('Invalid model image size or protocol')
  if (lease) assertCurrent(lease)
  const key =
    lease &&
    JSON.stringify([
      lease.ownerKey,
      createHash('sha256').update(bytes).digest('hex'),
      MODEL_IMAGE_POLICY_VERSION,
      policy,
      pdfPage
    ])
  let record = key ? cache.get(key) : undefined
  if (!record) {
    const image = sharp(bytes, { animated: true, limitInputPixels: maxPixels })
    const meta = await image.metadata()
    const width = meta.width ?? 0
    const height = meta.pageHeight ?? meta.height ?? 0
    if (!width || !height || width * height * (meta.pages ?? 1) > maxPixels)
      throw Error('Model image exceeds total frame pixel limit')
    record = { bytes, mime: rasterMime(meta.format) }
    const eligible =
      (meta.format === 'jpeg' || meta.format === 'png' || meta.format === 'webp') &&
      (!meta.hasAlpha || (pdfPage && (await image.stats()).isOpaque)) &&
      (meta.pages ?? 1) === 1 &&
      (pdfPage || Math.max(width, height) > 2048)
    if (eligible) {
      try {
        if (await isContinuousTone(bytes)) {
          const candidate = await image
            .rotate()
            .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 88, chromaSubsampling: '4:4:4' })
            .toBuffer()
          if (candidate.length <= bytes.length * 0.65) record = { bytes: candidate, mime: 'image/jpeg' }
        }
      } catch {
        // Optional photo optimization must never change the fallback payload.
      }
    }
    if (record.bytes.length > limits[policy]) throw Error('Model image exceeds protocol byte limit')
    if (lease) assertCurrent(lease)
    if (key && record.bytes.length <= 8 * 1024 * 1024) {
      const prior = cache.get(key)
      if (prior) cacheBytes -= prior.bytes.length
      cache.set(key, record)
      cacheBytes += record.bytes.length
      for (const [id, entry] of cache) {
        if (cacheBytes <= 24 * 1024 * 1024 && cache.size <= 64) break
        cache.delete(id)
        cacheBytes -= entry.bytes.length
      }
    }
  }
  return record
}

export async function modelImagePayload(
  bytes: Buffer,
  policy: ModelImageProtocol,
  lease: ScopeLease
): Promise<ModelImage> {
  const result = await prepareModelImage(bytes, policy, lease)
  assertCurrent(lease)
  const base64 = result.bytes.toString('base64')
  return { mime: result.mime, base64, data: 'data:' + result.mime + ';base64,' + base64 }
}
