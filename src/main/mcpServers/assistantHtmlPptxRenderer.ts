import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { app, BrowserWindow, session } from 'electron'
import sharp from 'sharp'

import { toAsarUnpackedPath } from '../utils'

export interface HtmlSlideAuditItem {
  slide: number
  width: number
  height: number
  warnings: string[]
}

export interface HtmlSlidePreviewResult {
  slideCount: number
  audit: HtmlSlideAuditItem[]
  contactSheetPngBase64: string
  pagePngsBase64?: Array<{ slide: number; base64: string }>
}

export interface HtmlToPptxExportResult {
  buffer: Buffer
  slideCount: number
  audit: HtmlSlideAuditItem[]
}

interface RenderOptions {
  htmlPath: string
  allowedRoots: string[]
  selector?: string
  signal?: AbortSignal
}

const WIDTH = 1920
const HEIGHT = 1080
const TIMEOUT_MS = 45_000
const DECK_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline' file: data: blob:",
  'img-src file: data: blob:',
  'font-src file: data: blob:',
  'connect-src file: data: blob:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ')

let renderQueue: Promise<unknown> = Promise.resolve()

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      }
    )
    if (signal.aborted) abort()
  })
}

function isInside(file: string, root: string) {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

async function allowedFile(file: string, roots: string[], canonicalRoots: string[]) {
  if (!roots.some((root) => isInside(file, root))) return undefined
  const canonical = await fs.realpath(file).catch(() => undefined)
  if (!canonical || !canonicalRoots.some((root) => isInside(canonical, root))) return undefined
  return (await fs.stat(canonical).catch(() => undefined))?.isFile() ? canonical : undefined
}

function filePathFromUrl(url: string) {
  try {
    return url.startsWith('file:') ? fileURLToPath(url) : undefined
  } catch {
    return undefined
  }
}

// Serialized with toString() for execution in Chromium. Keep all dependencies local.
export function inspectSlideDom(selector: string, width: number, height: number) {
  return Array.from(document.querySelectorAll(selector), (slide, index) => {
    const bounds = slide.getBoundingClientRect()
    const warnings: string[] = []
    if (bounds.width <= 0 || bounds.height <= 0 || Math.abs(bounds.width - (bounds.height * width) / height) > 2) {
      warnings.push('Slide size is ' + Math.round(bounds.width) + '×' + Math.round(bounds.height) + ', expected 16:9')
    }
    const walker = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement
      const snippet = node.textContent?.trim().replace(/\s+/g, ' ').slice(0, 36)
      if (!el || !snippet || el.closest('style, script, noscript, title, template, svg defs')) continue
      const style = getComputedStyle(el)
      if (style.visibility !== 'visible') continue
      let hidden = false
      for (let parent: Element | null = el; parent; parent = parent.parentElement) {
        if (getComputedStyle(parent).opacity === '0') {
          hidden = true
          break
        }
      }
      if (hidden) continue
      range.selectNodeContents(node)
      const textBounds = range.getBoundingClientRect()
      if (!textBounds.width || !textBounds.height) continue
      const elementBounds = el.getBoundingClientRect()
      if (el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 4 && style.overflowY !== 'visible') {
        warnings.push('Clipped vertical text: ' + snippet)
      }
      if (
        [elementBounds, textBounds].some(
          (rect) =>
            rect.left < bounds.left - 4 ||
            rect.top < bounds.top - 4 ||
            rect.right > bounds.right + 4 ||
            rect.bottom > bounds.bottom + 4
        )
      ) {
        warnings.push('Text outside slide bounds: ' + snippet)
      }
    }
    return {
      slide: index + 1,
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      warnings: [...new Set(warnings)],
      x: Math.max(0, bounds.left + window.scrollX),
      y: Math.max(0, bounds.top + window.scrollY)
    }
  })
}

type SlideBounds = ReturnType<typeof inspectSlideDom>[number]

