import type {
  AudioCapabilities,
  AudioStreamChunkPayload,
  AudioStreamClientEvent,
  AudioStreamControlRequest,
  AudioStreamStartResponse,
  ManagedAudioPolishResponse,
  ManagedAudioTranscribeResponse,
  MicrophonePermissionStatus
} from '../managedAudio'

export interface ImageViewBounds {
  x: number
  y: number
  width: number
  height: number
}

export function imageViewBounds(value: ImageViewBounds): ImageViewBounds {
  if (
    !value ||
    ![value.x, value.y, value.width, value.height].every(Number.isFinite) ||
    value.width < 1 ||
    value.height < 1 ||
    value.x < 0 ||
    value.y < 0 ||
    value.width > 20000 ||
    value.height > 20000
  )
    throw new Error('invalid_image_view_bounds')
  return {
    x: Math.round(value.x),
    y: Math.round(value.y),
    width: Math.round(value.width),
    height: Math.round(value.height)
  }
}

export const MAX_IMAGE_REFERENCES = 16

export const imageCanvasProtocols = [
  'openai',
  'openai-json',
  'chat',
  'gemini',
  'seedream',
  'dashscope',
  'comfyui'
] as const
export type ImageCanvasProtocol = (typeof imageCanvasProtocols)[number]
// Four selected models, each generating up to four independently billed images.
export const imageCanvasMaxBatchTasks = 16
export type ImageCanvasExpansion = { top: number; right: number; bottom: number; left: number }
export type ImageCanvasDimension = { ratio: string; size: string; resolution?: '1K' | '2K' | '4K' }
export type ImageCanvasCapabilities = {
  dimensions: ImageCanvasDimension[]
  qualities: string[]
  backgrounds: string[]
  minReferences: number
  maxReferences: number
  maxImages: number
  source: 'builtin' | 'server' | 'custom'
  revision?: string
  supportsMask?: boolean
}
export type ImageCanvasModel = {
  id: string
  name: string
  protocol: ImageCanvasProtocol
  capabilities?: ImageCanvasCapabilities
  configuration?: ImageCanvasModelConfiguration
}
export type ImageCanvasProvider = {
  id: string
  name: string
  apiHost: string
  apiKey: string
  headers?: Record<string, string>
  models: ImageCanvasModel[]
  visionModels?: ImageCanvasVisionModel[]
  videoModels?: Array<{ id: string; name: string }>
}

export type LegacyImageRecord = {
  id: string
  prompt: string
  createdAt?: string
  assets: Array<{ name?: string; url?: string }>
}
export type ImageCanvasCatalog = Array<{ id: string; name: string; models: ImageCanvasModel[]; error?: string }>
export const imageCanvasVisionProtocols = ['chat', 'gemini'] as const
export type ImageCanvasVisionProtocol = (typeof imageCanvasVisionProtocols)[number]
export type ImageCanvasVisionModel = { id: string; name: string; protocol: ImageCanvasVisionProtocol }
export type ImageCanvasVisionCatalog = Array<{
  id: string
  name: string
  visionModels: ImageCanvasVisionModel[]
  managed?: boolean
}>
export type CanvasPoint = { x: number; y: number }
export type CanvasBox = CanvasPoint & { width: number; height: number }
export type DetectedImageElement = {
  id: string
  label: string
  description?: string
  text?: string
  suggestions?: string[]
  category: string
  box: CanvasBox
  confidence?: number
}
export type ImageElementAnalysisRequest = {
  providerId?: string
  modelId?: string
  forceRefresh?: boolean
  requestId?: string
} & ({ assetId: string; imageDataUrl?: never } | { assetId?: never; imageDataUrl: string })
export type ImageElementAnalysisResult = {
  requestId: string
  sourceDigest: string
  providerId: string
  modelId: string
  analysisVersion: number
  cached: boolean
  durationMs: number
  elements: DetectedImageElement[]
}
export type PromptEnhanceMedia = 'image' | 'video'
export type PromptEnhanceMode = 'text2img' | 'img2img' | 'describe' | 'text2video' | 'img2video'
export type ImagePromptEnhanceRequest = {
  requestId: string
  media: PromptEnhanceMedia
  prompt: string
  images?: string[]
  aspectRatio?: string
  durationSeconds?: number
  confirmThirdParty?: boolean
}
export type ImagePromptEnhanceResult = {
  requestId: string
  prompt: string
  mode: PromptEnhanceMode
  providerId: string
  providerName?: string
  modelId: string
  managed: boolean
  durationMs: number
}

