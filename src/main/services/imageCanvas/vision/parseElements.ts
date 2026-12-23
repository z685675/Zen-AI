import type { CanvasBox, DetectedImageElement, ImageCanvasVisionProtocol } from '@shared/config/imageCanvas'

export const VISION_ELEMENT_SYSTEM_PROMPT = `You are a precise image element detector for an interactive photo editor.
Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):
{
  "elements": [
    {
      "label": "中文短名(2-10字)",
      "category": "text|furniture|lighting|decor|person|background|object|other",
      "description": "简短视觉位置与外观描述(8-30字)",
      "text": "仅当元素包含文字/标语/招牌时填写完整可读原文，否则留空",
      "suggestions": ["简短快捷修改建议1", "简短快捷修改建议2", "简短快捷修改建议3"],
      "box": { "x1": 0, "y1": 0, "x2": 1000, "y2": 1000 }
    }
  ]
}
Detection rules:
- x1 and x2 are horizontal coordinates from left (0) to right (1000), with x1 < x2.
- y1 and y2 are vertical coordinates from top (0) to bottom (1000), with y1 < y2.
- Focus on 4 to 10 high-value, distinct editable elements. Avoid tiny noisy fragments or a single box covering the entire image.
- Prioritize visible text, titles, banners, or signage as category "text" and transcribe the exact readable wording into "text".
- Provide 2-3 practical, concise edit ideas in "suggestions" tailored to each element.`

export const VISION_ELEMENT_USER_PROMPT =
  'Detect the main editable visual elements and any readable text in this image, and return them as JSON.'

const ALLOWED_CATEGORIES = new Set([
  'furniture',
  'lighting',
  'decor',
  'person',
  'text',
  'background',
  'object',
  'other'
])

const GEMINI_BLOCKED_REASONS = new Set(['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'])

export function sanitizeElementText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(cleaned).slice(0, maxLength).join('')
}

export function extractVisionText(protocol: ImageCanvasVisionProtocol, payload: unknown): string {
  if (!payload || typeof payload !== 'object') throw new Error('vision_response_invalid')
  const data = payload as Record<string, unknown>

  if (protocol === 'gemini') {
    const feedback = data.promptFeedback as Record<string, unknown> | undefined
    if (typeof feedback?.blockReason === 'string' && feedback.blockReason) {
      throw new Error('vision_refused')
    }
    const candidates = Array.isArray(data.candidates) ? data.candidates : []
    const first = candidates[0] as Record<string, unknown> | undefined
    if (!first) throw new Error('vision_empty_response')
    const finishReason = typeof first.finishReason === 'string' ? first.finishReason.toUpperCase() : ''
    if (GEMINI_BLOCKED_REASONS.has(finishReason)) {
      throw new Error('vision_refused')
    }
    const content = first.content as Record<string, unknown> | undefined
    const parts = Array.isArray(content?.parts) ? content.parts : []
    const texts: string[] = []
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      // Skip Gemini thinking/thought blocks so they never pollute JSON parsing.
      if (p.thought === true) continue
      if (typeof p.text === 'string' && p.text.trim()) {
        texts.push(p.text)
      }
    }
    const joined = texts.join('\n').trim()
    if (!joined) throw new Error('vision_empty_response')
    return joined
  }

  const choices = Array.isArray(data.choices) ? data.choices : []
  const first = choices[0] as Record<string, unknown> | undefined
  if (!first) throw new Error('vision_empty_response')
  if (first.finish_reason === 'content_filter') {
    throw new Error('vision_refused')
  }
  const message = first.message as Record<string, unknown> | undefined
  if (!message) throw new Error('vision_empty_response')
  if (typeof message.refusal === 'string' && message.refusal.trim()) {
    throw new Error('vision_refused')
  }
  const content = message.content
  let text = ''
  if (typeof content === 'string') {
    text = content.trim()
  } else if (Array.isArray(content)) {
    text = content
      .map((item) => {
        if (!item || typeof item !== 'object') return ''
        const part = item as Record<string, unknown>
        if (part.type === 'thinking' || part.type === 'reasoning') return ''
        return typeof part.text === 'string' ? part.text : ''
      })
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  if (!text) throw new Error('vision_empty_response')
  return text
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fenced) return fenced[1].trim()
  const embedded = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed)
  if (embedded) return embedded[1].trim()
  return trimmed
}

function parseJsonPayload(rawText: string): unknown {
  const cleaned = stripMarkdownFences(rawText)
  try {
    return JSON.parse(cleaned)
  } catch {
    const objStart = cleaned.indexOf('{')
    const objEnd = cleaned.lastIndexOf('}')
    if (objStart >= 0 && objEnd > objStart) {
      try {
        return JSON.parse(cleaned.slice(objStart, objEnd + 1))
      } catch {
        // Fall through to array extraction
      }
    }
    const arrStart = cleaned.indexOf('[')
    const arrEnd = cleaned.lastIndexOf(']')
    if (arrStart >= 0 && arrEnd > arrStart) {
      try {
        return JSON.parse(cleaned.slice(arrStart, arrEnd + 1))
      } catch {
        // Fall through to error
      }
    }
    throw new Error('vision_response_invalid')
  }
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function toFiniteCoord(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : Number.NaN
  }
  return Number.NaN
}