// Serialized for Chromium. PowerPoint tables only store fills on cells.
export function normalizePptxTableFills(slides: Element[]) {
  const transparent = /^(?:|transparent|rgba\(.+,\s*0\))$/u

  for (const slide of slides) {
    const view = slide.ownerDocument.defaultView
    if (!view) continue
    for (const cell of slide.querySelectorAll<HTMLTableCellElement>('th, td')) {
      const own = view.getComputedStyle(cell)
      if (!transparent.test(own.backgroundColor) || (own.backgroundImage && own.backgroundImage !== 'none')) continue
      for (let layer = cell.parentElement; layer && layer !== slide; layer = layer.parentElement) {
        if (!['TR', 'THEAD', 'TBODY', 'TFOOT'].includes(layer.tagName)) break
        const style = view.getComputedStyle(layer)
        if (style.backgroundImage && style.backgroundImage !== 'none') break
        if (!transparent.test(style.backgroundColor)) {
          cell.style.setProperty('background-color', style.backgroundColor, 'important')
          break
        }
      }
    }
  }
}

function renderSlides<T>(
  options: RenderOptions,
  work: (win: BrowserWindow, selector: string, slides: SlideBounds[], signal: AbortSignal) => Promise<T>
): Promise<T> {
  const request = renderQueue.then(async () => {
    options.signal?.throwIfAborted()
    const deadline = AbortSignal.timeout(TIMEOUT_MS)
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline
    const selector = options.selector ?? '.slide'
    let win: BrowserWindow | undefined
    let renderSession: Electron.Session | undefined
    let interceptingFile = false

    try {
      return await abortable(
        (async () => {
          await app.whenReady()
          const roots = options.allowedRoots.map((root) => path.resolve(root))
          const canonicalRoots = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => root)))
          const htmlPath = path.resolve(options.htmlPath)
          const deck = await allowedFile(htmlPath, roots, canonicalRoots)
          if (!deck || !/\.html?$/i.test(htmlPath))
            throw new Error('HTML deck must be a file within an authorized workspace')
          const fonts = toAsarUnpackedPath(path.join(app.getAppPath(), 'resources', 'fonts'))
          const fontRoot = await fs.realpath(fonts).catch(() => fonts)
          signal.throwIfAborted()

          const partition = session.fromPartition('zen-pptx-render-' + randomUUID(), { cache: false })
          renderSession = partition
          const fileRoots = [...roots, ...canonicalRoots, fonts, fontRoot]
          const realRoots = [...canonicalRoots, fontRoot]
          const resolveFile = (file: string) => allowedFile(file, fileRoots, realRoots)
          partition.setPermissionCheckHandler(() => false)
          partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
          partition.on('will-download', (event) => event.preventDefault())
          partition.webRequest.onBeforeRequest((details, callback) => {
            const file = filePathFromUrl(details.url)
            if (details.resourceType === 'mainFrame') {
              callback({ cancel: file !== htmlPath })
            } else if (details.resourceType === 'subFrame') {
              callback({ cancel: true })
            } else if (/^(data|blob):/.test(details.url)) {
              callback({})
            } else if (file) {
              void resolveFile(file).then(
                (resolved) => callback({ cancel: !resolved }),
                () => callback({ cancel: true })
              )
            } else {
              callback({ cancel: true })
            }
          })
          // Put CSP in the response so it applies before Chromium parses any deck markup.
          partition.protocol.handle('file', async (request) => {
            const file = filePathFromUrl(request.url)
            const resolved = file && (await resolveFile(file))
            if (!resolved) return new Response(null, { status: 403 })
            if (file === htmlPath) {
              return new Response(await fs.readFile(resolved, { signal }), {
                headers: {
                  'Content-Type': 'text/html; charset=utf-8',
                  'Content-Security-Policy': DECK_CSP,
                  'X-DNS-Prefetch-Control': 'off'
                }
              })
            }
            return partition.fetch(pathToFileURL(resolved).href, { bypassCustomProtocolHandlers: true, signal })
          })
          interceptingFile = true

          win = new BrowserWindow({
            show: false,
            paintWhenInitiallyHidden: true,
            width: WIDTH,
            height: HEIGHT,
            useContentSize: true,
            enableLargerThanScreen: true,
            webPreferences: {
              session: partition,
              offscreen: true,
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              webSecurity: true,
              backgroundThrottling: false,
              spellcheck: false
            }
          })
          const contents = win.webContents
          contents.setWindowOpenHandler(() => ({ action: 'deny' }))
          contents.on('will-frame-navigate', (event) => event.preventDefault())
          contents.on('will-redirect', (event) => event.preventDefault())
          await win.loadURL(pathToFileURL(htmlPath).href)
          signal.throwIfAborted()
          contents.debugger.attach('1.3')
          await contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
            width: WIDTH,
            height: HEIGHT,
            deviceScaleFactor: 1,
            mobile: false
          })
          signal.throwIfAborted()
          await contents.executeJavaScript(
            '(async () => {' +
              'for (const image of document.images) image.loading = "eager";' +
              'await Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode().catch(() => {}))]);' +
              'await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));' +
              '})()'
          )
          const slides: SlideBounds[] = await contents.executeJavaScript(
            '(' + inspectSlideDom.toString() + ')(' + JSON.stringify(selector) + ',' + WIDTH + ',' + HEIGHT + ')'
          )
          if (!slides.length) throw new Error('No slides matched selector ' + JSON.stringify(selector))
          signal.throwIfAborted()
          return work(win, selector, slides, signal)
        })(),
        signal
      )
    } catch (error) {
      if (deadline.aborted && !options.signal?.aborted)
        throw new Error('HTML slide rendering timed out after 45 seconds')
      throw error
    } finally {
      if (win && !win.isDestroyed()) win.destroy()
      if (interceptingFile) renderSession?.protocol.unhandle('file')
      renderSession?.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }))
    }
  })
  renderQueue = request.catch(() => undefined)
  return options.signal ? abortable(request, options.signal) : request
}

