import { copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { loggerService } from '@logger'
import {
  type ImageCanvasAppearance,
  type ImageCanvasAudioPolishRequest,
  type ImageCanvasAudioStartRequest,
  type ImageCanvasAudioTranscribeRequest,
  type ImageCanvasCatalog,
  imageCanvasChannels as channels,
  imageCanvasMaxBatchTasks,
  type ImageCanvasModelConfiguration,
  type ImageCanvasOpen,
  imageCanvasProtocols,
  type ImageCanvasProvider,
  type ImageCanvasRequest,
  type ImageCanvasVisionCatalog,
  imageCanvasVisionProtocols,
  type ImageViewerOpenInput,
  type ImageViewerPayload,
  imageViewBounds,
  type LegacyImageRecord
} from '@shared/config/imageCanvas'
import { videoChannels, type VideoRequest } from '@shared/config/videoGeneration'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { IpcChannel } from '@shared/IpcChannel'
import type { AudioCapabilities, AudioStreamControlRequest, MicrophonePermissionStatus } from '@shared/managedAudio'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  net,
  screen,
  session,
  systemPreferences,
  WebContentsView
} from 'electron'

import { fetchPublicHttpsResult } from '../mcpServers/publicWebNetwork'
import { compileEditBatch, validateEditPhase } from './imageCanvas/edit/compileEditRequest'
import { pixelBlend } from './imageCanvas/edit/pixelBlend'
import { validateEditInput } from './imageCanvas/edit/validateEditInput'
import { canvasErrorCode } from './imageCanvas/errors'
import { importLegacyImages } from './imageCanvas/legacyImages'
import { ImageModelConfiguration } from './imageCanvas/ModelConfiguration'
import { decodeImage, type ImageFetch, validCanvasId } from './imageCanvas/protocol'
import { studioModels } from './imageCanvas/studio'
import { createStudioDownloadFetch } from './imageCanvas/studioTransport'
import { ImageCanvasTaskStore } from './imageCanvas/TaskStore'
import { videoCatalog, videoProvider } from './imageCanvas/videoCatalog'
import { VideoTasks } from './imageCanvas/VideoTasks'
import { VisionElementDetector } from './imageCanvas/vision/elementDetector'
import {
  normalizeEnhanceLanguage,
  validateEnhanceRequestId,
  VisionPromptEnhancer
} from './imageCanvas/vision/promptEnhancer'
import { polishManagedAudio } from './managedAudioPolish'
import { managedAudioStreamManager, type StreamOwner } from './managedAudioStream'
import { cancelManagedAudioTranscription, transcribeManagedAudio } from './managedAudioTranscription'
import { pendingAvailability } from './ModelAvailabilityService'
import { routeManagedFetch } from './modelTransport/apiFetch'

const logger = loggerService.withContext('ImageCanvas')
const CANVAS_AUDIO_GRANT_TTL_MS = 15_000
const MAX_FLOATING_VIEWER_WINDOWS = 8
const MAX_VIEWER_DATA_URL_CHARS = 32 * 1024 * 1024

function extractFirstAudioApiKey(rawKey?: string): string {
  if (!rawKey) return ''
  for (const part of rawKey.split(',')) {
    const trimmed = part.trim()
    if (trimmed && !/\s/.test(trimmed)) return trimmed
  }
  return ''
}
function normalizeLocalFileUrl(url: string): string {
  const base = url.split('#')[0].split('?')[0]
  if (process.platform === 'win32') {
    return base.replace(/^file:\/\/\/([a-z]):/i, (_, drive: string) => `file:///${drive.toUpperCase()}:`)
  }
  return base
}

function validateViewerImageDataUrl(src: string): string {
  if (typeof src !== 'string' || src.length > MAX_VIEWER_DATA_URL_CHARS) {
    throw new Error('invalid_image')
  }
  try {
    decodeImage(src)
    return src
  } catch {
    // Allow local raster reference images whose filename extension/MIME disagrees
    // with actual raster magic bytes (e.g. WeChat .jpg actually encoded as WebP/PNG),
    // while still strictly rejecting remote URLs, SVG, HTML, or malformed data URLs.
    const match = /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(src)
    if (!match) throw new Error('invalid_image')
    const compact = match[1].replace(/\s+/g, '')
    const bytes = Buffer.from(compact, 'base64')
    if (!bytes.length || bytes.length > 24 * 1024 * 1024) throw new Error('invalid_image')
    let actualMime: string | undefined
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      actualMime = 'image/png'
    } else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      actualMime = 'image/jpeg'
    } else if (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      actualMime = 'image/webp'
    } else if (
      bytes.length >= 6 &&
      (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')
    ) {
      actualMime = 'image/gif'
    } else if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
      actualMime = 'image/bmp'
    }
    if (!actualMime) throw new Error('invalid_image')
    return `data:${actualMime};base64,${bytes.toString('base64')}`
  }
}

function canvasAppearance(input: ImageCanvasAppearance = {}): Required<ImageCanvasAppearance> {
  return {
    theme: input.theme === 'dark' ? 'dark' : 'light',
    themePreset: input.themePreset === 'zen-paper' ? 'zen-paper' : 'codex',
    language: typeof input.language === 'string' ? input.language.slice(0, 20) : 'zh-CN',
    userFontFamily: typeof input.userFontFamily === 'string' ? input.userFontFamily.slice(0, 500) : ''
  }
}
let tasks: ImageCanvasTaskStore | undefined
let videos: VideoTasks | undefined

