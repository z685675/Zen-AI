import type { CanvasAnnotationGeometry } from '@shared/config/imageCanvas'
import sharp from 'sharp'
import { expect, it } from 'vitest'

import { featherRadius, pixelBlend } from '../edit/pixelBlend'
import { renderProtectionMask } from '../edit/renderEditMask'

const box = { type: 'box', x: 0.2, y: 0.2, width: 0.6, height: 0.6 } as const
async function blend(geometry: CanvasAnnotationGeometry, width = 100, height = 100) {
  const raw = Buffer.alloc(40000)
  for (let i = 0; i < 10000; i++) raw.set([i % 256, 0, 25, i < 5000 && i % 3 === 0 ? 0 : 120], i * 4)
  const source = await sharp(raw, { raw: { width: 100, height: 100, channels: 4 } })
    .png()
    .toBuffer()
  const normalized = await sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 0.75 } }
  })
    .png()
    .toBuffer()
  const blendMask = await renderProtectionMask(
    [{ number: 1, operation: 'erase', color: '#ffffff', geometry }],
    100,
    100
  )
  expect((await sharp(blendMask).metadata()).channels).toBe(1)
  const mask = await sharp(blendMask).extractChannel(0).raw().toBuffer()
  const out = await pixelBlend({
    source,
    normalized,
    blendMask,
    context: {
      sourceWidth: 100,
      sourceHeight: 100,
      featherPx: 4,
      algorithmVersion: 1,
      sourceAssetId: 'a',
      blendMaskAssetId: 'b',
      sourceDigest: '',
      blendMaskDigest: '',
      protectOutsideRequested: true,
      processingState: 'pending'
    }
  })
  return { ...out, normalized, raw, mask, pixels: await sharp(out.buffer).raw().toBuffer() }
}
it.each<CanvasAnnotationGeometry>([
  box,
  {
    type: 'polygon',
    points: [
      { x: 0.2, y: 0.2 },
      { x: 0.5, y: 0.9 },
      { x: 0.9, y: 0.2 }
    ]
  },
  {
    type: 'stroke',
    points: [
      { x: 0.2, y: 0.5 },
      { x: 0.8, y: 0.5 }
    ],
    radius: 0.04
  },
  { type: 'box', x: 0.5, y: 0.5, width: 0.01, height: 0.01 },
  { type: 'stroke', points: [{ x: 0.505, y: 0.505 }], radius: 0.006 }
])('preserves all exterior RGBA and keeps a core for $type', async (geometry) => {
  const { raw, mask, pixels, state } = await blend(geometry)
  expect(state).toBe('applied')
  let changed = 0,
    core = 0
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] && raw.readUInt32LE(i * 4) !== pixels.readUInt32LE(i * 4)) changed++
    if (mask[i] && pixels[i * 4 + 1] === 255) core++
  }
  expect(changed).toBe(0)
  expect(core).toBeGreaterThan(0)
})
it('feathers only inwards using premultiplied color and alpha', async () => {
  expect([100, 1000, 4000].map((n) => featherRadius(n, n))).toEqual([2, 4, 10])
  const { pixels } = await blend(box)
  const alpha = [19, 20, 21, 22, 23].map((x) => pixels[(5000 + x) * 4 + 3])
  expect(alpha).toEqual([120, 131, 156, 180, 191])
  expect(pixels[(20 * 100 + 20) * 4 + 3]).toBe(131)
  expect(pixels[(5000 + 20) * 4 + 1]).toBe(58)
})
it('aligns slight scale changes and leaves a 2% or larger mismatch untouched', async () => {
  const aligned = await blend(box, 101)
  expect(aligned.state).toBe('applied')
  expect(aligned.pixels.length).toBe(40000)
  for (const w of [98, 102, 150]) {
    const skipped = await blend(box, w)
    expect(skipped.state).toBe('skipped_mismatch')
    expect(skipped.buffer).toBe(skipped.normalized)
  }
})
