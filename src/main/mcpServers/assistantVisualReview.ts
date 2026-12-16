import path from 'node:path'

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import sharp from 'sharp'

import type { AssistantProductOptions } from './assistantProductTools'
import { cleanupVisualReviews, visualPreviewStore } from './assistantVisualPreviewStore'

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

const budgets = new WeakMap<object, { bytes: number; pixels: number }>()

export async function inlinePreview(product: AssistantProductOptions, data: Buffer, sheet = false) {
  if (!product.vision) return
  const turn = product.signal ?? product
  const budget = budgets.get(turn) ?? { bytes: 0, pixels: 0 }
  budgets.set(turn, budget)
  const limit = sheet ? 120 * 1024 : PER_PAGE_INLINE_IMAGE_BYTES
  for (const [width, quality] of sheet
    ? [
        [1280, 75],
        [1024, 65],
        [800, 52]
      ]
    : [
        [960, 72],
        [768, 58],
        [576, 48]
      ]) {
    if (budget.bytes >= MAX_TOTAL_INLINE_IMAGE_BYTES || budget.pixels >= 4608000) return
    const encoded = await sharp(data)
      .resize({ width, height: width * (sheet ? 0.75 : 1.25), fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true })
    const pixels = encoded.info.width * encoded.info.height
    // Reserve synchronously after encoding, including other concurrent reviews.
    if (
      encoded.data.length > limit ||
      budget.bytes + encoded.data.length > MAX_TOTAL_INLINE_IMAGE_BYTES ||
      budget.pixels + pixels > 4608000
    )
      continue
    budget.bytes += encoded.data.length
    budget.pixels += pixels
    return { type: 'image' as const, data: encoded.data.toString('base64'), mimeType: 'image/jpeg' }
  }
  return undefined
}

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
  const store = visualPreviewStore(product, file)
  const previews: Array<{ page: number | string; path: string }> = []
  const images: CallToolResult['content'] = []
  const attached: Array<number | string> = []
  const requested = new Set<number | string>()
  const savePage = async (page: number | string, png: Buffer) => {
    signal?.throwIfAborted()
    requested.add(page)
    if (previews.length >= 4) return
    let data = await sharp(png)
      .resize({ width: 1280, height: 1700, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer()
    if (data.length > 380 * 1024) data = await sharp(data).png({ palette: true, compressionLevel: 9 }).toBuffer()
    if (data.length > 1536 * 1024)
      data = await sharp(data).resize({ width: 1200, height: 1550, fit: 'inside' }).png({ palette: true }).toBuffer()
    if (data.length > 1536 * 1024) throw new Error('Preview exceeds 1.5 MiB limit')
    const saved = await store.save(page, data, signal)
    previews.push({ page, path: saved.path })
    const image = await inlinePreview(product, data)
    if (image) {
      images.push(image)
      attached.push(page)
    }
  }
  let writes = Promise.resolve()
  const save = (page: number | string, png: Buffer) => {
    const next = writes.then(() => savePage(page, png))
    writes = next.catch(() => undefined)
    return next
  }
  function finish(payload: object, unavailable = false, isError = false): CallToolResult {
    void cleanupVisualReviews(product.workspace)
    if (unavailable) rounds.set(key, 3)
    const meta = payload as { verification?: { details?: Record<string, unknown> }; slide_count?: number }
    const details = meta.verification?.details
    const total = Number(details?.rendered_page_count ?? details?.pages ?? meta.slide_count ?? details?.slides)
    if (Number.isSafeInteger(total) && total > 0 && total <= 10000) for (let i = 1; i <= total; i++) requested.add(i)
    const repairs = remaining()
    const inlineNote =
      images.length > 0
        ? ' Images follow attached_pages in order; do NOT call read again for attached_pages. Inspect unchecked_pages separately if needed.'
        : ''
    const text = JSON.stringify({
      ...payload,
      rendered_previews: previews,
      attached_pages: attached,
      unchecked_pages: [...requested].filter((page) => !attached.includes(page)),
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
  return { save, finish, failed, remaining, bindArtifact: store.bindArtifact }
}
