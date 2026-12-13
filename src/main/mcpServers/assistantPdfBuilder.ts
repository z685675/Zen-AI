import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { toAsarUnpackedPath } from '@main/utils'
import fontkit from '@pdf-lib/fontkit'
import { app } from 'electron'
import { PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts } from 'pdf-lib'

import { findImageAssetReferences, fitImageWithin, type LoadedImageAsset } from './assistantAssets'
import { type ResolvedDocumentStyle, resolveDocumentStyle } from './assistantDocumentStyles'
import { stripUnsupportedControlCharacters } from './assistantText'

const logger = loggerService.withContext('MCPServer:Assistant')
type PdfContentBlock =
  | { type: 'page-break' }
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'bullet'; marker: string; text: string }
  | { type: 'quote'; text: string }
  | { type: 'code'; text: string }
  | { type: 'table'; rows: string[][] }
  | { type: 'image'; assetId: string; altText: string }

function pdfColor(value: string): ReturnType<typeof rgb> {
  return rgb(
    Number.parseInt(value.slice(0, 2), 16) / 255,
    Number.parseInt(value.slice(2, 4), 16) / 255,
    Number.parseInt(value.slice(4, 6), 16) / 255
  )
}

export async function createPdfBuffer(
  title: string,
  content: string,
  assets: Map<string, LoadedImageAsset> = new Map(),
  style?: ResolvedDocumentStyle
) {
  const documentStyle =
    style ??
    resolveDocumentStyle({
      title,
      content,
      format: 'pdf'
    })
  const colors = {
    primary: pdfColor(documentStyle.primary),
    secondary: pdfColor(documentStyle.secondary),
    accent: pdfColor(documentStyle.accent),
    background: pdfColor(documentStyle.background),
    surface: pdfColor(documentStyle.surface),
    ink: pdfColor(documentStyle.ink),
    muted: pdfColor(documentStyle.muted),
    line: pdfColor(documentStyle.line),
    soft: pdfColor(documentStyle.soft),
    onPrimary: pdfColor(documentStyle.onPrimary)
  }
  const pdfDoc = await PDFDocument.create()
  pdfDoc.registerFontkit(fontkit)
  const font = await loadPdfFont(pdfDoc)
  assertPdfFontCoverage(font, `${title}\n${content}`)
  pdfDoc.setTitle(title)
  pdfDoc.setCreator('Zen AI')
  pdfDoc.setProducer('Zen AI PDF Generator')
  pdfDoc.setSubject('Generated document')

  const pageWidth = 595.28
  const pageHeight = 841.89
  const margin = 48
  const footerHeight = 22
  const contentWidth = pageWidth - margin * 2
  const embeddedImages = new Map<string, Awaited<ReturnType<PDFDocument['embedPng']>>>()
  for (const reference of findImageAssetReferences(content)) {
    if (embeddedImages.has(reference.id)) continue
    const asset = assets.get(reference.id)
    if (!asset) throw new Error(`PDF content references missing image asset: ${reference.id}`)
    embeddedImages.set(reference.id, await pdfDoc.embedPng(asset.data))
  }
  let page: PDFPage = pdfDoc.addPage([pageWidth, pageHeight])
  const pages: PDFPage[] = [page]
  let y = pageHeight - margin

  const drawPageChrome = (target: PDFPage) => {
    target.drawRectangle({ x: 0, y: 0, width: pageWidth, height: pageHeight, color: colors.background })
    if (['editorial', 'formal', 'minimal'].includes(documentStyle.variant)) {
      target.drawRectangle({ x: 0, y: 0, width: 5, height: pageHeight, color: colors.primary })
    } else {
      target.drawRectangle({ x: 0, y: pageHeight - 6, width: pageWidth, height: 6, color: colors.primary })
    }
  }
  drawPageChrome(page)

  const addPage = () => {
    page = pdfDoc.addPage([pageWidth, pageHeight])
    pages.push(page)
    drawPageChrome(page)
    y = pageHeight - margin
  }

  const ensureSpace = (height: number) => {
    if (y - height < margin + footerHeight) addPage()
  }

  const drawWrappedText = (
    text: string,
    options: { size: number; lineHeight: number; color: ReturnType<typeof rgb>; x?: number; width?: number }
  ) => {
    const x = options.x ?? margin
    const width = options.width ?? contentWidth
    const lines = wrapPdfText(cleanPdfText(text), font, options.size, width)
    for (const line of lines.length ? lines : ['']) {
      ensureSpace(options.lineHeight)
      if (line) page.drawText(line, { x, y, size: options.size, font, color: options.color })
      y -= options.lineHeight
    }
  }

  const drawTable = (rows: string[][]) => {
    if (!rows.length) return
    const columnCount = Math.max(1, ...rows.map((row) => row.length))
    const normalizedRows = rows.map((row) => Array.from({ length: columnCount }, (_, index) => row[index] || ''))
    const columnWidth = contentWidth / columnCount
    const fontSize = columnCount >= 6 ? 7.5 : columnCount >= 4 ? 8.5 : 9
    const lineHeight = fontSize + 3
    const padding = 5
    const headerLines = normalizedRows[0].map((cell) =>
      wrapPdfText(cleanPdfText(cell), font, fontSize, columnWidth - padding * 2)
    )

    const drawChunk = (lineSets: string[][], offset: number, lineCount: number, header: boolean) => {
      const rowHeight = Math.max(1, lineCount) * lineHeight + padding * 2
      const top = y
      lineSets.forEach((lines, columnIndex) => {
        const x = margin + columnIndex * columnWidth
        page.drawRectangle({
          x,
          y: top - rowHeight,
          width: columnWidth,
          height: rowHeight,
          color: header ? colors.primary : colors.surface,
          borderColor: colors.line,
          borderWidth: 0.6
        })
        lines.slice(offset, offset + lineCount).forEach((line, lineIndex) => {
          if (!line) return
          page.drawText(line, {
            x: x + padding,
            y: top - padding - fontSize - lineIndex * lineHeight,
            size: fontSize,
            font,
            color: header ? colors.onPrimary : colors.ink
          })
        })
      })
      y -= rowHeight
    }

    const drawHeader = () => {
      const lineCount = Math.max(1, ...headerLines.map((lines) => lines.length))
      ensureSpace(lineCount * lineHeight + padding * 2)
      drawChunk(headerLines, 0, lineCount, true)
    }

    drawHeader()
    for (let rowIndex = 1; rowIndex < normalizedRows.length; rowIndex++) {
      const lineSets = normalizedRows[rowIndex].map((cell) =>
        wrapPdfText(cleanPdfText(cell), font, fontSize, columnWidth - padding * 2)
      )
      const totalLines = Math.max(1, ...lineSets.map((lines) => lines.length))
      let offset = 0
      while (offset < totalLines) {
        const availableLines = Math.floor((y - margin - footerHeight - padding * 2) / lineHeight)
        if (availableLines < 1) {
          addPage()
          drawHeader()
          continue
        }
        const lineCount = Math.min(totalLines - offset, availableLines)
        drawChunk(lineSets, offset, lineCount, false)
        offset += lineCount
        if (offset < totalLines) {
          addPage()
          drawHeader()
        }
      }
    }
    y -= 12
  }

  const titleSize = ['editorial', 'bold'].includes(documentStyle.variant) ? 22 : 20
  drawWrappedText(title, { size: titleSize, lineHeight: titleSize + 7, color: colors.ink })
  page.drawRectangle({
    x: margin,
    y: y - 1,
    width: documentStyle.variant === 'minimal' ? 48 : 86,
    height: documentStyle.variant === 'bold' ? 6 : 3,
    color: colors.accent
  })
  y -= 12

  const blocks = parsePdfBlocks(content || title)
  const firstBlock = blocks[0]
  if (
    firstBlock?.type === 'heading' &&
    firstBlock.level === 1 &&
    normalizeDocumentTitle(firstBlock.text) === normalizeDocumentTitle(title)
  ) {
    blocks.shift()
  }

  for (const block of blocks) {
    if (block.type === 'page-break') {
      addPage()
      continue
    }
    if (block.type === 'heading') {
      const size = block.level === 1 ? 16 : block.level === 2 ? 13 : 11.5
      const lineHeight = size + 7
      ensureSpace(lineHeight + 8)
      y -= block.level === 1 ? 8 : 4
      drawWrappedText(block.text, { size, lineHeight, color: block.level === 1 ? colors.primary : colors.secondary })
      y -= 3
      continue
    }
    if (block.type === 'bullet') {
      ensureSpace(17)
      page.drawText(block.marker, { x: margin + 4, y, size: 10.5, font, color: colors.accent })
      drawWrappedText(block.text, {
        size: 10.5,
        lineHeight: 16,
        color: colors.ink,
        x: margin + 28,
        width: contentWidth - 28
      })
      y -= 2
      continue
    }
    if (block.type === 'quote') {
      const lines = wrapPdfText(cleanPdfText(block.text), font, 10.5, contentWidth - 34)
      const boxHeight = Math.max(1, lines.length) * 16 + 16
      ensureSpace(boxHeight)
      const top = y + 4
      page.drawRectangle({
        x: margin,
        y: top - boxHeight,
        width: contentWidth,
        height: boxHeight,
        color: colors.soft,
        borderColor: colors.line,
        borderWidth: 0.5
      })
      page.drawRectangle({ x: margin, y: top - boxHeight, width: 4, height: boxHeight, color: colors.accent })
      lines.forEach((line, lineIndex) => {
        if (!line) return
        page.drawText(line, {
          x: margin + 16,
          y: top - 14 - lineIndex * 16,
          size: 10.5,
          font,
          color: colors.ink
        })
      })
      y = top - boxHeight - 8
      continue
    }
    if (block.type === 'code') {
      const lines = block.text.split('\n')
      ensureSpace(Math.min(lines.length, 3) * 15 + 12)
      for (const line of lines) {
        const wrapped = wrapPdfText(cleanPdfText(line || ' '), font, 9, contentWidth - 24)
        for (const codeLine of wrapped.length ? wrapped : [' ']) {
          ensureSpace(15)
          page.drawRectangle({ x: margin, y: y - 4, width: contentWidth, height: 15, color: colors.soft })
          if (codeLine.trim()) {
            page.drawText(codeLine, { x: margin + 12, y, size: 9, font, color: colors.ink })
          }
          y -= 15
        }
      }
      y -= 8
      continue
    }
    if (block.type === 'table') {
      ensureSpace(54)
      drawTable(block.rows)
      continue
    }
    if (block.type === 'image') {
      const asset = assets.get(block.assetId)
      const image = embeddedImages.get(block.assetId)
      if (!asset || !image) throw new Error(`PDF content references missing image asset: ${block.assetId}`)
      const dimensions = fitImageWithin(asset, contentWidth, 360)
      const captionHeight = block.altText ? 20 : 0
      ensureSpace(dimensions.height + captionHeight + 12)
      const x = margin + (contentWidth - dimensions.width) / 2
      page.drawImage(image, {
        x,
        y: y - dimensions.height,
        width: dimensions.width,
        height: dimensions.height
      })
      y -= dimensions.height + 6
      if (block.altText) {
        const caption = cleanPdfText(block.altText)
        const captionWidth = font.widthOfTextAtSize(caption, 8.5)
        page.drawText(caption, {
          x: Math.max(margin, (pageWidth - captionWidth) / 2),
          y,
          size: 8.5,
          font,
          color: colors.muted
        })
        y -= 14
      }
      y -= 8
      continue
    }
    drawWrappedText(block.text, { size: 10.5, lineHeight: 16, color: colors.ink })
    y -= 6
  }

  pages.forEach((currentPage, index) => {
    const label = `${index + 1} / ${pages.length}`
    const width = font.widthOfTextAtSize(label, 8.5)
    currentPage.drawText(label, {
      x: (pageWidth - width) / 2,
      y: 24,
      size: 8.5,
      font,
      color: colors.muted
    })
  })

  return Buffer.from(await pdfDoc.save())
}

