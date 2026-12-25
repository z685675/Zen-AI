import { loggerService } from '@logger'
import { isLinux } from '@main/constant'
import type { OcrHandler, OcrProvider, OcrResult, OcrTask, SupportedOcrFile } from '@types'
import { BuiltinOcrProviderIds } from '@types'

import { ovOcrService } from './builtin/OvOcrService'
import { ppocrService } from './builtin/PpocrService'
import { systemOcrService } from './builtin/SystemOcrService'
import { tesseractService } from './builtin/TesseractService'
import { OcrTaskManager } from './OcrTaskManager'

const logger = loggerService.withContext('OcrService')

export class OcrService {
  readonly tasks = new OcrTaskManager()
  private registry: Map<string, OcrHandler> = new Map()

  capabilities(langs?: string[]) {
    return { providers: this.listProviderIds(), languages: systemOcrService.languages(langs) }
  }

  register(providerId: string, handler: OcrHandler): void {
    if (this.registry.has(providerId)) {
      logger.warn(`Provider ${providerId} has existing handler. Overwrited.`)
    }
    this.registry.set(providerId, handler)
  }

  unregister(providerId: string): void {
    this.registry.delete(providerId)
  }

  public listProviderIds(): string[] {
    return Array.from(this.registry.keys())
  }

  public async ocr(
    file: SupportedOcrFile,
    provider: OcrProvider,
    task: OcrTask = { operationId: crypto.randomUUID(), taskId: crypto.randomUUID(), deadline: Date.now() + 120_000 }
  ): Promise<OcrResult> {
    const offlineOnly = task.offlineOnly === true || provider.config?.offlineOnly === true
    const handler = offlineOnly
      ? provider.id === BuiltinOcrProviderIds.tesseract
        ? tesseractService.ocr
        : provider.id === BuiltinOcrProviderIds.system && !isLinux
          ? systemOcrService.ocr
          : undefined
      : this.registry.get(provider.id)
    if (offlineOnly && !handler) throw new Error('offline_provider_unavailable')
    if (!handler) {
      throw new Error(`Provider ${provider.id} is not registered`)
    }
    return this.tasks.submit(provider.id, task, (signal) =>
      handler(file, { ...provider.config, preprocessingProfile: task.preprocessingProfile, offlineOnly, signal })
    )
  }
}

export const ocrService = new OcrService()

// Register built-in providers
ocrService.register(BuiltinOcrProviderIds.tesseract, tesseractService.ocr.bind(tesseractService))

!isLinux && ocrService.register(BuiltinOcrProviderIds.system, systemOcrService.ocr.bind(systemOcrService))

ocrService.register(BuiltinOcrProviderIds.paddleocr, ppocrService.ocr.bind(ppocrService))

ovOcrService.isAvailable() && ocrService.register(BuiltinOcrProviderIds.ovocr, ovOcrService.ocr.bind(ovOcrService))
