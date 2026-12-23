import { isLinux, isWin } from '@main/constant'
import { loadOcrImage } from '@main/utils/ocr'
import { OcrAccuracy, recognize } from '@napi-rs/system-ocr'
import type { ImageFileMetadata, OcrResult, OcrSystemConfig, SupportedOcrFile } from '@types'
import { isImageFileMetadata } from '@types'

import { OcrBaseService } from './OcrBaseService'

const WIN_MAX_OCR_EDGE = 2600
const WIN_TILE_SIZE = 2400
const WIN_TILE_OVERLAP = 120
const WIN_MAX_TILES = 16

function readPngDimensions(buffer: Buffer): { width: number; height: number } | undefined {
  if (
    buffer.length < 24 ||
    buffer[0] !== 0x89 ||
    buffer[1] !== 0x50 ||
    buffer[2] !== 0x4e ||
    buffer[3] !== 0x47 ||
    buffer[4] !== 0x0d ||
    buffer[5] !== 0x0a ||
    buffer[6] !== 0x1a ||
    buffer[7] !== 0x0a
  ) {
    return undefined
  }
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

function tileOffsets(total: number, size: number, overlap: number): Array<{ start: number; length: number }> {
  if (total <= size) return [{ start: 0, length: total }]
  const step = Math.max(1, size - overlap)
  const offsets: Array<{ start: number; length: number }> = []
  for (let start = 0; start < total; start += step) {
    const length = Math.min(size, total - start)
    offsets.push({ start, length })
    if (start + length >= total) break
  }
  return offsets
}

async function splitWindowsOcrTiles(buffer: Buffer, signal?: AbortSignal): Promise<Buffer[]> {
  const dims = readPngDimensions(buffer)
  if (!dims || (dims.width <= WIN_MAX_OCR_EDGE && dims.height <= WIN_MAX_OCR_EDGE)) {
    return [buffer]
  }
  signal?.throwIfAborted()
  const sharp = (await import('sharp')).default
  let sourceBuffer = buffer
  let width = dims.width
  let height = dims.height

  // Keep tile count bounded for extreme dimensions while staying within WinRT limits.
  let cols = tileOffsets(width, WIN_TILE_SIZE, WIN_TILE_OVERLAP)
  let rows = tileOffsets(height, WIN_TILE_SIZE, WIN_TILE_OVERLAP)
  if (cols.length * rows.length > WIN_MAX_TILES) {
    const scale = Math.sqrt(WIN_MAX_TILES / (cols.length * rows.length))
    width = Math.max(1, Math.floor(width * scale))
    height = Math.max(1, Math.floor(height * scale))
    sourceBuffer = await sharp(buffer, { limitInputPixels: 50_000_000 })
      .resize({ width, height, fit: 'fill', kernel: 'lanczos3' })
      .png({ compressionLevel: 6, adaptiveFiltering: true })
      .toBuffer()
    cols = tileOffsets(width, WIN_TILE_SIZE, WIN_TILE_OVERLAP)
    rows = tileOffsets(height, WIN_TILE_SIZE, WIN_TILE_OVERLAP)
  }

  const tiles: Buffer[] = []
  for (const row of rows) {
    for (const col of cols) {
      signal?.throwIfAborted()
      const tile = await sharp(sourceBuffer, { limitInputPixels: 50_000_000 })
        .extract({ left: col.start, top: row.start, width: col.length, height: row.length })
        .png({ compressionLevel: 6, adaptiveFiltering: true })
        .toBuffer()
      tiles.push(tile)
    }
  }
  return tiles
}

// const logger = loggerService.withContext('SystemOcrService')
export class SystemOcrService extends OcrBaseService {
  constructor() {
    super()
  }

  private unavailable = new Set<string>()
  languages(langs?: string[]) {
    return isWin ? (langs ?? []).filter((lang) => !this.unavailable.has(lang.toLowerCase())) : []
  }

  private async ocrImage(file: ImageFileMetadata, options?: OcrSystemConfig): Promise<OcrResult> {
    if (isLinux) {
      return { text: '' }
    }
    const started = Date.now()
    const buffer = await loadOcrImage(file, options?.preprocess, options?.preprocessingProfile)
    const signal = options?.signal
    const tiles = isWin ? await splitWindowsOcrTiles(buffer, signal) : [buffer]
    const preprocessMs = Date.now() - started
    let effectiveLanguage = 'auto'
    const recognizeBuffer = async (tile: Buffer, resolved?: string) => {
      if (resolved) {
        signal?.throwIfAborted()
        return recognize(tile, OcrAccuracy.Accurate, resolved === 'auto' ? undefined : [resolved], signal)
      }
      for (const lang of this.languages(options?.langs)) {
        signal?.throwIfAborted()
        try {
          const value = await recognize(tile, OcrAccuracy.Accurate, [lang], signal)
          effectiveLanguage = lang
          return value
        } catch (error) {
          signal?.throwIfAborted()
          // WinRT returns a null engine for missing languages (S_OK).
          // Never blacklist a language on decode / transient errors.
          if (/0x00000000|language.*(?:unavailable|not supported|not installed)/i.test(String(error)))
            this.unavailable.add(lang.toLowerCase())
        }
      }
      signal?.throwIfAborted()
      return recognize(tile, OcrAccuracy.Accurate, undefined, signal)
    }
    let result: Awaited<ReturnType<typeof recognize>>
    if (tiles.length === 1) {
      result = await recognizeBuffer(tiles[0])
    } else {
      const texts: string[] = []
      let resolved: string | undefined
      for (const tile of tiles) {
        signal?.throwIfAborted()
        const part = await recognizeBuffer(tile, resolved)
        resolved ??= effectiveLanguage
        if (part.text.trim()) texts.push(part.text.trim())
      }
      result = { text: texts.join('\n'), confidence: Number.NaN }
    }
    signal?.throwIfAborted()
    const confidence =
      isWin || !Number.isFinite(result.confidence)
        ? undefined
        : result.confidence <= 1
          ? result.confidence * 100
          : result.confidence
    return {
      text: result.text,
      confidence,
      ...(options?.preprocessingProfile
        ? { effectiveLanguage, timing: { queueMs: 0, preprocessMs, recognitionMs: 0 } }
        : {})
    }
  }

  public ocr = async (file: SupportedOcrFile, options?: OcrSystemConfig): Promise<OcrResult> => {
    if (isImageFileMetadata(file)) {
      return this.ocrImage(file, options)
    } else {
      throw new Error('Unsupported file type, currently only image files are supported')
    }
  }
}

export const systemOcrService = new SystemOcrService()
