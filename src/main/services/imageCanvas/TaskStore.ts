import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { loggerService } from '@logger'
import type {
  ImageCanvasHistoryPage,
  ImageCanvasLocalRoot,
  ImageCanvasProgress,
  ImageCanvasProvider,
  ImageCanvasRequest,
  ImageCanvasTask,
  LegacyImageRecord
} from '@shared/config/imageCanvas'
import { imageCanvasMaxBatchTasks } from '@shared/config/imageCanvas'
import { defaultImageCapabilities } from '@shared/config/imageCapabilities'
import { groupImageCanvasTasks } from '@shared/config/imageRecords'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import sharp from 'sharp'

import { digest, preflightImages, type PreparedTask, type Submission, validateBatch } from './edit/preflight'
import {
  type CompiledEntry,
  type ProtectionProcessor,
  type StoredTask,
  taskAssetIds,
  validateStoredTasks
} from './edit/storedTask'
import { canvasErrorCode } from './errors'
import { readExternalImages } from './externalImages'
import { decodeImage, generateCanvasImages, type ImageFetch, validCanvasId } from './protocol'
import { readStudioImages } from './studio'
import { StudioAssetCache } from './StudioAssetCache'
import { ImageStudioRequestError } from './studioRequest'

const logger = loggerService.withContext('ImageCanvas')