const VISION_MODEL_PRIORITY: RegExp[] = [
  /^qwen3-vl-plus(?:[-_.]|$)/i,
  /^qwen3-vl-flash(?:[-_.]|$)/i,
  /^qwen2\.5-vl/i,
  /^glm-5v/i,
  /^glm-4\.6v/i,
  /^glm-4\.5v/i,
  /^glm-4v/i,
  /^doubao-seed.*vision/i,
  /^doubao-seed-1[.-]6/i,
  /^doubao-seed-2[.-]0/i,
  /^gemini-3-flash/i,
  /^gemini-2\.5-flash/i,
  /^gemini-3\.1-pro/i
]

export function selectDefaultVisionModel(
  catalog: ImageCanvasVisionCatalog
): { providerId: string; modelId: string } | undefined {
  let best: { providerId: string; modelId: string; rank: number } | undefined
  for (const provider of catalog) {
    for (const model of provider.visionModels) {
      const base = model.id.trim().toLowerCase().split('/').pop() || model.id.trim().toLowerCase()
      const idx = VISION_MODEL_PRIORITY.findIndex((pattern) => pattern.test(base))
      const rank = idx === -1 ? VISION_MODEL_PRIORITY.length : idx
      if (!best || rank < best.rank) {
        best = { providerId: provider.id, modelId: model.id, rank }
        if (rank === 0) return { providerId: best.providerId, modelId: best.modelId }
      }
    }
  }
  return best ? { providerId: best.providerId, modelId: best.modelId } : undefined
}
// Coordinates are fractions of the original dimensions. Radius is relative to the shorter edge.
export type CanvasAnnotationGeometry =
  | ({ type: 'box' } & CanvasBox)
  | { type: 'polygon'; points: CanvasPoint[] }
  | { type: 'stroke'; points: CanvasPoint[]; radius: number }
export type CanvasEditAnnotation = {
  number: number
  geometry: CanvasAnnotationGeometry
  color: string
  operation: 'markup' | 'erase' | 'selection'
  prompt?: string
  label?: string
  referenceDataUrl?: string
}
export type CanvasEditRestyle = {
  scope: 'whole' | 'selection'
  prompt?: string
  referenceDataUrl?: string
}
export type CanvasEditResize = { targetRatio: string } | { expansion: ImageCanvasExpansion }
export type ImageCanvasEditSubmitInput = {
  batchId: string
  targets: Array<{ taskId: string; providerId: string; modelId: string }>
  annotations: CanvasEditAnnotation[]
  prompt?: string
  restyle?: CanvasEditRestyle
  resize?: CanvasEditResize
  resolution?: 'follow' | '1K' | '2K' | '4K'
  protectOutside?: boolean
} & ({ sourceAssetId: string; sourceDataUrl?: never } | { sourceAssetId?: never; sourceDataUrl: string })
export type ImageCanvasTaskEditMeta = {
  strategy: 'native-mask' | 'visual-guide' | 'outpaint-mask' | 'reframe' | 'restyle'
  annotationCount: number
  protectOutside: boolean
}
export type ImageCanvasLocalRoot = { rootTaskId: string; assetId: string }

export type ImageCanvasRequest = {
  id: string
  providerId: string
  modelId: string
  prompt: string
  references: string[]
  size: string
  resolution?: '1K' | '2K' | '4K'
  aspectRatio?: string
  quality: string
  background: string
  count: number
  mask?: string
  expansion?: ImageCanvasExpansion
  batchId?: string
}
export type ImageCanvasTaskPhase =
  | 'preparing'
  | 'configuring'
  | 'uploading'
  | 'queued'
  | 'generating'
  | 'archiving'
  | 'downloading'
  | 'decoding'
  | 'saving'
