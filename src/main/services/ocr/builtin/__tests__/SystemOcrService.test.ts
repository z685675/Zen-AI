import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  loadOcrImage: vi.fn(),
  recognize: vi.fn()
}))

const platform = vi.hoisted(() => ({ isLinux: false, isWin: false }))
vi.mock('@main/constant', () => platform)
vi.mock('@main/utils/ocr', () => ({ loadOcrImage: mocks.loadOcrImage }))
vi.mock('@napi-rs/system-ocr', () => ({
  OcrAccuracy: { Accurate: 1 },
  recognize: mocks.recognize
}))

import { SystemOcrService } from '../SystemOcrService'

describe('SystemOcrService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadOcrImage.mockResolvedValue(Buffer.from('processed-image'))
  })

  it('retries Windows languages, remembers missing packs and uses profile for auto', async () => {
    platform.isWin = true
    try {
      const file = { type: 'image' } as Parameters<SystemOcrService['ocr']>[0]
      const service = new SystemOcrService()
      mocks.recognize.mockRejectedValueOnce(new Error('Windows error 0x00000000')).mockResolvedValue({ text: 'ok' })
      for (let i = 0; i < 2; i++) await service.ocr(file, { langs: ['zh-cn', 'en-us'] })
      await service.ocr(file, { langs: ['zh-cn'] })
      await service.ocr(file, { langs: [] })
      expect(mocks.recognize.mock.calls.map((call) => call[2])).toEqual([
        ['zh-cn'],
        ['en-us'],
        ['en-us'],
        undefined,
        undefined
      ])
    } finally {
      platform.isWin = false
    }
  })

  it('normalizes fractional macOS confidence to the shared 0-100 scale', async () => {
    mocks.recognize.mockResolvedValue({ text: 'Readable OCR result', confidence: 0.91 })
    const service = new SystemOcrService()

    const result = await service.ocr(
      {
        id: 'image',
        name: 'package.json',
        origin_name: 'package.json',
        path: `${process.cwd()}\\package.json`,
        size: 1,
        ext: '.png',
        type: 'image',
        created_at: new Date(0).toISOString(),
        count: 1
      },
      { preprocess: 'auto' }
    )

    expect(mocks.loadOcrImage).toHaveBeenCalledWith(expect.any(Object), 'auto', undefined)
    expect(result).toEqual({ text: 'Readable OCR result', confidence: 91 })
  })
})
