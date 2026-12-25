import fs from 'node:fs'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createWorker: vi.fn(),
  loadOcrImage: vi.fn(),
  recognize: vi.fn(),
  setParameters: vi.fn(),
  terminate: vi.fn()
}))

vi.unmock('node:fs')
vi.unmock('node:path')
vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.TEMP || process.cwd()
  }
}))
vi.mock('tesseract.js', () => ({
  createWorker: mocks.createWorker,
  PSM: { AUTO: '3' }
}))
vi.mock('@main/utils/ipService', () => ({
  getIpCountry: vi.fn(async () => 'US')
}))
vi.mock('@main/utils/ocr', () => ({
  loadOcrImage: mocks.loadOcrImage
}))

import { getIpCountry } from '@main/utils/ipService'

import { TesseractService } from '../TesseractService'

describe('TesseractService worker reuse', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadOcrImage.mockResolvedValue(Buffer.from('processed-image'))
    mocks.createWorker.mockImplementation(async () => ({
      recognize: mocks.recognize,
      setParameters: mocks.setParameters,
      terminate: mocks.terminate
    }))
  })

  it('reuses one worker while the requested language set is unchanged', async () => {
    const service = new TesseractService()
    const config = { langs: { chi_sim: true, eng: true } } as const

    const first = await service.getWorker(config)
    const second = await service.getWorker(config)

    expect(second).toBe(first)
    expect(mocks.createWorker).toHaveBeenCalledTimes(1)
    expect(mocks.terminate).not.toHaveBeenCalled()
  })

  it('initializes once and serializes parameters and recognition under load', async () => {
    const service = new TesseractService()
    const file = { type: 'image', path: 'package.json' } as Parameters<TesseractService['ocr']>[0]
    let active = 0
    mocks.recognize.mockImplementation(async () => {
      expect(++active).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return { data: { text: 'ok' } }
    })
    await Promise.all([service.getWorker(), service.getWorker(), ...Array.from({ length: 4 }, () => service.ocr(file))])
    expect(mocks.createWorker).toHaveBeenCalledTimes(1)
    expect(mocks.recognize).toHaveBeenCalledTimes(4)
    expect(mocks.setParameters).toHaveBeenCalledTimes(4)
  })
  it('holds the exclusive worker until the native thread acknowledges termination', async () => {
    const service = new TesseractService()
    const controller = new AbortController()
    let exit!: (code: number) => void
    const terminate = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          exit = resolve
        })
    )
    mocks.createWorker.mockResolvedValueOnce({
      worker: { terminate },
      recognize: mocks.recognize,
      setParameters: mocks.setParameters
    })
    mocks.recognize.mockImplementationOnce(() => new Promise(() => {}))
    const call = service.ocr({ type: 'image', path: 'package.json' } as Parameters<TesseractService['ocr']>[0], {
      signal: controller.signal
    })
    await vi.waitFor(() => expect(mocks.recognize).toHaveBeenCalledTimes(1))
    controller.abort()
    const next = service.getWorker()
    expect(terminate).toHaveBeenCalledTimes(1)
    expect(mocks.createWorker).toHaveBeenCalledTimes(1)
    exit(1)
    await expect(call).rejects.toMatchObject({ name: 'AbortError' })
    await next
    expect(mocks.createWorker).toHaveBeenCalledTimes(2)
  })

  it('aborts a stalled language download before spawning a worker and permits the next job', async () => {
    const service = new TesseractService()
    const controller = new AbortController()
    const fetchLanguage = vi.fn(
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    vi.stubGlobal('fetch', fetchLanguage)
    const stat = vi
      .spyOn(fs.promises, 'stat')
      .mockResolvedValueOnce({ size: 1 } as fs.Stats)
      .mockRejectedValueOnce(new Error('no cache'))
    try {
      const call = service.ocr({ type: 'image', path: 'package.json' } as Parameters<TesseractService['ocr']>[0], {
        langs: { eng: true },
        preprocessingProfile: 'chat-batch',
        signal: controller.signal
      })
      await vi.waitFor(() => expect(fetchLanguage).toHaveBeenCalledTimes(1))
      controller.abort()
      await expect(call).rejects.toMatchObject({ name: 'AbortError' })
      expect(mocks.createWorker).not.toHaveBeenCalled()
      await service.getWorker()
      expect(mocks.createWorker).toHaveBeenCalledTimes(1)
    } finally {
      stat.mockRestore()
      vi.unstubAllGlobals()
    }
  })
  it('uses cached languages without geo lookup or download', async () => {
    const service = new TesseractService()
    const stat = vi.spyOn(fs.promises, 'stat').mockResolvedValue({ size: 1000 } as fs.Stats)
    const fetchLanguage = vi.fn()
    vi.stubGlobal('fetch', fetchLanguage)
    try {
      await service.getWorker({
        langs: { eng: true },
        preprocessingProfile: 'chat-batch',
        signal: new AbortController().signal
      })
      expect(fetchLanguage).not.toHaveBeenCalled()
      const options = mocks.createWorker.mock.calls[0][2]
      expect(options.langPath).toBe(options.cachePath)
    } finally {
      stat.mockRestore()
      vi.unstubAllGlobals()
    }
  })
  it('uses only local uncompressed language files when offline and never reuses an online worker', async () => {
    const service = new TesseractService()
    const local = vi.spyOn(fs.promises, 'stat').mockResolvedValue({ size: 12, isFile: () => true } as fs.Stats)
    const fetchLanguage = vi.fn()
    vi.stubGlobal('fetch', fetchLanguage)
    try {
      const options = { langs: { eng: true } } as const
      await service.getWorker(options)
      expect(getIpCountry).toHaveBeenCalledOnce()
      await service.getWorker({ ...options, offlineOnly: true })
      expect(getIpCountry).toHaveBeenCalledOnce()
      expect(fetchLanguage).not.toHaveBeenCalled()
      const settings = mocks.createWorker.mock.calls[1][2]
      expect(settings).toMatchObject({ langPath: settings.cachePath, gzip: false, cacheMethod: 'none' })
      local.mockRejectedValue(new Error('ENOENT'))
      await expect(service.getWorker({ ...options, offlineOnly: true })).rejects.toThrow('local_language_unavailable')
      expect(getIpCountry).toHaveBeenCalledOnce()
      expect(fetchLanguage).not.toHaveBeenCalled()
      expect(mocks.createWorker).toHaveBeenCalledTimes(2)
    } finally {
      local.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('rejects over 50 MB before initialization', async () => {
    const service = new TesseractService()
    const stat = vi.spyOn(fs.promises, 'stat').mockResolvedValueOnce({ size: 51 * 1024 * 1024 } as fs.Stats)
    try {
      await expect(
        service.ocr({ type: 'image', path: 'oversized.png' } as Parameters<TesseractService['ocr']>[0])
      ).rejects.toThrow('50MB')
      expect(mocks.createWorker).not.toHaveBeenCalled()
    } finally {
      stat.mockRestore()
    }
  })

  it('recreates the worker when languages change', async () => {
    const service = new TesseractService()

    await service.getWorker({ langs: { eng: true } })
    await service.getWorker({ langs: { chi_sim: true, eng: true } })

    expect(mocks.createWorker).toHaveBeenCalledTimes(2)
    expect(mocks.terminate).toHaveBeenCalledTimes(1)
  })

  it('returns confidence and paragraph-aware lines from Tesseract', async () => {
    mocks.recognize.mockResolvedValue({
      data: {
        text: 'First line\nSecond line\n\nNew paragraph',
        confidence: 87,
        blocks: [
          {
            paragraphs: [
              {
                lines: [
                  { text: 'First line\n', confidence: 91, bbox: { x0: 1, y0: 2, x1: 30, y1: 12 } },
                  { text: 'Second line\n', confidence: 88, bbox: { x0: 1, y0: 14, x1: 35, y1: 24 } }
                ]
              },
              {
                lines: [{ text: 'New paragraph\n', confidence: 83, bbox: { x0: 1, y0: 30, x1: 45, y1: 40 } }]
              }
            ]
          }
        ]
      }
    })
    const service = new TesseractService()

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
      { langs: { chi_sim: true, eng: true }, preprocess: 'high-contrast' }
    )

    expect(mocks.loadOcrImage).toHaveBeenCalledWith(expect.any(Object), 'high-contrast', undefined)
    expect(mocks.setParameters).toHaveBeenCalledWith({
      tessedit_pageseg_mode: '3',
      preserve_interword_spaces: '1',
      user_defined_dpi: '300'
    })
    expect(mocks.recognize).toHaveBeenCalledWith(
      Buffer.from('processed-image'),
      { rotateAuto: true },
      { blocks: true, text: true }
    )
    expect(result).toEqual({
      text: 'First line\nSecond line\n\nNew paragraph',
      confidence: 87,
      lines: [
        {
          text: 'First line',
          confidence: 91,
          bbox: { x0: 1, y0: 2, x1: 30, y1: 12 },
          paragraph: 0
        },
        {
          text: 'Second line',
          confidence: 88,
          bbox: { x0: 1, y0: 14, x1: 35, y1: 24 },
          paragraph: 0
        },
        {
          text: 'New paragraph',
          confidence: 83,
          bbox: { x0: 1, y0: 30, x1: 45, y1: 40 },
          paragraph: 1
        }
      ]
    })
  })
})
