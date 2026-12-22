import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import { loggerService } from '@logger'
import { isRoutableApiRequest } from '@shared/clientConnections'
import type { ImageCanvasProvider } from '@shared/config/imageCanvas'
import {
  type VideoDownloadProgress,
  type VideoRequest,
  videoSizePattern,
  type VideoTask
} from '@shared/config/videoGeneration'
import { videoFormat, type VideoProfile } from '@shared/config/videoProfile'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { splitApiKeyString } from '@shared/utils/apiKeys'

import { getVideoAvailability, refreshModelAvailability, rejectVideoKey } from '../ModelAvailabilityService'
import { type BusinessNode, taskFetch } from '../modelTransport/taskRoute'
import { locateMediaTask } from './legacyTask'
import { decodeImage, imageEndpoint, limitedBytes } from './protocol'

const logger = loggerService.withContext('VideoTasks')
const maxVideoBytes = 150 * 1024 * 1024
const maxActive = 2
const taskIdPattern = /^(?!\.{1,2}$)[a-zA-Z0-9_.:~-]{1,512}$/
type StoredTask = Omit<VideoTask, 'download'> & {
  binding: string
  fingerprint: string
  remoteId?: string
  ownerNode?: BusinessNode
  replaceDownload?: boolean
}
type TaskConnection = ProviderConnection & { request: typeof fetch }
type ProviderConnection = { base: string; headers: Headers; binding: string }
type VideoSubmission = string | { multipart: FormData; json: () => string }
type VideoResult = { id?: string; task_id?: string; status?: string }
type VideoResponse = VideoResult & { data?: VideoResult }

export function videoConnection(provider: ImageCanvasProvider): ProviderConnection {
  const base = imageEndpoint(provider.apiHost, 'openai', '')
  const key = splitApiKeyString(provider.apiKey)[0]
  if (!key) throw new Error('provider_key_missing')
  const headers = new Headers(provider.headers)
  headers.delete('host')
  headers.delete('content-length')
  headers.set('authorization', `Bearer ${key}`)
  headers.set('content-type', 'application/json')
  const binding = createHash('sha256')
    .update(JSON.stringify([base, [...headers]]))
    .digest('hex')
  // Preserve the binding of existing records, but never send turn credentials.
  headers.delete('X-Zen-Model-Turn')
  headers.delete('X-Zen-Model-Turn-Mode')
  return { base, headers, binding }
}

function semanticRequest(input: VideoRequest, video: VideoProfile) {
  const { mode, duration, ratio, resolution } = input
  if (input.spec_id !== video.spec_id || (mode !== 'text_to_video' && mode !== 'image_to_video'))
    throw new Error('video_capability_changed')
  const spec = video.modes[mode]
  const variant = spec?.variants.find((item) => item.resolution === resolution)
  if (!spec || !variant || duration === undefined || !variant.duration.enum.includes(duration))
    throw new Error('video_capability_changed')
  const source = spec.inputs?.first_frame?.ratio_mode === 'source'
  if (!source && (!ratio || !variant.ratios?.includes(ratio))) throw new Error('video_capability_changed')
  if (mode === 'image_to_video') {
    if (typeof input.firstFrame !== 'string') throw new Error('invalid_image')
    const { bytes, mime } = decodeImage(input.firstFrame)
    // Buffer.from tolerates truncated and malformed base64; the wire protocol does not.
    if (input.firstFrame !== `data:${mime};base64,${bytes.toString('base64')}`) throw new Error('invalid_image')
  } else if (input.firstFrame !== undefined) throw new Error('video_parameters_unsupported')
  const body = JSON.stringify({
    model: input.modelId,
    submit_format: videoFormat,
    spec_id: video.spec_id,
    mode,
    prompt: input.prompt.trim(),
    resolution,
    duration,
    ratio: source ? undefined : ratio,
    inputs: mode === 'image_to_video' ? { first_frame: input.firstFrame } : {}
  })
  return { body, fingerprint: createHash('sha256').update(body).digest('hex'), resolution, duration }
}

