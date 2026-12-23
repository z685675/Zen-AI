import type { DetectedImageElement } from '@shared/config/imageCanvas'

export type ElementVisualMeta = {
  thumbnail?: string
  colors: string[]
}

export const RECOLOR_PALETTE: readonly { hex: string; nameZh: string; nameEn: string }[] = [
  { hex: '#ffffff', nameZh: '纯净白', nameEn: 'Pure white' },
  { hex: '#1e293b', nameZh: '石墨黑', nameEn: 'Graphite black' },
  { hex: '#d4af37', nameZh: '香槟金', nameEn: 'Champagne gold' },
  { hex: '#ef4444', nameZh: '中国红', nameEn: 'Crimson red' },
  { hex: '#f97316', nameZh: '暖日橙', nameEn: 'Warm orange' },
  { hex: '#eab308', nameZh: '琥珀黄', nameEn: 'Amber yellow' },
  { hex: '#10b981', nameZh: '翡翠绿', nameEn: 'Emerald green' },
  { hex: '#38bdf8', nameZh: '晴空蓝', nameEn: 'Sky blue' },
  { hex: '#6366f1', nameZh: '星海靛', nameEn: 'Indigo blue' },
  { hex: '#ec4899', nameZh: '樱花粉', nameEn: 'Blossom pink' }
]

const DEFAULT_SUGGESTIONS_ZH: Record<string, readonly string[]> = {
  text: ['改为暖金色发光字', '改为极简无衬线字体', '增强文字清晰度与对比度', '移除文字并自然补全背景'],
  lighting: ['调成温馨暖黄光', '调成清爽冷白光', '增强灯光辉光与层次', '关闭灯光改为自然暗调'],
  furniture: ['换为原木温润材质', '改为现代极简浅灰款式', '增强表面质感与光影', '微调配色更协调'],
  decor: ['增强细节质感与光泽', '改为暖色调复古风格', '替换为更精致的款式', '柔化边缘光影'],
  person: ['提亮面部柔和光影', '更换简约高级感服装', '增强人物立体清晰度', '微调肤色更自然通透'],
  background: ['背景虚化突出主体', '换成暖金色日落氛围', '改为干净极简留白背景', '加深空间景深层次'],
  object: ['增强材质细节与反光', '更换高级哑光质感', '提亮主体受光面', '微调造型更精致'],
  other: ['增强细节与光影质感', '提亮局部光线', '调整为暖色调氛围', '优化材质真实感']
}

const DEFAULT_SUGGESTIONS_EN: Record<string, readonly string[]> = {
  text: ['Warm gold illuminated text', 'Clean modern sans-serif', 'Boost text clarity & contrast', 'Remove text cleanly'],
  lighting: ['Warm golden glow', 'Crisp cool white light', 'Enhance light bloom', 'Turn light off naturally'],
  furniture: ['Natural warm oak wood', 'Minimalist light gray style', 'Enhance material texture', 'Harmonize colors'],
  decor: ['Enhance texture & sheen', 'Warm vintage tone', 'Refined minimalist finish', 'Soften edge lighting'],
  person: ['Soften & brighten face light', 'Refined minimalist outfit', 'Enhance crisp portrait detail', 'Natural warm skin tone'],
  background: ['Soft bokeh background', 'Golden hour sunset mood', 'Clean minimalist backdrop', 'Add atmospheric depth'],
  object: ['Enhance material & specular', 'Matte anodized finish', 'Brighten key light', 'Refine crisp details'],
  other: ['Enhance texture & lighting', 'Brighten this region', 'Warmer atmospheric tone', 'Refine surface realism']
}

export function getElementSuggestions(element: DetectedImageElement, isEn: boolean): string[] {
  if (element.suggestions && element.suggestions.length > 0) {
    return element.suggestions
  }
  const map = isEn ? DEFAULT_SUGGESTIONS_EN : DEFAULT_SUGGESTIONS_ZH
  return [...(map[element.category] ?? map.other)]
}

function toHex(r: number, g: number, b: number): string {
  return (
    '#' +
    [r, g, b]
      .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0'))
      .join('')
  )
}

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  const dr = a[0] - b[0]
  const dg = a[1] - b[1]
  const db = a[2] - b[2]
  return Math.sqrt(dr * dr + dg * dg + db * db)
}

function extractDominantColors(ctx: CanvasRenderingContext2D, width: number, height: number): string[] {
  const data = ctx.getImageData(0, 0, width, height).data
  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>()
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    // Quantize into 24-step buckets so subtle noise groups cleanly
    const qr = Math.round(r / 24) * 24
    const qg = Math.round(g / 24) * 24
    const qb = Math.round(b / 24) * 24
    const key = `${qr},${qg},${qb}`
    const prev = buckets.get(key)
    if (prev) {
      prev.count += 1
      prev.r += r
      prev.g += g
      prev.b += b
    } else {
      buckets.set(key, { count: 1, r, g, b })
    }
  }
  const sorted = [...buckets.values()].sort((a, b) => b.count - a.count)
  const picked: Array<[number, number, number]> = []
  for (const item of sorted) {
    const avg: [number, number, number] = [item.r / item.count, item.g / item.count, item.b / item.count]
    if (picked.every((existing) => colorDistance(existing, avg) >= 48)) {
      picked.push(avg)
      if (picked.length >= 3) break
    }
  }
  if (!picked.length && sorted[0]) {
    const top = sorted[0]
    picked.push([top.r / top.count, top.g / top.count, top.b / top.count])
  }
  return picked.map(([r, g, b]) => toHex(r, g, b))
}