function parsePdfBlocks(content: string): PdfContentBlock[] {
  const lines = content.split(/\r?\n/)
  const blocks: PdfContentBlock[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index].trim()
    if (!line || /^-{3,}$/.test(line)) {
      index += 1
      continue
    }
    if (isPdfPageBreak(line)) {
      if (blocks.length && blocks[blocks.length - 1].type !== 'page-break') blocks.push({ type: 'page-break' })
      index += 1
      continue
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] })
      index += 1
      continue
    }
    const image = line.match(/^!\[([^\]]*)\]\(asset:([A-Za-z0-9][A-Za-z0-9._-]{0,63})\)$/)
    if (image) {
      blocks.push({ type: 'image', altText: image[1].trim(), assetId: image[2] })
      index += 1
      continue
    }
    const bullet = line.match(/^[-*+]\s+(.+)$/)
    if (bullet) {
      blocks.push({ type: 'bullet', marker: '-', text: bullet[1] })
      index += 1
      continue
    }
    const orderedBullet = line.match(/^(\d+)[.)]\s+(.+)$/)
    if (orderedBullet) {
      blocks.push({ type: 'bullet', marker: `${orderedBullet[1]}.`, text: orderedBullet[2] })
      index += 1
      continue
    }
    const quote = line.match(/^>\s?(.*)$/)
    if (quote) {
      const quoteLines = [quote[1]]
      index += 1
      while (index < lines.length) {
        const nextQuote = lines[index].trim().match(/^>\s?(.*)$/)
        if (!nextQuote) break
        quoteLines.push(nextQuote[1])
        index += 1
      }
      blocks.push({ type: 'quote', text: quoteLines.join(' ') })
      continue
    }
    const codeFence = line.match(/^(`{3,}|~{3,})/)
    if (codeFence) {
      const marker = codeFence[1]
      const codeLines: string[] = []
      index += 1
      while (index < lines.length && !new RegExp(`^${marker[0]}{${marker.length},}\\s*$`).test(lines[index].trim())) {
        codeLines.push(lines[index])
        index += 1
      }
      if (index < lines.length) index += 1
      blocks.push({ type: 'code', text: codeLines.join('\n') })
      continue
    }
    if (isMarkdownTableLine(line)) {
      const tableLines: string[] = []
      while (index < lines.length && isMarkdownTableLine(lines[index].trim())) {
        tableLines.push(lines[index].trim())
        index += 1
      }
      const rows = tableLines
        .map(parseMarkdownTableRow)
        .filter((row) => !row.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s/g, ''))))
      if (rows.length) blocks.push({ type: 'table', rows })
      continue
    }

    const paragraph = [line]
    index += 1
    while (index < lines.length) {
      const next = lines[index].trim()
      if (
        !next ||
        isPdfPageBreak(next) ||
        /^(#{1,3})\s+/.test(next) ||
        /^[-*+]\s+/.test(next) ||
        /^\d+[.)]\s+/.test(next) ||
        /^>\s?/.test(next) ||
        /^(`{3,}|~{3,})/.test(next) ||
        /^!\[[^\]]*\]\(asset:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\)$/.test(next) ||
        isMarkdownTableLine(next)
      ) {
        break
      }
      paragraph.push(next)
      index += 1
    }
    blocks.push({ type: 'paragraph', text: paragraph.join(' ') })
  }
  if (blocks[blocks.length - 1]?.type === 'page-break') blocks.pop()
  return blocks
}

