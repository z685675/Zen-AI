import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import AdmZip from 'adm-zip'
import { PDFDocument } from 'pdf-lib'
import PptxGenJS from 'pptxgenjs'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import AssistantServer from '../assistant'
import {
  auditAndPreviewHtmlSlides,
  exportHtmlToPptxBuffer,
  type inspectSlideDom as inspectDom
} from '../assistantHtmlPptxRenderer'
import { renderOfficeBufferToPdf } from '../assistantOfficeRender'
import { verifyGeneratedOutput } from '../assistantOutputValidation'
import type { AssistantProductOptions } from '../assistantProductTools'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }) }
}))
vi.mock('@main/utils', () => ({ toAsarUnpackedPath: (value: string) => value }))
vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => process.cwd(),
    isPackaged: false
  }
}))
vi.mock('../assistantHtmlPptxRenderer', () => ({
  auditAndPreviewHtmlSlides: vi.fn(),
  exportHtmlToPptxBuffer: vi.fn()
}))
vi.mock('../assistantOfficeRender', () => ({ renderOfficeBufferToPdf: vi.fn() }))

const preview = 'preview_html_slides'
const exportPptx = 'export_html_to_pptx'
const inspect = 'inspect_pptx_template'
const audit = [{ slide: 1, width: 1920, height: 1080, warnings: ['Text outside slide bounds: 标题'] }]
const png = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#369' } })
  .png()
  .toBuffer()

let root: string
let workspace: string
const clients: Array<() => Promise<void>> = []

async function connect(options: Partial<AssistantProductOptions> = {}) {
  const assistant = new AssistantServer([workspace], {
    workspace,
    readNativeSkills: async () => [],
    approveOverwrite: async () => false,
    ...options
  })
  const client = new Client({ name: 'html-pptx-tool-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await assistant.mcpServer.connect(serverTransport)
  await client.connect(clientTransport)
  clients.push(async () => {
    await client.close()
    await assistant.mcpServer.close()
  })
  return {
    list: async () => (await client.listTools()).tools.map((tool) => tool.name),
    call: async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      const content = result.content as Array<{ type: string; text?: string }>
      return { isError: result.isError, data: JSON.parse(content[0].text!), content }
    }
  }
}

async function makeDeck(slides = 1, withBackground = false) {
  const pptx = new PptxGenJS()
  for (let page = 0; page < slides; page++) {
    const slide = pptx.addSlide()
    slide.addText('品牌发布', { x: 1, y: 1, w: 3, h: 0.5, fontSize: 20 })
    slide.addNotes('演讲备注')
    if (!page && !withBackground)
      slide.addTable(
        [
          ['标题', '数据'],
          ['增长', '42%']
        ],
        { x: 1, y: 2, w: 4 }
      )
  }
  if (withBackground) {
    const image = await sharp({ create: { width: 1000, height: 600, channels: 3, background: '#369' } })
      .png()
      .toBuffer()
    pptx.getSlide(1).background = { data: 'image/png;base64,' + image.toString('base64') }
  }
  const raw = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer
  if (!withBackground) return raw
  const zip = new AdmZip(raw)
  const types = '[Content_Types].xml'
  // PptxGenJS emits unused master overrides for multi-slide fixture decks.
  zip.updateFile(
    types,
    Buffer.from(
      zip
        .readAsText(types)
        .replace(/<Override PartName="\/(ppt\/slideMasters\/[^"]+)"[^>]*\/>/g, (tag, name: string) =>
          zip.getEntry(name) ? tag : ''
        )
    )
  )
  return zip.toBuffer()
}

beforeEach(async () => {
  vi.resetAllMocks()
  const pdf = await PDFDocument.create()
  pdf.addPage().drawText('Final exported layout 2000')
  vi.mocked(renderOfficeBufferToPdf).mockResolvedValue({ status: 'rendered', pdf: Buffer.from(await pdf.save()) })
  vi.stubEnv('ZEN_PPTX_HTML_ENGINE', '1')
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-pptx-tools-'))
  workspace = path.join(root, 'workspace')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'deck.html'), '<section class="slide">品牌发布</section>')
  vi.mocked(auditAndPreviewHtmlSlides).mockResolvedValue({
    slideCount: 1,
    audit,
    contactSheetPngBase64: png.toString('base64'),
    pagePngsBase64: [{ slide: 1, base64: png.toString('base64') }]
  })
  vi.mocked(exportHtmlToPptxBuffer).mockResolvedValue({ buffer: await makeDeck(), slideCount: 1, audit })
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((close) => close()))
  vi.unstubAllEnvs()
  await fs.rm(root, { force: true, recursive: true })
})

