import type { CanvasAnnotationGeometry, CanvasEditAnnotation } from '@shared/config/imageCanvas'
import sharp from 'sharp'

import { validateMaskAlpha } from '../protocol'

// Only numeric geometry enters the SVG. All paint and element names are local constants.
export function shape(g: CanvasAnnotationGeometry, w: number, h: number) {
  if (g.type === 'box')
    return '<rect x="' + g.x * w + '" y="' + g.y * h + '" width="' + g.width * w + '" height="' + g.height * h + '"/>'
  const points = g.points.map((p) => p.x * w + ',' + p.y * h).join(' ')
  if (g.type === 'polygon') return '<polygon points="' + points + '"/>'
  const r = g.radius * Math.min(w, h)
  if (g.points.length === 1)
    return '<circle cx="' + g.points[0].x * w + '" cy="' + g.points[0].y * h + '" r="' + r + '"/>'
  return (
    '<polyline points="' +
    points +
    '" fill="none" stroke-width="' +
    2 * r +
    '" stroke-linecap="round" stroke-linejoin="round"/>'
  )
}

export function svg(width: number, height: number, body: string) {
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      Number(width) +
      '" height="' +
      Number(height) +
      '">' +
      body +
      '</svg>'
  )
}

export async function renderEditMask(annotations: CanvasEditAnnotation[], width: number, height: number) {
  const shapes = annotations.map((a) => shape(a.geometry, width, height)).join('')
  const input = svg(width, height, '<g fill="white" stroke="white" stroke-width="0">' + shapes + '</g>')
  const mask = await sharp({ create: { width, height, channels: 4, background: 'white' } })
    .composite([{ input, blend: 'dest-out' }])
    .png()
    .toBuffer()
  await validateMaskAlpha(mask, width, height, true)
  return mask
}

// The same raster determines the upload alpha and the private hard selection.
// Threshold coverage at half a pixel, including antialiased brush edges.
export async function renderProtectionMask(
  annotations: CanvasEditAnnotation[],
  width: number,
  height: number,
  native?: Buffer
) {
  const mask = native ?? (await renderEditMask(annotations, width, height))
  const alpha = await sharp(mask).extractChannel('alpha').raw().toBuffer()
  let selected = 0
  for (let i = 0; i < alpha.length; i++) {
    alpha[i] = alpha[i] < 128 ? 255 : 0
    if (alpha[i]) selected++
  }
  if (!selected || selected === alpha.length) throw new Error('invalid_mask')
  return sharp(alpha, { raw: { width, height, channels: 1 } })
    .toColourspace('b-w')
    .png()
    .toBuffer()
}