function isPdfPageBreak(line: string) {
  // Recognize only an explicit standalone marker or the empty HTML div used
  // by existing callers. This is not an HTML/CSS execution path.
  return (
    /^<!--\s*pagebreak\s*-->$/i.test(line) ||
    /^<div\s+style=(["'])\s*page-break-(?:before|after)\s*:\s*always\s*;?\s*\1\s*>\s*<\/div>$/i.test(line)
  )
}

function isMarkdownTableLine(value: string) {
  return /^\|.*\|$/.test(value) && value.split('|').length >= 4
}

function parseMarkdownTableRow(value: string) {
  return value
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cleanPdfText(cell.trim()))
}

function cleanPdfText(value: string) {
  return stripUnsupportedControlCharacters(
    value
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
      .replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1$2')
      .replace(/`([^`]+)`/g, '$1')
  )
}

function normalizeDocumentTitle(value: string) {
  return cleanPdfText(value)
    .replace(/\.(?:pdf|docx|pptx)$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase()
}

function wrapPdfText(text: string, font: PDFFont, size: number, maxWidth: number) {
  if (!text) return ['']
  const lines: string[] = []
  let current = ''
  let lastBreak = -1
  for (const char of [...text]) {
    const candidate = current + char
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth || !current) {
      current = candidate
      if (/\s|[，。；、！？：,.!?;:]/.test(char)) lastBreak = current.length
      continue
    }
    if (lastBreak > 0) {
      lines.push(current.slice(0, lastBreak).trimEnd())
      current = current.slice(lastBreak).trimStart() + char
    } else {
      lines.push(current)
      current = char
    }
    lastBreak = -1
  }
  if (current) lines.push(current)
  return lines
}

function assertPdfFontCoverage(font: PDFFont, text: string) {
  const supported = new Set(font.getCharacterSet())
  const missing = [
    ...new Set([...text].map((char) => char.codePointAt(0) || 0).filter((code) => code > 31 && !supported.has(code)))
  ]
  if (!missing.length) return
  const preview = missing
    .slice(0, 12)
    .map((code) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`)
    .join(', ')
  throw new Error(`PDF font does not cover ${missing.length} required character(s): ${preview}`)
}

