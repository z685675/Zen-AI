import { loggerService } from '@logger'

const logger = loggerService.withContext('svgImageNormalizer')

const SVG_MEDIA_TYPE_PATTERN = /^image\/svg(\+xml)?$/i

export function isSvgImage(mediaType?: string, fileName?: string): boolean {
  if (mediaType && SVG_MEDIA_TYPE_PATTERN.test(mediaType.trim())) {
    return true
  }
  return Boolean(fileName && fileName.toLowerCase().endsWith('.svg'))
}

async function rasterizeSvgBase64ToPng(base64: string, maxEdge = 1600): Promise<string | null> {
  if (typeof Image === 'undefined' || typeof document === 'undefined') {
    return null
  }

  return await new Promise<string | null>((resolve) => {
    const img = new Image()
    let settled = false
    const finish = (value: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), 5000)

    img.onload = () => {
      try {
        const rawW = img.naturalWidth || img.width || 1024
        const rawH = img.naturalHeight || img.height || 1024
        const scale = Math.min(1, maxEdge / Math.max(rawW, rawH))
        const width = Math.max(1, Math.round(rawW * scale))
        const height = Math.max(1, Math.round(rawH * scale))
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          finish(null)
          return
        }
        ctx.drawImage(img, 0, 0, width, height)
        const dataUrl = canvas.toDataURL('image/png')
        const prefix = 'data:image/png;base64,'
        if (!dataUrl.startsWith(prefix) || dataUrl.length <= prefix.length) {
          finish(null)
          return
        }
        finish(dataUrl.slice(prefix.length))
      } catch {
        finish(null)
      }
    }
    img.onerror = () => finish(null)
    img.src = `data:image/svg+xml;base64,${base64}`
  })
}

/**
 * Vision APIs (OpenAI, Anthropic, Gemini) do not accept raw `image/svg+xml` payloads.
 * Rasterize SVG images to PNG in the renderer, or return `null` so callers exclude
 * unsupported SVG image parts instead of triggering upstream 500/502 errors.
 */
export async function normalizeVisionImagePayload(
  base64: string,
  mediaType?: string,
  fileName?: string
): Promise<{ base64: string; mediaType?: string } | null> {
  if (!isSvgImage(mediaType, fileName)) {
    return { base64, ...(mediaType ? { mediaType } : {}) }
  }
  const rasterized = await rasterizeSvgBase64ToPng(base64)
  if (!rasterized) {
    logger.warn('Failed to rasterize SVG image for vision model; excluding unsupported image/svg+xml payload', {
      fileName,
      mediaType
    })
    return null
  }
  return { base64: rasterized, mediaType: 'image/png' }
}
