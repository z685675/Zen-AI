import { isLinux, isWin } from '@main/constant'
import { loadOcrImage } from '@main/utils/ocr'
import { OcrAccuracy, recognize } from '@napi-rs/system-ocr'
import type { ImageFileMetadata, OcrResult, OcrSystemConfig, SupportedOcrFile } from '@types'
import { isImageFileMetadata } from '@types'

import { OcrBaseService } from './OcrBaseService'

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
    const preprocessMs = Date.now() - started
    const candidates = this.languages(options?.langs)
    const signal = options?.signal
    let effectiveLanguage = 'auto'
    const recognizeImage = async () => {
      for (const lang of candidates) {
        signal?.throwIfAborted()
        try {
          const value = await recognize(buffer, OcrAccuracy.Accurate, [lang], signal)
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
      return recognize(buffer, OcrAccuracy.Accurate, undefined, signal)
    }
    const result = await recognizeImage()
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
