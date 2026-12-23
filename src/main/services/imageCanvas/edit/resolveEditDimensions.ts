import type {
  ImageCanvasCapabilities,
  ImageCanvasEditSubmitInput,
  ImageCanvasProtocol
} from '@shared/config/imageCanvas'
import type { FullEditStrategy } from '@shared/config/imageEditPrompts'

export function resolveEditDimensions(
  { width, height }: { width: number; height: number },
  preference: ImageCanvasEditSubmitInput['resolution'],
  caps: ImageCanvasCapabilities,
  protocol: ImageCanvasProtocol,
  strategy: FullEditStrategy,
  targetAspectRatio?: number
) {
  const follow = !preference || preference === 'follow'
  const desiredRatio = targetAspectRatio && targetAspectRatio > 0 ? targetAspectRatio : width / height
  const desired = follow ? Math.max(width, height) : parseInt(preference, 10) * 1024
  const exactSize = `${width}x${height}`
  const ranked = caps.dimensions.flatMap(({ size, ratio: aspectRatio, resolution }) => {
    const [w, h] = size.split('x').map(Number)
    const pixels = w > 0 && h > 0
    if (protocol === 'comfyui' && (!pixels || w % 8 || h % 8)) return []
    if (strategy === 'outpaint-mask' && size !== 'auto' && size !== exactSize) return []
    const [rw, rh] = pixels ? [w, h] : aspectRatio.split(':').map(Number)
    const matchesSource = w === width && h === height
    // Automatic native inpainting/outpainting can keep the source/extended frame on uncommon ratios.
    const auto = (strategy === 'native-mask' || strategy === 'outpaint-mask') && size === 'auto' && follow
    const exactOutpaint = strategy === 'outpaint-mask' && matchesSource
    const aspect = exactOutpaint
      ? 0
      : rw && rh
        ? Math.abs(Math.log(rw / rh / desiredRatio))
        : auto
          ? 0.02
          : Infinity
    const edge = resolution ? parseInt(resolution, 10) * 1024 : pixels ? Math.max(w, h) : 0
    const distance = exactOutpaint ? 0 : edge ? Math.abs(Math.log(edge / desired)) : Infinity
    const degraded =
      protocol === 'chat' ||
      aspect >= 0.02 ||
      (follow ? !matchesSource : resolution ? resolution !== preference : !edge || distance > Math.log(1.5))
    return [{ dimension: { size, aspectRatio, resolution, matchesSource, degraded }, aspect, distance }]
  })
  const best = ranked.sort((a, b) => a.aspect - b.aspect || a.distance - b.distance)[0]
  if (!best) throw new Error('image_dimensions_unsupported')
  return best.dimension
}
