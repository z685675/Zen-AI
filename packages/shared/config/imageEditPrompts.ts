import type {
  CanvasEditAnnotation,
  ImageCanvasCapabilities,
  ImageCanvasEditSubmitInput,
  ImageCanvasTaskEditMeta
} from './imageCanvas'

export const editPalette = [
  '#ed3658',
  '#2876ef',
  '#009978',
  '#e77908',
  '#884bea',
  '#c62cb0',
  '#008ca8',
  '#90582d'
] as const
export type EditStrategy = 'native-mask' | 'visual-guide'
export type FullEditStrategy = ImageCanvasTaskEditMeta['strategy']

export type RatioExpansion = {
  top: number
  right: number
  bottom: number
  left: number
  targetWidth: number
  targetHeight: number
}

export function parseAspectRatioValue(ratio: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio.trim())
  if (!match) return undefined
  const rw = Number(match[1])
  const rh = Number(match[2])
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return undefined
  return rw / rh
}

export function computeRatioExpansion(width: number, height: number, targetRatio: string): RatioExpansion {
  const target = parseAspectRatioValue(targetRatio)
  if (!target || width <= 0 || height <= 0) {
    return { top: 0, right: 0, bottom: 0, left: 0, targetWidth: width, targetHeight: height }
  }
  const current = width / height
  if (Math.abs(target - current) / current < 0.01) {
    return { top: 0, right: 0, bottom: 0, left: 0, targetWidth: width, targetHeight: height }
  }
  if (target > current) {
    const targetWidth = Math.max(width + 2, Math.round(height * target))
    const add = targetWidth - width
    const left = Math.floor(add / 2)
    const right = add - left
    return { top: 0, right, bottom: 0, left, targetWidth, targetHeight: height }
  }
  const targetHeight = Math.max(height + 2, Math.round(width / target))
  const add = targetHeight - height
  const top = Math.floor(add / 2)
  const bottom = add - top
  return { top, right: 0, bottom, left: 0, targetWidth: width, targetHeight }
}

export type ResolvedOperationRoute = {
  strategy: FullEditStrategy
  mode?: 'whole' | 'selection-mask' | 'selection-guide'
  required: number
  supported: boolean
}

export function resolveOperationRoute(
  input: {
    annotations: CanvasEditAnnotation[]
    restyle?: ImageCanvasEditSubmitInput['restyle']
    resize?: ImageCanvasEditSubmitInput['resize']
    sourceSize?: { width: number; height: number }
  },
  capabilities: ImageCanvasCapabilities
): ResolvedOperationRoute {
  if (input.resize) {
    const w = input.sourceSize?.width ?? 0
    const h = input.sourceSize?.height ?? 0
    const exp =
      'expansion' in input.resize
        ? {
            ...input.resize.expansion,
            targetWidth: w + input.resize.expansion.left + input.resize.expansion.right,
            targetHeight: h + input.resize.expansion.top + input.resize.expansion.bottom
          }
        : w > 0 && h > 0
          ? computeRatioExpansion(w, h, input.resize.targetRatio)
          : undefined
    const hasSide = !!exp && (exp.top > 0 || exp.right > 0 || exp.bottom > 0 || exp.left > 0)
    const sidesOk =
      !!exp &&
      exp.top <= 2048 &&
      exp.right <= 2048 &&
      exp.bottom <= 2048 &&
      exp.left <= 2048 &&
      exp.targetWidth <= 8192 &&
      exp.targetHeight <= 8192 &&
      exp.targetWidth * exp.targetHeight <= 64_000_000
    const exactSize = exp ? `${exp.targetWidth}x${exp.targetHeight}` : ''
    const sizeOk = capabilities.dimensions.some((d) => d.size === 'auto' || (exactSize && d.size === exactSize))
    const canOutpaintMask = capabilities.supportsMask === true && hasSide && sidesOk && sizeOk
    return {
      strategy: canOutpaintMask ? 'outpaint-mask' : 'reframe',
      required: 1,
      supported: 1 >= capabilities.minReferences && 1 <= capabilities.maxReferences
    }
  }
  if (input.restyle) {
    const hasStyleRef = Boolean(input.restyle.referenceDataUrl)
    if (input.restyle.scope === 'whole') {
      const required = hasStyleRef ? 2 : 1
      return {
        strategy: 'restyle',
        mode: 'whole',
        required,
        supported: required >= capabilities.minReferences && required <= capabilities.maxReferences
      }
    }
    const useMask = capabilities.supportsMask === true && !hasStyleRef
    const required = useMask ? 1 : hasStyleRef ? 3 : 2
    return {
      strategy: 'restyle',
      mode: useMask ? 'selection-mask' : 'selection-guide',
      required,
      supported: required >= capabilities.minReferences && required <= capabilities.maxReferences
    }
  }
  return editRoute(input.annotations, capabilities)
}

