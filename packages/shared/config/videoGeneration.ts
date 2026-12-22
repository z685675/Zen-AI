import type { VideoDeclaration, VideoMode } from './videoProfile'

export const videoRatios = ['16:9', '9:16', '1:1', '21:9', '3:4', 'adaptive'] as const
export type VideoRatio = (typeof videoRatios)[number]
export const videoResolutions = [480, 720, 1080, 2160] as const
export const videoEndpointType = 'openai-video'
export const videoSizePattern = /^[1-9]\d{0,4}x[1-9]\d{0,4}$/

type VideoEndpointDeclaration = {
  id: string
  endpoint_type?: string
  supported_endpoint_types?: readonly string[]
}

export function isVideoOnlyEndpointModel(model: VideoEndpointDeclaration): boolean {
  return (
    model.endpoint_type === videoEndpointType ||
    (!model.endpoint_type &&
      !!model.supported_endpoint_types?.length &&
      model.supported_endpoint_types.every((endpoint) => endpoint === videoEndpointType))
  )
}

export function isVideoEndpointModel(model: VideoEndpointDeclaration): boolean {
  if (model.endpoint_type === videoEndpointType || model.supported_endpoint_types?.includes(videoEndpointType))
    return true
  if (model.endpoint_type && !['openai', 'openai-response'].includes(model.endpoint_type)) return false
  // Older gateway versions don't advertise video. Model settings can mark any alias explicitly.
  return /(?:^|[/:._-])(?:seedance|sora|veo|kling|vidu|hailuo|t2v|i2v)(?:$|[._-]|\d)|(?:^|[/:._-])(?:grok-imagine-video|wan\d*(?:\.\d+)?-video|minimax-h\d+)(?:$|[._-])/i.test(
    model.id
  )
}

export type VideoModel = {
  id: string
  name: string
  video?: VideoDeclaration
  blocked?: 'video_key_invalid' | 'model_unavailable'
}
export type VideoCatalog = Array<{
  id: string
  name: string
  models: VideoModel[]
  sourceId?: string
  invalidKey?: boolean
}>
export type VideoRequest = {
  id: string
  providerId: string
  modelId: string
  prompt: string
  size?: string
  resolution?: string
  seconds?: number
  firstFrame?: string
  sourceId?: string
  spec_id?: string
  mode?: VideoMode
  ratio?: string
  duration?: number
}
export type VideoDownloadProgress = { receivedBytes: number; totalBytes?: number }
export type VideoTask = Pick<
  VideoRequest,
  'id' | 'providerId' | 'modelId' | 'prompt' | 'size' | 'resolution' | 'seconds'
> & {
  createdAt: string
  status: 'submitting' | 'queued' | 'running' | 'downloading' | 'completed' | 'failed' | 'uncertain'
  recoverable: boolean
  readyToDownload?: boolean
  download?: VideoDownloadProgress
  error?: string
}
export type VideoBridge = {
  catalog: () => Promise<VideoCatalog>
  history: () => Promise<VideoTask[]>
  submit: (input: VideoRequest) => Promise<VideoTask>
  recover: (id: string) => Promise<void>
  preview: (id: string) => Promise<Uint8Array>
  save: (id: string) => Promise<boolean>
  copyPrompt: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
}

export const videoChannels = {
  catalog: 'video-workbench:catalog',
  history: 'video-workbench:history',
  submit: 'video-workbench:submit',
  recover: 'video-workbench:recover',
  preview: 'video-workbench:preview',
  save: 'video-workbench:save',
  copyPrompt: 'video-workbench:copy-prompt',
  remove: 'video-workbench:remove'
} as const
