import { isDeepStrictEqual } from 'node:util'

import { loggerService } from '@logger'
import { isRoutableApiRequest } from '@shared/clientConnections'
import type {
  ImageCanvasModel,
  ImageCanvasProgress,
  ImageCanvasProtocol,
  ImageCanvasProvider,
  ImageCanvasRequest,
  ImageCanvasServerDiagnostics,
  ImageCanvasTaskPhase
} from '@shared/config/imageCanvas'
import { MAX_IMAGE_REFERENCES } from '@shared/config/imageCanvas'
import {
  commonImageDimensions,
  imageDimension,
  imageRatios,
  validateImageCapabilities
} from '@shared/config/imageCapabilities'

import { type BusinessNode, taskFetch, type TaskRoute } from '../modelTransport/taskRoute'
import { locateMediaTask } from './legacyTask'
import { decodeImage, geminiImageConfig, imageCanvasTimeout, type ImageFetch } from './protocol'
import type { StudioAssets } from './StudioAssetCache'
import { downloadStudioAsset } from './studioDownload'
import { ImageStudioRequestError, studioJson as json } from './studioRequest'

export type CanvasRemoteJob = {
  ownerNode?: BusinessNode
  origin: string
  submissionId: string
  kind?: 'dashscope' | 'comfyui' | 'results'
  remoteId?: string
  results?: string[]
}
export type Capability = {
  priced?: boolean
  revision?: string
  id: string
  protocol: string
  sizes: string[]
  qualities: string[]
  backgrounds: string[]
  max_references: number
  max_images: number
  min_references?: number
  aspect_ratios?: string[]
  supports_mask?: boolean
}
type JobView = {
  job: {
    id?: string
    state: string
    queue_ms?: number
    relay_ms?: number
    archiving_ms?: number
    relay_status?: number
    error_code?: string
    failed_stage?: string
  }
  assets: string[]
  capability?: Pick<Capability, 'protocol' | 'revision'>
}
const serverErrorCodes = new Set([
  'image_resolution_unavailable',
  'generation_failed',
  'generation_timeout',
  'upstream_result_uncertain',
  'execution_interrupted',
  'storage_unavailable',
  'result_capture_failed',
  'image_response_too_large',
  'result_storage_failed',
  'no_image_result',
  'invalid_image_response',
  'image_download_blocked',
  'invalid_image_url',
  'image_download_failed',
  'image_size_limit',
  'unsupported_image',
  'invalid_image'
])

function serverDiagnostics(view: JobView): ImageCanvasServerDiagnostics | undefined {
  const job = view.job
  if (typeof job.id !== 'string' || !/^[a-f0-9-]{36}$/.test(job.id)) return undefined
  const result: ImageCanvasServerDiagnostics = { jobId: job.id, phaseDurationsMs: {} }
  for (const [phase, value] of [
    ['queued', job.queue_ms],
    ['relay', job.relay_ms],
    ['archiving', job.archiving_ms]
  ] as const) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 30 * 24 * 3600000)
      result.phaseDurationsMs[phase] = value
  }
  if (Number.isInteger(job.relay_status) && job.relay_status! >= 100 && job.relay_status! <= 599)
    result.httpStatus = job.relay_status
  if (job.error_code && serverErrorCodes.has(job.error_code)) result.errorCode = job.error_code
  return result
}
const logger = loggerService.withContext('ImageCanvas')
const studioProtocols: Record<string, ImageCanvasProtocol> = {
  images: 'openai',
  'images-json': 'openai-json',
  'images-json-image': 'openai-json',
  gemini: 'gemini',
  seedream: 'seedream',
  chat: 'chat'
}

async function reusableAsset(request: ImageFetch, root: string, id: string, auth: Headers): Promise<boolean> {
  try {
    const response = await request(`${root}/assets/${id}`, {
      method: 'HEAD',
      headers: auth,
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(5000)
    })
    await response.body?.cancel().catch(() => {})
    return response.status === 200
  } catch {
    return false
  }
}