export function editRoute(annotations: CanvasEditAnnotation[], capabilities: ImageCanvasCapabilities) {
  const references = annotations.filter((a) => a.referenceDataUrl).length
  const semantics = new Set(annotations.map((a) => JSON.stringify([a.operation, a.prompt?.trim() || ''])))
  const native = capabilities.supportsMask === true && references === 0 && semantics.size === 1
  const required = native ? 1 : 2 + references
  return {
    strategy: (native ? 'native-mask' : 'visual-guide') as EditStrategy,
    required,
    supported: required >= capabilities.minReferences && required <= capabilities.maxReferences
  }
}

export function sanitizeAnnotationLabel(label?: string): string {
  if (typeof label !== 'string') return ''
  // Strip control characters, newlines, and framing quotes so model-generated labels
  // remain strictly plain data rather than prompt/system instructions.
  const cleaned = label
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/["`<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(cleaned).slice(0, 40).join('')
}

const eraseBase =
  'completely, including its shadows, reflections and traces. Reconstruct the occluded background with continuous texture, geometry, perspective and lighting. Do not add replacement objects.'
export function buildEditPrompts(
  strategy: EditStrategy,
  annotations: CanvasEditAnnotation[],
  extra = '',
  language = 'zh-CN'
) {
  const instruction = (a: CanvasEditAnnotation) => {
    const safeLabel = sanitizeAnnotationLabel(a.label)
    if (a.operation === 'erase') {
      return safeLabel
        ? `Remove the target object ("${safeLabel}") ${eraseBase}`
        : `Remove the selected object ${eraseBase}`
    }
    const base = a.prompt || (a.referenceDataUrl ? 'Match the supplied reference.' : 'Apply the overall instruction.')
    return safeLabel ? `Target object ("${safeLabel}"): ${base}` : base
  }
  const lines = [
    'Edit Image 1 (original). Preserve composition, identity, lighting, text and all details outside the requested regions.'
  ]
  if (strategy === 'native-mask') {
    lines.push('Apply this same change to every transparent region of the mask:', instruction(annotations[0]))
  } else {
    lines.push(
      'Image 2 is a numbered guide only. Use each colored outline and badge to locate the corresponding region on Image 1. Never reproduce marks, labels or borders.'
    )
    let next = 3
    for (const a of annotations) {
      const ref = a.referenceDataUrl ? ' Use Image ' + next++ + ' as reference only for Region #' + a.number + '.' : ''
      lines.push('Region #' + a.number + ': ' + instruction(a) + ref)
    }
  }
  if (extra) lines.push('Overall instruction: ' + extra)
  const labels = /^en(-|$)/i.test(language)
    ? { erase: 'Erase', reference: 'Reference', markup: 'Edit' }
    : { erase: '消除', reference: '参考图', markup: '局改' }
  const summary = annotations.map((a) => {
    const safeLabel = sanitizeAnnotationLabel(a.label)
    const body =
      a.operation === 'erase'
        ? safeLabel
          ? `${labels.erase} (${safeLabel})`
          : labels.erase
        : a.prompt
          ? safeLabel
            ? `${safeLabel}: ${a.prompt}`
            : a.prompt
          : safeLabel || (a.referenceDataUrl ? labels.reference : labels.markup)
    return '#' + a.number + ' ' + body
  })
  return { prompt: lines.join('\n'), displayPrompt: [...summary, extra].filter(Boolean).join(' · ') }
}

export function buildRestylePrompts(options: {
  scope: 'whole' | 'selection'
  mode: 'whole' | 'selection-mask' | 'selection-guide'
  stylePrompt?: string
  hasStyleRef: boolean
  annotations: CanvasEditAnnotation[]
  extra?: string
  language?: string
}) {
  const { scope, mode, stylePrompt, hasStyleRef, annotations, extra = '', language = 'zh-CN' } = options
  const cleanStyle = stylePrompt?.trim() || ''
  const cleanExtra = extra.trim()
  const lines: string[] = []
  if (mode === 'whole') {
    lines.push(
      'Restyle Image 1 (content base). Strictly preserve the original composition, subject silhouettes, poses, spatial perspective, layout, and core identity details. Transform only the visual style, medium, materials, color palette, and lighting atmosphere.'
    )
    if (hasStyleRef) {
      lines.push(
        'Image 2 is a style reference only. Extract its color palette, brushwork, surface texture, and lighting mood. Do not copy objects, characters, or composition from Image 2.'
      )
    }
  } else if (mode === 'selection-mask') {
    lines.push(
      'Restyle only the transparent regions of the mask on Image 1. Strictly preserve all opaque regions outside the mask unchanged, and maintain subject geometry and perspective inside the masked regions.'
    )
  } else {
    lines.push(
      'Edit Image 1 (original). Image 2 is a numbered selection guide only. Apply the style transformation strictly inside the highlighted numbered regions on Image 1, keeping all other areas unchanged. Never reproduce guide outlines, borders, or badges.'
    )
    if (hasStyleRef) {
      lines.push(
        'Image 3 is a style reference only. Extract its color palette, brushwork, surface texture, and lighting mood for the selected regions without copying its subjects.'
      )
    }
    for (const a of annotations) {
      const safeLabel = sanitizeAnnotationLabel(a.label)
      lines.push(
        safeLabel
          ? `Region #${a.number} (target object "${safeLabel}"): apply the requested style transformation.`
          : `Region #${a.number}: apply the requested style transformation.`
      )
    }
  }
  if (cleanStyle) lines.push('Target style: ' + cleanStyle)
  if (cleanExtra) lines.push('Additional instruction: ' + cleanExtra)

  const isEn = /^en(-|$)/i.test(language)
  const prefix =
    scope === 'selection'
      ? isEn
        ? 'Region restyle'
        : '选区风格重塑'
      : hasStyleRef && !cleanStyle
        ? isEn
          ? 'Style transfer'
          : '以图传风'
        : isEn
          ? 'Restyle'
          : '风格重塑'
  const shortStyle = cleanStyle ? Array.from(cleanStyle).slice(0, 32).join('') : ''
  const parts = [prefix, shortStyle, hasStyleRef && cleanStyle ? (isEn ? 'Style ref' : '以图传风') : '', cleanExtra]
  return {
    prompt: lines.join('\n'),
    displayPrompt: parts.filter(Boolean).join(' · ')
  }
}

export function buildResizePrompts(options: {
  strategy: 'outpaint-mask' | 'reframe'
  resize: NonNullable<ImageCanvasEditSubmitInput['resize']>
  expansion?: { top: number; right: number; bottom: number; left: number }
  sourceSize: { width: number; height: number }
  extra?: string
  language?: string
}) {
  const { strategy, resize, expansion, sourceSize, extra = '', language = 'zh-CN' } = options
  const cleanExtra = extra.trim()
  const lines: string[] = []
  if (strategy === 'outpaint-mask') {
    lines.push(
      'Outpaint Image 1 by filling only the transparent border regions of the mask. Keep the opaque center content of Image 1 completely intact, and seamlessly extend the surrounding background, geometry, perspective, and lighting.'
    )
  } else if ('targetRatio' in resize) {
    lines.push(
      `Reframe and naturally extend Image 1 to a ${resize.targetRatio} aspect ratio. Preserve the original subject, composition, identity, lighting, and perspective intact without cropping important content; seamlessly generate natural background extension along the added edges.`
    )
  } else {
    const exp = expansion ?? resize.expansion
    const pct = (px: number, base: number) => `${Math.round((px / Math.max(1, base)) * 100)}%`
    const sides = [
      exp.top > 0 ? `top (+${pct(exp.top, sourceSize.height)})` : '',
      exp.right > 0 ? `right (+${pct(exp.right, sourceSize.width)})` : '',
      exp.bottom > 0 ? `bottom (+${pct(exp.bottom, sourceSize.height)})` : '',
      exp.left > 0 ? `left (+${pct(exp.left, sourceSize.width)})` : ''
    ].filter(Boolean)
    lines.push(
      `Reframe and expand Image 1 outward along ${sides.join(', ') || 'its edges'}. Preserve the original image content intact without distortion and seamlessly extend the background, perspective, and lighting.`
    )
  }
  if (cleanExtra) lines.push('Extension detail: ' + cleanExtra)

  const isEn = /^en(-|$)/i.test(language)
  const label =
    'targetRatio' in resize
      ? `${isEn ? 'Resize' : '改比例'} · ${resize.targetRatio}`
      : `${isEn ? 'Outpaint' : '四边扩图'} (+${resize.expansion.top}/+${resize.expansion.right}/+${resize.expansion.bottom}/+${resize.expansion.left})`
  return {
    prompt: lines.join('\n'),
    displayPrompt: [label, cleanExtra].filter(Boolean).join(' · ')
  }
}