function auditItems(slides: SlideBounds[]): HtmlSlideAuditItem[] {
  return slides.map(({ slide, width, height, warnings }) => ({ slide, width, height, warnings }))
}

export function auditAndPreviewHtmlSlides(
  options: RenderOptions & { pages?: number[]; previous?: { count: number; sheet: Buffer } }
): Promise<HtmlSlidePreviewResult> {
  return renderSlides(options, async (win, _selector, slides, signal) => {
    const previous =
      options.pages?.length && options.previous?.count === slides.length ? options.previous.sheet : undefined
    if (options.pages?.some((page) => page > slides.length)) throw new Error('Requested page is outside the slide deck')
    const columns = Math.min(3, slides.length <= 4 ? 2 : 3, slides.length)
    const tileWidth = 640
    const tileHeight = 360
    const labelHeight = 28
    const rowHeight = tileHeight + labelHeight
    const tiles: sharp.OverlayOptions[] = []
    const pages: NonNullable<HtmlSlidePreviewResult['pagePngsBase64']> = []
    for (const [index, slide] of slides.entries()) {
      signal.throwIfAborted()
      if (previous && !options.pages?.includes(slide.slide)) continue
      // Capture each slide using its measured DOM dimensions so non-1920x1080 decks
      // (such as 1280x720) never bleed into the top of the next slide.
      const clipWidth = Math.max(1, Math.min(4096, slide.width || WIDTH))
      const clipHeight = Math.max(1, Math.min(4096, slide.height || HEIGHT))
      const { data }: { data: string } = await win.webContents.debugger.sendCommand('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: slide.x, y: slide.y, width: clipWidth, height: clipHeight, scale: 1 }
      })
      const rawBuffer = Buffer.from(data, 'base64')
      if (options.pages?.includes(slide.slide)) {
        // Bound individual preview PNGs for vision inspection so multi-slide reads
        // stay sharp without bloating model context tokens.
        let pageBuffer = await sharp(rawBuffer)
          .resize({ width: 1280, height: 720, fit: 'inside', withoutEnlargement: true })
          .png({ compressionLevel: 9 })
          .toBuffer()
        if (pageBuffer.length > 300 * 1024) {
          pageBuffer = await sharp(pageBuffer).png({ palette: true, compressionLevel: 9 }).toBuffer()
        }
        pages.push({ slide: slide.slide, base64: pageBuffer.toString('base64') })
      }
      const thumb = await sharp(rawBuffer)
        .resize(tileWidth, tileHeight, { fit: 'contain', background: '#252d3b' })
        .png()
        .toBuffer()
      const left = (index % columns) * tileWidth
      const top = Math.floor(index / columns) * rowHeight
      const label = Buffer.from(
        '<svg width="640" height="388" xmlns="http://www.w3.org/2000/svg">' +
          '<path fill="#252d3b" d="M0 360h640v28H0z"/><rect x=".5" y=".5" width="639" height="387" fill="none" stroke="#8791a4"/>' +
          '<text x="12" y="380" fill="white" font-size="16" font-family="sans-serif">' +
          slide.slide +
          '</text></svg>'
      )
      tiles.push({ input: thumb, left, top }, { input: label, left, top })
    }

    const canvas = previous
      ? sharp(previous)
      : sharp({
          create: {
            width: columns * tileWidth,
            height: Math.ceil(slides.length / columns) * rowHeight,
            channels: 3,
            background: '#252d3b'
          }
        })
    const sheet = await canvas.composite(tiles).png().toBuffer()

    return {
      slideCount: slides.length,
      audit: auditItems(slides),
      contactSheetPngBase64: sheet.toString('base64'),
      ...(options.pages ? { pagePngsBase64: pages } : {})
    }
  })
}