function endpoint(provider: ImageCanvasProvider, remote?: CanvasRemoteJob): string {
  const origin = new URL(provider.apiHost.replace(/#$/, '')).origin
  if (remote && (remote.origin !== origin || !/^[a-f0-9-]{36}$/.test(remote.submissionId)))
    throw new Error('studio_job_unavailable')
  const prefix = new URL(provider.apiHost).pathname.replace(/\/+$/, '').replace(/\/v1(?:beta)?$/, '')
  return origin + prefix + '/api/image-studio'
}

function headers(provider: ImageCanvasProvider): Headers {
  const result = new Headers(provider.headers)
  const key = provider.apiKey
    .split(/(?<!\\),|\r?\n/)
    .map((value) => value.trim().replace(/\\,/g, ','))
    .find(Boolean)
  if (!key) throw new Error('provider_key_missing')
  result.delete('X-Zen-Model-Turn')
  result.delete('X-Zen-Model-Turn-Mode')
  result.delete('host')
  result.delete('content-length')
  result.delete('content-type')
  result.set('Authorization', `Bearer ${key}`)
  result.set('X-Image-Studio', '1')
  return result
}

export type StudioBootstrap = {
  models: Capability[]
  scope?: string
  assetReuse: boolean
  submissionLookup: boolean
  uploadLimit: number
  assistantDefaultModel?: string
  recommendedModels?: string[]
}
export async function fetchImageStudioBootstrap(
  provider: ImageCanvasProvider,
  request: ImageFetch,
  signal?: AbortSignal
): Promise<StudioBootstrap> {
  const data = await json<{
    models: Capability[]
    submission_lookup?: boolean
    scope?: string
    asset_reuse?: boolean
    upload_limit?: number
    assistant_default_image_model?: string
    assistant_recommended_models?: string[]
  }>(
    (url, init) =>
      request(url, {
        ...init,
        signal: signal && init?.signal ? AbortSignal.any([signal, init.signal]) : (signal ?? init?.signal),
        redirect: 'error'
      }),
    endpoint(provider) + '/bootstrap',
    headers(provider),
    undefined,
    { operation: 'bootstrap' }
  )
  signal?.throwIfAborted()
  if (!Array.isArray(data.models) || data.models.length > 3000) throw Error('studio_invalid_result')
  const models = data.models.filter(
    (m) =>
      m &&
      typeof m.id === 'string' &&
      m.id.length <= 256 &&
      m.id.length > 0 &&
      Object.hasOwn(studioProtocols, m.protocol)
  )
  const ids = new Set(models.map((m) => m.id))
  return {
    models,
    scope: typeof data.scope === 'string' ? data.scope : undefined,
    assetReuse: data.asset_reuse === true,
    submissionLookup: data.submission_lookup === true,
    uploadLimit:
      Number.isSafeInteger(data.upload_limit) && data.upload_limit! > 0 ? data.upload_limit! : 16 * 1024 * 1024,
    assistantDefaultModel: ids.has(data.assistant_default_image_model ?? '')
      ? data.assistant_default_image_model
      : undefined,
    recommendedModels: Array.isArray(data.assistant_recommended_models)
      ? [...new Set(data.assistant_recommended_models.filter((m) => ids.has(m)))]
      : undefined
  }
}
export async function studioModels(provider: ImageCanvasProvider, request: ImageFetch): Promise<ImageCanvasModel[]> {
  const data = await fetchImageStudioBootstrap(provider, request)
  if (!data.submissionLookup) throw Error('studio_upgrade_required')
  return provider.models.flatMap((configured) => {
    const remote = data.models.find((model) => model.id === configured.id)
    if (!remote || !Object.hasOwn(studioProtocols, remote.protocol)) return []
    const safeList = (list: unknown, allowed: (s: string) => boolean): string[] =>
      Array.isArray(list) ? list.filter((s): s is string => typeof s === 'string' && allowed(s)).slice(0, 40) : []
    const sizes = safeList(remote.sizes, (s) => /^(?:auto|[124]K|[1-9]\d{1,3}x[1-9]\d{1,3})$/.test(s))
    const ratios = safeList(remote.aspect_ratios, (s) => imageRatios.includes(s))
    const dimensions =
      remote.protocol === 'gemini'
        ? ratios.flatMap((ratio) =>
            (sizes.length ? sizes : ['']).map((size) => ({
              ratio,
              size: ratio,
              ...(['1K', '2K', '4K'].includes(size) ? { resolution: size as '1K' | '2K' | '4K' } : {})
            }))
          )
        : sizes.filter((size) => !/^[124]K$/.test(size)).map(imageDimension)
    if (!dimensions.length) dimensions.push({ ratio: 'auto', size: 'auto' })
    return [
      {
        ...configured,
        protocol: studioProtocols[remote.protocol],
        capabilities: {
          dimensions: commonImageDimensions(studioProtocols[remote.protocol], dimensions),
          qualities: safeList(remote.qualities, (s) => ['auto', 'low', 'medium', 'high', 'standard', 'hd'].includes(s)),
          backgrounds: safeList(remote.backgrounds, (s) => ['auto', 'opaque', 'transparent'].includes(s)),
          minReferences: Math.max(0, Math.min(MAX_IMAGE_REFERENCES, Number(remote.min_references) || 0)),
          maxReferences: Math.max(0, Math.min(MAX_IMAGE_REFERENCES, Number(remote.max_references) || 0)),
          maxImages: Math.max(
            1,
            Math.min(remote.protocol.startsWith('images') ? 4 : 1, Number(remote.max_images) || 1)
          ),
          source: 'server' as const,
          supportsMask: remote.supports_mask === true,
          revision:
            typeof remote.revision === 'string' && /^[a-f0-9]{16,64}$/.test(remote.revision)
              ? remote.revision
              : undefined
        }
      }
    ]
  })
}

export async function generateStudioImages(
  provider: ImageCanvasProvider,
  input: ImageCanvasRequest,
  request: ImageFetch,
  accepted: (remote: CanvasRemoteJob) => void,
  progress: ImageCanvasProgress = () => {},
  studioAssets?: StudioAssets,
  signal?: AbortSignal,
  onConfirmed?: () => void | Promise<void>,
  beforeJobPost?: (remote: CanvasRemoteJob) => Promise<void>,
  expected?: StudioBootstrap
): Promise<Buffer[]> {
  const root = endpoint(provider)
  const auth = headers(provider)
  const route: TaskRoute = {
    selected: (node) => {
      route.ownerNode ??= node
    }
  }
  const originalRequest = request
  request = taskFetch(request, route)
  let capabilities: {
    scope?: string
    upload_limit?: number
    models: Capability[]
    submission_lookup?: boolean
    asset_reuse?: boolean
  }
  progress('configuring')
  try {
    capabilities = await json(request, `${root}/bootstrap`, auth, undefined, {
      operation: 'bootstrap',
      taskId: input.id
    })
  } catch (error) {
    if (error instanceof ImageStudioRequestError && error.message === 'studio_http_404')
      throw new ImageStudioRequestError(error.failure, 'studio_upgrade_required')
    throw error
  }
  if (route.ownerNode && studioAssets?.forNode) studioAssets = studioAssets.forNode(route.ownerNode)
  if (capabilities.submission_lookup !== true) throw new Error('studio_upgrade_required')
  const model = capabilities.models?.find((model) => model.id === input.modelId)
  if (!model || model.priced === false) throw new Error('studio_model_unavailable')
  if (expected) {
    const prior = expected.models.find((m) => m.id === model.id)
    if (
      !prior ||
      expected.scope !== capabilities.scope ||
      !isDeepStrictEqual(model, prior) ||
      (capabilities.upload_limit && capabilities.upload_limit < expected.uploadLimit)
    )
      throw Error('studio_capability_changed')
  }
  if (!Object.hasOwn(studioProtocols, model.protocol)) throw new Error('studio_upgrade_required')
  progress('preparing', {
    protocol: studioProtocols[model.protocol],
    capabilityRevision:
      typeof model.revision === 'string' && /^[a-f0-9]{16,64}$/.test(model.revision)
        ? model.revision
        : 'server-unversioned',
    capabilitySource: 'server'
  })
  if (input.references.length > model.max_references || input.references.length < (model.min_references || 0))
    throw new Error('studio_reference_limit')
  if (input.count > model.max_images) throw new Error('studio_parameters_unsupported')
  const declared = provider.models.find((item) => item.id === input.modelId)?.capabilities
  if (declared) validateImageCapabilities(input, declared)
  const nativeGemini = model.protocol === 'gemini'
  const geminiConfig = nativeGemini ? geminiImageConfig(input) : {}
  const legacySizes: Record<string, string> = { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' }
  const size = nativeGemini
    ? geminiConfig.imageSize || ''
    : input.size.includes(':')
      ? legacySizes[input.size]
      : input.size || 'auto'
  if (size === undefined) throw new Error('studio_parameters_unsupported')
  const ratio = geminiConfig.aspectRatio
  const chosenSize = size === 'auto' && !model.sizes.includes('auto') ? '' : size
  const quality = !nativeGemini && input.quality && input.quality !== 'auto' ? input.quality : ''
  const background = !nativeGemini && input.background && input.background !== 'auto' ? input.background : ''
  if ((quality && !model.qualities.includes(quality)) || (background && !model.backgrounds.includes(background)))
    throw new Error('studio_parameters_unsupported')
  const assetIds: string[] = []
  if (input.references.length || input.mask) progress('uploading')
  for (const reference of [...input.references, ...(input.mask ? [input.mask] : [])]) {
    const image = decodeImage(reference)
    // The first reference of a protected descendant is the exact local frame.
    // Never substitute an upstream asset, even on an apparent digest hit.
    const freshSource = assetIds.length === 0 && studioAssets?.forceSourceUpload
    const cached = !freshSource && capabilities.asset_reuse === true ? studioAssets?.find(image.bytes) : undefined
    if (cached) {
      if (await reusableAsset(request, root, cached, auth)) {
        assetIds.push(cached)
        logger.info('Image studio reference reused', { taskId: input.id, assetId: cached, bytes: image.bytes.length })
        continue
      }
      studioAssets?.forget(image.bytes)
    }
    const form = new FormData()
    form.set(
      'image',
      new Blob([new Uint8Array(image.bytes)], { type: image.mime }),
      `reference.${image.mime.split('/')[1]}`
    )
    const asset = await json<{ id: string }>(request, `${root}/assets`, auth, form, {
      operation: 'reference-upload',
      taskId: input.id
    })
    if (!/^[a-f0-9-]{32,64}$/.test(asset.id)) throw new Error('studio_invalid_result')
    studioAssets?.remember(image.bytes, asset.id)
    assetIds.push(asset.id)
  }
  const maskAssetId = input.mask ? assetIds.pop() : undefined
  const remote = { origin: new URL(root).origin, submissionId: input.id, ownerNode: route.ownerNode }
  // Persist the submission identity before POST. A lost response can only trigger
  // status lookup; it never triggers another billable generation request.
  signal?.throwIfAborted()
  accepted(remote)
  progress('queued')
  const submissionHeaders = new Headers(auth)
  submissionHeaders.set('Content-Type', 'application/json')
  submissionHeaders.set('Idempotency-Key', input.id)
  let initial: JobView | undefined
  if (beforeJobPost) await beforeJobPost(remote)
  signal?.throwIfAborted()
  try {
    initial = await json<JobView>(
      request,
      `${root}/jobs`,
      submissionHeaders,
      JSON.stringify({
        model: input.modelId,
        prompt: input.prompt,
        n: input.count,
        asset_ids: assetIds,
        ...(maskAssetId ? { mask_asset_id: maskAssetId } : {}),
        ...(chosenSize ? { size: chosenSize } : {}),
        ...(ratio ? { aspect_ratio: ratio } : {}),
        ...(quality ? { quality } : {}),
        ...(background ? { background } : {})
      }),
      { operation: 'job-submit', taskId: input.id }
    )
  } catch (error) {
    if (error instanceof Error && /^(?:studio_http_4\d\d|studio_model_price_not_configured)$/.test(error.message))
      throw error
    // The server may already own this task. Look up the same submission key.
  }
  return readStudioImages(provider, remote, originalRequest, initial, progress, studioAssets, signal, onConfirmed, {
    lostSubmission: !initial
  })
}

export async function readStudioImages(
  provider: ImageCanvasProvider,
  remote: CanvasRemoteJob,
  request: ImageFetch,
  initial?: JobView,
  progress: ImageCanvasProgress = () => {},
  studioAssets?: StudioAssets,
  signal?: AbortSignal,
  onConfirmed?: () => void | Promise<void>,
  recovery: { lostSubmission?: boolean; saveOwner?: (node: BusinessNode) => void } = {}
): Promise<Buffer[]> {
  const root = endpoint(provider, remote)
  const auth = headers(provider)
  const statusURL = `${root}/jobs/by-submission/${remote.submissionId}`
  const status = (get: ImageFetch) =>
    json<JobView>(get, statusURL, auth, undefined, {
      operation: 'job-status',
      taskId: remote.submissionId
    })
  if (!remote.ownerNode && recovery.saveOwner && isRoutableApiRequest(statusURL)) {
    initial = await locateMediaTask(
      request,
      statusURL,
      async (get) => {
        const view = await status(get)
        if (typeof view?.job?.state !== 'string' || !view.job.state.trim()) throw new Error('studio_invalid_result')
        return view
      },
      (node) => {
        remote.ownerNode = node
        recovery.saveOwner?.(node)
      }
    )
  }
  if (remote.ownerNode) {
    request = taskFetch(request, { ownerNode: remote.ownerNode })
    if (studioAssets?.forNode) studioAssets = studioAssets.forNode(remote.ownerNode)
  }
  const delays = recovery.lostSubmission ? [2000, 4000, 8000] : []
  const deadline = Date.now() + imageCanvasTimeout
  let view = initial
  let reportedRevision: string | undefined
  progress('queued')
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    if (!view) {
      try {
        view = await status(request)
        delays.length = 0
      } catch (error) {
        if (error instanceof ImageStudioRequestError && error.message === 'studio_http_404' && delays.length) {
          signal?.throwIfAborted()
          await new Promise((resolve) => setTimeout(resolve, delays.shift()))
          continue
        }
        if (error instanceof Error && /^studio_http_4\d\d$/.test(error.message)) throw error
        signal?.throwIfAborted()
        // Retry reads only. The generation POST above is never repeated.
        await new Promise((resolve) => setTimeout(resolve, 2000))
        continue
      }
    }
    if (view.job?.state) await onConfirmed?.()
    const snapshot = view.capability
    const revision =
      snapshot && typeof snapshot.revision === 'string' && /^[a-f0-9]{16,64}$/.test(snapshot.revision)
        ? snapshot.revision
        : undefined
    const capability =
      revision && revision !== reportedRevision && snapshot && Object.hasOwn(studioProtocols, snapshot.protocol)
        ? {
            protocol: studioProtocols[snapshot.protocol],
            capabilityRevision: revision,
            capabilitySource: 'server' as const
          }
        : undefined
    if (capability) reportedRevision = revision
    const server = serverDiagnostics(view)
    const report = (phase: ImageCanvasTaskPhase) => {
      if (server) progress(phase, capability, server)
      else progress(phase, capability)
    }
    if (view.job.state === 'succeeded') {
      if (!Array.isArray(view.assets) || !view.assets.length || view.assets.length > 4)
        throw new Error('studio_invalid_result')
      report('downloading')
      const downloads = await Promise.allSettled(
        view.assets.map(async (id, index) => {
          if (!/^[a-f0-9-]{32,64}$/.test(id)) throw new Error('studio_invalid_result')
          const bytes = await downloadStudioAsset(
            request,
            root,
            id,
            auth,
            (download) =>
              progress('downloading', undefined, undefined, {
                ...download,
                index: index + 1,
                count: view!.assets.length
              }),
            studioAssets?.downloads
          )
          studioAssets?.remember(bytes, id)
          return bytes
        })
      )
      const failed = downloads.find((result) => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
      return downloads.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
    }
    const failure = ['failed', 'cancelled', 'uncertain', 'storage_failed'].includes(view.job.state)
    if (failure) {
      report(
        ['preparing', 'generating', 'archiving'].includes(view.job.failed_stage || '')
          ? (view.job.failed_stage as ImageCanvasTaskPhase)
          : 'generating'
      )
      if (view.job.state === 'cancelled') throw new Error('studio_server_cancelled')
      if (server?.errorCode) throw new Error('studio_server_' + server.errorCode)
      throw new Error(view.job.state === 'failed' ? 'studio_generation_failed' : 'studio_result_pending')
    }
    if (!['queued', 'running', 'archiving'].includes(view.job.state)) throw new Error('studio_result_pending')
    report(view.job.state === 'running' ? 'generating' : view.job.state === 'archiving' ? 'archiving' : 'queued')
    await new Promise((resolve) => setTimeout(resolve, 2000))
    view = undefined
  }
  throw new Error('studio_result_pending')
}
