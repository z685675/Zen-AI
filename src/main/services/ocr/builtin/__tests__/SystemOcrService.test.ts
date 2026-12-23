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

  it('tiles oversized Windows tall PNGs within WinRT limits and keeps normal PNGs single-shot', async () => {
    platform.isWin = true
    try {
      const sharp = (await import('sharp')).default
      const tallPng = await sharp({
        create: { width: 900, height: 12500, channels: 3, background: { r: 255, g: 255, b: 255 } }
      })
        .png()
        .toBuffer()
      const normalPng = await sharp({
        create: { width: 2400, height: 1350, channels: 3, background: { r: 255, g: 255, b: 255 } }
      })
        .png()
        .toBuffer()
      const file = { type: 'image' } as Parameters<SystemOcrService['ocr']>[0]
      const service = new SystemOcrService()

      mocks.loadOcrImage.mockResolvedValueOnce(tallPng)
      let tileIndex = 0
      mocks.recognize.mockImplementation(async (buf: Buffer) => {
        const meta = await sharp(buf).metadata()
        expect(meta.width).toBeLessThanOrEqual(2400)
        expect(meta.height).toBeLessThanOrEqual(2400)
        return { text: `tile-${++tileIndex}`, confidence: Number.NaN }
      })
      const tallResult = await service.ocr(file, { langs: [] })
      expect(tileIndex).toBe(6)
      expect(tallResult.text).toBe('tile-1\ntile-2\ntile-3\ntile-4\ntile-5\ntile-6')

      mocks.recognize.mockClear()
      mocks.loadOcrImage.mockResolvedValueOnce(normalPng)
      mocks.recognize.mockResolvedValueOnce({ text: 'single', confidence: Number.NaN })
      const normalResult = await service.ocr(file, { langs: [] })
      expect(mocks.recognize).toHaveBeenCalledTimes(1)
      expect(normalResult.text).toBe('single')
    } finally {
      platform.isWin = false
    }
  })
})
