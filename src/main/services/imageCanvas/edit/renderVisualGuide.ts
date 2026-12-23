import type { CanvasEditAnnotation } from '@shared/config/imageCanvas'
import { editPalette } from '@shared/config/imageEditPrompts'
import sharp from 'sharp'

import { shape, svg } from './renderEditMask'

export function visualGuideSvg(annotations: CanvasEditAnnotation[], width: number, height: number) {
  const short = Math.min(width, height)
  const r = Math.min(short / 6, Math.max(9, short * 0.023)),
    line = Math.max(1, short * 0.004)
  const outlines: string[] = [],
    badges: string[] = []
  for (const { number, geometry: g } of annotations) {
    if (!Number.isInteger(number) || number < 1 || number > 8) throw new Error('invalid_edit_input')
    const color = editPalette[number - 1]
    const path = shape(g, width, height)
    const brush = g.type === 'stroke'
    const point = g.type === 'box' ? g : g.points[0]
    const x = Math.max(r + 1, Math.min(width - r - 1, point.x * width)),
      y = Math.max(r + 1, Math.min(height - r - 1, point.y * height))
    if (!brush) outlines.push('<g stroke="white" fill="none" stroke-width="' + line * 1.8 + '">' + path + '</g>')
    outlines.push(
      '<g fill="' +
        color +
        '" fill-opacity=".19" stroke="' +
        color +
        '" stroke-opacity="' +
        (brush ? 0.62 : 1) +
        '" stroke-width="' +
        line +
        '">' +
        path +
        '</g>'
    )
    badges.push(
      '<g transform="translate(' +
        x +
        ' ' +
        y +
        ')"><circle r="' +
        r +
        '" fill="' +
        color +
        '" stroke="white" stroke-width="' +
        line * 0.7 +
        '"/><text text-anchor="middle" y="' +
        r * 0.44 +
        '" font-family="Arial" font-weight="bold" font-size="' +
        r * 1.28 +
        '" fill="white">' +
        number +
        '</text></g>'
    )
  }
  return svg(width, height, outlines.join('') + badges.join(''))
}

export function renderVisualGuide(source: Buffer, annotations: CanvasEditAnnotation[], width: number, height: number) {
  return sharp(source, { limitInputPixels: 64_000_000 })
    .composite([{ input: visualGuideSvg(annotations, width, height) }])
    .png()
    .toBuffer()
}