function videoRequest(
  provider: ImageCanvasProvider,
  input: VideoRequest
): {
  body: VideoSubmission
  fingerprint: string
  resolution?: string
  duration?: number
} {
  if (
    typeof input.modelId !== 'string' ||
    !input.modelId.trim() ||
    typeof input.prompt !== 'string' ||
    !input.prompt.trim() ||
    input.prompt.length > 5000
  )
    throw new Error('video_parameters_unsupported')

  const source = getVideoAvailability(provider)
  if (source?.models === null) throw new Error('video_key_invalid')
  if (input.providerId !== provider.id || input.sourceId !== source?.sourceId)
    throw new Error('video_capability_changed')
  const model = source?.models?.get(input.modelId)
  if (source?.models && !model) throw new Error('model_unavailable')
  const video = model?.model_capabilities?.video
  if (video) {
    if (!video.available)
      throw new Error(video.reason === 'upgrade_required' ? 'video_upgrade_required' : 'model_unavailable')
    return semanticRequest(input, video)
  }
  if (
    input.spec_id !== undefined ||
    input.mode !== undefined ||
    input.duration !== undefined ||
    input.ratio !== undefined
  )
    throw new Error('video_capability_changed')
  if (
    (input.size !== undefined && (typeof input.size !== 'string' || !videoSizePattern.test(input.size))) ||
    (input.seconds !== undefined && (!Number.isSafeInteger(input.seconds) || input.seconds < 1))
  )
    throw new Error('video_parameters_unsupported')
  if (/^grok-imagine-video(?:$|-)/i.test(input.modelId)) {
    const duration = input.seconds ?? 4
    const shortSide = input.size ? Math.min(...input.size.split('x').map(Number)) : 720
    const resolution = input.resolution ?? `${shortSide}p`
    if (duration > 15 || typeof resolution !== 'string' || !['480p', '720p', '1080p'].includes(resolution)) {
      throw new Error('video_parameters_unsupported')
    }
    if (input.firstFrame !== undefined) {
      if (typeof input.firstFrame !== 'string') throw new Error('invalid_image')
      decodeImage(input.firstFrame)
    }
    const body = JSON.stringify({
      model: input.modelId,
      prompt: input.prompt.trim(),
      duration,
      resolution,
      n: 1,
      input_reference: input.firstFrame
    })
    return { body, fingerprint: createHash('sha256').update(body).digest('hex'), resolution, duration }
  }

  const fields: Record<string, string> = { model: input.modelId, prompt: input.prompt.trim() }
  if (input.size !== undefined) fields.size = input.size
  if (input.seconds !== undefined) fields.seconds = String(input.seconds)
  const multipart = new FormData()
  for (const [key, value] of Object.entries(fields)) multipart.set(key, value)
  if (input.firstFrame !== undefined) {
    if (typeof input.firstFrame !== 'string') throw new Error('invalid_image')
    const { bytes, mime } = decodeImage(input.firstFrame)
    multipart.set('input_reference', new Blob([new Uint8Array(bytes)], { type: mime }), `frame.${mime.split('/')[1]}`)
  }
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([input.modelId, input.prompt.trim(), input.size, input.seconds, input.firstFrame]))
    .digest('hex')
  return {
    body: { multipart, json: () => JSON.stringify({ ...fields, input_reference: input.firstFrame }) },
    fingerprint
  }
}

function legacyFailure(task: StoredTask): boolean {
  return (
    task.status === 'failed' &&
    task.error === 'video_http_400' &&
    !task.ownerNode &&
    !!task.remoteId &&
    taskIdPattern.test(task.remoteId)
  )
}

function publicTask(task: StoredTask, download?: VideoDownloadProgress): VideoTask {
  return {
    id: task.id,
    providerId: task.providerId,
    modelId: task.modelId,
    prompt: task.prompt,
    resolution: task.resolution,
    size: task.size,
    seconds: task.seconds,
    createdAt: task.createdAt,
    status: task.status,
    recoverable: task.recoverable || legacyFailure(task) || (task.status === 'completed' && !!task.remoteId),
    readyToDownload: task.readyToDownload,
    download: download && { ...download },
    error: task.error
  }
}

export class VideoTasks {
  private readonly index: string
  private readonly entries: StoredTask[]
  private readonly active = new Set<string>()
  private readonly downloads = new Map<string, VideoDownloadProgress>()

