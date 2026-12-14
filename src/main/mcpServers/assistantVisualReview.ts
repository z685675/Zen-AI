import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import sharp from 'sharp'

import { writeAssistantOutput } from './assistantFileSafety'
import type { AssistantProductOptions } from './assistantProductTools'

export class VisualCheckError extends Error {
  constructor(
    message: string,
    readonly unavailable: boolean
  ) {
    super(message)
  }
}

const turns = new WeakMap<object, Map<string, number>>()
export const reviewRule = [
  'Inspect actual rendered pages, contact sheets, screenshots or previews against these five checks:',
  '1. Text: no overlap, clipping or overflow outside its box.',
  '2. Contrast: text and table headers remain legible against their fills, including transparent or white backgrounds.',
  '3. Layout: cards, tables and charts have aligned edges and balanced spacing, with room between KPI labels and values.',
  '4. Data: values, totals and labels match the source, with no placeholders or garbled text.',
  '5. Imagery: images and 3D views are sharp, with no obvious jagged edges or occlusion.',
  'If all checks pass, deliver immediately. Fix only material defects and recheck the affected views. At most two repair rounds. If previews are unavailable or the budget is exhausted, stop and disclose unchecked views and remaining defects. Never claim visual success from structure alone.'
].join('\n')

const MAX_TOTAL_INLINE_IMAGE_BYTES = 180 * 1024
const PER_PAGE_INLINE_IMAGE_BYTES = 45 * 1024

export function startVisualReview(product: AssistantProductOptions, file: string, signal = product.signal) {
  const turn = product.signal ?? product
  const rounds = turns.get(turn) ?? new Map<string, number>()
  turns.set(turn, rounds)
  const key = path
    .resolve(file)
    .replace(/ \(\d+\)(?=\.[^.]+$)/, '')
    .toLowerCase()
  const round = rounds.get(key) ?? 0
  if (round > 2) throw new Error('Visual repair limit reached. ' + reviewRule)
  rounds.set(key, round + 1)
  const remaining = () => Math.max(0, 3 - (rounds.get(key) ?? 3))
  const directory = path.join(product.workspace, '.zen-verify', randomUUID())
  const previews: Array<{ page: number | string; path: string }> = []
  const images: CallToolResult['content'] = []
  let inlineImageBytes = 0
  const save = async (page: number | string, png: Buffer) => {
    signal?.throwIfAborted()
    if (previews.length >= 4) return
    let data = await sharp(png)
      .resize({ width: 1280, height: 1700, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer()
    if (data.length > 380 * 1024) data = await sharp(data).png({ palette: true, compressionLevel: 9 }).toBuffer()
    if (data.length > 1536 * 1024)
      data = await sharp(data).resize({ width: 1200, height: 1550, fit: 'inside' }).png({ palette: true }).toBuffer()
    if (data.length > 1536 * 1024) throw new Error('Preview exceeds 1.5 MiB limit')
    const saved = await writeAssistantOutput(path.join(directory, 'page-' + page + '.png'), data, [product.workspace], {
      signal
    })
    previews.push({ page, path: saved.path })
    if (product.vision === true && inlineImageBytes < MAX_TOTAL_INLINE_IMAGE_BYTES) {
      let compact = await sharp(data)
        .resize({ width: 960, height: 1200, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 72, mozjpeg: true })
        .toBuffer()
      if (compact.length > PER_PAGE_INLINE_IMAGE_BYTES) {
        compact = await sharp(data)
          .resize({ width: 768, height: 960, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 58, mozjpeg: true })
          .toBuffer()
      }
      if (inlineImageBytes + compact.length <= MAX_TOTAL_INLINE_IMAGE_BYTES) {
        inlineImageBytes += compact.length
        images.push({ type: 'image', data: compact.toString('base64'), mimeType: 'image/jpeg' })
      }
    }
  }
  function finish(payload: object, unavailable = false, isError = false): CallToolResult {
    if (unavailable) rounds.set(key, 3)
    const repairs = remaining()
    const inlineNote =
      images.length > 0
        ? ' Rendered preview images are already attached inline; do NOT call read on rendered_previews paths.'
        : ''
    const text = JSON.stringify({
      ...payload,
      rendered_previews: previews,
      vision_available: product.vision === true,
      inline_images_attached: images.length,
      repairs_remaining: repairs,
      guidance: (repairs ? '' : 'STOP repairs. ') + reviewRule + inlineNote
    })
    return { content: [{ type: 'text', text }, ...images], ...(isError ? { isError: true } : {}) }
  }
  function failed(error: unknown) {
    if (!(error instanceof VisualCheckError)) throw error
    return finish({ status: 'failed', verified: false, reason: error.message }, error.unavailable, true)
  }
  return { save, finish, failed, remaining }
}
