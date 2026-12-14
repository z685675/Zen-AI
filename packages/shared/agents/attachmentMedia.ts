import { audioExts, MB, spatialModelExts, videoExts } from '../config/constant'
import { getAgentInputModalities } from '../modelCapabilities'

const nativeVideoExts = ['.mp4', '.mov', '.webm']
export const agentMediaExts = [...audioExts, ...nativeVideoExts]
export const AGENT_MEDIA_MAX_BYTES = 60 * MB

function normalizeExtension(ext: string) {
  return '.' + ext.toLowerCase().replace(/^\./, '')
}

export const isSpatialModelExtension = (ext: string) => spatialModelExts.includes(normalizeExtension(ext))
export const isMediaExtension = (ext: string) =>
  audioExts.includes(normalizeExtension(ext)) || videoExts.includes(normalizeExtension(ext))

export function getAgentMediaIssue<T extends { ext: string; size: number }>(
  files: readonly T[],
  endpoint: string | undefined,
  declared?: string[],
  options?: { allowGatewayAudio?: boolean }
) {
  const modalities = getAgentInputModalities(endpoint, declared)
  for (const file of files) {
    const ext = normalizeExtension(file.ext)
    if (!isMediaExtension(ext)) continue
    if (!agentMediaExts.includes(ext)) return { kind: 'format' as const, file }
    if (file.size > AGENT_MEDIA_MAX_BYTES) return { kind: 'size' as const, file }
    const modality = audioExts.includes(ext) ? 'audio' : 'video'
    if (modality === 'audio' && options?.allowGatewayAudio) continue
    if (endpoint !== 'gemini' || !modalities.includes(modality)) return { kind: 'model' as const, modality, file }
  }
  return undefined
}