function legacyId(parts: Array<string | number>): string {
  const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function providerBinding(provider: ImageCanvasProvider): string {
  const key = provider.apiKey
    .split(/(?<!\\),|\r?\n/)
    .map((value) => value.trim().replace(/\\,/g, ','))
    .find(Boolean)
  return createHash('sha256')
    .update(
      JSON.stringify([
        provider.apiHost.replace(/\/+$/, ''),
        key,
        Object.entries(provider.headers || {}).sort(([a], [b]) => a.localeCompare(b))
      ])
    )
    .digest('hex')
}

// Separate storage: this integration does not change Zen-AI's Redux or Dexie schema.
export class ImageCanvasTaskStore {
  private tasks: StoredTask[] = []
  // Legacy callers poll task(id) immediately, before asynchronous image preflight finishes.
  private readonly preparing = new Map<string, StoredTask>()
  private active = 0
  private pending: Array<() => void> = []
  private activePhases = new Map<string, { phase: NonNullable<ImageCanvasTask['phase']>; started: number }>()
  private readonly index: string
  private readonly legacyIndex: string
  private legacyImports?: Set<string>
  private readonly studioAssets: StudioAssetCache

  constructor(
    private readonly directory: string,
    private readonly request: ImageFetch,
    private readonly processProtection?: ProtectionProcessor
  ) {
    mkdirSync(directory, { recursive: true })
    this.studioAssets = new StudioAssetCache(directory)
    this.index = join(directory, 'tasks.json')
    this.legacyIndex = join(directory, 'legacy-imports.json')
    if (existsSync(this.index)) {
      // A corrupt index must not silently discard billing/deduplication evidence.
      let records: StoredTask[]
      try {
        records = JSON.parse(readFileSync(this.index, 'utf8'))
        validateStoredTasks(records)
      } catch {
        throw new Error('invalid_task_index')
      }
      this.tasks = records.map((task) => {
        if (task.status !== 'running') return task
        const notSubmitted =
          !task.remote && (task.phase === 'queued' || task.diagnostics?.generationSubmitted === false)
        return {
          ...task,
          status: notSubmitted ? 'failed' : 'uncertain',
          error: notSubmitted ? 'studio_preparation_interrupted' : 'interrupted_check_provider',
          diagnostics: task.diagnostics ? { ...task.diagnostics, failedPhase: task.phase } : undefined,
          phase: undefined
        }
      })
      this.persist()
    }
  }

  history(): ImageCanvasTask[] {
    return this.historyPage(undefined, 100).items
  }

  historyPage(cursor?: string, limit = 30): ImageCanvasHistoryPage {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid_history_page')
    let before: { createdAt: string; id: string } | undefined
    if (cursor !== undefined) {
      try {
        if (typeof cursor !== 'string' || cursor.length > 200) throw new Error()
        before = JSON.parse(Buffer.from(cursor, 'base64url').toString())
        if (
          !before ||
          typeof before.createdAt !== 'string' ||
          !/^\d{4}-\d\d-\d\dT/.test(before.createdAt) ||
          !/^[a-f0-9-]{36}$/.test(before.id)
        )
          throw new Error()
      } catch {
        throw new Error('invalid_history_page')
      }
    }
    const records = groupImageCanvasTasks(this.tasks)
    const ordered = records.filter(
      ({ latest }) =>
        !before ||
        latest.createdAt < before.createdAt ||
        (latest.createdAt === before.createdAt && latest.id < before.id)
    )
    const page = ordered.slice(0, limit)
    const last = page.at(-1)?.latest
    return {
      items: page.flatMap((record) => record.tasks.map((task) => this.publicTask(task))),
      total: records.length,
      ...(ordered.length > limit && last
        ? { nextCursor: Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString('base64url') }
        : {})
    }
  }

  task(id: string): ImageCanvasTask | undefined {
    const task = this.tasks.find((item) => item.id === id) ?? this.preparing.get(id)
    return task ? this.publicTask(task) : undefined
  }

  private publicTask(task: StoredTask): ImageCanvasTask {
    const diagnostics = task.diagnostics ? structuredClone(task.diagnostics) : undefined
    const active = this.activePhases.get(task.id)
    if (diagnostics && active && task.status === 'running') {
      const timings = diagnostics.phaseDurationsMs
      timings[active.phase] = (timings[active.phase] || 0) + Math.max(0, Math.round(performance.now() - active.started))
    }
    return {
      ...(task.importedLegacy ? { importedLegacy: true } : {}),
      importedLocal: task.importedLocal,
      rootTaskId: task.rootTaskId,
      parentTaskId: task.parentTaskId,
      parentAssetId: task.parentAssetId,
      batchIndex: task.batchIndex,
      displayPrompt: task.displayPrompt,
      protectOutsideState:
        task.postProcess?.processingState === 'applied' || task.postProcess?.processingState === 'skipped_mismatch'
          ? task.postProcess.processingState
          : undefined,
      editMeta: task.editMeta ? structuredClone(task.editMeta) : undefined,
      id: task.id,
      providerId: task.providerId,
      modelId: task.modelId,
      prompt: task.prompt,
      createdAt: task.createdAt,
      status: task.status,
      assets: [...task.assets],
      outputSizes: task.outputSizes ? [...task.outputSizes] : undefined,
      error: task.error ? canvasErrorCode(new Error(task.error)) : undefined,
      recoverable: !!task.remote && task.error !== 'studio_server_image_resolution_unavailable',
      phase: task.phase,
      diagnostics,
      providerName: task.providerName,
      modelName: task.modelName,
      parameters: task.parameters ? structuredClone(task.parameters) : undefined,
      referenceAssets: task.referenceAssets ? [...task.referenceAssets] : undefined,
      maskAsset: task.maskAsset,
      batchId: task.batchId
    }
  }

  private importedIds(): Set<string> {
    this.legacyImports ??= new Set<string>(
      existsSync(this.legacyIndex) ? JSON.parse(readFileSync(this.legacyIndex, 'utf8')) : []
    )
    return this.legacyImports
  }

  private markImported(id: string): void {
    const ids = this.importedIds()
    if (ids.has(id)) return
    writeFileSync(`${this.legacyIndex}.tmp`, JSON.stringify([...ids, id]), { mode: 0o600 })
    renameSync(`${this.legacyIndex}.tmp`, this.legacyIndex)
    ids.add(id)
  }

  async importLegacy(
    record: LegacyImageRecord,
    readAsset: (source: LegacyImageRecord['assets'][number]) => Promise<Buffer>
  ): Promise<number> {
    const id = legacyId(['record', record.id])
    if (this.importedIds().has(id)) return 0
    const existing = this.tasks.find((task) => task.id === id)
    const assets: string[] = []
    let missing = 0
    for (const [index, source] of record.assets.entries()) {
      const assetId = legacyId(['asset', record.id, index])
      const file = join(this.directory, `${assetId}.png`)
      try {
        if (!existsSync(file)) {
          const png = await sharp(await readAsset(source), { limitInputPixels: 50_000_000 })
            .rotate()
            .png()
            .toBuffer()
          writeFileSync(`${file}.tmp`, png, { mode: 0o600 })
          renameSync(`${file}.tmp`, file)
        }
        assets.push(assetId)
      } catch {
        missing++
      }
    }
    if (this.importedIds().has(id)) {
      for (const asset of assets) {
        const file = join(this.directory, `${asset}.png`)
        if (existsSync(file)) unlinkSync(file)
      }
      return 0
    }
    if (!existing || JSON.stringify(existing.assets) !== JSON.stringify(assets)) {
      const previous = this.tasks
      this.tasks = [
        {
          id,
          fingerprint: id,
          importedLegacy: true,
          providerId: '',
          modelId: '',
          prompt: record.prompt,
          createdAt: new Date(Date.parse(record.createdAt || '') || 0).toISOString(),
          status: assets.length ? 'completed' : 'failed',
          error: assets.length ? undefined : 'legacy_image_unavailable',
          assets
        },
        ...previous.filter((task) => task.id !== id)
      ]
      try {
        this.persist()
      } catch (error) {
        this.tasks = previous
        throw error
      }
    }
    if (!missing) this.markImported(id)
    return missing
  }

  private readonly previews = new Map<string, Promise<string>>()

  private assetPath(id: string): string {
    if (!validCanvasId(id) || !this.tasks.some((t) => taskAssetIds(t).includes(id)))
      throw new Error('asset_unavailable')
    // An asset may remain referenced solely by a post-process descriptor.
    const png = join(this.directory, id + '.png')
    return existsSync(png) ? png : join(this.directory, id + '.reference')
  }

  async asset(id: string): Promise<string> {
    const bytes = readFileSync(this.assetPath(id))
    const mime = bytes[0] === 137 ? 'image/png' : bytes[0] === 255 ? 'image/jpeg' : 'image/webp'
    return 'data:' + mime + ';base64,' + bytes.toString('base64')
  }

  private clearPreviews(id: string) {
    for (const key of this.previews.keys()) if (key.startsWith(id + ':')) this.previews.delete(key)
  }

  async assetPreview(id: string, maxEdge: number): Promise<string> {
    if (!Number.isInteger(maxEdge) || maxEdge < 256 || maxEdge > 1024) throw new Error('invalid_preview_size')
    const path = this.assetPath(id)
    const key = id + ':' + maxEdge
    const cached = this.previews.get(key)
    if (cached) return cached
    const preview = sharp(path, { limitInputPixels: 100_000_000 })
      .rotate()
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer()
      .then((bytes) => 'data:image/webp;base64,' + bytes.toString('base64'))
      .catch(() => {
        if (this.previews.get(key) === preview) this.previews.delete(key)
        throw new Error('asset_unavailable')
      })
    if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value!)
    this.previews.set(key, preview)
    return preview
  }

  sourceBuffer(id: string): Buffer {
    if (!validCanvasId(id) || !this.tasks.some((task) => task.assets.includes(id))) throw new Error('asset_unavailable')
    try {
      return readFileSync(join(this.directory, id + '.png'))
    } catch {
      throw new Error('asset_unavailable')
    }
  }

  async importLocalImage(dataUrl: string, submissionId?: string): Promise<ImageCanvasLocalRoot> {
    const { bytes } = decodeImage(dataUrl)
    const { data, info } = await sharp(bytes, { limitInputPixels: 64_000_000 })
      .rotate()
      .png()
      .toBuffer({ resolveWithObject: true })
      .catch(() => {
        throw new Error('invalid_image')
      })
    if (data.length > 40 * 1024 * 1024) throw new Error('result_too_large')
    // Direct data-URL submissions must resolve to the same root on an IPC retry.
    const rootTaskId = submissionId ? legacyId(['edit-root', submissionId]) : randomUUID()
    const existing = this.tasks.find((task) => task.id === rootTaskId)
    if (existing) {
      if (!existing.importedLocal || existing.fingerprint !== digest(data)) throw new Error('request_id_conflict')
      return { rootTaskId, assetId: existing.assets[0] }
    }
    const assetId = randomUUID()
    const task: StoredTask = {
      id: rootTaskId,
      rootTaskId,
      importedLocal: true,
      status: 'completed',
      fingerprint: digest(data),
      providerId: '',
      modelId: '',
      prompt: '',
      createdAt: new Date().toISOString(),
      assets: [assetId],
      outputSizes: [info.width + 'x' + info.height]
    }
    this.persistBatch([task], new Map([[assetId + '.png', data]]))
    return { rootTaskId, assetId }
  }

  versionTree(rootTaskId: string): ImageCanvasTask[] {
    return this.chain(rootTaskId).map((task) => this.publicTask(task))
  }

  private chain(rootTaskId: string): StoredTask[] {
    const root = this.tasks.find((t) => t.id === rootTaskId && !t.parentTaskId)
    if (!root) throw new Error('task_unavailable')
    return this.tasks
      .filter((t) => t === root || t.rootTaskId === rootTaskId)
      .sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) ||
          (a.batchIndex ?? -1) - (b.batchIndex ?? -1) ||
          a.id.localeCompare(b.id)
      )
  }

  submitBatch(providers: ImageCanvasProvider[], inputs: ImageCanvasRequest[]) {
    if (inputs.length < 2 || inputs.length !== providers.length) throw new Error('invalid_request')
    return this.submitEntries(inputs.map((input, i) => ({ provider: providers[i], input })))
  }

  submit(provider: ImageCanvasProvider, input: ImageCanvasRequest) {
    const tasks = this.submitEntries([{ provider, input }])
    return tasks instanceof Promise ? tasks.then((items) => items[0]) : tasks[0]
  }

  async submitCompiledBatch(entries: CompiledEntry[]): Promise<ImageCanvasTask[]> {
    if (entries.length < 1 || entries.length > 4) throw new Error('invalid_edit_input')
    return this.submitEntries(entries.map((edit) => ({ input: edit.input, provider: edit.provider, edit })))
  }

  private submitEntries(entries: Submission[]): ImageCanvasTask[] | Promise<ImageCanvasTask[]> {
    if (entries.length > imageCanvasMaxBatchTasks) throw new Error('too_many_tasks')
    entries = structuredClone(entries)
    validateBatch(entries)
    const createdAt = new Date().toISOString()
    const shared = entries[0].edit ? new Map<string, { id: string; bytes: Buffer }>() : undefined
    const prepared = entries.map((entry, index) => this.prepareTask(entry, index, createdAt, shared))
    // Preserve synchronous submission for text-only requests. No file or queue
    // mutation may occur while an asynchronous preflight is outstanding.
    if (
      entries.some(
        ({ input, edit, provider }) =>
          edit ||
          input.references.length ||
          provider.models.some((m) => m.id === input.modelId && ['dashscope', 'comfyui'].includes(m.protocol))
      )
    ) {
      if (entries.length !== 1 || entries[0].edit) return this.preflightAll(prepared)
      const { task } = prepared[0]
      this.preparing.set(task.id, task)
      return this.preflightAll(prepared).finally(() => {
        if (this.preparing.get(task.id) === task) this.preparing.delete(task.id)
      })
    }
    return this.commitPrepared(prepared)
  }

  private async preflightAll(entries: PreparedTask[]) {
    const sourceId = entries[0].edit?.sourceAssetId
    let source
    if (sourceId !== undefined) {
      const owner = this.tasks.find((t) => t.assets.includes(sourceId))
      if (!owner) throw new Error('asset_unavailable')
      const bytes = readFileSync(this.assetPath(sourceId))
      const { width, height } = await sharp(bytes, { limitInputPixels: 64_000_000 }).metadata()
      source = { owner, width, height, sourceDigest: digest(bytes), maskIds: new Map<string, string>() }
    }
    for (const entry of entries) {
      try {
        await preflightImages(entry, source)
      } catch (error) {
        // The original single-image API exposes invalid references as failed history.
        if (entries.length !== 1 || entry.edit || canvasErrorCode(error) !== 'invalid_image') throw error
        entry.files.clear()
        Object.assign(entry.task, {
          status: 'failed',
          phase: undefined,
          error: 'invalid_image',
          referenceAssets: [],
          maskAsset: undefined
        })
      }
    }
    return this.commitPrepared(entries)
  }

  private prepareTask(
    entry: Submission,
    batchIndex: number,
    createdAt: string,
    shared?: Map<string, { id: string; bytes: Buffer }>
  ): PreparedTask {
    const { input, provider } = entry
    const fingerprint = digest(JSON.stringify(input))
    const files = new Map<string, Buffer>()
    function stage(data: string) {
      const { id, bytes } = shared?.get(data) ?? { id: randomUUID(), bytes: decodeImage(data).bytes }
      shared?.set(data, { id, bytes })
      files.set(id + '.reference', bytes)
      return id
    }
    const referenceAssets = input.references.map(stage)
    const maskAsset = input.mask ? stage(input.mask) : undefined
    const parameters = {
      size: input.size,
      resolution: input.resolution,
      aspectRatio: input.aspectRatio,
      quality: input.quality,
      background: input.background,
      count: input.count,
      expansion: input.expansion
    }
    const model = provider.models.find((model) => model.id === input.modelId)!
    const capabilities = model.capabilities || defaultImageCapabilities(model)
    const task: StoredTask = {
      id: input.id,
      providerId: input.providerId,
      modelId: input.modelId,
      prompt: input.prompt,
      createdAt,
      status: 'running',
      assets: [],
      fingerprint,
      providerBinding: providerBinding(provider),
      providerName: provider.name,
      modelName: provider.models.find((model) => model.id === input.modelId)?.name,
      parameters,
      referenceAssets,
      maskAsset,
      batchId: input.batchId,
      batchIndex: input.batchId ? batchIndex : undefined,
      phase: 'preparing',
      diagnostics: {
        protocol: model.protocol,
        capabilityRevision:
          capabilities.revision ||
          createHash('sha256')
            .update(JSON.stringify([model.protocol, capabilities]))
            .digest('hex')
            .slice(0, 16),
        capabilitySource: capabilities.source,
        attempts: 0,
        phaseDurationsMs: {},
        transport: isZenManagedApiHost(provider.apiHost) ? 'studio' : 'direct',
        generationSubmitted: false
      }
    }
    return { ...entry, task, files }
  }

  private commitPrepared(entries: PreparedTask[]): ImageCanvasTask[] {
    // Recheck after all awaits. The remaining check, commit and enqueue are synchronous.
    const tasks = entries.map((e) => e.task)
    const batchId = tasks[0].batchId
    const existing = tasks.map((task) => this.tasks.find((t) => t.id === task.id))
    existing.forEach((prior, i) => {
      if (
        prior &&
        (prior.fingerprint !== tasks[i].fingerprint ||
          prior.editFingerprint !== tasks[i].editFingerprint ||
          (prior.batchIndex !== undefined && prior.batchIndex !== tasks[i].batchIndex))
      )
        throw new Error('request_id_conflict')
    })
    if (batchId && this.tasks.some((t) => t.batchId === batchId && !existing.includes(t)))
      throw new Error('batch_id_conflict')
    if (existing.every(Boolean)) return existing.map((t) => this.publicTask(t!))
    if (existing.some(Boolean)) throw new Error('batch_id_conflict')
    if (this.active + this.pending.length + tasks.length > imageCanvasMaxBatchTasks) throw new Error('too_many_tasks')
    for (const [i, task] of tasks.entries()) {
      if (
        task.parentAssetId &&
        !this.tasks.some((t) => t.id === task.parentTaskId && t.assets.includes(task.parentAssetId!))
      )
        throw new Error('asset_unavailable')
      if (task.status === 'running' && this.active + i >= 2) task.phase = 'queued'
    }
    if (entries[0].edit) {
      if (!this.processProtection && tasks.some((task) => task.postProcess?.protectOutsideRequested))
        throw new Error('edit_protection_unavailable')
      validateStoredTasks([...this.tasks, ...tasks])
    }
    const files = new Map(entries.flatMap((entry) => [...entry.files]))
    this.persistBatch(tasks, files)
    this.enqueueCommittedTasks(entries)
    return tasks.map((t) => this.publicTask(t))
  }

  private persistBatch(tasks: StoredTask[], files: Map<string, Buffer>) {
    const created: string[] = []
    const previous = this.tasks
    try {
      for (const [name, bytes] of files) {
        const path = join(this.directory, name)
        if (existsSync(path) || existsSync(path + '.tmp')) throw new Error('image_storage_failed')
        created.push(path + '.tmp')
        writeFileSync(path + '.tmp', bytes, { flag: 'wx', mode: 0o600 })
        renameSync(path + '.tmp', path)
        created.push(path)
      }
      this.tasks = [...tasks, ...previous]
      this.persist()
    } catch {
      this.tasks = previous
      for (const path of created) this.unlinkAsset(path)
      throw new Error('image_storage_failed')
    }
  }

  private enqueueCommittedTasks(entries: PreparedTask[]) {
    for (const { provider, input, task } of entries) {
      if (task.status !== 'running') continue
      const start = () => {
        this.active++
        void this.run(provider, input, task)
      }
      if (this.active < 2) start()
      else this.pending.push(start)
    }
  }

  recover(provider: ImageCanvasProvider, id: string, assetId?: string): ImageCanvasTask {
    const task = this.tasks.find((task) => task.id === id && task.providerId === provider.id)
    if (!task?.remote) throw new Error('studio_job_unavailable')
    if (task.providerBinding && task.providerBinding !== providerBinding(provider))
      throw new Error('provider_configuration_changed')
    const repairIndex = assetId === undefined ? undefined : task.assets.indexOf(assetId)
    if (repairIndex === -1) throw new Error('asset_unavailable')
    if (task.status === 'running' || (task.status === 'completed' && repairIndex === undefined))
      return this.publicTask(task)
    if (this.active >= 2) throw new Error('too_many_tasks')
    const previous = { status: task.status, error: task.error }
    task.status = 'running'
    task.error = undefined
    try {
      this.persist()
    } catch (error) {
      Object.assign(task, previous)
      throw error
    }
    this.active++
    void this.run(structuredClone(provider), undefined, task, repairIndex)
    return this.publicTask(task)
  }

  remove(id: string): void {
    const task = this.tasks.find((t) => t.id === id)
    if (!task) throw new Error('task_unavailable')
    this.removeTasks([task])
  }

  removeChain(rootTaskId: string): void {
    this.removeTasks(this.chain(rootTaskId))
  }

  private unlinkAsset(path: string) {
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      logger.error('Image asset cleanup failed', { code: 'image_storage_failed' })
    }
  }

  private removeTasks(removed: StoredTask[]) {
    const ids = new Set(removed.map((t) => t.id))
    const previous = this.tasks
    const remaining = previous.filter((t) => !ids.has(t.id))
    if (remaining.some((t) => t.parentTaskId && ids.has(t.parentTaskId))) throw new Error('task_has_descendants')
    if (removed.some((t) => t.status === 'running')) throw new Error('task_running')
    const retained = new Set(remaining.flatMap(taskAssetIds))
    const assets = new Set(removed.flatMap(taskAssetIds))
    for (const task of removed) if (task.importedLegacy) this.markImported(task.id)
    this.tasks = remaining
    try {
      this.persist()
    } catch (error) {
      this.tasks = previous
      throw error
    }
    for (const asset of assets) {
      if (retained.has(asset)) continue
      this.clearPreviews(asset)
      for (const extension of ['.png', '.reference']) this.unlinkAsset(join(this.directory, asset + extension))
    }
    for (const task of removed) {
      if (!task.providerBinding) continue
      const downloads = this.studioAssets.forScope(task.providerBinding, task.remote?.ownerNode).downloads
      for (const download of task.diagnostics?.downloads || [])
        if (/^[a-f0-9-]{32,64}$/.test(download.assetId)) downloads?.remove(download.assetId)
    }
  }

  // Shared by initial generation, recovery and repair. Only an unchanged
  // remote PNG may be reused in Studio, never the result of local processing.
  private async finalizeResult(task: StoredTask, bytes: Buffer) {
    const image = sharp(bytes, { limitInputPixels: 100_000_000 })
    const meta = await image.metadata().catch(() => {
      throw new Error('invalid_result_image')
    })
    const normalized = await image
      .rotate()
      .png()
      .toBuffer()
      .catch(() => {
        throw new Error('invalid_result_image')
      })
    const post = task.postProcess
    if (task.editMeta?.protectOutside && !post?.protectOutsideRequested)
      throw new Error('edit_protection_assets_missing')
    if (post?.protectOutsideRequested) {
      let source: Buffer, blendMask: Buffer
      try {
        source = readFileSync(this.assetPath(post.sourceAssetId))
        blendMask = readFileSync(this.assetPath(post.blendMaskAssetId))
        if (digest(source) !== post.sourceDigest || digest(blendMask) !== post.blendMaskDigest)
          throw new Error('invalid_image')
      } catch {
        post.processingState = 'failed_missing_assets'
        throw new Error('edit_protection_assets_missing')
      }
      if (!this.processProtection) throw new Error('edit_protection_unavailable')
      const result = await this.processProtection({ source, blendMask, normalized, context: post })
      post.processingState = result.state
      return { buffer: result.buffer, remoteEquivalent: false }
    }
    return {
      buffer: normalized,
      remoteEquivalent:
        meta.format === 'png' &&
        (meta.orientation ?? 1) === 1 &&
        !meta.hasProfile &&
        meta.depth === 'uchar' &&
        (meta.pages ?? 1) === 1
    }
  }

  private async run(
    provider: ImageCanvasProvider,
    input: ImageCanvasRequest | undefined,
    task: StoredTask,
    repairIndex?: number
  ): Promise<void> {
    let phase = task.phase || 'preparing'
    let phaseStart = performance.now()
    const previousDownloads = new Map(
      task.diagnostics?.downloads?.map((download) => [download.assetId, download.history])
    )
    this.activePhases.set(task.id, { phase, started: phaseStart })
    if (task.diagnostics) {
      task.diagnostics.attempts++
      task.diagnostics.finishedAt = undefined
      task.diagnostics.failedPhase = undefined
      task.diagnostics.requestFailure = undefined
    }
    const finishPhase = () => {
      if (task.diagnostics) {
        const timings = task.diagnostics.phaseDurationsMs
        timings[phase] = (timings[phase] || 0) + Math.max(0, Math.round(performance.now() - phaseStart))
      }
      phaseStart = performance.now()
    }
    const progress: ImageCanvasProgress = (next, capability, server, download) => {
      if (next === 'generating' && task.diagnostics?.transport === 'direct') {
        task.diagnostics.generationSubmitted = true
      }
      if (download && task.diagnostics) {
        const downloads = (task.diagnostics.downloads ??= [])
        const index = downloads.findIndex((entry) => entry.assetId === download.assetId)
        const snapshot = structuredClone(download)
        snapshot.history = [
          ...(previousDownloads.get(download.assetId) || []),
          ...snapshot.history.map((attempt) => ({ ...attempt, run: task.diagnostics!.attempts }))
        ].slice(-12)
        if (index < 0) downloads.push(snapshot)
        else downloads[index] = snapshot
      }
      if (capability && task.diagnostics) Object.assign(task.diagnostics, capability)
      const changed = server && task.diagnostics && JSON.stringify(server) !== JSON.stringify(task.diagnostics.server)
      if (changed) task.diagnostics!.server = structuredClone(server)
      if (task.phase === next && !capability && !changed) return
      finishPhase()
      phase = next
      this.activePhases.set(task.id, { phase, started: phaseStart })
      task.phase = next
      this.persist()
    }
    try {
      const forceSourceUpload =
        !!task.parentTaskId &&
        this.tasks.some((t) => t.id === task.parentTaskId && t.postProcess?.processingState === 'applied')
      let studioAssets = isZenManagedApiHost(provider.apiHost)
        ? this.studioAssets.forScope(providerBinding(provider), task.remote?.ownerNode, forceSourceUpload)
        : undefined
      progress(input ? 'preparing' : 'queued')
      const images = input
        ? await generateCanvasImages(
            provider,
            input,
            this.request,
            (remote) => {
              task.remote = remote
              if (remote.ownerNode && studioAssets?.forNode) studioAssets = studioAssets.forNode(remote.ownerNode)
              if (task.diagnostics?.transport === 'studio') task.diagnostics.generationSubmitted = true
              this.persist()
            },
            progress,
            studioAssets
          )
        : task.remote?.kind
          ? await readExternalImages(provider, task.remote, this.request, progress)
          : await readStudioImages(
              provider,
              task.remote!,
              this.request,
              undefined,
              progress,
              studioAssets,
              undefined,
              undefined,
              {
                // recover() has checked the stored binding. Never infer an owner for
                // records from before credential binding was introduced.
                saveOwner:
                  task.providerBinding && isZenManagedApiHost(provider.apiHost)
                    ? (node) => {
                        if (studioAssets?.forNode) studioAssets = studioAssets.forNode(node)
                        this.persist()
                      }
                    : undefined
              }
            )
      for (const [index, bytes] of images.entries()) {
        const currentAsset = task.assets[index]
        if (currentAsset && index !== repairIndex) continue
        progress('decoding')
        const { buffer: normalized, remoteEquivalent } = await this.finalizeResult(task, bytes)
        if (remoteEquivalent) studioAssets?.alias(bytes, normalized)
        if (normalized.length > 40 * 1024 * 1024) throw new Error('result_too_large')
        progress('saving')
        const id = currentAsset || randomUUID()
        const path = join(this.directory, `${id}.png`)
        try {
          writeFileSync(`${path}.tmp`, normalized)
          renameSync(`${path}.tmp`, path)
          this.clearPreviews(id)
        } catch {
          throw new Error('image_storage_failed')
        }
        if (!currentAsset) {
          task.assets.push(id)
          const metadata = await sharp(normalized).metadata()
          if (metadata.width && metadata.height) (task.outputSizes ??= []).push(`${metadata.width}x${metadata.height}`)
        }
        this.persist()
      }
      if (
        images.length < (task.parameters?.count || 1) ||
        (repairIndex !== undefined && repairIndex >= images.length)
      ) {
        task.status = 'uncertain'
        task.error = 'partial_image_result'
      } else {
        task.status = 'completed'
        for (const download of task.diagnostics?.downloads || []) studioAssets?.downloads?.remove(download.assetId)
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'studio_model_price_not_configured') {
        task.remote = undefined
        if (task.diagnostics) task.diagnostics.generationSubmitted = false
      }
      const notSubmitted = task.diagnostics?.generationSubmitted === false && !task.remote
      if (error instanceof ImageStudioRequestError && task.diagnostics)
        task.diagnostics.requestFailure = { ...error.failure }
      task.status =
        notSubmitted ||
        code === 'studio_model_price_not_configured' ||
        /^(?:upstream_http_4(?!08|09|29)\d\d|studio_upgrade_required|studio_model_unavailable|studio_reference_limit|studio_parameters_unsupported|studio_generation_failed|studio_http_40[013]|gemini_size_unsupported|image_dimensions_unsupported|invalid_image)$/.test(
          code
        ) ||
        /^(?:studio_server_(?:generation_failed|storage_unavailable|image_resolution_unavailable|cancelled)|invalid_mask|invalid_expansion|invalid_workflow|invalid_request|image_reference_or_count_unsupported|references_too_large|dashscope_model_unsupported|external_job_failed)$/.test(
          code
        )
          ? 'failed'
          : 'uncertain'
      // Only stable codes cross the bridge; never include request headers or response bodies.
      const fallback = notSubmitted
        ? phase === 'configuring'
          ? 'studio_bootstrap_failed'
          : phase === 'uploading'
            ? 'studio_reference_upload_failed'
            : 'studio_preparation_failed'
        : 'request_uncertain_check_provider'
      task.error = code === 'studio_unavailable' ? fallback : canvasErrorCode(error, fallback)
      if (task.diagnostics) task.diagnostics.failedPhase = phase
      logger.error('Image task stopped', {
        taskId: task.id,
        phase,
        code: task.error,
        recoverable: !!task.remote,
        generationSubmitted: task.diagnostics?.generationSubmitted,
        requestFailure: task.diagnostics?.requestFailure
      })
    } finally {
      finishPhase()
      this.activePhases.delete(task.id)
      if (task.diagnostics) {
        task.diagnostics.finishedAt = new Date().toISOString()
        if (task.error && !task.diagnostics.failedPhase) task.diagnostics.failedPhase = phase
      }
      task.phase = undefined
      this.active--
      this.pending.shift()?.()
      // Keep the running record on disk if the final write fails; restart treats it as uncertain.
      try {
        this.persist()
      } catch {
        logger.error('Image task index save failed', { taskId: task.id, code: 'task_index_write_failed' })
      }
    }
  }

  private persist(): void {
    const temp = this.index + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(this.tasks), { mode: 0o600 })
      renameSync(temp, this.index)
    } catch (error) {
      this.unlinkAsset(temp)
      throw error
    }
  }
}
