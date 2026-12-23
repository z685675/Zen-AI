import sharp from 'sharp'

import type { ProtectionProcessor } from './storedTask'

export function featherRadius(width: number, height: number) {
  return Math.min(10, Math.max(2, Math.round(Math.min(width, height) * 0.004)))
}

// Two-pass chessboard distance to the nearest preserved pixel. Treat the image
// boundary as closed. Reuse the one-byte mask as a capped distance field.
function distances(d: Buffer, w: number, limit: number) {
  for (let i = 0; i < d.length; i++) {
    if (!d[i]) continue
    const x = i % w
    let v = limit
    if (x) v = Math.min(v, d[i - 1] + 1)
    if (i >= w) {
      v = Math.min(v, d[i - w] + 1)
      if (x) v = Math.min(v, d[i - w - 1] + 1)
      if (x + 1 < w) v = Math.min(v, d[i - w + 1] + 1)
    }
    d[i] = v
  }
  for (let i = d.length - 1; i >= 0; i--) {
    if (!d[i]) continue
    const x = i % w
    let v = d[i]
    if (x + 1 < w) v = Math.min(v, d[i + 1] + 1)
    if (i + w < d.length) {
      v = Math.min(v, d[i + w] + 1)
      if (x) v = Math.min(v, d[i + w - 1] + 1)
      if (x + 1 < w) v = Math.min(v, d[i + w + 1] + 1)
    }
    d[i] = v
  }
}

export const pixelBlend: ProtectionProcessor = async ({ source, blendMask, normalized, context }) => {
  const { sourceWidth: width, sourceHeight: height, featherPx } = context
  const result = sharp(normalized, { limitInputPixels: 100_000_000 })
  const meta = await result.metadata()
  // Use integer products so exactly 2% is always excluded.
  if (Math.abs(meta.width * height - meta.height * width) * 50 >= meta.height * width)
    return { buffer: normalized, state: 'skipped_mismatch' }
  if (meta.width !== width || meta.height !== height) result.resize(width, height, { fit: 'fill' })
  const d = await sharp(blendMask).extractChannel(0).raw().toBuffer()
  const radius = Math.max(1, Math.min(10, Math.round(featherPx)))
  distances(d, width, radius)
  const rgba = await sharp(source).toColourspace('srgb').ensureAlpha().raw().toBuffer()
  const edited = await result.toColourspace('srgb').ensureAlpha().raw().toBuffer()
  if (d.length !== width * height || rgba.length !== 4 * d.length || edited.length !== rgba.length)
    throw new Error('invalid_mask')
  for (let i = 0; i < d.length; i++) {
    // No arithmetic at all outside the hard support, even for zero alpha with hidden RGB.
    if (!d[i]) continue
    const j = i * 4
    let t = d[i] / radius
    if (t < 1) {
      // Follow the rising distance field to a local core (at most 10 steps).
      // Narrow strokes then get a shorter ramp without a jump at the center.
      let at = i
      while (d[at] < radius) {
        const x = at % width
        let next = at
        for (let row = at - width; row <= at + width; row += width) {
          if (d[row] > d[next]) next = row
          if (x > 0 && d[row - 1] > d[next]) next = row - 1
          if (x + 1 < width && d[row + 1] > d[next]) next = row + 1
        }
        if (next === at) break
        at = next
      }
      t = d[i] / d[at]
      t = t * t * (3 - 2 * t)
    }
    const a = rgba[j + 3] * (1 - t),
      b = edited[j + 3] * t,
      alpha = a + b
    for (let k = j; k < j + 3; k++)
      rgba[k] = Math.round(alpha ? (rgba[k] * a + edited[k] * b) / alpha : rgba[k] * (1 - t) + edited[k] * t)
    rgba[j + 3] = Math.round(alpha)
  }
  return {
    buffer: await sharp(rgba, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer(),
    state: 'applied'
  }
}
