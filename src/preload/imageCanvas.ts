import {
  type ImageCanvasAppearance,
  type ImageCanvasBridge,
  imageCanvasChannels as channels,
  type ImageViewerPayload
} from '@shared/config/imageCanvas'
import { type VideoBridge, videoChannels } from '@shared/config/videoGeneration'
import type { AudioStreamClientEvent } from '@shared/managedAudio'
import { contextBridge, ipcRenderer } from 'electron'

// This preload belongs exclusively to the bundled, local canvas. No desktop API,
// filesystem paths, arbitrary HTTP requests, provider URLs or API keys are exposed.
const bridge: ImageCanvasBridge = {
  catalog: () => ipcRenderer.invoke(channels.catalog),
  visionCatalog: () => ipcRenderer.invoke(channels.visionCatalog),
  analyzeElements: (input) => ipcRenderer.invoke(channels.analyzeElements, input),
  cancelAnalyzeElements: (requestId) => ipcRenderer.invoke(channels.cancelAnalyzeElements, requestId),
  enhancePrompt: (input) => ipcRenderer.invoke(channels.enhancePrompt, input),
  cancelEnhancePrompt: (requestId) => ipcRenderer.invoke(channels.cancelEnhancePrompt, requestId),
  audioCapabilities: () => ipcRenderer.invoke(channels.audioCapabilities),
  requestMicrophonePermission: () => ipcRenderer.invoke(channels.audioRequestMicPermission),
  startAudioStream: (input) => ipcRenderer.invoke(channels.audioStreamStart, input),
  sendAudioStreamChunk: (payload) => ipcRenderer.send(channels.audioStreamChunk, payload),
  stopAudioStream: (payload) => ipcRenderer.invoke(channels.audioStreamStop, payload),
  cancelAudioStream: (payload) => ipcRenderer.invoke(channels.audioStreamCancel, payload),
  onAudioStreamEvent: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, event: AudioStreamClientEvent) => callback(event)
    ipcRenderer.on(channels.audioStreamEvent, listener)
    return () => ipcRenderer.removeListener(channels.audioStreamEvent, listener)
  },
  transcribeAudio: (input) => ipcRenderer.invoke(channels.audioTranscribe, input),
  cancelTranscribeAudio: (requestId) => ipcRenderer.invoke(channels.audioTranscribeCancel, requestId),
  polishAudio: (input) => ipcRenderer.invoke(channels.audioPolish, input),
  submit: (input) => ipcRenderer.invoke(channels.submit, input),
  submitBatch: (inputs) => ipcRenderer.invoke(channels.submitBatch, inputs),
  task: (id) => ipcRenderer.invoke(channels.task, id),
  history: () => ipcRenderer.invoke(channels.history),
  historyPage: (cursor, limit) => ipcRenderer.invoke(channels.historyPage, { cursor, limit }),
  submitEdit: (input) => ipcRenderer.invoke(channels.submitEdit, input),
  removeChain: (rootTaskId) => ipcRenderer.invoke(channels.removeChain, rootTaskId),
  importLocal: (dataUrl) => ipcRenderer.invoke(channels.importLocal, dataUrl),
  versionTree: (rootTaskId) => ipcRenderer.invoke(channels.versionTree, rootTaskId),
  assetPreview: (id, maxEdge) => ipcRenderer.invoke(channels.assetPreview, { id, maxEdge }),
  asset: (id) => ipcRenderer.invoke(channels.asset, id),
  recover: (id, assetId) => ipcRenderer.invoke(channels.recover, assetId ? { id, assetId } : id),
  configure: (providerId, modelId, settings) =>
    ipcRenderer.invoke(channels.configure, { providerId, modelId, settings }),
  remove: (id) => ipcRenderer.invoke(channels.remove, id),
  exportAsset: (id, action) => ipcRenderer.invoke(channels.exportAsset, { id, action }),
  copyPrompt: (id) => ipcRenderer.invoke(channels.copyPrompt, id),
  openImageViewer: (input) => ipcRenderer.invoke(channels.openImageViewer, input),
  viewerGetPayload: () => ipcRenderer.invoke(channels.viewerGetPayload),
  onViewerPayload: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: ImageViewerPayload) => callback(payload)
    ipcRenderer.on(channels.viewerPayload, listener)
    return () => ipcRenderer.removeListener(channels.viewerPayload, listener)
  },
  viewerSetAlwaysOnTop: (pinned) => ipcRenderer.invoke(channels.viewerSetAlwaysOnTop, pinned),
  viewerToggleMaximize: () => ipcRenderer.invoke(channels.viewerToggleMaximize),
  viewerClose: () => ipcRenderer.invoke(channels.viewerClose),
  onAppearance: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, appearance: ImageCanvasAppearance) => callback(appearance)
    ipcRenderer.on(channels.appearance, listener)
    return () => ipcRenderer.removeListener(channels.appearance, listener)
  },
  flush: (callback) => {
    const listener = async () => {
      await callback()
      ipcRenderer.send(channels.flushed)
    }
    ipcRenderer.on(channels.flush, listener)
    return () => ipcRenderer.removeListener(channels.flush, listener)
  }
}
contextBridge.exposeInMainWorld('imageCanvas', bridge)

const video: VideoBridge = {
  catalog: () => ipcRenderer.invoke(videoChannels.catalog),
  history: () => ipcRenderer.invoke(videoChannels.history),
  submit: (input) => ipcRenderer.invoke(videoChannels.submit, input),
  recover: (id) => ipcRenderer.invoke(videoChannels.recover, id),
  preview: (id) => ipcRenderer.invoke(videoChannels.preview, id),
  save: (id) => ipcRenderer.invoke(videoChannels.save, id),
  copyPrompt: (id) => ipcRenderer.invoke(videoChannels.copyPrompt, id),
  remove: (id) => ipcRenderer.invoke(videoChannels.remove, id)
}
contextBridge.exposeInMainWorld('videoWorkbench', video)
