import type { ImageCanvasEditSubmitInput, ImageCanvasProvider } from '@shared/config/imageCanvas'
import { imageRatios } from '@shared/config/imageCapabilities'
import sharp from 'sharp'
import * as z from 'zod'

import { decodeImage, MAX_IMAGE_BYTES, validCanvasId } from '../protocol'

const unit = z.number().min(0).max(1)
const point = z.strictObject({ x: unit, y: unit })
const geometry = z.discriminatedUnion('type', [
  z
    .strictObject({ type: z.literal('box'), x: unit, y: unit, width: unit.positive(), height: unit.positive() })
    .refine((b) => b.x + b.width <= 1 && b.y + b.height <= 1),
  z.strictObject({ type: z.literal('polygon'), points: z.array(point).min(3).max(256) }).refine(
    ({ points }) =>
      Math.abs(
        points.reduce((area, p, i) => {
          const next = points[(i + 1) % points.length]
          return area + p.x * next.y - next.x * p.y
        }, 0)
      ) > Number.EPSILON
  ),
  z.strictObject({ type: z.literal('stroke'), points: z.array(point).min(1).max(4096), radius: unit.positive() })
])
const image = z
  .string()
  .min(1)
  .max(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 40)
const name = z.string().trim().min(1).max(300)
const id = z.string().refine(validCanvasId)
const pixels = z.int().min(0).max(2048)
const expansion = z
  .strictObject({ top: pixels, right: pixels, bottom: pixels, left: pixels })
  .refine((sides) => Object.values(sides).some((n) => n > 0))
const schema = z.strictObject({
  batchId: z.uuid(),
  sourceAssetId: id.optional(),
  sourceDataUrl: image.optional(),
  targets: z
    .array(z.strictObject({ taskId: z.uuid(), providerId: name, modelId: name }))
    .min(1)
    .max(4),
  annotations: z
    .array(
      z.strictObject({
        number: z.int().min(1).max(8),
        geometry,
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
        operation: z.enum(['markup', 'erase', 'selection']),
        prompt: z.string().trim().max(2000).optional(),
        label: z.string().trim().max(120).optional(),
        referenceDataUrl: image.optional()
      })
    )
    .max(8),
  prompt: z.string().trim().max(16000).optional(),
  protectOutside: z.boolean().optional(),
  resolution: z.enum(['follow', '1K', '2K', '4K']).optional(),
  resize: z
    .union([
      z.strictObject({ targetRatio: z.string().refine((value) => imageRatios.includes(value)) }),
      z.strictObject({ expansion })
    ])
    .optional(),
  restyle: z
    .strictObject({
      scope: z.enum(['whole', 'selection']),
      prompt: z.string().trim().max(4000).optional(),
      referenceDataUrl: image.optional()
    })
    .optional()
})

export async function validateEditInput(
  value: unknown,
  providers: ImageCanvasProvider[]
): Promise<ImageCanvasEditSubmitInput> {
  const result = schema.safeParse(value)
  if (!result.success) throw new Error('invalid_edit_input')
  const input = result.data
  const { sourceDataUrl, sourceAssetId, targets, annotations, resize, restyle, protectOutside } = input
  if (
    Boolean(sourceDataUrl) === Boolean(sourceAssetId) ||
    new Set(targets.map((t) => t.taskId)).size !== targets.length ||
    new Set(targets.map((t) => JSON.stringify([t.providerId, t.modelId]))).size !== targets.length ||
    new Set(annotations.map((a) => a.number)).size !== annotations.length
  )
    throw new Error('invalid_edit_input')
  for (const target of targets) {
    if (!providers.find((p) => p.id === target.providerId)?.models.some((m) => m.id === target.modelId))
      throw new Error('model_unavailable')
  }
  if (
    (resize && (annotations.length || protectOutside || restyle)) ||
    (protectOutside && (!annotations.length || restyle?.scope === 'whole')) ||
    (restyle?.scope === 'selection' && !annotations.length) ||
    (restyle?.scope === 'whole' && annotations.length)
  )
    throw new Error('incompatible_edit_operations')
  if (
    (!annotations.length && !resize && !restyle && !input.prompt) ||
    (restyle && !restyle.prompt && !restyle.referenceDataUrl) ||
    annotations.some(
      (a) =>
        (a.operation === 'markup' && !a.prompt && !a.referenceDataUrl && !input.prompt) ||
        (a.operation === 'selection') !== (restyle?.scope === 'selection') ||
        (a.operation !== 'markup' && (a.prompt || a.referenceDataUrl))
    )
  )
    throw new Error('invalid_edit_input')
  const text = [input.prompt, restyle?.prompt, ...annotations.flatMap((a) => [a.prompt, a.label])].join('')
  if (Array.from(text).length > 16000) throw new Error('invalid_edit_input')
  let total = 0
  for (const [index, url] of [
    sourceDataUrl,
    restyle?.referenceDataUrl,
    ...annotations.map((a) => a.referenceDataUrl)
  ].entries()) {
    if (!url) continue
    const { bytes } = decodeImage(url)
    // The imported source is persisted independently. The compiler budgets its transport copy.
    if (index > 0) total += bytes.length
    if (total > MAX_IMAGE_BYTES) throw new Error('references_too_large')
    try {
      await sharp(bytes, { limitInputPixels: 64_000_000 }).metadata()
    } catch {
      throw new Error('invalid_image')
    }
  }
  // Asset ownership and lineage are resolved by TaskStore at commit.
  return input as ImageCanvasEditSubmitInput
}