export class ImageCanvasService {
  private view?: WebContentsView
  private viewVisible = false
  private accountRevision = 0
  private audioGrantExpiresAt = 0
  private readonly activeCanvasTranscribeIds = new Set<string>()
  private readonly viewerWindows = new Map<number, { window: BrowserWindow; payload: ImageViewerPayload }>()
  private lastAppearance: Required<ImageCanvasAppearance> = canvasAppearance()
  private language = 'zh-CN'
  private providers: ImageCanvasProvider[] = []
  private closing?: Promise<void>
  private importing = Promise.resolve(0)
  private readonly page = join(__dirname, '../../resources/image-workbench/index.html')
  private configuration?: ImageModelConfiguration
  private readonly catalogs = new Map<string, { expires: number; value: Promise<ImageCanvasProvider> }>()
  private readonly downloadFetch: typeof fetch = createStudioDownloadFetch(
    (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
    (url) => session.defaultSession.resolveProxy(url)
  )
  private readonly apiRequest = routeManagedFetch(this.downloadFetch)
  private readonly vision = new VisionElementDetector(this.apiRequest)
  private readonly promptEnhancer = new VisionPromptEnhancer(this.apiRequest)
  private readonly request: ImageFetch = (input, init) => {
    if (init?.publicImageResult) {
      if (typeof input !== 'string' && !(input instanceof URL)) throw new Error('invalid_result_url')
      return fetchPublicHttpsResult(input, init.signal)
    }
    return this.apiRequest(input, init)
  }

  private isAuthorizedPageUrl(rawUrl?: string): boolean {
    if (!rawUrl) return false
    const actual = normalizeLocalFileUrl(rawUrl)
    const expected = normalizeLocalFileUrl(pathToFileURL(this.page).href)
    if (actual === expected) return true
    // Packaged apps may unpack resources/image-workbench into app.asar.unpacked.
    return actual.replace('/app.asar.unpacked/', '/app.asar/') === expected.replace('/app.asar.unpacked/', '/app.asar/')
  }

  private isAuthorizedLocalAssetUrl(rawUrl: string): boolean {
    const actual = normalizeLocalFileUrl(rawUrl).replace('/app.asar.unpacked/', '/app.asar/')
    const expectedDir = normalizeLocalFileUrl(pathToFileURL(join(this.page, '..')).href).replace(
      '/app.asar.unpacked/',
      '/app.asar/'
    )
    return actual.startsWith(expectedDir + '/')
  }

  constructor(private readonly window: BrowserWindow) {
    const authorized = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) =>
      this.view &&
      event.sender === this.view.webContents &&
      event.senderFrame === event.sender.mainFrame &&
      this.isAuthorizedPageUrl(event.senderFrame?.url)
    const authorizedViewer = (event: Electron.IpcMainInvokeEvent) => {
      const entry = this.viewerWindows.get(event.sender.id)
      const ok = Boolean(
        entry &&
          !entry.window.isDestroyed() &&
          event.sender === entry.window.webContents &&
          event.senderFrame === event.sender.mainFrame &&
          this.isAuthorizedPageUrl(event.senderFrame?.url)
      )
      if (!ok) {
        logger.warn('Rejected floating image viewer IPC', {
          senderId: event.sender.id,
          knownViewer: Boolean(entry),
          sameContents: Boolean(entry && event.sender === entry.window.webContents),
          sameMainFrame: event.senderFrame === event.sender.mainFrame,
          frameUrl: event.senderFrame?.url?.split('#')[0],
          expectedUrl: pathToFileURL(this.page).href
        })
      }
      return ok
    }
    const handle = (channel: string, handler: (input: any) => unknown) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (event, input) => {
        if (!authorized(event)) throw new Error('invalid_canvas_sender')
        try {
          const result = handler(input)
          return result instanceof Promise
            ? result.catch((error) => {
                throw new Error(canvasErrorCode(error))
              })
            : result
        } catch (error) {
          throw new Error(canvasErrorCode(error))
        }
      })
    }
    const handleViewer = (
      channel: string,
      handler: (entry: { window: BrowserWindow; payload: ImageViewerPayload }, input: any) => unknown
    ) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (event, input) => {
        if (!authorizedViewer(event)) throw new Error('invalid_canvas_sender')
        const entry = this.viewerWindows.get(event.sender.id)
        if (!entry || entry.window.isDestroyed()) throw new Error('invalid_canvas_sender')
        try {
          const result = handler(entry, input)
          return result instanceof Promise
            ? result.catch((error) => {
                throw new Error(canvasErrorCode(error))
              })
            : result
        } catch (error) {
          throw new Error(canvasErrorCode(error))
        }
      })
    }
    const copyPrompt = (prompt?: string) => {
      if (!prompt?.trim()) throw new Error('prompt_unavailable')
      clipboard.writeText(prompt)
    }
    handle(channels.catalog, () => {
      this.catalogs.clear()
      return this.catalog()
    })
    handle(channels.visionCatalog, () => this.visionCatalog())
    handle(channels.analyzeElements, (input: unknown) =>
      this.vision.analyze(this.providers, this.store(), input, this.language)
    )
    handle(channels.cancelAnalyzeElements, (requestId: unknown) => {
      if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128)) {
        throw new Error('vision_invalid_request')
      }
      this.vision.cancel(requestId?.trim())
    })
    handle(channels.enhancePrompt, (input: unknown) =>
      this.promptEnhancer.enhance(this.providers, input, normalizeEnhanceLanguage(this.language))
    )
    handle(channels.cancelEnhancePrompt, (requestId: unknown) => {
      this.promptEnhancer.cancel(validateEnhanceRequestId(requestId))
    })
    handle(channels.audioCapabilities, (): AudioCapabilities => {
      const gw = this.resolveManagedAudioGateway()
      return {
        streamingEnabled: Boolean(gw),
        maxDurationSeconds: 60,
        maxBatchBytes: 25 * 1024 * 1024
      }
    })
    handle(channels.audioRequestMicPermission, async (): Promise<MicrophonePermissionStatus> => {
      if (!this.viewVisible || this.closing) return 'denied'
      if (process.platform === 'darwin' && typeof systemPreferences?.getMediaAccessStatus === 'function') {
        const current = systemPreferences.getMediaAccessStatus('microphone')
        if (current === 'granted') {
          this.issueAudioGrant()
          return 'granted'
        }
        if (current === 'not-determined') {
          const granted = await systemPreferences.askForMediaAccess('microphone')
          if (!granted || !this.viewVisible || this.closing) return 'denied'
          this.issueAudioGrant()
          return 'granted'
        }
        return current === 'restricted' ? 'restricted' : 'denied'
      }
      this.issueAudioGrant()
      return 'granted'
    })
    handle(channels.audioStreamStart, (input: ImageCanvasAudioStartRequest) => {
      if (!this.viewVisible || this.closing || !this.view || this.view.webContents.isDestroyed()) {
        return { ok: false, code: 'invalid_request', message: 'Canvas view is not active' }
      }
      const gw = this.resolveManagedAudioGateway()
      if (!gw) {
        return { ok: false, code: 'audio_stream_not_configured', cacheUnavailable: true }
      }
      if (!input || typeof input !== 'object' || typeof input.sessionId !== 'string') {
        return { ok: false, code: 'invalid_request' }
      }
      this.issueAudioGrant()
      const wc = this.view.webContents
      if (typeof wc.once === 'function') {
        managedAudioStreamManager.attachWebContentsLifecycle(wc)
      }
      const frameGeneration = managedAudioStreamManager.getFrameGeneration(wc.id)
      return managedAudioStreamManager.start(
        {
          sessionId: input.sessionId,
          baseURL: gw.baseURL,
          apiKey: gw.apiKey,
          language: typeof input.language === 'string' ? input.language : undefined,
          accountRevision: this.accountRevision
        },
        { webContentsId: wc.id, frameGeneration },
        (streamEvent) => {
          if (!wc.isDestroyed()) {
            wc.send(channels.audioStreamEvent, streamEvent)
          }
        }
      )
    })
    handle(channels.audioStreamStop, (payload: AudioStreamControlRequest) => {
      if (!this.view || !payload || typeof payload !== 'object' || typeof payload.sessionId !== 'string') return false
      const wc = this.view.webContents
      return managedAudioStreamManager.stop({
        sessionId: payload.sessionId,
        webContentsId: wc.id,
        frameGeneration: managedAudioStreamManager.getFrameGeneration(wc.id),
        accountRevision: this.accountRevision
      })
    })
    handle(channels.audioStreamCancel, (payload: AudioStreamControlRequest) => {
      if (!this.view || !payload || typeof payload !== 'object' || typeof payload.sessionId !== 'string') return false
      const wc = this.view.webContents
      return managedAudioStreamManager.cancel({
        sessionId: payload.sessionId,
        webContentsId: wc.id,
        frameGeneration: managedAudioStreamManager.getFrameGeneration(wc.id),
        accountRevision: this.accountRevision
      })
    })
    handle(channels.audioTranscribe, async (input: ImageCanvasAudioTranscribeRequest) => {
      if (!this.view || this.view.webContents.isDestroyed()) return { status: 'invalid' }
      const gw = this.resolveManagedAudioGateway()
      if (!gw) return { status: 'not_configured' }
      if (!input || typeof input !== 'object') return { status: 'invalid' }
      const ownerKey = `canvas:${this.view.webContents.id}`
      const reqId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : undefined
      if (reqId) this.activeCanvasTranscribeIds.add(reqId)
      try {
        return await transcribeManagedAudio(
          {
            baseURL: gw.baseURL,
            apiKey: gw.apiKey,
            audioBase64: input.audioBase64,
            mimeType: input.mimeType,
            filename: input.filename,
            language: input.language,
            ...(reqId ? { requestId: reqId } : {})
          },
          { fetcher: this.apiRequest, ownerKey }
        )
      } finally {
        if (reqId) this.activeCanvasTranscribeIds.delete(reqId)
      }
    })
    handle(channels.audioTranscribeCancel, (requestId: unknown) => {
      if (!this.view || typeof requestId !== 'string' || !requestId.trim()) return false
      const id = requestId.trim()
      this.activeCanvasTranscribeIds.delete(id)
      return cancelManagedAudioTranscription(id, `canvas:${this.view.webContents.id}`)
    })
    handle(channels.audioPolish, async (input: ImageCanvasAudioPolishRequest) => {
      if (!this.view || this.view.webContents.isDestroyed()) return { status: 'invalid' }
      const gw = this.resolveManagedAudioGateway()
      if (!gw) return { status: 'not_configured', cacheUnavailable: true }
      if (!input || typeof input !== 'object' || typeof input.text !== 'string') return { status: 'invalid' }
      return polishManagedAudio(
        {
          baseURL: gw.baseURL,
          apiKey: gw.apiKey,
          text: input.text,
          language: typeof input.language === 'string' ? input.language : this.language,
          ...(typeof input.requestId === 'string' && input.requestId.trim()
            ? { requestId: input.requestId.trim() }
            : {})
        },
        { fetcher: this.apiRequest }
      )
    })
    handle(channels.submit, async (input: ImageCanvasRequest) => {
      const provider = await this.readyProvider(input?.providerId)
      return this.store().submit(provider, input)
    })
    handle(channels.submitBatch, async (inputs: ImageCanvasRequest[]) => {
      if (!Array.isArray(inputs) || inputs.length < 2 || inputs.length > imageCanvasMaxBatchTasks)
        throw new Error('invalid_request')
      const providers = await Promise.all(inputs.map((input) => this.readyProvider(input?.providerId)))
      return this.store().submitBatch(providers, inputs)
    })
    handle(channels.task, (id) => this.store().task(this.validId(id)))
    handle(channels.history, () => this.store().history())
    handle(channels.historyPage, (input) => this.store().historyPage(input?.cursor, input?.limit))
    handle(channels.removeChain, (id) => this.store().removeChain(this.validId(id)))
    handle(channels.submitEdit, async (value: unknown) => {
      validateEditPhase(value)
      const edit = await validateEditInput(value, this.providers)
      const providers = await Promise.all(
        [...new Set(edit.targets.map((t) => t.providerId))].map((id) => this.readyProvider(id))
      )
      const store = this.store()
      const entries = await compileEditBatch(store, providers, edit, this.language)
      return store.submitCompiledBatch(entries)
    })
    handle(channels.importLocal, (dataUrl) => {
      decodeImage(dataUrl)
      return this.store().importLocalImage(dataUrl)
    })
    handle(channels.versionTree, (id) => this.store().versionTree(this.validId(id)))
    handle(channels.assetPreview, (input) => {
      const id = this.validId(input?.id)
      const edge = input.maxEdge
      if (!Number.isInteger(edge) || edge < 256 || edge > 1024 || Object.keys(input).length !== 2)
        throw new Error('invalid_preview_size')
      return this.store().assetPreview(id, edge)
    })
    handle(channels.asset, (id) => this.store().asset(this.validId(id)))
    handle(channels.recover, (input) => {
      const id = this.validId(typeof input === 'string' ? input : input?.id)
      const assetId = input?.assetId === undefined ? undefined : this.validId(input.assetId)
      const task = this.store().task(id)
      const provider = this.providers.find((provider) => provider.id === task?.providerId)
      if (!provider) throw new Error('provider_unavailable')
      return this.store().recover(provider, id, assetId)
    })
    handle(channels.remove, (id) => this.store().remove(this.validId(id)))
    handle(channels.copyPrompt, (id) => copyPrompt(this.store().task(this.validId(id))?.prompt))
    handle(videoChannels.catalog, () => videoCatalog(this.providers))
    handle(videoChannels.history, () => this.videoStore().history())
    handle(videoChannels.submit, async (input: VideoRequest) => {
      this.validId(input?.id)
      const previous = this.providers.find((item) => item.id === input.providerId)
      if (!previous) throw new Error('model_unavailable')
      await pendingAvailability(previous)
      const provider = this.providers.find((item) => item.id === input.providerId)
      if (!provider || provider.apiHost !== previous.apiHost || provider.apiKey !== previous.apiKey)
        throw new Error('video_capability_changed')
      const current = videoProvider(provider)
      if (current.invalidKey) throw new Error('video_key_invalid')
      if (!current.models.some((model) => model.id === input.modelId)) throw new Error('video_capability_changed')
      return this.videoStore().submit(provider, input)
    })
    handle(videoChannels.recover, (value) => {
      const id = this.validId(value)
      const task = this.videoStore()
        .history()
        .find((task) => task.id === id)
      const provider = this.providers.find((provider) => provider.id === task?.providerId)
      if (!provider) throw new Error('provider_unavailable')
      return this.videoStore().recover(provider, id)
    })
    handle(videoChannels.preview, (id) => this.videoStore().preview(this.validId(id)))
    handle(videoChannels.remove, (id) => this.videoStore().remove(this.validId(id)))
    handle(videoChannels.copyPrompt, (id) => copyPrompt(this.videoStore().prompt(this.validId(id))))
    handle(videoChannels.save, async (value) => {
      const id = this.validId(value)
      const source = this.videoStore().file(id)
      const target = await dialog.showSaveDialog(this.window, {
        defaultPath: `Zen-AI-${id}.mp4`,
        filters: [{ name: 'MP4', extensions: ['mp4'] }]
      })
      if (target.canceled || !target.filePath) return false
      await copyFile(source, target.filePath)
      return true
    })
    handle(
      channels.configure,
      (input: { providerId: string; modelId: string; settings: ImageCanvasModelConfiguration | null }) => {
        const provider = this.providers.find((item) => item.id === input?.providerId)
        if (!provider) throw new Error('provider_unavailable')
        if (isZenManagedApiHost(provider.apiHost)) throw new Error('server_managed_capabilities')
        this.config().configure(provider, input.modelId, input.settings)
        this.catalogs.clear()
      }
    )
    handle(channels.exportAsset, async (input: { id: string; action: string }) => {
      const data = await this.store().asset(this.validId(input?.id))
      if (input.action === 'copy') {
        clipboard.writeImage(nativeImage.createFromDataURL(data))
        return true
      }
      if (input.action !== 'save') throw new Error('invalid_export_action')
      const result = await dialog.showSaveDialog(this.window, {
        defaultPath: `Zen-AI-${input.id}.png`,
        filters: [{ name: 'PNG', extensions: ['png'] }]
      })
      if (result.canceled || !result.filePath) return false
      const image = nativeImage.createFromDataURL(data)
      if (image.isEmpty()) throw new Error('invalid_result_image')
      await writeFile(result.filePath, image.toPNG())
      return true
    })
    handle(channels.openImageViewer, (input: ImageViewerOpenInput) => this.openFloatingImageViewer(input))
    handleViewer(channels.viewerGetPayload, (entry) => entry.payload)
    handleViewer(channels.viewerSetAlwaysOnTop, (entry, pinned: unknown) => {
      const next = Boolean(pinned)
      entry.window.setAlwaysOnTop(next, next ? 'floating' : 'normal')
      entry.payload = { ...entry.payload, alwaysOnTop: next }
      return next
    })
    handleViewer(channels.viewerToggleMaximize, (entry) => {
      if (entry.window.isMaximized()) {
        entry.window.unmaximize()
        return false
      }
      entry.window.maximize()
      return true
    })
    handleViewer(channels.viewerClose, (entry) => {
      if (!entry.window.isDestroyed()) entry.window.close()
    })
    const handleAudioStreamChunk = (event: Electron.IpcMainEvent, payload: unknown) => {
      if (!authorized(event) || !this.view) return
      if (!payload || typeof payload !== 'object') return
      const raw = payload as { sessionId?: unknown }
      if (typeof raw.sessionId !== 'string') return
      const wc = this.view.webContents
      const owner: StreamOwner = {
        sessionId: raw.sessionId,
        webContentsId: wc.id,
        frameGeneration: managedAudioStreamManager.getFrameGeneration(wc.id),
        accountRevision: this.accountRevision
      }
      managedAudioStreamManager.sendChunk(payload, owner)
    }
    ipcMain.on(channels.audioStreamChunk, handleAudioStreamChunk)
    // Install before the first page is opened; unauthenticated frames cannot acknowledge a flush.
    const acknowledgeFlush = (event: Electron.IpcMainEvent) => {
      if (authorized(event)) this.resolveFlush?.()
    }
    ipcMain.on(channels.flushed, acknowledgeFlush)
    window.once('closed', () => {
      this.viewVisible = false
      this.revokeAudioGrantAndCancel()
      this.promptEnhancer.cancelAll()
      this.closeAllViewers()
      ipcMain.off(channels.flushed, acknowledgeFlush)
      ipcMain.off(channels.audioStreamChunk, handleAudioStreamChunk)
      this.resolveFlush?.()
      this.view?.webContents.close()
      this.view = undefined
    })
  }

  private closeAllViewers(): void {
    for (const [id, entry] of [...this.viewerWindows]) {
      this.viewerWindows.delete(id)
      if (!entry.window.isDestroyed()) entry.window.close()
    }
  }

  private async openFloatingImageViewer(input: ImageViewerOpenInput): Promise<boolean> {
    if (!input || typeof input.src !== 'string' || input.src.length > MAX_VIEWER_DATA_URL_CHARS) {
      throw new Error('invalid_image')
    }
    // Strict data-URL raster validation (rejects http/https/file/svg/malformed payloads)
    const normalizedSrc = validateViewerImageDataUrl(input.src)
    const title =
      typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : 'Preview'

    // Enforce bounded floating viewer window pool by retiring the oldest window first
    while (this.viewerWindows.size >= MAX_FLOATING_VIEWER_WINDOWS) {
      const oldest = this.viewerWindows.entries().next().value
      if (!oldest) break
      this.viewerWindows.delete(oldest[0])
      if (!oldest[1].window.isDestroyed()) oldest[1].window.close()
    }

    // Compute natural aspect-ratio-aware bounds positioned cleanly on the active display
    let workArea = { x: 80, y: 60, width: 1280, height: 800 }
    try {
      const parentBounds =
        typeof this.window.getBounds === 'function' && !this.window.isDestroyed()
          ? this.window.getBounds()
          : workArea
      const display = screen?.getDisplayMatching?.(parentBounds) ?? screen?.getPrimaryDisplay?.()
      if (display?.workArea) workArea = display.workArea
    } catch {
      /* Fallback to default workArea when running under minimal mocks. */
    }

    let imgW = 860
    let imgH = 660
    try {
      const size = nativeImage?.createFromDataURL?.(normalizedSrc)?.getSize?.()
      if (size && size.width > 0 && size.height > 0) {
        imgW = size.width
        imgH = size.height
      }
    } catch {
      /* Keep default aspect ratio if nativeImage is mocked. */
    }

    const maxW = Math.min(1080, Math.max(480, Math.round(workArea.width * 0.78)))
    const maxH = Math.min(820, Math.max(380, Math.round(workArea.height * 0.8)))
    const chromeH = 82
    const scale = Math.min((maxW - 40) / imgW, (maxH - chromeH - 24) / imgH, 1)
    const width = Math.max(460, Math.min(maxW, Math.round(imgW * scale) + 40))
    const height = Math.max(360, Math.min(maxH, Math.round(imgH * scale) + chromeH + 24))
    const cascade = (this.viewerWindows.size % 6) * 28
    const x = Math.round(workArea.x + Math.max(20, (workArea.width - width) / 2) + cascade)
    const y = Math.round(workArea.y + Math.max(20, (workArea.height - height) / 2) + cascade)

    const isolated = session.fromPartition('persist:zen-image-canvas')
    const viewer = new BrowserWindow({
      width,
      height,
      x,
      y,
      minWidth: 340,
      minHeight: 280,
      frame: false,
      title,
      resizable: true,
      movable: true,
      maximizable: true,
      minimizable: true,
      alwaysOnTop: false,
      show: false,
      backgroundColor: this.lastAppearance.theme === 'dark' ? '#141517' : '#f8f9fa',
      webPreferences: {
        session: isolated,
        preload: join(__dirname, '../preload/imageCanvas.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true
      }
    })

    const wcId = viewer.webContents.id
    const payload: ImageViewerPayload = { src: normalizedSrc, title, alwaysOnTop: false }
    this.viewerWindows.set(wcId, {
      window: viewer,
      payload
    })

    const pushPayload = () => {
      const entry = this.viewerWindows.get(wcId)
      if (!entry || entry.window.isDestroyed() || entry.window.webContents.isDestroyed()) return
      entry.window.webContents.send(channels.viewerPayload, entry.payload)
    }

    viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    viewer.webContents.on('will-navigate', (event) => event.preventDefault())
    viewer.webContents.on('will-redirect', (event) => event.preventDefault())
    viewer.webContents.on('preload-error', (_event, preloadPath, error) => {
      logger.error('Floating image viewer preload failed', { preloadPath, error: error?.message ?? String(error) })
    })
    viewer.webContents.on('did-fail-load', (_event, code, desc) => {
      logger.warn('Floating image viewer failed to load', { code, desc })
    })
    viewer.webContents.on('did-finish-load', pushPayload)
    viewer.once('ready-to-show', () => {
      if (!viewer.isDestroyed()) viewer.show()
    })
    viewer.once('closed', () => {
      this.viewerWindows.delete(wcId)
    })

    const { userFontFamily: fontFamily, ...appearance } = this.lastAppearance
    await viewer.webContents.loadFile(this.page, {
      hash: new URLSearchParams({
        mode: 'viewer',
        ...appearance,
        fontFamily,
        os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux'
      }).toString()
    })
    pushPayload()
    if (!viewer.isDestroyed() && !viewer.isVisible?.()) {
      viewer.show()
    }
    return true
  }

  private resolveFlush?: () => void

  private issueAudioGrant(): void {
    this.audioGrantExpiresAt = Date.now() + CANVAS_AUDIO_GRANT_TTL_MS
  }

  private revokeAudioGrantAndCancel(): void {
    this.audioGrantExpiresAt = 0
    const wcId = this.view?.webContents?.id
    if (typeof wcId === 'number') {
      managedAudioStreamManager.cancelAllForWebContents(wcId)
      const ownerKey = `canvas:${wcId}`
      for (const reqId of this.activeCanvasTranscribeIds) {
        cancelManagedAudioTranscription(reqId, ownerKey)
      }
    }
    this.activeCanvasTranscribeIds.clear()
  }

  private resolveManagedAudioGateway(): { baseURL: string; apiKey: string } | null {
    for (const provider of this.providers) {
      const baseURL = provider.apiHost?.trim()
      const apiKey = extractFirstAudioApiKey(provider.apiKey)
      if (!baseURL || !apiKey) continue
      if (isZenManagedApiHost(baseURL) && /^https:\/\//i.test(baseURL)) {
        return { baseURL, apiKey }
      }
    }
    return null
  }

  private validId(id: unknown): string {
    if (!validCanvasId(id)) throw new Error('invalid_id')
    return id
  }

  private store(): ImageCanvasTaskStore {
    tasks ??= new ImageCanvasTaskStore(join(app.getPath('userData'), 'Data', 'image-canvas'), this.request, pixelBlend)
    return tasks
  }

  private videoStore(): VideoTasks {
    videos ??= new VideoTasks(join(app.getPath('userData'), 'Data', 'video-workbench'), this.apiRequest)
    return videos
  }

  importLegacy(
    records: LegacyImageRecord[],
    readStoredFile: (name: string, maxBytes: number) => Promise<Buffer>
  ): Promise<number> {
    const operation = this.importing
      .catch(() => 0)
      .then(() => importLegacyImages(this.store(), records, readStoredFile))
    this.importing = operation
    return operation
  }

  private config(): ImageModelConfiguration {
    this.configuration ??= new ImageModelConfiguration(join(app.getPath('userData'), 'Data', 'image-canvas'))
    return this.configuration
  }

  private async readyProvider(id: string): Promise<ImageCanvasProvider> {
    const provider = this.providers.find((item) => item.id === id)
    if (!provider) throw new Error('provider_unavailable')
    if (!isZenManagedApiHost(provider.apiHost)) return this.config().apply(provider)
    const cache = this.catalogs.get(id)
    if (cache && cache.expires > Date.now()) return cache.value
    const value = studioModels(structuredClone(provider), this.request).then((models) => ({ ...provider, models }))
    this.catalogs.set(id, { expires: Date.now() + 30_000, value })
    try {
      return await value
    } catch (error) {
      this.catalogs.delete(id)
      throw error
    }
  }

  private async catalog(): Promise<ImageCanvasCatalog> {
    return Promise.all(
      this.providers
        .filter((provider) => provider.models.length)
        .map(async (provider) => {
          try {
            const { id, name, models } = await this.readyProvider(provider.id)
            return { id, name, models }
          } catch (error) {
            const message = error instanceof Error ? error.message : ''
            return {
              id: provider.id,
              name: provider.name,
              models: [],
              error: /^(?:studio_upgrade_required|studio_http_\d{3}|provider_key_missing)$/.test(message)
                ? message
                : 'catalog_unavailable'
            }
          }
        })
    )
  }

  private visionCatalog(): ImageCanvasVisionCatalog {
    return this.providers
      .filter((provider) => {
        const managed = isZenManagedApiHost(provider.apiHost) && Boolean(provider.apiKey.trim())
        return managed || Boolean(provider.visionModels?.length)
      })
      .map((provider) => {
        const managed = isZenManagedApiHost(provider.apiHost) && Boolean(provider.apiKey.trim())
        return {
          id: provider.id,
          name: provider.name,
          ...(managed ? { managed: true } : {}),
          visionModels: (provider.visionModels ?? []).map(({ id, name, protocol }) => ({ id, name, protocol }))
        }
      })
  }

  sync(input: ImageCanvasProvider[]): void {
    if (!Array.isArray(input) || input.length > 300) throw new Error('invalid_providers')
    for (const provider of input) {
      if (
        !provider ||
        typeof provider.id !== 'string' ||
        provider.id.length > 300 ||
        typeof provider.name !== 'string' ||
        provider.name.length > 500 ||
        typeof provider.apiHost !== 'string' ||
        provider.apiHost.length > 4000 ||
        typeof provider.apiKey !== 'string' ||
        provider.apiKey.length > 64000 ||
        !Array.isArray(provider.models) ||
        provider.models.length > 2000 ||
        (provider.videoModels !== undefined &&
          (!Array.isArray(provider.videoModels) ||
            provider.videoModels.length > 2000 ||
            provider.videoModels.some(
              (model) =>
                !model ||
                typeof model.id !== 'string' ||
                !model.id.trim() ||
                model.id.length > 1024 ||
                typeof model.name !== 'string' ||
                model.name.length > 500
            ))) ||
        (provider.visionModels !== undefined &&
          (!Array.isArray(provider.visionModels) ||
            provider.visionModels.length > 2000 ||
            provider.visionModels.some(
              (model) =>
                !model ||
                typeof model.id !== 'string' ||
                !model.id.trim() ||
                model.id.length > 300 ||
                typeof model.name !== 'string' ||
                model.name.length > 500 ||
                !imageCanvasVisionProtocols.includes(model.protocol)
            ))) ||
        provider.models.some(
          (model) =>
            !model ||
            typeof model.id !== 'string' ||
            model.id.length > 300 ||
            typeof model.name !== 'string' ||
            !imageCanvasProtocols.includes(model.protocol)
        ) ||
        (provider.headers &&
          (typeof provider.headers !== 'object' ||
            Object.entries(provider.headers).some(
              ([key, value]) =>
                !/^[\w-]{1,100}$/.test(key) || typeof value !== 'string' || value.length > 8000 || /[\r\n]/.test(value)
            )))
      )
        throw new Error('invalid_provider')
      const url = new URL(provider.apiHost.replace(/#$/, ''))
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error('invalid_provider_url')
    }
    // The renderer supplies configured identities, never trusted capability data.
    this.providers = input.map((provider) => ({
      ...structuredClone(provider),
      models: provider.models.map(({ id, name, protocol }) => ({ id, name, protocol })),
      ...(provider.visionModels
        ? { visionModels: provider.visionModels.map(({ id, name, protocol }) => ({ id, name, protocol })) }
        : {})
    }))
    this.accountRevision++
    this.revokeAudioGrantAndCancel()
    this.catalogs.clear()
    this.vision.clearCache()
    this.promptEnhancer.cancelAll()
    try {
      if (videos || this.providers.some((provider) => provider.videoModels?.length))
        this.videoStore().resume(this.providers)
    } catch {
      logger.error('Could not load video history')
    }
    this.view?.webContents.send(channels.flush)
  }

  async open(input: ImageCanvasOpen): Promise<{ ok: boolean }> {
    try {
      await this.close()
      this.sync(input.providers)
      this.store()
      const isolated = session.fromPartition('persist:zen-image-canvas')
      const isAuthorizedCanvasAudioContents = (webContents: Electron.WebContents | null | undefined) =>
        Boolean(
          webContents &&
            this.view &&
            webContents === this.view.webContents &&
            !webContents.isDestroyed() &&
            this.viewVisible &&
            !this.closing &&
            Date.now() <= this.audioGrantExpiresAt &&
            this.isAuthorizedPageUrl(webContents.mainFrame?.url)
        )
      // Strengthened S1 dual permission handlers (Electron 40.8.0):
      // 1) setPermissionRequestHandler inspects details.mediaTypes === ['audio'], isMainFrame !== false, exact local URL
      isolated.setPermissionRequestHandler((webContents, permission, callback, details) => {
        const reqUrl = typeof details?.requestingUrl === 'string' ? details.requestingUrl : ''
        const isMainFrame = (details as { isMainFrame?: unknown } | undefined)?.isMainFrame
        const mediaTypes = (details as { mediaTypes?: unknown } | undefined)?.mediaTypes
        const audioOnly =
          Array.isArray(mediaTypes) && mediaTypes.length === 1 && mediaTypes[0] === 'audio'
        const allowed =
          permission === 'media' &&
          audioOnly &&
          isMainFrame !== false &&
          this.isAuthorizedPageUrl(reqUrl) &&
          isAuthorizedCanvasAudioContents(webContents)
        callback(allowed)
      })
      // 2) setPermissionCheckHandler inspects singular details.mediaType === 'audio' and local origin
      isolated.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
        const mediaType = (details as { mediaType?: unknown } | undefined)?.mediaType
        const isMainFrame = (details as { isMainFrame?: unknown } | undefined)?.isMainFrame
        const originAllowed =
          !requestingOrigin || requestingOrigin === 'file://' || requestingOrigin === 'null'
        return (
          permission === 'media' &&
          mediaType === 'audio' &&
          isMainFrame !== false &&
          originAllowed &&
          isAuthorizedCanvasAudioContents(webContents)
        )
      })
      // The page has no reason to access the network. Generation goes through main.
      isolated.webRequest.onBeforeRequest((details, callback) => {
        const local = this.isAuthorizedLocalAssetUrl(details.url)
        callback({ cancel: !local && !/^(?:data|blob):/.test(details.url) })
      })
      const view = new WebContentsView({
        webPreferences: {
          session: isolated,
          preload: join(__dirname, '../preload/imageCanvas.js'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true
        }
      })
      this.view = view
      this.viewVisible = false
      view.setVisible(false)
      view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      view.webContents.on('will-navigate', (event) => {
        event.preventDefault()
        this.revokeAudioGrantAndCancel()
      })
      view.webContents.on('will-redirect', (event) => event.preventDefault())
      view.webContents.on('before-input-event', (event, input) => {
        const primaryModifier =
          process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta
        if (input.type !== 'keyDown' || input.code !== 'KeyB' || !primaryModifier || input.alt || input.shift) return
        event.preventDefault()
        if (!input.isAutoRepeat && !this.window.isDestroyed()) {
          this.window.webContents.send(IpcChannel.Windows_ToggleSidebar)
        }
      })
      this.resize(input.bounds)
      const resolvedAppearance = canvasAppearance(input)
      this.lastAppearance = resolvedAppearance
      const { userFontFamily: fontFamily, ...appearance } = resolvedAppearance
      this.language = appearance.language
      await view.webContents.loadFile(this.page, {
        hash: new URLSearchParams({
          ...appearance,
          fontFamily,
          os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux'
        }).toString()
      })
      if (this.window.isDestroyed() || this.view !== view) return { ok: false }
      this.window.contentView.addChildView(view)
      return { ok: true }
    } catch (error) {
      logger.error(
        'Could not open local image canvas',
        error instanceof Error ? error : new Error('canvas_open_failed')
      )
      await this.close()
      return { ok: false }
    }
  }

  resize(input: ImageCanvasOpen['bounds']): void {
    const bounds = imageViewBounds(input)
    const zoom = this.window.webContents.getZoomFactor()
    this.view?.setBounds({
      x: Math.round(bounds.x * zoom),
      y: Math.round(bounds.y * zoom),
      width: Math.round(bounds.width * zoom),
      height: Math.round(bounds.height * zoom)
    })
  }

  setVisible(visible: boolean): void {
    if (typeof visible === 'boolean') {
      this.viewVisible = visible
      if (!visible) this.revokeAudioGrantAndCancel()
      this.view?.setVisible(visible)
    }
  }

  setAppearance(input: ImageCanvasAppearance): void {
    if (!input || typeof input !== 'object') return
    const appearance = canvasAppearance(input)
    this.lastAppearance = appearance
    this.language = appearance.language
    const view = this.view
    if (view && !view.webContents.isDestroyed()) {
      view.webContents.send(channels.appearance, appearance)
    }
    for (const entry of this.viewerWindows.values()) {
      if (!entry.window.isDestroyed() && !entry.window.webContents.isDestroyed()) {
        entry.window.webContents.send(channels.appearance, appearance)
      }
    }
  }

  async close(): Promise<void> {
    this.viewVisible = false
    this.revokeAudioGrantAndCancel()
    this.vision.cancel()
    this.promptEnhancer.cancelAll()
    if (this.closing) return this.closing
    const view = this.view
    if (!view) return
    view.setVisible(false)
    this.closing = (async () => {
      if (!view.webContents.isDestroyed()) {
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, 1500)
          this.resolveFlush = () => {
            clearTimeout(timeout)
            resolve()
          }
          view.webContents.send(channels.flush)
        })
        this.resolveFlush = undefined
        if (!this.window.isDestroyed()) this.window.contentView.removeChildView(view)
        view.webContents.close()
      }
      if (this.view === view) this.view = undefined
    })()
    try {
      await this.closing
    } finally {
      this.closing = undefined
    }
  }
}
