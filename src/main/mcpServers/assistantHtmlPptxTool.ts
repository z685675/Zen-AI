import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import AdmZip from 'adm-zip'
import { PDFParse } from 'pdf-parse'
import sharp from 'sharp'
import * as z from 'zod'

import { notifyDelivery } from './assistantDelivery'
import { assertSafeOutput, writeAssistantOutput } from './assistantFileSafety'
import { postProcessCjkSafePptx } from './assistantHtmlPptxPostProcess'
import { auditAndPreviewHtmlSlides, exportHtmlToPptxBuffer } from './assistantHtmlPptxRenderer'
import { renderOfficeBufferToPdf } from './assistantOfficeRender'
import { verifyGeneratedOutput } from './assistantOutputValidation'
import type { AssistantProductOptions } from './assistantProductTools'
import { inlinePreview, reviewRule, startVisualReview } from './assistantVisualReview'

const htmlProperties = {
  html_path: { type: 'string', description: 'Authorized HTML deck path in the task workspace.' },
  selector: { type: 'string', default: '.slide', description: 'CSS selector matching the slide roots in page order.' }
}

export const PREVIEW_HTML_SLIDES_TOOL: Tool = {
  name: 'preview_html_slides',
  description:
    'Audit HTML slide dimensions and overflow, and save a numbered PNG contact sheet for visual QA. In Code Mode read preview_image_path with native read if the model supports images. Use the audit warnings when vision is unavailable.',
  inputSchema: {
    type: 'object',
    properties: {
      ...htmlProperties,
      pages: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        description: 'Optional 1-based pages to save as full-size PNGs.'
      }
    },
    required: ['html_path']
  }
}

export const EXPORT_HTML_TO_PPTX_TOOL: Tool = {
  name: 'export_html_to_pptx',
  description:
    'Export the audited HTML deck to a verified, editable PPTX. Present the returned PPTX path using present_files for the final file card. ' +
    reviewRule,
  inputSchema: {
    type: 'object',
    properties: {
      ...htmlProperties,
      output_path: {
        type: 'string',
        description: 'Authorized .pptx path. Relative paths are based in the task workspace.'
      },
      overwrite: {
        type: 'boolean',
        default: false,
        description: 'Request confirmed replacement with a verified backup. The default numbers conflicting filenames.'
      }
    },
    required: ['html_path', 'output_path']
  }
}

export function isHtmlPptxTool(name: string) {
  return name === PREVIEW_HTML_SLIDES_TOOL.name || name === EXPORT_HTML_TO_PPTX_TOOL.name
}

const htmlArgs = z.object({
  html_path: z.string().trim().min(1),
  selector: z.string().trim().min(1).optional()
})
const previousSheets = new WeakMap<object, { key: string; count: number; sheet: Buffer }>()
const previewArgs = htmlArgs.extend({ pages: z.array(z.number().int().positive()).optional() })
const exportArgs = htmlArgs.extend({
  output_path: z
    .string()
    .trim()
    .min(1)
    .regex(/\.pptx$/i, 'Output path must end in .pptx'),
  overwrite: z.boolean().optional()
})

function textResult(payload: object): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

function cacheWriter(workspace: string, folder: '_preview' | 'ref-assets', signal?: AbortSignal) {
  const directory = path.join(workspace, '.zen-slides', folder, randomUUID())
  return async (name: string, buffer: Buffer) =>
    (await writeAssistantOutput(path.join(directory, name), buffer, [workspace], { signal })).path
}