export type ImageCanvasRequestFailure = {
  operation: 'bootstrap' | 'reference-upload' | 'job-submit' | 'job-status'
  endpoint: string
  method: 'GET' | 'POST'
  reason: 'timeout' | 'network' | 'http' | 'invalid-response' | 'response-too-large'
  errorName: string
  transportCode?: string
  httpStatus?: number
  timeoutMs: number
  durationMs: number
  attempt: number
}
export type ImageCanvasTaskDiagnostics = {
  protocol: ImageCanvasProtocol
  capabilityRevision: string
  capabilitySource: ImageCanvasCapabilities['source']
  attempts: number
  phaseDurationsMs: Partial<Record<ImageCanvasTaskPhase, number>>
  finishedAt?: string
  failedPhase?: ImageCanvasTaskPhase
  server?: ImageCanvasServerDiagnostics
  transport?: 'studio' | 'direct'
  generationSubmitted?: boolean
  requestFailure?: ImageCanvasRequestFailure
  downloads?: ImageCanvasDownloadProgress[]
}
export type ImageCanvasDownloadAttempt = {
  run?: number
  attempt: number
  offset: number
  transferredBytes: number
  durationMs: number
  headersMs?: number
  httpStatus?: number
  edgeRequestId?: string
  addressStrategy?: 'ipv4' | 'default'
  route?: 'nas-direct' | 'cloud-direct' | 'cloudflare'
  originNode?: 'nas' | 'cloud'
  policyVersion?: number
  reason?:
    | 'connect-timeout'
    | 'idle-timeout'
    | 'deadline'
    | 'http'
    | 'network'
    | 'invalid-response'
    | 'too-large'
    | 'integrity'
  transportCode?: string
}
export type ImageCanvasDownloadProgress = {
  assetId: string
  host?: string
  index: number
  count: number
  state: 'connecting' | 'downloading' | 'reconnecting' | 'completed' | 'paused'
  receivedBytes: number
  totalBytes?: number
  bytesPerSecond: number
  resumedBytes: number
  attempt: number
  history: ImageCanvasDownloadAttempt[]
}
export type ImageCanvasServerDiagnostics = {
  jobId: string
  phaseDurationsMs: Partial<Record<'queued' | 'relay' | 'archiving', number>>
  httpStatus?: number
  errorCode?: string
}
export type ImageCanvasProgress = (
  phase: ImageCanvasTaskPhase,
  capability?: Pick<ImageCanvasTaskDiagnostics, 'protocol' | 'capabilityRevision' | 'capabilitySource'>,
  server?: ImageCanvasServerDiagnostics,
  download?: ImageCanvasDownloadProgress
) => void
export type ImageCanvasTask = {
  importedLegacy?: boolean
  importedLocal?: boolean
  rootTaskId?: string
  parentTaskId?: string
  parentAssetId?: string
  batchIndex?: number
  displayPrompt?: string
  protectOutsideState?: 'applied' | 'skipped_mismatch'
  editMeta?: ImageCanvasTaskEditMeta
  outputSizes?: string[]
  id: string
  providerId: string
  modelId: string
  prompt: string
  createdAt: string
  status: 'running' | 'completed' | 'failed' | 'uncertain'
  assets: string[]
  error?: string
  recoverable?: boolean
  phase?: ImageCanvasTaskPhase
  diagnostics?: ImageCanvasTaskDiagnostics
  providerName?: string
  modelName?: string
  parameters?: Omit<ImageCanvasRequest, 'id' | 'providerId' | 'modelId' | 'prompt' | 'references' | 'mask'>
  referenceAssets?: string[]
  maskAsset?: string
  batchId?: string
}
export type ImageCanvasModelConfiguration = {
  protocol: ImageCanvasProtocol
  sizes: string[]
  ratios: string[]
  resolutions: Array<'1K' | '2K' | '4K'>
  qualities: string[]
  backgrounds: string[]
  minReferences: number
  maxReferences: number
  maxImages: number
  supportsMask?: boolean
  imageField?: 'image' | 'images'
  workflow?: string
}
// Items retain the individual requests, but pagination and total count whole
// submissions. All members of a batch are included together in one page.
export type ImageCanvasHistoryPage = { items: ImageCanvasTask[]; total: number; nextCursor?: string }
export type ImageCanvasAudioStartRequest = Readonly<{
  sessionId: string
  language?: string
}>
export type ImageCanvasAudioTranscribeRequest = Readonly<{
  audioBase64: string
  mimeType: string
  filename?: string
  language?: string
  requestId?: string
}>
export type ImageCanvasAudioPolishRequest = Readonly<{
  text: string
  language?: string
  requestId?: string
}>
export type ImageViewerOpenInput = Readonly<{
  src: string
  title?: string
}>
export type ImageViewerPayload = Readonly<{
  src: string
  title: string
  alwaysOnTop: boolean
}>
export type ImageCanvasBridge = {
  catalog: () => Promise<ImageCanvasCatalog>
  visionCatalog?: () => Promise<ImageCanvasVisionCatalog>
  analyzeElements?: (input: ImageElementAnalysisRequest) => Promise<ImageElementAnalysisResult>
  cancelAnalyzeElements?: (requestId?: string) => Promise<void>
  enhancePrompt?: (input: ImagePromptEnhanceRequest) => Promise<ImagePromptEnhanceResult>
  cancelEnhancePrompt?: (requestId: string) => Promise<void>
  audioCapabilities?: () => Promise<AudioCapabilities>
  requestMicrophonePermission?: () => Promise<MicrophonePermissionStatus>
  startAudioStream?: (input: ImageCanvasAudioStartRequest) => Promise<AudioStreamStartResponse>
  sendAudioStreamChunk?: (payload: AudioStreamChunkPayload) => void
  stopAudioStream?: (payload: AudioStreamControlRequest) => Promise<boolean>
  cancelAudioStream?: (payload: AudioStreamControlRequest) => Promise<boolean>
  onAudioStreamEvent?: (callback: (event: AudioStreamClientEvent) => void) => () => void
  transcribeAudio?: (input: ImageCanvasAudioTranscribeRequest) => Promise<ManagedAudioTranscribeResponse>
  cancelTranscribeAudio?: (requestId: string) => Promise<boolean>
  polishAudio?: (input: ImageCanvasAudioPolishRequest) => Promise<ManagedAudioPolishResponse>
  submit: (input: ImageCanvasRequest) => Promise<ImageCanvasTask>
  submitBatch?: (inputs: ImageCanvasRequest[]) => Promise<ImageCanvasTask[]>
  task: (id: string) => Promise<ImageCanvasTask | undefined>
  history: () => Promise<ImageCanvasTask[]>
  historyPage?: (cursor?: string, limit?: number) => Promise<ImageCanvasHistoryPage>
  submitEdit?: (input: ImageCanvasEditSubmitInput) => Promise<ImageCanvasTask[]>
  removeChain?: (rootTaskId: string) => Promise<void>
  importLocal?: (dataUrl: string) => Promise<ImageCanvasLocalRoot>
  versionTree?: (rootTaskId: string) => Promise<ImageCanvasTask[]>
  assetPreview?: (id: string, maxEdge: number) => Promise<string>
  asset: (id: string) => Promise<string>
  recover: (id: string, assetId?: string) => Promise<ImageCanvasTask>
  configure: (providerId: string, modelId: string, settings: ImageCanvasModelConfiguration | null) => Promise<void>
  remove: (id: string) => Promise<void>
  exportAsset: (id: string, action: 'save' | 'copy') => Promise<boolean>
  copyPrompt: (id: string) => Promise<void>
  openImageViewer?: (input: ImageViewerOpenInput) => Promise<boolean>
  viewerGetPayload?: () => Promise<ImageViewerPayload | null>
  onViewerPayload?: (callback: (payload: ImageViewerPayload) => void) => () => void
  viewerSetAlwaysOnTop?: (pinned: boolean) => Promise<boolean>
  viewerToggleMaximize?: () => Promise<boolean>
  viewerClose?: () => Promise<void>
  flush: (callback: () => Promise<void>) => () => void
  onAppearance: (callback: (appearance: ImageCanvasAppearance) => void) => () => void
}
export type ImageCanvasAppearance = {
  theme?: 'light' | 'dark'
  themePreset?: 'codex' | 'zen-paper'
  language?: string
  userFontFamily?: string
}
export type ImageCanvasOpen = ImageCanvasAppearance & {
  bounds: ImageViewBounds
  providers: ImageCanvasProvider[]
}