async function loadPdfFont(pdfDoc: PDFDocument) {
  try {
    const fontPath = await findBundledPdfFontPath()
    logger.debug('Loading bundled PDF font', { fontPath })
    const fontBytes = await fsp.readFile(fontPath)
    return await pdfDoc.embedFont(fontBytes, { subset: true })
  } catch (error) {
    logger.warn('Failed to load bundled PDF font, falling back to Helvetica', {
      error: error instanceof Error ? error.message : String(error)
    })
    return await pdfDoc.embedFont(StandardFonts.Helvetica)
  }
}

async function findBundledPdfFontPath() {
  const appRoot = typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const directCandidates = [
    path.join(process.cwd(), 'resources', 'fonts', 'NotoSansCJKsc-Regular.otf'),
    ...(resourcesPath ? [path.join(resourcesPath, 'resources', 'fonts', 'NotoSansCJKsc-Regular.otf')] : []),
    path.join(appRoot, 'resources', 'fonts', 'NotoSansCJKsc-Regular.otf'),
    path.join(path.dirname(appRoot), 'resources', 'fonts', 'NotoSansCJKsc-Regular.otf'),
    path.join(appRoot, 'src', 'renderer', 'src', 'assets', 'fonts', 'harmonyos', 'HarmonyOS_Sans_Regular.ttf'),
    path.join(appRoot, 'resources', 'fonts', 'HarmonyOS_Sans_Regular.ttf'),
    path.join(appRoot, 'out', 'renderer', 'assets', 'HarmonyOS_Sans_Regular.ttf')
  ]

  for (const candidate of directCandidates) {
    for (const resolvedCandidate of candidatePathVariants(candidate)) {
      try {
        await fsp.access(resolvedCandidate, fs.constants.R_OK)
        return resolvedCandidate
      } catch {
        // Try the next known location.
      }
    }
  }

  const assetDirs = [
    path.join(appRoot, 'out', 'renderer', 'assets'),
    path.join(path.dirname(appRoot), 'out', 'renderer', 'assets')
  ]

  for (const assetDir of assetDirs) {
    for (const resolvedAssetDir of candidatePathVariants(assetDir)) {
      try {
        const entries = await fsp.readdir(resolvedAssetDir)
        const match =
          entries.find((entry) => /^NotoSansCJKsc-Regular.*\.otf$/i.test(entry)) ??
          entries.find((entry) => /^HarmonyOS_Sans_Regular.*\.ttf$/i.test(entry))
        if (match) return path.join(resolvedAssetDir, match)
      } catch {
        // Asset directory may not exist in dev or in some packaged layouts.
      }
    }
  }

  throw new Error('Bundled PDF font not found')
}

function candidatePathVariants(filePath: string) {
  const unpackedPath = toAsarUnpackedPath(filePath)
  return unpackedPath === filePath ? [filePath] : [filePath, unpackedPath]
}