  constructor(
    private readonly directory: string,
    private readonly request: typeof fetch
  ) {
    mkdirSync(directory, { recursive: true })
    this.index = join(directory, 'tasks.json')
    const records: StoredTask[] = existsSync(this.index) ? JSON.parse(readFileSync(this.index, 'utf8')) : []
    if (!Array.isArray(records) || records.some((task) => !task || !/^[a-f0-9-]{36}$/.test(task.id)))
      throw new Error('invalid_video_index')
    this.entries = records.map((task) =>
      task.status === 'submitting'
        ? { ...task, status: 'uncertain', error: 'submit_uncertain', recoverable: false }
        : task
    )
  }

  history(): VideoTask[] {
    return this.entries.map((task) => publicTask(task, this.downloads.get(task.id)))
  }

  prompt(id: string): string {
    return this.task(id).prompt
  }

  private persist(): void {
    writeFileSync(`${this.index}.tmp`, JSON.stringify(this.entries), { mode: 0o600 })
    renameSync(`${this.index}.tmp`, this.index)
  }

  private task(id: string): StoredTask {
    const task = this.entries.find((entry) => entry.id === id)
    if (!task) throw new Error('video_task_unavailable')
    return task
  }

  private update(task: StoredTask, patch: Partial<StoredTask>): void {
    Object.assign(task, patch)
    this.persist()
  }

