import { hasPdfBody } from '@renderer/aiCore/prepareParams/pdfBody'
import { isSupportedOcrFile } from '@renderer/types'
import type { FileMessageBlock, ImageMessageBlock } from '@renderer/types/newMessage'
import type { ModelMessage } from 'ai'

import { escapeContextAttribute, ImageCoverageError } from './ContextAttachmentExcerptService'
import type { ImageAnalysisOperation } from './ImageAnalysisService'

const MAX_DOCUMENT_VISUALS = 20
const isPdf = (block: FileMessageBlock) => block.file.ext.toLowerCase() === '.pdf'

export function needsDocumentVisualCoverage(block: FileMessageBlock, messages: ModelMessage[]) {
  if (!block.file) return false
  if (isPdf(block)) return true
  return messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((part, index) => {
        if (part.type === 'file') return part.filename === block.file.origin_name && !part.mediaType.startsWith('text/')
        if (part.type !== 'text' || !part.text.includes('[文档内嵌图片：')) return false
        // The current SDK marker names the extracted visual, not its container.
        return Array.isArray(message.content) && message.content[index + 1]?.type === 'image'
      })
  )
}

export async function collectDocumentVisualEvidence(
  block: FileMessageBlock,
  images: ImageAnalysisOperation,
  options: { requireEmbeddedVisuals?: boolean } = {}
) {
  const signal = images.signal
  const file = block.file
  const fileKey = file.id + file.ext
  const fileLabel = 'Document [' + file.id + '] ' + file.origin_name.replace(/[\r\n]/g, ' ')
  const fail = (pages?: number[]) =>
    new ImageCoverageError(
      '附件“' +
        file.origin_name +
        '”缺少' +
        (pages?.length ? '第 ' + pages.join('、') + ' 页的' : '') +
        '有效视觉证据。请重试或分批发送。'
    )
  const pdf = isPdf(block)
  if (isSupportedOcrFile(file)) {
    const id = block.id + ':direct-image'
    const [text] = await images.analyze(block.messageId, [{ id, file } as ImageMessageBlock])
    if (!images.coverage.get(id)?.status.endsWith('-success')) throw fail()
    return { text, fileLabel, requiredPages: [] }
  }
  if (!pdf && !options.requireEmbeddedVisuals) return undefined
  const read = window.api.file.readEmbeddedImages
  let missingPages: number[] = []
  if (pdf) {
    try {
      const [structured, count] = await images.wait(
        Promise.all([window.api.file.readStructured(fileKey), window.api.file.pdfInfo(fileKey)])
      )
      if (!Number.isSafeInteger(count) || count < 1 || count > 10_000) throw fail()
      const textual = new Set(
        structured.sections.flatMap(({ text, metadata }) =>
          metadata.page && hasPdfBody('[page ' + metadata.page + ']\n' + text) ? [metadata.page] : []
        )
      )
      missingPages = Array.from({ length: count }, (_, i) => i + 1).filter(
        (page) => options.requireEmbeddedVisuals || !textual.has(page)
      )
      if (!missingPages.length) return undefined
    } catch {
      signal.throwIfAborted()
      throw fail()
    }
  }
  const evidenceKey = fileKey + ':document:' + missingPages.join(',')
  const already = images.getPageEvidence(evidenceKey)
  if (already) return { text: already, fileLabel, requiredPages: missingPages }
  if (!images.canReadVisualEvidence || !read) throw fail(missingPages)
  const rendered: string[] = []
  const collect = async (pageNumbers?: number[]) => {
    signal.throwIfAborted()
    const expected = pageNumbers?.length ?? MAX_DOCUMENT_VISUALS
    const embedded = await images.wait(
      read(fileKey, pageNumbers ? { pageNumbers, maxPages: expected } : { maxPages: MAX_DOCUMENT_VISUALS + 1 })
    )
    const byPage = new Map(embedded.map((image) => [image.page, image]))
    const selected = pageNumbers ? pageNumbers.map((page) => byPage.get(page)) : embedded
    if (!selected.length || selected.length > expected || selected.some((item) => !item?.base64))
      throw fail(pageNumbers)
    const attachments = selected.map(
      (image, index) =>
        ({
          id: file.id + ':document-visual:' + (image?.page ?? index + 1),
          url: 'data:' + image?.mediaType + ';base64,' + image?.base64
        }) as ImageMessageBlock
    )
    const parts = await images.analyze(block.messageId, attachments)
    for (const [index, attachment] of attachments.entries()) {
      if (!images.coverage.get(attachment.id)?.status.endsWith('-success'))
        throw fail(pageNumbers ? [pageNumbers[index]] : undefined)
      const body = parts[index].slice(parts[index].indexOf('\n') + 1, parts[index].lastIndexOf('\n</file>'))
      const locator = pageNumbers ? 'page="' + pageNumbers[index] + '"' : 'section="visual-' + (index + 1) + '"'
      rendered.push('<part ' + locator + '>\n' + body + '\n</part>')
    }
  }
  try {
    // Reuse the existing attachment reader in small page windows.
    if (pdf) {
      for (let offset = 0; offset < missingPages.length; offset += 4)
        await collect(missingPages.slice(offset, offset + 4))
    } else {
      await collect()
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ImageCoverageError) throw error
    throw fail(missingPages)
  }
  const text =
    '<file name="' +
    escapeContextAttribute(fileLabel) +
    '" extraction="complete">\n' +
    rendered.join('\n') +
    '\n</file>'
  images.setPageEvidence(evidenceKey, text)
  return { text, fileLabel, requiredPages: missingPages }
}
