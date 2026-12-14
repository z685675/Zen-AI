import { posix as path } from 'node:path'

import AdmZip from 'adm-zip'
import sharp from 'sharp'

const SLIDE_WIDTH_EMU = 9_144_000
const LARGE_PNG_BYTES = 600 * 1024

function polishTextShape(shape: string): string {
  shape = shape.replace(/<a:highlight\b[^>]*\/>|<a:highlight\b[^>]*>[\s\S]*?<\/a:highlight>/g, '')
  const text = Array.from(shape.matchAll(/<a:t>([^<]*)<\/a:t>/g), (match) => match[1])
    .join('')
    .trim()
  const properties = shape.match(/<p:spPr>([\s\S]*?)<\/p:spPr>/)?.[1]
  const transform = properties?.match(/<a:off x="(-?\d+)" y="(-?\d+)"\/>\s*<a:ext cx="(\d+)" cy="(\d+)"\/>/)
  if (!text || !properties || !transform || (shape.match(/<a:p\b/g)?.length ?? 0) !== 1 || /<a:br\b/.test(shape)) {
    return shape
  }

  const [, xValue, y, width, height] = transform
  const x = Number(xValue)
  const cx = Number(width)
  const runSizes = Array.from(shape.matchAll(/<a:rPr\b[^>]*\bsz="(\d+)"/g), (match) => Number(match[1]))
  const fontSize = Math.max(0, ...runSizes)
  if (!fontSize) return shape
  // An inline unit can supply its smaller line height to the whole paragraph.
  // Restore natural leading for single-line mixed-size shapes with enough room.
  if (runSizes.some((size) => size < fontSize) && Number(height) >= (fontSize / 100) * 12700) {
    shape = shape.replace(/<a:lnSpc>\s*<a:spcPts val="(\d+)"\s*\/>\s*<\/a:lnSpc>/g, (spacing, points: string) =>
      Number(points) < fontSize ? '<a:lnSpc><a:spcPct val="100000"/></a:lnSpc>' : spacing
    )
  }
  const singleLineHeight = (fontSize / 100) * 12700 * 2.15

  const outline = properties.match(/<a:ln\b[^>]*>[\s\S]*?<\/a:ln>/)?.[0] ?? ''
  const fillPattern = /<a:(?:solidFill|gradFill|blipFill|pattFill|grpFill)\b/
  const hasBoxFill = fillPattern.test(properties.replace(outline, ''))
  const hasBoxBorder = fillPattern.test(outline)
  if (hasBoxFill || hasBoxBorder) {
    if (Array.from(text.replace(/&(?:#\d+|#x[\da-f]+|\w+);/gi, 'x')).length > 36) return shape
    return shape.replace(/<a:bodyPr\b([^>]*?)(\/?)>/, (tag, attrs: string, close: string) => {
      const verticalInsets = [...attrs.matchAll(/\b(?:tIns|bIns)="(\d+)"/g)].reduce(
        (total, [, inset]) => total + Number(inset),
        0
      )
      if (Number(height) - verticalInsets > singleLineHeight) return tag
      const cleaned = attrs.replace(/\s+(?:lIns|rIns)="[^"]*"/g, '')
      return '<a:bodyPr' + cleaned + ' lIns="36000" rIns="36000"' + close + '>'
    })
  }

  if (Number(height) > singleLineHeight) return shape
  const align = shape.match(/<a:pPr\b[^>]*\balgn="(ctr|r)"/)?.[1]
  const large = fontSize >= 3600
  const growth = Math.max(Math.round(cx * (large ? 0.22 : 0.14)), large ? 280000 : 150000)
  const left = Math.max(0, Math.min(x, SLIDE_WIDTH_EMU))
  const right = Math.max(left, Math.min(x + cx, SLIDE_WIDTH_EMU))
  const leftSpace = left
  const rightSpace = SLIDE_WIDTH_EMU - right
  const leftGrowth =
    align === 'r'
      ? Math.min(growth, leftSpace)
      : align === 'ctr'
        ? Math.min(Math.floor(growth / 2), leftSpace, rightSpace)
        : 0
  const rightGrowth = align === 'l' || !align ? Math.min(growth, rightSpace) : align === 'ctr' ? leftGrowth : 0
  const newWidth = right - left + leftGrowth + rightGrowth
  if (newWidth <= 0) return shape
  return shape.replace(
    transform[0],
    '<a:off x="' + (left - leftGrowth) + '" y="' + y + '"/><a:ext cx="' + newWidth + '" cy="' + height + '"/>'
  )
}

function fixTableShapeIds(xml: string): string {
  // The converter numbers tables separately from other shapes, so their IDs can collide.
  const ids = new Map<number, number>()
  let maxId = 0
  for (const [, value] of xml.matchAll(/<p:cNvPr\b[^>]*\bid="(\d+)"/g)) {
    const id = Number(value)
    ids.set(id, (ids.get(id) ?? 0) + 1)
    maxId = Math.max(maxId, id)
  }
  return xml.replace(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g, (frame) => {
    if (!/<a:tbl\b/.test(frame)) return frame
    return frame.replace(/(<p:cNvPr\b[^>]*\bid=")(\d+)"/, (match, start: string, value: string) => {
      const id = Number(value)
      const count = ids.get(id) ?? 0
      if (count < 2) return match
      ids.set(id, count - 1)
      return start + ++maxId + '"'
    })
  })
}
function updateImageReferences(zip: AdmZip, renamed: Map<string, string>) {
  for (const { entryName } of zip.getEntries()) {
    if (!entryName.endsWith('.rels')) continue
    const folder = path.dirname(path.dirname(entryName))
    const xml = zip.readAsText(entryName)
    const updated = xml.replace(/<(?:\w+:)?Relationship\b[^>]*>/g, (relationship) => {
      if (/\bTargetMode=["']External["']/i.test(relationship)) return relationship
      return relationship.replace(/\bTarget=(["'])([^"']+)\1/, (attribute, quote: string, target: string) => {
        const resolved = target.startsWith('/')
          ? path.normalize(target).slice(1)
          : path.normalize(path.join(folder, target))
        const jpeg = renamed.get(resolved)
        if (!jpeg) return attribute
        return 'Target=' + quote + (target.startsWith('/') ? '/' + jpeg : path.relative(folder, jpeg)) + quote
      })
    })
    if (updated !== xml) zip.updateFile(entryName, Buffer.from(updated))
  }

  const contentTypes = '[Content_Types].xml'
  let xml = zip
    .readAsText(contentTypes)
    .replace(/<Override\b[^>]*\bPartName="\/([^"]+)"[^>]*\/>/g, (tag, name: string) => (renamed.has(name) ? '' : tag))
  if (!/\bExtension=["']jpeg["']/i.test(xml)) {
    xml = xml.replace('</Types>', '<Default Extension="jpeg" ContentType="image/jpeg"/></Types>')
  }
  zip.updateFile(contentTypes, Buffer.from(xml))
}

export async function postProcessCjkSafePptx(buffer: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const zip = new AdmZip(buffer)
  const renamed = new Map<string, string>()
  for (const entry of zip.getEntries()) {
    signal?.throwIfAborted()
    const name = entry.entryName
    if (/^ppt\/slides\/slide\d+\.xml$/.test(name)) {
      const xml = zip.readAsText(entry)
      const updated = fixTableShapeIds(xml).replace(/<p:sp\b[\s\S]*?<\/p:sp>/g, polishTextShape)
      if (updated !== xml) zip.updateFile(entry, Buffer.from(updated))
    } else if (/^ppt\/media\/[^/]+\.png$/i.test(name) && entry.header.size > LARGE_PNG_BYTES) {
      const image = sharp(entry.getData())
      const metadata = await image.metadata()
      if (metadata.format !== 'png' || (metadata.hasAlpha && !(await image.stats()).isOpaque)) continue
      const jpeg = await image.jpeg({ quality: 88, mozjpeg: true }).toBuffer()
      if (jpeg.length >= entry.header.size) continue
      const stem = name.slice(0, -4)
      let target = stem + '.jpeg'
      for (let suffix = 2; zip.getEntry(target); suffix++) target = stem + '-' + suffix + '.jpeg'
      zip.addFile(target, jpeg)
      zip.deleteFile(entry)
      renamed.set(name, target)
    }
  }
  signal?.throwIfAborted()
  if (renamed.size) updateImageReferences(zip, renamed)
  return zip.toBuffer()
}
