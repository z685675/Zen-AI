import type { ImageCanvasExpansion } from '@shared/config/imageCanvas'
import type { VideoRatio } from '@shared/config/videoGeneration'
import type { VideoMode } from '@shared/config/videoProfile'

export type WorkbenchDraft = {
  providerId: string
  modelId: string
  prompt: string
  references: string[]
  dimension: string
  quality: string
  background: string
  count: number
  mask?: string
  expansion?: ImageCanvasExpansion
  comparisons?: Array<{ providerId: string; modelId: string }>
}

export const emptyDraft: WorkbenchDraft = {
  providerId: '',
  modelId: '',
  prompt: '',
  references: [],
  dimension: '',
  quality: 'auto',
  background: 'auto',
  count: 1
}

export type VideoDraft = {
  selection?: { mode: VideoMode; resolution: string; ratio?: string; duration: number }
  modelKey: string
  prompt: string
  firstFrame: string
  ratio: VideoRatio
  resolution?: number
  width: string
  height: string
  seconds: string
}

export const emptyVideoDraft: VideoDraft = {
  modelKey: '',
  prompt: '',
  firstFrame: '',
  ratio: 'adaptive',
  width: '',
  height: '',
  seconds: ''
}

export type DraftRecord<T> = { id: string; updatedAt: number; value: T }
export type DraftSelection<T> = { id: string } | { value: T }
export type DraftHistory<T> = { selection?: DraftSelection<T>; records: DraftRecord<T>[] }
type Media = 'image' | 'video'

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('zen-image-workbench', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('drafts')
    request.onerror = () => reject(new Error('draft_storage_failed'))
    request.onsuccess = () => resolve(request.result)
  })
}

function load<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('draft_storage_failed'))
  })
}

export async function readDraft(): Promise<WorkbenchDraft> {
  const db = await database()
  try {
    const value = await load(db.transaction('drafts').objectStore('drafts').get('current'))
    return value && typeof value.prompt === 'string' && Array.isArray(value.references)
      ? { ...emptyDraft, ...value }
      : { ...emptyDraft }
  } finally {
    db.close()
  }
}

let writes = Promise.resolve()

export async function readDraftHistory<T>(media: Media): Promise<DraftHistory<T>> {
  await writes.catch(() => undefined)
  const db = await database()
  try {
    const store = db.transaction('drafts').objectStore('drafts')
    const prefix = media + ':record:'
    const [selection, records] = await Promise.all([
      load(store.get(media + ':selection')),
      load(store.getAll(IDBKeyRange.bound(prefix, prefix + '\uffff')))
    ])
    return { selection, records }
  } finally {
    db.close()
  }
}

export function writeDraftHistory<T>(
  media: Media,
  selection: DraftSelection<T>,
  change?: { record: DraftRecord<T> } | { remove: string }
): Promise<void> {
  const next = writes
    .catch(() => undefined)
    .then(async () => {
      const db = await database()
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction('drafts', 'readwrite')
          transaction.oncomplete = () => resolve()
          transaction.onerror = transaction.onabort = () => reject(new Error('draft_storage_failed'))
          const store = transaction.objectStore('drafts')
          store.put(selection, media + ':selection')
          if (change && 'record' in change) store.put(change.record, media + ':record:' + change.record.id)
          if (change && 'remove' in change) store.delete(media + ':record:' + change.remove)
        })
      } finally {
        db.close()
      }
    })
  writes = next
  return next
}
