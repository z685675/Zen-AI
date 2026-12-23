import type {
  ImageCanvasProvider,
  ImageCanvasRequest,
  ImageCanvasTask,
  ImageCanvasTaskEditMeta
} from '@shared/config/imageCanvas'
import * as z from 'zod'

import { validCanvasId } from '../protocol'
import type { CanvasRemoteJob } from '../studio'

const id = z.string().refine(validCanvasId)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const postProcessSchema = z
  .strictObject({
    sourceAssetId: id,
    sourceDigest: digest,
    blendMaskAssetId: id,
    blendMaskDigest: digest,
    sourceWidth: z.int().positive().max(64_000_000),
    sourceHeight: z.int().positive().max(64_000_000),
    featherPx: z.number().min(0).max(2048),
    algorithmVersion: z.literal(1),
    protectOutsideRequested: z.boolean(),
    processingState: z.enum(['pending', 'applied', 'skipped_mismatch', 'failed_missing_assets'])
  })
  .refine((p) => p.sourceWidth * p.sourceHeight <= 64_000_000)
export type StoredTaskPostProcess = z.infer<typeof postProcessSchema>
export type ProtectionProcessor = (input: {
  source: Buffer
  blendMask: Buffer
  normalized: Buffer
  context: Readonly<StoredTaskPostProcess>
}) => Promise<{ buffer: Buffer; state: 'applied' | 'skipped_mismatch' }>

export type StoredTask = ImageCanvasTask & {
  fingerprint: string
  remote?: CanvasRemoteJob
  providerBinding?: string
  postProcess?: StoredTaskPostProcess
  editFingerprint?: string
}

// Main-process compiler output, never accepted directly over IPC.
export type CompiledEntry = {
  provider: ImageCanvasProvider
  input: ImageCanvasRequest
  sourceAssetId: string
  editFingerprint: string
  displayPrompt?: string
  editMeta?: ImageCanvasTaskEditMeta
  protection?: { blendMask: Buffer; featherPx: number; protectOutsideRequested: boolean }
}

const metadata = z.strictObject({
  strategy: z.enum(['native-mask', 'visual-guide', 'outpaint-mask', 'reframe', 'restyle']),
  annotationCount: z.int().min(0).max(8),
  protectOutside: z.boolean()
})
const core = z.object({
  id,
  assets: z.array(id),
  referenceAssets: z.array(id).optional(),
  maskAsset: id.optional(),
  batchId: id.optional(),
  parentAssetId: id.optional(),
  parentTaskId: id.optional(),
  rootTaskId: id.optional(),
  status: z.enum(['running', 'completed', 'failed', 'uncertain']),
  createdAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  providerId: z.string(),
  modelId: z.string(),
  prompt: z.string(),
  fingerprint: z.string().min(1),
  providerBinding: digest.optional(),
  editFingerprint: digest.optional(),
  postProcess: postProcessSchema.optional(),
  importedLocal: z.boolean().optional()
})

const batchIndex = z.int().min(0).max(15)
export function validateStoredTasks(records: StoredTask[]) {
  if (!Array.isArray(records)) throw new Error('invalid_task_index')
  const byId = new Map<string, StoredTask>()
  for (const task of records) {
    if (!core.safeParse(task).success || byId.has(task.id)) throw new Error('invalid_task_index')
    byId.set(task.id, task)
    if (task.editMeta !== undefined && !metadata.safeParse(task.editMeta).success) delete task.editMeta
    if (typeof task.displayPrompt !== 'string' || task.displayPrompt.length > 32000) delete task.displayPrompt
    if (task.batchIndex !== undefined && !batchIndex.safeParse(task.batchIndex).success) delete task.batchIndex
  }
  for (const task of records) {
    if (
      task.importedLocal &&
      (task.remote || task.status !== 'completed' || task.assets.length !== 1 || task.rootTaskId !== task.id)
    )
      throw new Error('invalid_task_index')
    if (!task.parentTaskId) {
      if (task.parentAssetId || (task.rootTaskId && task.rootTaskId !== task.id)) throw new Error('invalid_task_index')
      continue
    }
    const parent = byId.get(task.parentTaskId)
    if (
      !parent ||
      !task.parentAssetId ||
      !parent.assets.includes(task.parentAssetId) ||
      task.rootTaskId !== (parent.rootTaskId ?? parent.id) ||
      task.rootTaskId === task.id ||
      (task.postProcess && task.postProcess.sourceAssetId !== task.parentAssetId)
    )
      throw new Error('invalid_task_index')
  }
  const checked = new Set<string>()
  for (const task of records) {
    const path = new Set<string>()
    let current = task
    while (current.parentTaskId && !checked.has(current.id)) {
      if (path.has(current.id)) throw new Error('invalid_task_index')
      path.add(current.id)
      current = byId.get(current.parentTaskId)!
    }
    for (const id of path) checked.add(id)
  }
}

export function taskAssetIds(task: StoredTask): string[] {
  return [
    ...task.assets,
    ...(task.referenceAssets ?? []),
    task.maskAsset,
    task.parentAssetId,
    task.postProcess?.sourceAssetId,
    task.postProcess?.blendMaskAssetId
  ].filter((value): value is string => !!value)
}