describe('HTML PPTX tools through Assistant MCP', () => {
  it('returns a disk path and layout audit in Code Mode for vision and text-only models', async () => {
    for (const vision of [true, false]) {
      const onFileWrite = vi.fn(async () => {})
      const client = await connect({ vision, onFileWrite })
      const result = await client.call(preview, { html_path: 'deck.html', pages: [1] })
      expect(result.isError).toBeFalsy()
      expect(result.data).toMatchObject({
        status: 'previewed',
        audit,
        warnings: [{ slide: 1, warning: audit[0].warnings[0] }],
        vision_available: vision
      })
      expect(result.content.map(({ type }) => type)).toEqual(vision ? ['text', 'image'] : ['text'])
      expect(result.data.preview_image_path).toContain(path.join('.zen-slides', '_preview'))
      expect(await fs.readFile(result.data.preview_image_path)).toEqual(png)
      expect(await fs.readFile(result.data.page_image_paths[0].path)).toEqual(png)
      expect(onFileWrite).not.toHaveBeenCalled()
    }
  })

  it('publishes verified editable output, numbers conflicts and registers the returned PPTX for delivery', async () => {
    const onFileWrite = vi.fn(async () => {})
    const onDelivery = vi.fn()
    const client = await connect({ vision: true, onFileWrite, onDelivery })
    const args = { html_path: 'deck.html', output_path: 'result.pptx' }
    const first = await client.call(exportPptx, args)
    expect(first.isError, JSON.stringify(first.data)).toBeFalsy()
    expect(first.content[1]).toMatchObject({ type: 'image' })
    expect(first.data.rendered_previews[0].path).toContain('.zen-verify')
    expect((await fs.stat(first.data.rendered_previews[0].path)).size).toBeGreaterThan(1000)
    expect(first.data).toMatchObject({
      status: 'created',
      path: path.join(workspace, 'result.pptx'),
      verified: true,
      slide_count: 1,
      editable_text_boxes: 1,
      native_tables: 1,
      speaker_notes: 1
    })
    const second = await client.call(exportPptx, args)
    expect(second.data.path).toBe(path.join(workspace, 'result (1).pptx'))
    const marker = path.join(path.dirname(second.data.rendered_previews[0].path), '.zen-verify-meta.json')
    expect(JSON.parse(await fs.readFile(marker, 'utf8')).artifact).toBe('result (1).pptx')
    expect(onFileWrite).toHaveBeenCalledWith(second.data.path)
    expect(onDelivery).toHaveBeenLastCalledWith({
      htmlExport: true,
      files: [
        {
          path: second.data.path,
          format: 'pptx',
          size: second.data.size,
          verified: true
        }
      ]
    })
    const delivery = await client.call('present_files', { file_paths: [second.data.path], final: true })
    expect(delivery.isError).toBeFalsy()
    expect(delivery.data.files).toEqual([expect.objectContaining({ path: second.data.path })])
  })

  it('prevents unconfirmed overwrite and preserves a byte-identical backup after approval', async () => {
    const approve = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const client = await connect({ approveOverwrite: approve })
    const existing = path.join(workspace, 'result.pptx')
    const original = Buffer.from('existing result')
    await fs.writeFile(existing, original)
    const args = { html_path: 'deck.html', output_path: existing, overwrite: true }
    expect((await client.call(exportPptx, args)).isError).toBe(true)
    expect(await fs.readFile(existing)).toEqual(original)
    const replaced = await client.call(exportPptx, args)
    expect(replaced.data.write_mode).toBe('replaced-with-backup')
    expect(await fs.readFile(replaced.data.backup_path)).toEqual(original)
    expect(approve).toHaveBeenCalledTimes(2)
  })

  it('rejects out-of-workspace input and output paths, including junction escapes', async () => {
    const client = await connect()
    const outside = path.join(root, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'outside.html'), '<section class="slide">outside</section>')
    await fs.symlink(outside, path.join(workspace, 'escape'), 'junction')
    for (const html_path of ['../outside/outside.html', 'escape/outside.html']) {
      expect((await client.call(preview, { html_path })).isError).toBe(true)
    }
    for (const output_path of ['../outside/blocked.pptx', 'escape/blocked.pptx']) {
      expect((await client.call(exportPptx, { html_path: 'deck.html', output_path })).isError).toBe(true)
    }
    expect(auditAndPreviewHtmlSlides).not.toHaveBeenCalled()
    expect(exportHtmlToPptxBuffer).not.toHaveBeenCalled()
  })

  it('blocks direct calls in Plan, the five-tool lightweight profile and the environment rollback', async () => {
    const plan = await connect({ readOnly: true })
    for (const tool of [preview, exportPptx]) {
      expect(await plan.list()).not.toContain(tool)
      expect((await plan.call(tool, {})).isError).toBe(true)
    }
    expect((await plan.call(inspect, { render_reference_preview: true })).isError).toBe(true)
    const lightweight = await connect({
      allowedTools: ['create_file', 'read_document', 'present_files', 'ocr_file', 'web_search']
    })
    expect(await lightweight.list()).toHaveLength(5)
    expect((await lightweight.call(preview, {})).isError).toBe(true)
    expect((await lightweight.call(exportPptx, {})).isError).toBe(true)
    vi.stubEnv('ZEN_PPTX_HTML_ENGINE', '0')
    const rolledBack = await connect()
    expect(await rolledBack.list()).not.toContain(exportPptx)
    expect(await rolledBack.list()).toContain('create_file')
    expect((await rolledBack.call(exportPptx, {})).isError).toBe(true)
  })

  it('adds representative reference thumbnails and brand assets while retaining the inspection profile', async () => {
    const pptx = await makeDeck(5, true)
    await verifyGeneratedOutput({ format: 'pptx', buffer: pptx, renderValidation: 'skip' })
    await fs.writeFile(path.join(workspace, 'reference.pptx'), pptx)
    const pdf = await PDFDocument.create()
    for (let page = 0; page < 5; page++) pdf.addPage().drawText('Reference page ' + (page + 1))
    vi.mocked(renderOfficeBufferToPdf).mockResolvedValue({ status: 'rendered', pdf: Buffer.from(await pdf.save()) })
    const client = await connect({ vision: true })
    const base = await client.call(inspect, { file_path: 'reference.pptx' })
    expect(base.data.reference_preview).toBeUndefined()
    const result = await client.call(inspect, { file_path: 'reference.pptx', render_reference_preview: true })
    expect(result.isError).toBeFalsy()
    expect(result.data.design_language).toEqual(base.data.design_language)
    expect(renderOfficeBufferToPdf, JSON.stringify(result.data.reference_preview)).toHaveBeenCalledTimes(1)
    expect(result.data.reference_preview.preview_image_paths.map((page: { slide: number }) => page.slide)).toEqual([
      1, 2, 4, 5
    ])
    expect(result.data.reference_preview.brand_assets).toEqual([expect.objectContaining({ kind: 'background' })])
    const images = [...result.data.reference_preview.preview_image_paths, ...result.data.reference_preview.brand_assets]
    for (const image of images) expect((await sharp(image.path).metadata()).format).toBe('png')

    const textOnly = await connect({ vision: false })
    const fallback = await textOnly.call(inspect, { file_path: 'reference.pptx', render_reference_preview: true })
    expect(fallback.data.reference_preview).toMatchObject({
      vision_available: false,
      preview_image_paths: [],
      brand_assets: [expect.objectContaining({ kind: 'background' })]
    })
    expect(renderOfficeBufferToPdf).toHaveBeenCalledTimes(1)

    const zip = new AdmZip(pptx)
    const relPath = 'ppt/slides/_rels/slide1.xml.rels'
    const external =
      '<Relationship Id="outside-image" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" TargetMode="External" Target="https://example.invalid/remote.png"/>'
    zip.updateFile(
      relPath,
      Buffer.from(zip.readAsText(relPath).replace('</Relationships>', external + '</Relationships>'))
    )
    await fs.writeFile(path.join(workspace, 'linked.pptx'), zip.toBuffer())
    const linked = await client.call(inspect, { file_path: 'linked.pptx', render_reference_preview: true })
    expect(linked.data.reference_preview.preview_image_paths).toEqual([])
    expect(renderOfficeBufferToPdf).toHaveBeenCalledTimes(1)
  })
})