export const imageCanvasChannels = {
  control: 'image-canvas:control',
  catalog: 'image-canvas:catalog',
  visionCatalog: 'image-canvas:vision-catalog',
  analyzeElements: 'image-canvas:analyze-elements',
  cancelAnalyzeElements: 'image-canvas:cancel-analyze-elements',
  enhancePrompt: 'image-canvas:enhance-prompt',
  cancelEnhancePrompt: 'image-canvas:cancel-enhance-prompt',
  audioCapabilities: 'image-canvas:audio-capabilities',
  audioRequestMicPermission: 'image-canvas:audio-request-mic-permission',
  audioStreamStart: 'image-canvas:audio-stream-start',
  audioStreamChunk: 'image-canvas:audio-stream-chunk',
  audioStreamStop: 'image-canvas:audio-stream-stop',
  audioStreamCancel: 'image-canvas:audio-stream-cancel',
  audioStreamEvent: 'image-canvas:audio-stream-event',
  audioTranscribe: 'image-canvas:audio-transcribe',
  audioTranscribeCancel: 'image-canvas:audio-transcribe-cancel',
  audioPolish: 'image-canvas:audio-polish',
  submit: 'image-canvas:submit',
  submitBatch: 'image-canvas:submit-batch',
  task: 'image-canvas:task',
  history: 'image-canvas:history',
  historyPage: 'image-canvas:history-page',
  submitEdit: 'image-canvas:submit-edit',
  removeChain: 'image-canvas:remove-chain',
  importLocal: 'image-canvas:import-local',
  versionTree: 'image-canvas:version-tree',
  assetPreview: 'image-canvas:asset-preview',
  asset: 'image-canvas:asset',
  recover: 'image-canvas:recover',
  configure: 'image-canvas:configure',
  remove: 'image-canvas:remove',
  exportAsset: 'image-canvas:export',
  copyPrompt: 'image-canvas:copy-prompt',
  openImageViewer: 'image-canvas:open-image-viewer',
  viewerGetPayload: 'image-canvas:viewer-get-payload',
  viewerPayload: 'image-canvas:viewer-payload',
  viewerSetAlwaysOnTop: 'image-canvas:viewer-set-always-on-top',
  viewerToggleMaximize: 'image-canvas:viewer-toggle-maximize',
  viewerClose: 'image-canvas:viewer-close',
  appearance: 'image-canvas:appearance',
  flush: 'image-canvas:flush',
  flushed: 'image-canvas:flushed'
} as const
