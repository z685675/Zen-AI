import { createHash, randomUUID } from 'node:crypto'

import {
  type ImageCanvasProvider,
  type ImageElementAnalysisRequest,
  type ImageElementAnalysisResult,
  selectDefaultVisionModel
} from '@shared/config/imageCanvas'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { discardResponseBody } from '@shared/modelTransport'
import sharp from 'sharp'

import { decodeImage, validCanvasId } from '../protocol'
import {
  extractVisionText,
  parseDetectedElements,
  sanitizeDetectedElements,
  VISION_ELEMENT_SYSTEM_PROMPT,
  VISION_ELEMENT_USER_PROMPT
} from './parseElements'
import {
  buildVisionRequest,
  extractVisionApiKey,
  VISION_ANALYSIS_VERSION,
  VISION_JPEG_QUALITY,
  VISION_MAX_EDGE,
  VISION_MAX_RESPONSE_BYTES,
  VISION_TIMEOUT_MS
} from './visionProtocols'

export type VisionSourceReader = {
  sourceBuffer: (assetId: string) => Buffer
}

export type VisionDetectorOptions = {
  timeoutMs?: number
  maxResponseBytes?: number
  cacheTtlMs?: number
  maxCacheEntries?: number
}

type CachedEntry = {
  expiresAt: number
  value: Omit<ImageElementAnalysisResult, 'requestId' | 'cached'>
}

type InFlightEntry = {
  promise: Promise<Omit<ImageElementAnalysisResult, 'requestId' | 'cached'>>
  abort: AbortController
  waiters: Map<string, (err: Error) => void>
}

const ALLOWED_REQUEST_KEYS = new Set([
  'providerId',
  'modelId',
  'assetId',
  'imageDataUrl',
  'forceRefresh',
  'requestId'
])

function validateAnalysisInput(raw: unknown): ImageElementAnalysisRequest & { requestId: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('vision_invalid_request')
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) throw new Error('vision_invalid_request')
  }
  let providerId: string | undefined
  if (record.providerId !== undefined) {
    if (typeof record.providerId !== 'string' || !record.providerId.trim() || record.providerId.trim().length > 300) {
      throw new Error('vision_invalid_request')
    }
    providerId = record.providerId.trim()
  }
  let modelId: string | undefined
  if (record.modelId !== undefined) {
    if (typeof record.modelId !== 'string' || !record.modelId.trim() || record.modelId.trim().length > 300) {
      throw new Error('vision_invalid_request')
    }
    modelId = record.modelId.trim()
  }
  if (Boolean(providerId) !== Boolean(modelId)) {
    throw new Error('vision_invalid_request')
  }
  const hasAssetId = record.assetId !== undefined
  const hasImageDataUrl = record.imageDataUrl !== undefined
  if (hasAssetId === hasImageDataUrl) throw new Error('vision_invalid_request')
  if (hasAssetId && !validCanvasId(record.assetId)) throw new Error('vision_invalid_request')
  if (hasImageDataUrl && (typeof record.imageDataUrl !== 'string' || !record.imageDataUrl.trim())) {
    throw new Error('vision_invalid_request')
  }
  if (record.forceRefresh !== undefined && typeof record.forceRefresh !== 'boolean') {
    throw new Error('vision_invalid_request')
  }
  let requestId: string
  if (record.requestId !== undefined) {
    if (typeof record.requestId !== 'string' || !record.requestId.trim() || record.requestId.length > 128) {
      throw new Error('vision_invalid_request')
    }
    requestId = record.requestId.trim()
  } else {
    requestId = randomUUID()
  }

  return hasAssetId
    ? {
        ...(providerId ? { providerId } : {}),
        ...(modelId ? { modelId } : {}),
        assetId: record.assetId as string,
        forceRefresh: record.forceRefresh as boolean | undefined,
        requestId
      }
    : {
        ...(providerId ? { providerId } : {}),
        ...(modelId ? { modelId } : {}),
        imageDataUrl: record.imageDataUrl as string,
        forceRefresh: record.forceRefresh as boolean | undefined,
        requestId
      }
}

function tryExtractApiKey(apiKey: string): string | undefined {
  try {
    return extractVisionApiKey(apiKey)
  } catch {
    return undefined
  }
}