it('shares the two-repair budget across export and validation for the same file', async () => {
  const client = await connect({ vision: false })
  const args = { html_path: 'deck.html', output_path: 'deck.pptx' }
  const first = await client.call(exportPptx, args)
  expect(first.data.repairs_remaining).toBe(2)
  expect(first.content).toHaveLength(1)
  for (const count of [1, 0]) {
    const checked = await client.call('validate_file', { file_path: first.data.path })
    expect(checked.data.repairs_remaining).toBe(count)
    expect(checked.data.rendered_previews).toHaveLength(1)
  }
  expect((await client.call(exportPptx, args)).isError).toBe(true)
  expect(exportHtmlToPptxBuffer).toHaveBeenCalledTimes(1)
})
it('stops checks when no native renderer exists', async () => {
  vi.mocked(renderOfficeBufferToPdf).mockResolvedValue({ status: 'unavailable', reason: 'no office' })
  const client = await connect({ vision: true })
  const args = { html_path: 'deck.html', output_path: 'deck.pptx' }
  const output = await client.call(exportPptx, args)
  expect(output.data.repairs_remaining).toBe(0)
  expect(output.data.rendered_previews).toEqual([])
  expect(output.data.verification.warnings.join(' ')).toContain('no office')
  expect((await client.call(exportPptx, args)).isError).toBe(true)
})