export async function extractElementVisuals(
  src: string,
  elements: DetectedImageElement[]
): Promise<Record<string, ElementVisualMeta>> {
  if (!src || !elements.length || typeof document === 'undefined' || typeof Image === 'undefined') {
    return {}
  }
  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const el = new Image()
    el.onload = () => resolve(el)
    el.onerror = () => resolve(null)
    el.src = src
  })
  if (!img || !img.naturalWidth || !img.naturalHeight) return {}

  const thumbCanvas = document.createElement('canvas')
  thumbCanvas.width = 96
  thumbCanvas.height = 96
  const thumbCtx = thumbCanvas.getContext('2d')

  const sampleCanvas = document.createElement('canvas')
  sampleCanvas.width = 24
  sampleCanvas.height = 24
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true })
  if (!thumbCtx || !sampleCtx) return {}

  const nw = img.naturalWidth
  const nh = img.naturalHeight
  const out: Record<string, ElementVisualMeta> = {}

  for (const item of elements) {
    const bx = Math.max(0, Math.min(nw - 1, item.box.x * nw))
    const by = Math.max(0, Math.min(nh - 1, item.box.y * nh))
    const bw = Math.max(1, Math.min(nw - bx, item.box.width * nw))
    const bh = Math.max(1, Math.min(nh - by, item.box.height * nh))

    // Square padded crop around the element for a crisp, recognizable card thumbnail
    const padSide = Math.max(bw, bh) * 1.24
    const cx = bx + bw / 2
    const cy = by + bh / 2
    const cropSize = Math.min(Math.max(nw, nh), Math.max(24, padSide))
    const sx = Math.max(0, Math.min(nw - Math.min(nw, cropSize), cx - cropSize / 2))
    const sy = Math.max(0, Math.min(nh - Math.min(nh, cropSize), cy - cropSize / 2))
    const sw = Math.min(nw - sx, cropSize)
    const sh = Math.min(nh - sy, cropSize)

    let thumbnail: string | undefined
    try {
      thumbCtx.clearRect(0, 0, 96, 96)
      thumbCtx.drawImage(img, sx, sy, sw, sh, 0, 0, 96, 96)
      thumbnail = thumbCanvas.toDataURL('image/jpeg', 0.82)
    } catch {
      thumbnail = undefined
    }

    let colors: string[] = []
    try {
      sampleCtx.clearRect(0, 0, 24, 24)
      sampleCtx.drawImage(img, bx, by, bw, bh, 0, 0, 24, 24)
      colors = extractDominantColors(sampleCtx, 24, 24)
    } catch {
      colors = []
    }

    out[item.id] = { thumbnail, colors }
  }
  return out
}

const RECOLOR_ZH_RE = /重新着色为\s*#[0-9a-fA-F]{6}（[^）]*），保留原有材质与自然光影/g
const RECOLOR_EN_RE = /Recolor to #[0-9a-fA-F]{6} \([^)]*\), preserving natural material texture and lighting/gi

export function upsertRecolorPrompt(current: string, hex: string | undefined, isEn: boolean): string {
  const cleaned = current
    .replace(RECOLOR_ZH_RE, '')
    .replace(RECOLOR_EN_RE, '')
    .replace(/^[，,;；\s]+|[，,;；\s]+$/g, '')
    .replace(/[，,;；]{2,}/g, isEn ? '; ' : '，')
    .trim()
  if (!hex) return cleaned
  const preset = RECOLOR_PALETTE.find((p) => p.hex.toLowerCase() === hex.toLowerCase())
  const colorLabel = preset ? (isEn ? preset.nameEn : preset.nameZh) : hex.toUpperCase()
  const clause = isEn
    ? `Recolor to ${hex.toUpperCase()} (${colorLabel}), preserving natural material texture and lighting`
    : `重新着色为 ${hex.toUpperCase()}（${colorLabel}），保留原有材质与自然光影`
  return cleaned ? `${clause}${isEn ? '; ' : '，'}${cleaned}` : clause
}

export function extractRecolorHex(prompt: string | undefined): string | undefined {
  if (!prompt) return undefined
  const m = /(?:重新着色为|Recolor to)\s*(#[0-9a-fA-F]{6})/i.exec(prompt)
  return m?.[1]?.toLowerCase()
}

export function upsertTextReplacePrompt(
  current: string,
  originalText: string | undefined,
  nextText: string,
  isEn: boolean
): string {
  const cleaned = current
    .replace(/将文字(?:「[^」]*」)?替换为「[^」]*」，保持原有字体排版与透视光影/g, '')
    .replace(/Replace text(?: "[^"]*")? with "[^"]*", preserving original typography, perspective and lighting/gi, '')
    .replace(/^[，,;；\s]+|[，,;；\s]+$/g, '')
    .trim()
  const trimmedNext = nextText.trim()
  if (!trimmedNext || (originalText && trimmedNext === originalText.trim())) return cleaned
  const clause = isEn
    ? originalText
      ? `Replace text "${originalText}" with "${trimmedNext}", preserving original typography, perspective and lighting`
      : `Replace text with "${trimmedNext}", preserving original typography, perspective and lighting`
    : originalText
      ? `将文字「${originalText}」替换为「${trimmedNext}」，保持原有字体排版与透视光影`
      : `将文字替换为「${trimmedNext}」，保持原有字体排版与透视光影`
  return cleaned ? `${clause}${isEn ? '; ' : '，'}${cleaned}` : clause
}