export async function callHtmlPptxTool(
  name: string,
  args: Record<string, unknown>,
  allowedRoots: string[],
  product: AssistantProductOptions,
  requestSignal: AbortSignal
): Promise<CallToolResult> {
  const signal = product.signal ? AbortSignal.any([product.signal, requestSignal]) : requestSignal
  const workspace = path.resolve(product.workspace)
  const preview = name === PREVIEW_HTML_SLIDES_TOOL.name
  const parsed = (preview ? previewArgs : exportArgs).parse(args)
  const htmlPath = path.resolve(workspace, parsed.html_path)
  if (!/\.html?$/i.test(htmlPath)) throw new Error('html_path must point to an .html or .htm file')
  await assertSafeOutput(htmlPath, [workspace])
  signal.throwIfAborted()
  if (!(await fs.stat(htmlPath)).isFile()) throw new Error('html_path must point to an HTML file')
  const options = { htmlPath, allowedRoots: [workspace], selector: parsed.selector, signal }

  if (preview) {
    const review = startVisualReview(product, htmlPath, signal)
    const { pages } = parsed as z.infer<typeof previewArgs>
    const turn = product.signal ?? product
    const key = JSON.stringify([htmlPath, parsed.selector])
    const cached = previousSheets.get(turn)
    const previous = pages?.length && cached?.key === key ? cached : undefined
    const result = await auditAndPreviewHtmlSlides({ ...options, pages, ...(previous ? { previous } : {}) })
    const save = cacheWriter(workspace, '_preview', signal)
    const contactSheetBuffer = Buffer.from(result.contactSheetPngBase64, 'base64')
    if (contactSheetBuffer.length <= 16 * 1024 * 1024)
      previousSheets.set(turn, { key, count: result.slideCount, sheet: contactSheetBuffer })
    else previousSheets.delete(turn)
    const previewImagePath = await save('contact-sheet.png', contactSheetBuffer)
    const pageImagePaths: Array<{ slide: number; path: string }> = []
    for (const { slide, base64 } of result.pagePngsBase64 ?? []) {
      pageImagePaths.push({ slide, path: await save('slide-' + slide + '.png', Buffer.from(base64, 'base64')) })
    }
    const images: CallToolResult['content'] = []
    const attached: number[] = []
    const allPages = Array.from({ length: result.slideCount }, (_, i) => i + 1)
    if (pages?.length) {
      for (const { slide, base64 } of result.pagePngsBase64 ?? []) {
        const image = await inlinePreview(product, Buffer.from(base64, 'base64'))
        if (image) {
          images.push(image)
          attached.push(slide)
        }
      }
    } else {
      const sheet = await inlinePreview(product, contactSheetBuffer, true)
      if (sheet) {
        images.push(sheet)
        attached.push(...allPages)
      }
    }
    const inlineAttached = images.length > 0
    const response = textResult({
      status: 'previewed',
      slide_count: result.slideCount,
      audit: result.audit,
      warnings: result.audit.flatMap(({ slide, warnings }) => warnings.map((warning) => ({ slide, warning }))),
      preview_image_path: previewImagePath,
      ...(pages ? { page_image_paths: pageImagePaths } : {}),
      vision_available: product.vision,
      inline_image_attached: inlineAttached,
      attached_pages: attached,
      unchecked_pages: (pages?.length ? pages : allPages).filter((page) => !attached.includes(page)),
      repairs_remaining: review.remaining(),
      guidance:
        reviewRule +
        ' ' +
        (!product.vision
          ? 'Use the text audit and disclose unchecked pages.'
          : !inlineAttached
            ? 'No inline preview. Inspect available paths separately.'
            : pages?.length
              ? 'Images follow attached_pages in order. Do not reread those pages. Inspect unchecked_pages separately.'
              : 'Contact sheet covers attached_pages; do NOT call read on preview_image_path. Request specific pages for illegible details.')
    })
    response.content.push(...images)
    return response
  }

  const { output_path, overwrite } = parsed as z.infer<typeof exportArgs>
  const outputPath = await assertSafeOutput(path.resolve(workspace, output_path), allowedRoots)
  const review = startVisualReview(product, outputPath, signal)
  const raw = await exportHtmlToPptxBuffer(options)
  const buffer = await postProcessCjkSafePptx(raw.buffer, signal)
  product.onStage?.('render_output')
  let verification
  try {
    verification = await verifyGeneratedOutput({
      format: 'pptx',
      buffer,
      expectedSlides: raw.slideCount,
      renderValidation: 'auto',
      onPreview: review.save
    })
  } catch (error) {
    return review.failed(error)
  }
  const stats = editableStats(buffer)
  const saved = await writeAssistantOutput(outputPath, buffer, allowedRoots, {
    overwrite,
    signal,
    approve: product.approveOverwrite,
    onWrite: product.onFileWrite
  })
  if (saved.path !== outputPath) await review.bindArtifact(saved.path)
  const file = {
    path: saved.path,
    format: 'pptx',
    size: buffer.length,
    verified: verification.passed
  }
  const result = review.finish(
    {
      status: 'created',
      ...saved,
      ...file,
      files: [file],
      render_verified: verification.details.render_verification === 'passed',
      slide_count: raw.slideCount,
      audit: raw.audit,
      ...stats,
      file_size_kb: Math.round(buffer.length / 1024),
      verification
    },
    verification.details.render_verification === 'unavailable'
  )
  if (file.verified) notifyDelivery(product, { files: [file], htmlExport: true }, signal)
  return result
}