function resolveManagedVisionEndpoint(apiHost: string): string {
  let endpoint: URL
  try {
    endpoint = new URL('/v1/vision/elements', apiHost.replace(/#$/, ''))
  } catch {
    throw new Error('invalid_provider_url')
  }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error('invalid_provider_url')
  }
  return endpoint.href
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const lengthHeader = Number(response.headers.get('content-length'))
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    await discardResponseBody(response)
    throw new Error('vision_response_too_large')
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new Error('vision_response_too_large')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.byteLength > maxBytes) throw new Error('vision_response_too_large')
  return buffer.toString('utf8')
}

export class VisionElementDetector {
  private readonly resultCache = new Map<string, CachedEntry>()
  private readonly inFlightRequests = new Map<string, InFlightEntry>()
  private readonly timeoutMs: number
  private readonly maxResponseBytes: number
  private readonly cacheTtlMs: number
  private readonly maxCacheEntries: number

  constructor(
    private readonly request: typeof fetch,
    options: VisionDetectorOptions = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? VISION_TIMEOUT_MS
    this.maxResponseBytes = options.maxResponseBytes ?? VISION_MAX_RESPONSE_BYTES
    this.cacheTtlMs = options.cacheTtlMs ?? 30 * 60 * 1000
    this.maxCacheEntries = options.maxCacheEntries ?? 32
  }

