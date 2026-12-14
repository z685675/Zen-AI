import type { FileMetadata } from '@renderer/types'
import { act, renderHook } from '@testing-library/react'
import type { TFunction } from 'i18next'
import type { DragEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useFileDragDrop } from '../useFileDragDrop'

const state = vi.hoisted(() => ({ filter: vi.fn(), isDirectory: vi.fn(), get: vi.fn(), notify: vi.fn() }))
vi.mock('@renderer/utils', () => ({ filterSupportedFiles: state.filter }))

const pdf = { id: 'report', name: 'quarterly.pdf', ext: '.pdf' } as FileMetadata
const dataTransfer = (paths: string[]) =>
  ({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    dataTransfer: {
      files: paths.map((name) => ({ name })),
      items: [],
      getData: () => ''
    }
  }) as unknown as DragEvent<HTMLDivElement>
const t = vi.fn() as unknown as TFunction

beforeEach(() => {
  vi.clearAllMocks()
  state.isDirectory.mockImplementation(async (path: string) => path.endsWith('Invoices'))
  state.get.mockResolvedValue(pdf)
  state.filter.mockImplementation(async (files: FileMetadata[]) => files)
  vi.stubGlobal('api', {
    file: {
      getPathForFile: (file: File) => file.name,
      get: state.get,
      isDirectory: state.isDirectory
    }
  })
  vi.stubGlobal('toast', { info: state.notify })
})
afterEach(() => vi.unstubAllGlobals())

describe('composer file-drop behavior', () => {
  it('routes native folders for authorization and keeps regular-file drops in the same batch', async () => {
    const onFoldersDropped = vi.fn()
    const setFiles = vi.fn()
    const { result } = renderHook(() =>
      useFileDragDrop({ enabled: true, supportedExts: ['.pdf'], setFiles, onFoldersDropped, t })
    )
    await act(async () => result.current.handleDrop?.(dataTransfer(['C:\\Invoices', 'C:\\quarterly.pdf'])))
    expect(onFoldersDropped).toHaveBeenCalledExactlyOnceWith(['C:\\Invoices'])
    expect(state.get).toHaveBeenCalledExactlyOnceWith('C:\\quarterly.pdf')
    expect(setFiles.mock.calls[0][0]([])).toEqual([pdf])
    expect(state.notify).not.toHaveBeenCalled()
  })

  it('does not stat network paths before the main process can reject them', async () => {
    const onFoldersDropped = vi.fn()
    const { result } = renderHook(() =>
      useFileDragDrop({ enabled: true, supportedExts: ['.pdf'], setFiles: vi.fn(), onFoldersDropped, t })
    )
    const path = '\\\\nas\\share'
    await act(async () => result.current.handleDrop?.(dataTransfer([path])))
    expect(state.isDirectory).not.toHaveBeenCalled()
    expect(state.get).not.toHaveBeenCalled()
    expect(onFoldersDropped).toHaveBeenCalledExactlyOnceWith([path])
  })

  it('keeps the ordinary AI chat upload path without attempting folder authorization', async () => {
    const setFiles = vi.fn()
    const { result } = renderHook(() => useFileDragDrop({ enabled: true, supportedExts: ['.pdf'], setFiles, t }))
    await act(async () => result.current.handleDrop?.(dataTransfer(['C:\\quarterly.pdf'])))
    expect(state.isDirectory).not.toHaveBeenCalled()
    expect(state.get).toHaveBeenCalledExactlyOnceWith('C:\\quarterly.pdf')
    expect(setFiles.mock.calls[0][0]([])).toEqual([pdf])
  })
})