function parseBox(raw: unknown): CanvasBox | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  let x1: number
  let y1: number
  let x2: number
  let y2: number
  let isWhFormat = false

  if (Array.isArray(raw) && raw.length === 4) {
    x1 = toFiniteCoord(raw[0])
    y1 = toFiniteCoord(raw[1])
    x2 = toFiniteCoord(raw[2])
    y2 = toFiniteCoord(raw[3])
  } else {
    const b = raw as Record<string, unknown>
    if ('x1' in b && 'y1' in b && 'x2' in b && 'y2' in b) {
      x1 = toFiniteCoord(b.x1)
      y1 = toFiniteCoord(b.y1)
      x2 = toFiniteCoord(b.x2)
      y2 = toFiniteCoord(b.y2)
    } else if ('x' in b && 'y' in b && 'width' in b && 'height' in b) {
      isWhFormat = true
      x1 = toFiniteCoord(b.x)
      y1 = toFiniteCoord(b.y)
      x2 = toFiniteCoord(b.width)
      y2 = toFiniteCoord(b.height)
    } else {
      return undefined
    }
  }

  if (![x1, y1, x2, y2].every(Number.isFinite)) return undefined

  const maxCoord = Math.max(Math.abs(x1), Math.abs(y1), Math.abs(x2), Math.abs(y2))
  const scale = maxCoord <= 1.0001 ? 1 : 1000

  if (isWhFormat) {
    const nx = x1 / scale
    const ny = y1 / scale
    const nw = x2 / scale
    const nh = y2 / scale
    if (nw <= 0 || nh <= 0) return undefined
    const left = clamp01(nx)
    const top = clamp01(ny)
    const right = clamp01(nx + nw)
    const bottom = clamp01(ny + nh)
    const width = right - left
    const height = bottom - top
    if (width <= 0 || height <= 0) return undefined
    return { x: left, y: top, width, height }
  }

  let nx1 = x1 / scale
  let ny1 = y1 / scale
  let nx2 = x2 / scale
  let ny2 = y2 / scale
  if (nx1 > nx2) [nx1, nx2] = [nx2, nx1]
  if (ny1 > ny2) [ny1, ny2] = [ny2, ny1]
  const left = clamp01(nx1)
  const top = clamp01(ny1)
  const right = clamp01(nx2)
  const bottom = clamp01(ny2)
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0) return undefined
  return { x: left, y: top, width, height }
}

function boxIoU(a: CanvasBox, b: CanvasBox): number {
  const ix1 = Math.max(a.x, b.x)
  const iy1 = Math.max(a.y, b.y)
  const ix2 = Math.min(a.x + a.width, b.x + b.width)
  const iy2 = Math.min(a.y + a.height, b.y + b.height)
  const iw = Math.max(0, ix2 - ix1)
  const ih = Math.max(0, iy2 - iy1)
  const inter = iw * ih
  if (inter <= 0) return 0
  const union = a.width * a.height + b.width * b.height - inter
  return union > 0 ? inter / union : 0
}

export function sanitizeDetectedElements(parsed: unknown): DetectedImageElement[] {
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).elements)
      ? ((parsed as Record<string, unknown>).elements as unknown[])
      : undefined
  if (!rawList) throw new Error('vision_response_invalid')

  const candidates: Array<Omit<DetectedImageElement, 'id'>> = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const label = sanitizeElementText(record.label ?? record.name, 40)
    if (!label) continue
    const rawCategory = typeof record.category === 'string' ? record.category.trim().toLowerCase() : 'other'
    const category = ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : 'other'
    const box = parseBox(record.box ?? record.bbox)
    if (!box) continue
    const area = box.width * box.height
    const minArea = category === 'text' ? 0.0008 : 0.004
    if (area < minArea || area > 0.96) continue
    const description = sanitizeElementText(record.description, 120) || undefined
    const text = sanitizeElementText(record.text, 120) || undefined
    const suggestions = Array.isArray(record.suggestions)
      ? Array.from(
          new Set(
            record.suggestions
              .map((entry) => sanitizeElementText(entry, 36))
              .filter(Boolean)
          )
        ).slice(0, 4)
      : undefined
    const rawConf = typeof record.confidence === 'number' && Number.isFinite(record.confidence) ? record.confidence : undefined
    const confidence = rawConf !== undefined ? clamp01(rawConf > 1 ? rawConf / 100 : rawConf) : undefined
    candidates.push({
      label,
      category,
      description,
      ...(text ? { text } : {}),
      ...(suggestions && suggestions.length > 0 ? { suggestions } : {}),
      box,
      confidence
    })
  }

  // Deduplicate only within the same category when IoU > 0.85, preserving overlapping text + object boxes.
  const kept: DetectedImageElement[] = []
  for (const item of candidates) {
    const duplicate = kept.some((existing) => existing.category === item.category && boxIoU(existing.box, item.box) > 0.85)
    if (duplicate) continue
    kept.push({ id: `el-${kept.length + 1}`, ...item })
    if (kept.length >= 24) break
  }

  return kept
}

export function parseDetectedElements(rawText: string): DetectedImageElement[] {
  return sanitizeDetectedElements(parseJsonPayload(rawText))
}