  submit(provider: ImageCanvasProvider, input: VideoRequest): VideoTask {
    const { body, fingerprint: requestFingerprint, resolution, duration } = videoRequest(provider, input)
    const connection = videoConnection(provider)
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([connection.binding, requestFingerprint]))
      .digest('hex')
    const previous = this.entries.find((task) => task.id === input.id)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('request_id_conflict')
      return publicTask(previous)
    }
    if (this.active.size >= maxActive) throw new Error('too_many_tasks')
    const task: StoredTask = {
      id: input.id,
      providerId: input.providerId,
      modelId: input.modelId,
      prompt: input.prompt,
      size: input.mode ? undefined : input.size,
      seconds: duration ?? input.seconds,
      resolution,
      createdAt: new Date().toISOString(),
      status: 'submitting',
      recoverable: false,
      fingerprint,
      binding: connection.binding
    }
    this.entries.unshift(task)
    try {
      this.persist()
    } catch (error) {
      this.entries.shift()
      throw error
    }
    const { sourceId } = input
    this.start(
      task,
      connection,
      body,
      sourceId
        ? (code) => {
            if (getVideoAvailability(provider)?.sourceId !== sourceId) return
            if (code === 'video_key_invalid') rejectVideoKey(provider, sourceId)
            if (code === 'video_capability_changed') void refreshModelAvailability({ ...provider, enabled: true }, true)
          }
        : undefined
    )
    return publicTask(task)
  }

  recover(provider: ImageCanvasProvider, id: string): void {
    const task = this.task(id)
    if (this.active.has(id)) return
    const refresh = task.status === 'completed'
    const legacy = legacyFailure(task) && isZenManagedApiHost(provider.apiHost)
    if (!task.remoteId || (!legacy && ((!task.recoverable && !refresh) || task.status === 'failed')))
      throw new Error('video_task_unavailable')
    const connection = videoConnection(provider)
    if (legacy && !isRoutableApiRequest(`${connection.base}/videos/${encodeURIComponent(task.remoteId)}`))
      throw new Error('video_task_unavailable')
    if (connection.binding !== task.binding) throw new Error('provider_configuration_changed')
    if (this.active.size >= maxActive) throw new Error('too_many_tasks')
    const readyToDownload = task.readyToDownload || refresh
    this.update(task, {
      status: readyToDownload ? 'downloading' : 'queued',
      recoverable: true,
      readyToDownload,
      replaceDownload: task.replaceDownload || refresh || undefined,
      error: undefined
    })
    this.start(task, connection)
  }

  resume(providers: ImageCanvasProvider[]): void {
    for (const task of this.entries) {
      if (this.active.size >= maxActive) break
      if (!['queued', 'running', 'downloading'].includes(task.status) || this.active.has(task.id)) continue
      const provider = providers.find((item) => item.id === task.providerId)
      try {
        if (!provider) throw new Error('provider_unavailable')
        this.recover(provider, task.id)
      } catch {
        this.update(task, { status: 'uncertain', error: 'provider_configuration_changed' })
      }
    }
  }

  private start(
    task: StoredTask,
    connection: ProviderConnection,
    body?: VideoSubmission,
    onRejected?: (code: string) => void
  ): void {
    this.active.add(task.id)
    const context = {
      ownerNode: task.ownerNode,
      selected: (node: BusinessNode) => {
        if (!context.ownerNode) {
          this.update(task, { ownerNode: node })
          context.ownerNode = node
        }
      }
    }
    void this.run(task, { ...connection, request: taskFetch(this.request, context) }, body, context.selected)
      .catch((error) => {
        const code =
          error instanceof Error &&
          /^(?:video_http_\d{3}|model_price_not_configured|video_capability_changed|invalid_request)$/.test(
            error.message
          )
            ? error.message
            : undefined
        const rejected =
          !task.remoteId &&
          (code === 'model_price_not_configured' ||
            code === 'video_capability_changed' ||
            code === 'invalid_request' ||
            (code?.startsWith('video_http_4') && !['video_http_408', 'video_http_429'].includes(code)))
        const issue = onRejected && !task.remoteId && code === 'video_http_401' ? 'video_key_invalid' : code
        this.update(task, {
          status: rejected ? 'failed' : 'uncertain',
          recoverable: !!task.remoteId,
          error: issue || (task.remoteId ? 'video_result_pending' : 'submit_uncertain')
        })
        if (rejected && issue) onRejected?.(issue)
      })
      .catch(() => logger.error('Video task save failed', { taskId: task.id }))
      .finally(() => this.active.delete(task.id))
  }

  private async query(connection: TaskConnection, path: string, body?: FormData | string): Promise<VideoResult> {
    const headers = new Headers(connection.headers)
    if (body instanceof FormData) headers.delete('content-type')
    const response = await connection.request(`${connection.base}/videos${path}`, {
      method: body ? 'POST' : 'GET',
      body,
      headers,
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(body ? 90_000 : 35_000)
    })
    if (!response.ok) {
      if (body && response.status === 400) {
        const bytes = await limitedBytes(response, 4096).catch(() => undefined)
        if (bytes) {
          let code: unknown
          try {
            const payload = JSON.parse(new TextDecoder().decode(bytes))
            code = payload?.code ?? payload?.error?.code
          } catch {
            // Fall back to the HTTP status for other responses.
          }
          if (
            code === 'model_price_not_configured' ||
            code === 'video_capability_changed' ||
            code === 'invalid_request'
          )
            throw new Error(code)
        }
      } else {
        if (!response.bodyUsed) await response.body?.cancel()
      }
      throw new Error(`video_http_${response.status}`)
    }
    const result: VideoResponse = await response.json()
    return {
      id: result.id || result.data?.id,
      task_id: result.task_id || result.data?.task_id,
      status: result.status || result.data?.status
    }
  }

  private async run(
    task: StoredTask,
    connection: TaskConnection,
    body: VideoSubmission | undefined,
    bind: (node: BusinessNode) => void
  ): Promise<void> {
    if (body) {
      const result =
        typeof body === 'string'
          ? await this.query(connection, '', body)
          : await this.query(connection, '', body.multipart).catch((error) => {
              // A 415 explicitly rejects the body encoding. A timeout or server error
              // doesn't establish that the original submission was rejected.
              if (!(error instanceof Error) || error.message !== 'video_http_415') throw error
              return this.query(connection, '', body.json())
            })
      const remoteId = result.id || result.task_id
      if (typeof remoteId !== 'string' || !taskIdPattern.test(remoteId)) throw new Error('invalid_video_task_id')
      this.update(task, { remoteId, status: 'queued', recoverable: true })
    }
    if (!task.remoteId || !taskIdPattern.test(task.remoteId)) throw new Error('invalid_video_task_id')
    const path = `/${encodeURIComponent(task.remoteId)}`
    const url = `${connection.base}/videos${path}`
    let located: VideoResult | undefined
    if (!body && !task.ownerNode && isZenManagedApiHost(url) && isRoutableApiRequest(url)) {
      // Even a repair/download needs to establish ownership via status first.
      located = await locateMediaTask(
        this.request,
        url,
        async (request) => {
          const result = await this.query({ ...connection, request }, path)
          if (
            typeof result.status !== 'string' ||
            !result.status.trim() ||
            (result.id && result.id !== task.remoteId) ||
            (result.task_id && result.task_id !== task.remoteId)
          )
            throw new Error('invalid_video_task_id')
          return result
        },
        bind
      )
      // A stale ready flag cannot supersede the owner's current task state.
      task.readyToDownload = false
    }
    let failures = 0
    const deadline = Date.now() + 30 * 60_000
    while (!task.readyToDownload && Date.now() < deadline) {
      let status: VideoResult
      try {
        status = located ?? (await this.query(connection, path))
        located = undefined
        failures = 0
      } catch (error) {
        if (++failures >= 4) throw error
        await new Promise((resolve) => setTimeout(resolve, failures * 5000))
        continue
      }
      switch (status.status?.toLowerCase()) {
        case 'completed':
        case 'succeeded':
        case 'success':
          this.update(task, { readyToDownload: true, status: 'downloading' })
          break
        case 'failed':
        case 'failure':
        case 'error':
        case 'cancelled':
        case 'canceled':
        case 'expired':
          this.update(task, { status: 'failed', error: 'video_generation_failed', recoverable: false })
          return
        case 'in_progress':
        case 'running':
        case 'processing':
          if (task.status !== 'running') this.update(task, { status: 'running' })
          break
      }
      if (!task.readyToDownload) await new Promise((resolve) => setTimeout(resolve, 5000))
    }
    if (!task.readyToDownload) throw new Error('video_result_pending')
    try {
      await this.download(task, connection, `${path}/content`)
      this.update(task, { status: 'completed', recoverable: false, replaceDownload: undefined, error: undefined })
    } finally {
      this.downloads.delete(task.id)
    }
  }

  private async download(task: StoredTask, connection: TaskConnection, path: string): Promise<void> {
    const final = join(this.directory, `${task.id}.mp4`)
    if (!task.replaceDownload && existsSync(final)) return
    const scratch = `${final}.part`
    const signal = AbortSignal.timeout(5 * 60_000)
    const response = await connection.request(`${connection.base}/videos${path}`, {
      headers: connection.headers,
      credentials: 'omit',
      redirect: 'error',
      signal
    })
    const lengthHeader = response.headers.get('content-length')
    const contentEncoding = response.headers.get('content-encoding')?.toLowerCase()
    // Fetch delivers decoded chunks, so a compressed Content-Length cannot be used as the progress total.
    const totalBytes =
      lengthHeader && /^\d+$/.test(lengthHeader) && (!contentEncoding || contentEncoding === 'identity')
        ? Number(lengthHeader)
        : 0
    if (!response.ok || !response.body || totalBytes > maxVideoBytes) {
      await response.body?.cancel()
      throw new Error(`video_http_${response.status}`)
    }
    const progress: VideoDownloadProgress = { receivedBytes: 0, totalBytes: totalBytes || undefined }
    this.downloads.set(task.id, progress)
    let header = Buffer.alloc(0)
    try {
      await pipeline(
        Readable.fromWeb(response.body as NodeReadableStream),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            progress.receivedBytes += chunk.length
            if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)])
            if (progress.receivedBytes > maxVideoBytes) done(new Error('video_too_large'))
            else done(null, chunk)
          }
        }),
        createWriteStream(scratch, { mode: 0o600 }),
        { signal }
      )
      if (header.length < 12 || header.toString('ascii', 4, 8) !== 'ftyp') throw new Error('invalid_video_result')
      await rename(scratch, final)
    } finally {
      await unlink(scratch).catch(() => undefined)
    }
  }

  file(id: string): string {
    if (this.task(id).status !== 'completed') throw new Error('video_task_unavailable')
    return join(this.directory, `${id}.mp4`)
  }

  async preview(id: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(this.file(id)))
  }

  async remove(id: string): Promise<void> {
    const task = this.task(id)
    if (this.active.has(id) || ['submitting', 'queued', 'running', 'downloading'].includes(task.status))
      throw new Error('task_running')
    const index = this.entries.indexOf(task)
    this.entries.splice(index, 1)
    try {
      this.persist()
    } catch (error) {
      this.entries.splice(index, 0, task)
      throw error
    }
    await unlink(join(this.directory, `${id}.mp4`)).catch(() => undefined)
  }
}