function editableStats(buffer: Buffer) {
  const zip = new AdmZip(buffer)
  let editableTextBoxes = 0
  let nativeTables = 0
  let speakerNotes = 0
  for (const entry of zip.getEntries()) {
    if (/^ppt\/slides\/slide\d+\.xml$/.test(entry.entryName)) {
      const xml = zip.readAsText(entry)
      editableTextBoxes += [...xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)].filter(([shape]) =>
        /<a:t>[^<]+<\/a:t>/.test(shape)
      ).length
      nativeTables += [...xml.matchAll(/<a:tbl\b/g)].length
    } else if (/^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(entry.entryName)) {
      // Slide numbers and placeholders also contain a:t, so count the notes body only.
      const bodies = zip.readAsText(entry).match(/<p:sp\b[\s\S]*?<\/p:sp>/g) ?? []
      if (bodies.some((body) => /<p:ph\b[^>]*\btype="body"/.test(body) && /<a:t>\s*[^<\s][^<]*<\/a:t>/.test(body))) {
        speakerNotes++
      }
    }
  }
  return { editable_text_boxes: editableTextBoxes, native_tables: nativeTables, speaker_notes: speakerNotes }
}

async function extractReferenceAssets(buffer: Buffer, save: ReturnType<typeof cacheWriter>, signal?: AbortSignal) {
  const zip = new AdmZip(buffer)
  const uses = new Map<string, Set<string>>()
  for (const entry of zip.getEntries()) {
    signal?.throwIfAborted()
    if (!/^ppt\/(?:slides|slideLayouts|slideMasters)\/_rels\/[^/]+\.xml\.rels$/.test(entry.entryName)) continue
    for (const [, name] of zip.readAsText(entry).matchAll(/\bTarget="(?:\.\.\/|\/ppt\/)media\/([^"/]+)"/g)) {
      const files = uses.get(name) ?? new Set<string>()
      files.add(entry.entryName)
      uses.set(name, files)
    }
  }

  const candidates: Array<{ entryName: string; kind: 'logo' | 'background'; score: number }> = []
  for (const entry of zip.getEntries()) {
    signal?.throwIfAborted()
    if (!/^ppt\/media\/[^/]+\.(?:png|jpe?g|webp|svg)$/i.test(entry.entryName) || entry.header.size > 16 * 1024 * 1024)
      continue
    const name = path.posix.basename(entry.entryName)
    const references = uses.get(name)
    if (!references?.size) continue
    const shared = references.size > 1 || [...references].some((part) => !part.startsWith('ppt/slides/'))
    try {
      const bytes = entry.getData()
      const metadata = await sharp(bytes).metadata()
      const { width = 0, height = 0, hasAlpha = false } = metadata
      if (!width || !height || !['png', 'jpeg', 'webp', 'svg'].includes(metadata.format ?? '')) continue
      const aspect = width / height
      const background = /background|backdrop|底图/i.test(name) || (width >= 800 && aspect >= 1.35 && aspect <= 2.1)
      const logo = /logo|wordmark|brandmark|标志|标识/i.test(name) || (shared && (hasAlpha || aspect > 2))
      if (background || logo) {
        const kind = background ? 'background' : 'logo'
        const named =
          kind === 'logo' ? /logo|wordmark|brandmark|标志|标识/i.test(name) : /background|backdrop|底图/i.test(name)
        candidates.push({
          entryName: entry.entryName,
          kind,
          score: Number(named) * 100 + Number(shared) * 10 + references.size
        })
      }
    } catch {
      // An unsupported or malformed image should not prevent reference inspection.
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.entryName.localeCompare(b.entryName))
  const assets: Array<{ kind: string; path: string }> = []
  for (const kind of ['logo', 'background']) {
    for (const candidate of candidates.filter((item) => item.kind === kind).slice(0, 4)) {
      signal?.throwIfAborted()
      // Normalize the candidate to inert raster data (including SVG source assets).
      const png = await sharp(zip.readFile(candidate.entryName)!)
        .resize({ width: 1920, height: 1080, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer()
        .catch(() => undefined)
      if (png) assets.push({ kind, path: await save(kind + '-' + (assets.length + 1) + '.png', png) })
    }
  }
  return assets
}

export async function buildHtmlPptxReference(
  buffer: Buffer,
  product: AssistantProductOptions,
  requestSignal: AbortSignal
) {
  const signal = product.signal ? AbortSignal.any([product.signal, requestSignal]) : requestSignal
  const save = cacheWriter(product.workspace, 'ref-assets', signal)
  const savePreview = cacheWriter(product.workspace, '_preview', signal)
  const brandAssets = await extractReferenceAssets(buffer, save, signal)
  const previewImagePaths: Array<{ slide: number; path: string }> = []
  let warning: string | undefined
  if (product.vision === false) {
    warning = 'The selected model does not support vision. Use design_language and available brand assets.'
  } else {
    // Keep linked media and active Office objects out of the external reference renderer.
    const safeToRender = await verifyGeneratedOutput({ format: 'pptx', buffer, renderValidation: 'skip' })
      .then(
        () =>
          !new AdmZip(buffer)
            .getEntries()
            .some(
              ({ entryName, isDirectory }) =>
                !isDirectory && /(?:^|\/)(?:activeX|embeddings)(?:\/|$)|vbaProject/i.test(entryName)
            )
      )
      .catch(() => false)
    signal.throwIfAborted()
    const render = safeToRender
      ? await renderOfficeBufferToPdf('pptx', buffer, 'required').catch(() => undefined)
      : undefined
    signal.throwIfAborted()
    if (render?.status !== 'rendered' || !render.pdf) {
      warning = 'Reference thumbnails are unavailable. Use design_language and available brand assets.'
    } else {
      const parser = new PDFParse({ data: render.pdf })
      try {
        const { total } = await parser.getInfo()
        const count = Math.min(total, 4)
        const selected = Array.from({ length: count }, (_, index) =>
          count === 1 ? 1 : 1 + Math.round((index * (total - 1)) / (count - 1))
        )
        if (selected.length) {
          const { pages } = await parser.getScreenshot({
            partial: selected,
            desiredWidth: 960,
            imageBuffer: true,
            imageDataUrl: false
          })
          for (const page of pages) {
            previewImagePaths.push({
              slide: page.pageNumber,
              path: await savePreview('reference-' + page.pageNumber + '.png', Buffer.from(page.data))
            })
          }
        }
        if (!previewImagePaths.length) warning = 'The reference did not render any preview pages.'
      } catch {
        signal.throwIfAborted()
        warning = 'Reference thumbnails could not be read. Use design_language and available brand assets.'
      } finally {
        await parser.destroy()
      }
    }
  }
  return {
    preview_image_paths: previewImagePaths,
    brand_assets: brandAssets,
    vision_available: product.vision,
    warning
  }
}