  private getCached(key: string): Omit<ImageElementAnalysisResult, 'requestId' | 'cached'> | undefined {
    const entry = this.resultCache.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.resultCache.delete(key)
      return undefined
    }
    // Refresh LRU order.
    this.resultCache.delete(key)
    this.resultCache.set(key, entry)
    return entry.value
  }

  private setCached(key: string, value: Omit<ImageElementAnalysisResult, 'requestId' | 'cached'>): void {
    if (this.resultCache.has(key)) this.resultCache.delete(key)
    while (this.resultCache.size >= this.maxCacheEntries) {
      const oldest = this.resultCache.keys().next().value
      if (oldest === undefined) break
      this.resultCache.delete(oldest)
    }
    this.resultCache.set(key, { expiresAt: Date.now() + this.cacheTtlMs, value })
  }

  async analyze(
    providers: ImageCanvasProvider[],
    store: VisionSourceReader,
    rawInput: unknown,
    language = 'zh-CN'
  ): Promise<ImageElementAnalysisResult> {
    const input = validateAnalysisInput(rawInput)
    const lang = typeof language === 'string' && language.trim() ? language.trim().slice(0, 20) : 'zh-CN'

    const managedProvider = providers.find(
      (item) => isZenManagedApiHost(item.apiHost) && Boolean(tryExtractApiKey(item.apiKey))
    )

    let cacheKey: string
    let sourceBytes: Buffer
    let sourceDigest: string
    let runExecution: (signal: AbortSignal) => Promise<Omit<ImageElementAnalysisResult, 'requestId' | 'cached'>>

    if (managedProvider) {
      const token = extractVisionApiKey(managedProvider.apiKey)
      const endpoint = resolveManagedVisionEndpoint(managedProvider.apiHost)
      sourceBytes =
        input.assetId !== undefined ? store.sourceBuffer(input.assetId) : decodeImage(input.imageDataUrl).bytes
      sourceDigest = sha256(sourceBytes)
      const managedBinding = sha256(JSON.stringify({ id: managedProvider.id, endpoint, apiKey: token }))
      cacheKey = sha256(JSON.stringify(['managed', sourceDigest, managedBinding, lang, VISION_ANALYSIS_VERSION]))
      runExecution = (signal) =>
        this.executeManagedOnce(managedProvider, endpoint, token, lang, sourceBytes, sourceDigest, signal)
    } else {
      let provider: ImageCanvasProvider | undefined
      let model: NonNullable<ImageCanvasProvider['visionModels']>[number] | undefined
      if (input.providerId && input.modelId) {
        provider = providers.find((item) => item.id === input.providerId)
        model = provider?.visionModels?.find((item) => item.id === input.modelId)
      } else {
        const chosen = selectDefaultVisionModel(
          providers
            .filter((item) => item.visionModels?.length)
            .map((item) => ({
              id: item.id,
              name: item.name,
              visionModels: item.visionModels!
            }))
        )
        if (chosen) {
          provider = providers.find((item) => item.id === chosen.providerId)
          model = provider?.visionModels?.find((item) => item.id === chosen.modelId)
        }
      }
      if (!provider || !model) throw new Error('vision_model_unavailable')

      sourceBytes =
        input.assetId !== undefined ? store.sourceBuffer(input.assetId) : decodeImage(input.imageDataUrl).bytes
      sourceDigest = sha256(sourceBytes)
      const providerBinding = sha256(
        JSON.stringify({
          id: provider.id,
          apiHost: provider.apiHost,
          apiKey: provider.apiKey,
          headers: provider.headers ? Object.entries(provider.headers).sort(([a], [b]) => a.localeCompare(b)) : []
        })
      )
      cacheKey = sha256(
        JSON.stringify([sourceDigest, providerBinding, model.protocol, model.id, VISION_ANALYSIS_VERSION])
      )
      const resolvedProvider = provider
      const resolvedModel = model
      runExecution = (signal) => this.executeOnce(resolvedProvider, resolvedModel, sourceBytes, sourceDigest, signal)
    }

    // Always coalesce concurrent calls for the same key (even when forceRefresh is true)
    // so rapid double-clicks never trigger two paid POST requests.
    let inFlight = this.inFlightRequests.get(cacheKey)
    if (!inFlight && !input.forceRefresh) {
      const cached = this.getCached(cacheKey)
      if (cached) {
        return {
          ...cached,
          elements: structuredClone(cached.elements),
          requestId: input.requestId,
          cached: true
        }
      }
    }

    if (!inFlight) {
      const abort = new AbortController()
      const waiters = new Map<string, (err: Error) => void>()
      const promise = runExecution(abort.signal)
        .then((result) => {
          this.setCached(cacheKey, result)
          return result
        })
        .finally(() => {
          if (this.inFlightRequests.get(cacheKey)?.promise === promise) {
            this.inFlightRequests.delete(cacheKey)
          }
        })
      // Avoid unhandled rejection if all waiters cancel before the fetch settles.
      promise.catch(() => undefined)
      inFlight = { promise, abort, waiters }
      this.inFlightRequests.set(cacheKey, inFlight)
    }

    const waiterId = `${input.requestId}:${randomUUID()}`
    return new Promise<ImageElementAnalysisResult>((resolve, reject) => {
      inFlight!.waiters.set(waiterId, reject)
      inFlight!.promise.then(
        (result) => {
          if (!inFlight!.waiters.delete(waiterId)) return
          resolve({
            ...result,
            elements: structuredClone(result.elements),
            requestId: input.requestId,
            cached: false
          })
        },
        (error) => {
          if (!inFlight!.waiters.delete(waiterId)) return
          reject(error)
        }
      )
    })
  }

  private async prepareJpeg(sourceBytes: Buffer): Promise<Buffer> {
    return sharp(sourceBytes, { limitInputPixels: 100_000_000 })
      .rotate()
      .resize({
        width: VISION_MAX_EDGE,
        height: VISION_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true
      })
      .jpeg({ quality: VISION_JPEG_QUALITY })
      .toBuffer()
  }

  private async fetchWithTimeout(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    const requestController = new AbortController()
    let timedOut = false
    const onParentAbort = () => requestController.abort()
    signal.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      requestController.abort()
    }, this.timeoutMs)

    try {
      return await this.request(url, {
        ...init,
        redirect: 'error',
        credentials: 'omit',
        signal: requestController.signal
      })
    } catch {
      if (timedOut) throw new Error('vision_request_timeout')
      if (signal.aborted) throw new Error('vision_request_cancelled')
      throw new Error('vision_network_error')
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onParentAbort)
    }
  }

  private async executeManagedOnce(
    provider: ImageCanvasProvider,
    endpoint: string,
    token: string,
    language: string,
    sourceBytes: Buffer,
    sourceDigest: string,
    signal: AbortSignal
  ): Promise<Omit<ImageElementAnalysisResult, 'requestId' | 'cached'>> {
    const started = Date.now()
    const prepared = await this.prepareJpeg(sourceBytes)
    if (signal.aborted) throw new Error('vision_request_cancelled')

    const headers = new Headers({
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    })
    const response = await this.fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          image: `data:image/jpeg;base64,${prepared.toString('base64')}`,
          language
        })
      },
      signal
    )

    if (!response.ok) {
      let errCode = ''
      try {
        const rawErr = await readBoundedText(response, Math.min(this.maxResponseBytes, 64 * 1024))
        const parsedErr = JSON.parse(rawErr) as { error?: { code?: unknown } }
        if (typeof parsedErr?.error?.code === 'string') errCode = parsedErr.error.code.trim()
      } catch {
        // Ignore unreadable or oversized error payloads
      }
      if (response.status === 503 && errCode === 'vision_service_disabled') {
        throw new Error('vision_service_disabled')
      }
      if ((response.status === 503 && errCode === 'vision_service_not_configured') || response.status === 404) {
        throw new Error('vision_service_not_configured')
      }
      if (response.status === 413 || errCode === 'file_too_large') {
        throw new Error('vision_file_too_large')
      }
      if (errCode === 'vision_analysis_failed') {
        throw new Error('vision_analysis_failed')
      }
      throw new Error(`vision_http_${response.status}`)
    }

    const rawBody = await readBoundedText(response, this.maxResponseBytes)
    let payload: unknown
    try {
      payload = JSON.parse(rawBody)
    } catch {
      throw new Error('vision_response_invalid')
    }

    const elements = sanitizeDetectedElements(payload)
    if (!elements.length) throw new Error('vision_no_elements')

    const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
    const modelId =
      typeof record?.model === 'string' && record.model.trim()
        ? record.model.trim().slice(0, 128)
        : 'zen-managed-vision'

    return {
      sourceDigest,
      providerId: provider.id,
      modelId,
      analysisVersion: VISION_ANALYSIS_VERSION,
      durationMs: Math.max(0, Date.now() - started),
      elements
    }
  }

  private async executeOnce(
    provider: ImageCanvasProvider,
    model: NonNullable<ImageCanvasProvider['visionModels']>[number],
    sourceBytes: Buffer,
    sourceDigest: string,
    signal: AbortSignal
  ): Promise<Omit<ImageElementAnalysisResult, 'requestId' | 'cached'>> {
    const started = Date.now()
    const prepared = await this.prepareJpeg(sourceBytes)

    if (signal.aborted) throw new Error('vision_request_cancelled')

    const { url, init } = buildVisionRequest(
      provider,
      model,
      prepared.toString('base64'),
      VISION_ELEMENT_SYSTEM_PROMPT,
      VISION_ELEMENT_USER_PROMPT
    )

    const response = await this.fetchWithTimeout(url, init, signal)

    if (!response.ok) {
      await discardResponseBody(response)
      throw new Error(`vision_http_${response.status}`)
    }

    const rawBody = await readBoundedText(response, this.maxResponseBytes)
    let payload: unknown
    try {
      payload = JSON.parse(rawBody)
    } catch {
      throw new Error('vision_response_invalid')
    }

    const text = extractVisionText(model.protocol, payload)
    const elements = parseDetectedElements(text)
    if (!elements.length) throw new Error('vision_no_elements')

    return {
      sourceDigest,
      providerId: provider.id,
      modelId: model.id,
      analysisVersion: VISION_ANALYSIS_VERSION,
      durationMs: Math.max(0, Date.now() - started),
      elements
    }
  }

  cancel(requestId?: string): void {
    const cancelError = new Error('vision_request_cancelled')
    for (const [key, entry] of [...this.inFlightRequests.entries()]) {
      if (requestId) {
        const prefix = `${requestId}:`
        for (const [waiterId, rejectWaiter] of [...entry.waiters.entries()]) {
          if (waiterId.startsWith(prefix)) {
            entry.waiters.delete(waiterId)
            rejectWaiter(cancelError)
          }
        }
        if (entry.waiters.size === 0) {
          this.inFlightRequests.delete(key)
          entry.abort.abort()
        }
      } else {
        for (const [waiterId, rejectWaiter] of [...entry.waiters.entries()]) {
          entry.waiters.delete(waiterId)
          rejectWaiter(cancelError)
        }
        this.inFlightRequests.delete(key)
        entry.abort.abort()
      }
    }
  }

  clearCache(): void {
    this.resultCache.clear()
    this.cancel()
  }
}