export function exportHtmlToPptxBuffer(
  options: RenderOptions & { svgAsVector?: boolean }
): Promise<HtmlToPptxExportResult> {
  return renderSlides(options, async (win, selector, slides, signal) => {
    const bundlePath = path.join('resources', 'pptx-renderer', 'dom-to-pptx.bundle.js')
    const bundle = await fs
      .readFile(toAsarUnpackedPath(path.join(app.getAppPath(), bundlePath)), { encoding: 'utf8', signal })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' || app.isPackaged) throw error
        return fs.readFile(path.join(process.cwd(), bundlePath), { encoding: 'utf8', signal })
      })
    signal.throwIfAborted()
    const base64: string = await win.webContents.executeJavaScript(
      bundle +
        '\n;(async () => {' +
        'const slides = Array.from(document.querySelectorAll(' +
        JSON.stringify(selector) +
        '));' +
        '(' +
        normalizePptxTableFills.toString() +
        ')(slides);' +
        // The bundle reads descendant notes; support the slide attribute used by authored decks.
        'for (const slide of slides) {' +
        'const notes = slide.getAttribute("data-pptx-notes");' +
        'if (notes) {' +
        'const template = document.createElement("template");' +
        'template.setAttribute("data-pptx-notes", "");' +
        'template.content.textContent = notes; slide.prepend(template);' +
        '}' +
        '}' +
        'const blob = await window.domToPptx.exportToPptx(slides, ' +
        JSON.stringify({
          skipDownload: true,
          autoEmbedFonts: false,
          width: 10,
          height: 5.625,
          svgAsVector: options.svgAsVector ?? false
        }) +
        ');' +
        'return new Uint8Array(await blob.arrayBuffer()).toBase64();' +
        '})()'
    )
    return { buffer: Buffer.from(base64, 'base64'), slideCount: slides.length, audit: auditItems(slides) }
  })
}
