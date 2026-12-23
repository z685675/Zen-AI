import type { ImageCanvasExpansion } from '@shared/config/imageCanvas'
import type { VideoRatio } from '@shared/config/videoGeneration'
import type { VideoMode } from '@shared/config/videoProfile'

import { readWorkbench, writeWorkbench } from './workbenchDatabase'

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

export async function readDraft(): Promise<WorkbenchDraft> {
  const value = await readWorkbench('drafts', (store) => {
    const request = store.get('current')
    return () => request.result
  })
  return value && typeof value.prompt === 'string' && Array.isArray(value.references)
    ? { ...emptyDraft, ...value }
    : { ...emptyDraft }
}

export function readDraftHistory<T>(media: Media): Promise<DraftHistory<T>> {
  return readWorkbench('drafts', (store) => {
    const prefix = media + ':record:'
    const selection = store.get(media + ':selection')
    const records = store.getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'))
    return () => ({ selection: selection.result, records: records.result })
  })
}

export function writeDraftHistory<T>(
  media: Media,
  selection: DraftSelection<T>,
  change?: { record: DraftRecord<T> } | { remove: string }
): Promise<void> {
  return writeWorkbench('drafts', (store) => {
    store.put(selection, media + ':selection')
    if (change && 'record' in change) store.put(change.record, media + ':record:' + change.record.id)
    if (change && 'remove' in change) store.delete(media + ':record:' + change.remove)
  })
}
