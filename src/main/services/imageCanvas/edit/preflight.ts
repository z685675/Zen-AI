import { createHash, randomUUID } from 'node:crypto'

import type { ImageCanvasProvider, ImageCanvasRequest } from '@shared/config/imageCanvas'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import sharp from 'sharp'

import { validateExternalInput } from '../externalImages'
import { prepareImageEdit, validateCanvasModel, validateCanvasRequest } from '../protocol'
import type { CompiledEntry, StoredTask } from './storedTask'

export type Submission = { provider: ImageCanvasProvider; input: ImageCanvasRequest; edit?: CompiledEntry }
export type PreparedTask = Submission & { task: StoredTask; files: Map<string, Buffer> }

export function digest(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex')
}

export function validateBatch(entries: Submission[]) {
  const batchId = entries[0].input?.batchId
  const groups = new Map<string, ImageCanvasRequest[]>()
  const editing = !!entries[0].edit
  for (const { provider, input, edit } of entries) {
    validateCanvasRequest(input)
    validateCanvasModel(provider, input)
    if (input.batchId !== batchId || (entries.length > 1 && !batchId)) throw new Error('invalid_request')
    const key = JSON.stringify([input.providerId, input.modelId])
    const group = groups.get(key) ?? []
    if (
      editing &&
      (!edit ||
        !input.references.length ||
        !edit.sourceAssetId ||
        !batchId ||
        group.length ||
        input.count !== 1 ||
        edit.sourceAssetId !== entries[0].edit?.sourceAssetId ||
        typeof edit.editFingerprint !== 'string' ||
        !/^[0-9a-f]{64}$/.test(edit.editFingerprint))
    )
      throw new Error('invalid_edit_input')
    group.push(input)
    groups.set(key, group)
    if (groups.size > 4 || group.length > 4 || (group.length > 1 && group.some((item) => item.count !== 1)))
      throw new Error('invalid_request')
  }
  if (new Set(entries.map((entry) => entry.input.id)).size !== entries.length) throw new Error('invalid_request')
}

export async function preflightImages(
  entry: PreparedTask,
  source?: { owner: StoredTask; width: number; height: number; sourceDigest: string; maskIds: Map<string, string> }
) {
  const { provider, input, task, edit, files } = entry
  const model = provider.models.find((m) => m.id === input.modelId)!
  for (const id of task.referenceAssets ?? []) {
    try {
      const bytes = files.get(id + '.reference')
      if (!bytes) throw new Error('invalid_image')
      await sharp(bytes, { limitInputPixels: 64_000_000 }).metadata()
    } catch {
      throw new Error('invalid_image')
    }
  }
  entry.input = await prepareImageEdit(input, !!edit)
  if (entry.input !== input) validateCanvasModel(provider, entry.input)
  if (!isZenManagedApiHost(provider.apiHost)) await validateExternalInput(model, entry.input)
  if (!edit || !source) return
  const { owner, width, height, sourceDigest, maskIds } = source
  task.rootTaskId = owner.rootTaskId ?? owner.id
  task.parentTaskId = owner.id
  task.parentAssetId = edit.sourceAssetId
  task.displayPrompt = edit.displayPrompt
  task.editMeta = edit.editMeta
  const protection = edit.protection
  if (edit.editMeta?.protectOutside && !protection?.protectOutsideRequested) throw new Error('invalid_edit_input')
  if (protection) {
    const mask = Buffer.from(protection.blendMask)
    const meta = await sharp(mask, { limitInputPixels: 64_000_000 }).metadata()
    if (meta.format !== 'png' || meta.width !== width || meta.height !== height || meta.channels !== 1)
      throw new Error('invalid_mask')
    const blendMaskDigest = digest(mask)
    const blendMaskAssetId = maskIds.get(blendMaskDigest) ?? randomUUID()
    if (!maskIds.has(blendMaskDigest)) {
      maskIds.set(blendMaskDigest, blendMaskAssetId)
      files.set(blendMaskAssetId + '.reference', mask)
    }
    task.postProcess = {
      sourceAssetId: edit.sourceAssetId,
      sourceDigest,
      blendMaskAssetId,
      blendMaskDigest,
      sourceWidth: width,
      sourceHeight: height,
      featherPx: protection.featherPx,
      algorithmVersion: 1,
      protectOutsideRequested: protection.protectOutsideRequested,
      processingState: 'pending'
    }
  }
  // Bind normalized compiler intent to actual pixels and ancestry, excluding random storage IDs.
  task.editFingerprint = digest(
    JSON.stringify([
      edit.editFingerprint,
      task.parentTaskId,
      task.parentAssetId,
      sourceDigest,
      protection?.protectOutsideRequested ?? false,
      task.postProcess?.blendMaskDigest,
      protection?.featherPx,
      1,
      edit.editMeta?.strategy
    ])
  )
}
