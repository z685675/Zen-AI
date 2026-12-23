import { cleanup, renderHook } from '@testing-library/react'
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readDraft, readDraftHistory, writeDraftHistory } from '../../../../../../packages/image-workbench/src/draft'
import {
  getStylePreset,
  listStylePresets,
  removeStylePreset,
  saveStylePreset
} from '../../../../../../packages/image-workbench/src/editor/stylePresetsStore'
import { useWorkbenchFlush } from '../../../../../../packages/image-workbench/src/useDraftHistory'
import { openDatabase, writeWorkbench } from '../../../../../../packages/image-workbench/src/workbenchDatabase'

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
function legacy() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('zen-image-workbench', 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('drafts')
      store.put({ prompt: 'v1', references: ['image'] }, 'current')
      for (const media of ['image', 'video']) {
        store.put({ id: media }, media + ':selection')
        store.put({ id: media, updatedAt: 1, value: { prompt: media } }, media + ':record:' + media)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
describe('workbench database', () => {
  it('preserves every v1 draft and selection and releases the connection for future upgrades', async () => {
    ;(await legacy()).close()
    const db = await openDatabase()
    expect(db.version).toBe(2)
    expect(Array.from(db.objectStoreNames)).toEqual(['drafts', 'editDrafts', 'styles'])
    expect(await readDraft()).toMatchObject({ prompt: 'v1', references: ['image'] })
    for (const media of ['image', 'video'] as const)
      expect(await readDraftHistory(media)).toEqual({
        selection: { id: media },
        records: [{ id: media, updatedAt: 1, value: { prompt: media } }]
      })
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('zen-image-workbench', 3)
      request.onblocked = () => reject(new Error('connection held'))
      request.onsuccess = () => {
        request.result.close()
        resolve()
      }
    })
  })
  it('reports an old connection blocking upgrade and permits retry', async () => {
    const old = await legacy()
    await expect(openDatabase()).rejects.toThrow('workbench_upgrade_blocked')
    old.close()
    expect((await readDraft()).prompt).toBe('v1')
  })
  it('acknowledges the native close only after concurrent style and draft writes commit', async () => {
    let close!: () => Promise<void>
    vi.stubGlobal('imageCanvas', {
      flush: (cb: typeof close) => {
        close = cb
        return () => {}
      }
    })
    renderHook(() => useWorkbenchFlush(async () => {}))
    const style = { id: 'first', name: 'First', prompt: 'one' }
    let committed = false
    const writes = Promise.all([
      saveStylePreset(style),
      writeDraftHistory('video', { value: { prompt: 'video' } }),
      saveStylePreset({ ...style, prompt: 'two' }),
      saveStylePreset({ ...style, id: 'second' }),
      removeStylePreset('second')
    ]).then(() => {
      committed = true
    })
    await close()
    expect(committed).toBe(true)
    await writes
    expect(await listStylePresets()).toEqual([{ ...style, prompt: 'two', updatedAt: expect.any(Number) }])
    expect(await getStylePreset('second')).toBeUndefined()
    expect(await readDraftHistory('video')).toMatchObject({ selection: { value: { prompt: 'video' } } })
  })
  it('maps quota errors, aborts partial writes and continues the queue', async () => {
    const original = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementationOnce(function (this: IDBObjectStore, value, key) {
        return original.call(this, value, key)
      })
      .mockImplementationOnce(() => {
        throw new DOMException('disk full', 'QuotaExceededError')
      })
    await expect(
      writeWorkbench('styles', (store) => {
        store.put('a', 'first')
        store.put('b', 'second')
      })
    ).rejects.toThrow('workbench_quota_exceeded')
    expect(await listStylePresets()).toEqual([])
    await saveStylePreset({ name: 'ok', prompt: 'ok' })
    expect(await listStylePresets()).toHaveLength(1)
  })
})
