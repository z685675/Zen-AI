import { FILE_TYPE, type FileMetadata } from '@renderer/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { handlePaste } from '../PasteService'

vi.mock('@renderer/utils', () => ({
  getFileExtension: (name: string) => {
    const idx = name.lastIndexOf('.')
    return idx >= 0 ? name.slice(idx).toLowerCase() : ''
  },
  isSupportedFile: vi.fn().mockResolvedValue(true)
}))

describe('PasteService.handlePaste', () => {
  const createTempFile = vi.fn()
  const write = vi.fn()
  const get = vi.fn()
  const getPathForFile = vi.fn()
  const toastError = vi.fn()
  const toastInfo = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(window.api.file, {
      createTempFile,
      write,
      get,
      getPathForFile
    })
    Object.assign(window, {
      toast: {
        error: toastError,
        info: toastInfo
      }
    })
  })

  it('does not leave an unobserved rejection from a second image', async () => {
    getPathForFile.mockReturnValue('')
    get.mockResolvedValue({ size: 4 })
    const image = { name: 'one.png', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(4) }
    const next = { ...image, arrayBuffer: vi.fn().mockRejectedValue(new Error('unreadable')) }
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: [image, next] }
    } as unknown as ClipboardEvent
    await handlePaste(event, ['.png'], vi.fn())
    expect(next.arrayBuffer).not.toHaveBeenCalled()
  })

  it('continues after a failed image read without launching unused reads', async () => {
    getPathForFile.mockReturnValue('')
    get.mockResolvedValue({ size: 4 })
    const bad = { name: 'bad.png', type: 'image/png', arrayBuffer: vi.fn().mockRejectedValue(new Error('failed')) }
    const good = { ...bad, arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(4)) }
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { getData: () => '', files: [bad, good] }
    } as unknown as ClipboardEvent
    const setFiles = vi.fn()
    await handlePaste(event, ['.png'], setFiles)
    expect(setFiles).toHaveBeenCalledOnce()
    expect(good.arrayBuffer).toHaveBeenCalledOnce()
  })

  it('starts reading clipboard image bytes synchronously before awaiting createTempFile', async () => {
    const callOrder: string[] = []
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const file = {
      name: 'image.png',
      type: 'image/png',
      size: pngBytes.byteLength,
      arrayBuffer: vi.fn(() => {
        callOrder.push('arrayBuffer')
        return Promise.resolve(pngBytes.buffer)
      })
    } as unknown as File

    getPathForFile.mockReturnValue('')
    createTempFile.mockImplementation(async () => {
      callOrder.push('createTempFile')
      return '/tmp/temp_file_123_image.png'
    })
    write.mockResolvedValue(undefined)
    const savedMetadata: FileMetadata = {
      id: 'id-1',
      name: 'temp_file_123_image.png',
      origin_name: 'temp_file_123_image.png',
      path: '/tmp/temp_file_123_image.png',
      size: pngBytes.byteLength,
      ext: '.png',
      type: FILE_TYPE.IMAGE,
      created_at: new Date().toISOString(),
      count: 1
    }
    get.mockResolvedValue(savedMetadata)

    const setFiles = vi.fn()
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn().mockReturnValue(''),
        files: [file]
      }
    } as unknown as ClipboardEvent

    const handled = await handlePaste(
      event,
      ['.png', '.jpg'],
      setFiles,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      (k) => k
    )

    expect(handled).toBe(true)
    expect(callOrder).toEqual(['arrayBuffer', 'createTempFile'])
    expect(write).toHaveBeenCalledWith('/tmp/temp_file_123_image.png', pngBytes)
    expect(setFiles).toHaveBeenCalledTimes(1)
    const updater = setFiles.mock.calls[0][0] as (prev: FileMetadata[]) => FileMetadata[]
    expect(updater([])).toEqual([savedMetadata])
  })

  it('ignores empty 0-byte clipboard images without creating temp files', async () => {
    const emptyFile = {
      name: 'image.png',
      type: 'image/png',
      size: 0,
      arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(0))
    } as unknown as File

    getPathForFile.mockReturnValue('')

    const setFiles = vi.fn()
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn().mockReturnValue(''),
        files: [emptyFile]
      }
    } as unknown as ClipboardEvent

    const handled = await handlePaste(
      event,
      ['.png', '.jpg'],
      setFiles,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      (k) => k
    )

    expect(handled).toBe(true)
    expect(createTempFile).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith('chat.input.file_error')
  })

  it('ignores 0-byte image files pasted by path', async () => {
    const file = {
      name: 'empty.png',
      type: 'image/png',
      size: 0
    } as unknown as File

    getPathForFile.mockReturnValue('C:\\tmp\\empty.png')
    get.mockResolvedValue({
      id: 'empty-path-img',
      name: 'empty.png',
      origin_name: 'empty.png',
      path: 'C:\\tmp\\empty.png',
      size: 0,
      ext: '.png',
      type: FILE_TYPE.IMAGE,
      created_at: new Date().toISOString(),
      count: 1
    } as FileMetadata)

    const setFiles = vi.fn()
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn().mockReturnValue(''),
        files: [file]
      }
    } as unknown as ClipboardEvent

    await handlePaste(event, ['.png', '.jpg'], setFiles, undefined, false, undefined, undefined, undefined, (k) => k)

    expect(setFiles).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith('chat.input.file_error')
  })
})
