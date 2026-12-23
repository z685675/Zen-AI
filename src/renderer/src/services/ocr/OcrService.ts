import { loggerService } from '@logger'
import type { OcrProvider, OcrResult, OcrTask, SupportedOcrFile } from '@renderer/types'
import { isOcrApiProvider } from '@renderer/types'

import { OcrApiClientFactory } from './clients/OcrApiClientFactory'

const logger = loggerService.withContext('renderer:OcrService')

/**
 * ocr a file
 * @param file any supported file
 * @param provider ocr provider
 * @returns ocr result
 * @throws {Error}
 */
export const ocr = async (file: SupportedOcrFile, provider: OcrProvider, task?: OcrTask): Promise<OcrResult> => {
  logger.debug('OCR requested')
  if (isOcrApiProvider(provider)) {
    const client = OcrApiClientFactory.create(provider)
    return client.ocr(file, provider.config)
  } else {
    return window.api.ocr.ocr(file, provider, task)
  }
}