it('preserves the actual image on a failed blank page check without publishing a deck', async () => {
  const pdf = await PDFDocument.create()
  pdf.addPage()
  vi.mocked(renderOfficeBufferToPdf).mockResolvedValue({ status: 'rendered', pdf: Buffer.from(await pdf.save()) })
  const client = await connect({ vision: true })
  const result = await client.call(exportPptx, { html_path: 'deck.html', output_path: 'blank.pptx' })
  expect(result.isError).toBe(true)
  expect(result.data.reason).toContain('appears blank')
  expect(result.content[1]).toMatchObject({ type: 'image' })
  await expect(fs.stat(path.join(workspace, 'blank.pptx'))).rejects.toMatchObject({ code: 'ENOENT' })
})
it('bounds direct PDF preview pages, keeps readable PNGs and returns individual image blocks', async () => {
  const pdf = await PDFDocument.create()
  for (let i = 0; i < 6; i++) pdf.addPage().drawText('Readable PDF for offline preview')
  await fs.writeFile(path.join(workspace, 'pages.pdf'), await pdf.save())
  const client = await connect({ vision: true })
  const result = await client.call('validate_file', { file_path: 'pages.pdf' })
  expect(result.data.rendered_previews.map((p: { page: number }) => p.page)).toEqual([1, 2, 4, 6])
  expect(result.content).toHaveLength(5)
  const png = await fs.readFile(result.data.rendered_previews[0].path)
  expect((await sharp(png).metadata()).width).toBeGreaterThanOrEqual(1200)
  expect(png.length).toBeLessThanOrEqual(1536 * 1024)
  // Inline image blocks are compact JPEGs bounded by cumulative byte budget and explicitly warn against duplicate read.
  const inlineImages = result.content.filter(
    (c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image'
  )
  expect(inlineImages.every((img) => img.mimeType === 'image/jpeg')).toBe(true)
  const totalInlineBytes = inlineImages.reduce((sum, img) => sum + Buffer.from(img.data, 'base64').length, 0)
  expect(totalInlineBytes).toBeLessThanOrEqual(180 * 1024)
  expect(result.data.guidance).toContain('do NOT call read')
})
it('attaches compact inline JPEG on preview_html_slides when vision is enabled and tells model not to re-read', async () => {
  const client = await connect({ vision: true })
  const res = await client.call('preview_html_slides', { html_path: 'deck.html' })
  expect(res.data.inline_image_attached).toBe(true)
  expect(res.data.guidance).toContain('do NOT call read on preview_image_path')
  expect(res.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' })
})

it('reuses the previous sheet for a specific page review', async () => {
  const client = await connect({ vision: true })
  await client.call(preview, { html_path: 'deck.html' })
  const next = await client.call(preview, { html_path: 'deck.html', pages: [1] })
  expect(vi.mocked(auditAndPreviewHtmlSlides).mock.calls.at(-1)?.[0].previous?.sheet).toEqual(png)
  expect(next.data).toMatchObject({ attached_pages: [1], unchecked_pages: [] })
})
it('accepts both supported slide sizes and warns for other ratios', async () => {
  const { inspectSlideDom } = await vi.importActual<{ inspectSlideDom: typeof inspectDom }>(
    '../assistantHtmlPptxRenderer'
  )
  vi.stubGlobal('window', { scrollX: 0, scrollY: 0 })
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 })
  vi.stubGlobal('document', {
    querySelectorAll: () =>
      [1280, 1920, 900].map((width, i) => ({
        getBoundingClientRect: () => ({ width, height: i === 1 ? 1080 : 720, left: 0, top: 0 })
      })),
    createTreeWalker: () => ({ nextNode: () => null }),
    createRange: () => ({})
  })
  try {
    const audit = inspectSlideDom('.slide', 1920, 1080)
    expect(audit.map((item) => item.warnings.length)).toEqual([0, 0, 1])
  } finally {
    vi.unstubAllGlobals()
  }
})
