import type { OcrProvider, OcrTask, SupportedOcrFile } from '@types'
import { describe, expect, it, vi } from 'vitest'

const local = vi.hoisted(() => vi.fn(async () => ({ text: 'offline' })))
const paddle = vi.hoisted(() => vi.fn())
vi.mock('../../builtin/TesseractService', () => ({ tesseractService: { ocr: local } }))
vi.mock('../../builtin/SystemOcrService', () => ({ systemOcrService: { ocr: vi.fn() } }))
vi.mock('../../builtin/PpocrService', () => ({ ppocrService: { ocr: paddle } }))
vi.mock('../../builtin/OvOcrService', () => ({ ovOcrService: { isAvailable: () => false } }))

import { ocrService } from '../../OcrService'

const file = { type: 'image', path: 'fixture.png' } as SupportedOcrFile
const task: OcrTask = { taskId: 'page', operationId: 'operation', deadline: Date.now() + 60_000, offlineOnly: true }

describe('offline OCR dispatch', () => {
  it('propagates the task policy into the local Tesseract handler', async () => {
    const provider = { id: 'tesseract', config: { langs: { eng: true }, offlineOnly: false } } as OcrProvider
    expect(await ocrService.ocr(file, provider, task)).toEqual({ text: 'offline' })
    expect(local).toHaveBeenCalledWith(
      file,
      expect.objectContaining({ offlineOnly: true, signal: expect.any(AbortSignal) })
    )
  })

  it('rejects the registered HTTP PaddleOCR handler before invoking it', async () => {
    await expect(ocrService.ocr(file, { id: 'paddleocr', config: {} } as OcrProvider, task)).rejects.toThrow(
      'offline_provider_unavailable'
    )
    expect(paddle).not.toHaveBeenCalled()
  })
})
