import type { ImageCanvasEditSubmitInput, ImageCanvasProvider } from '@shared/config/imageCanvas'
import { defaultImageCapabilities } from '@shared/config/imageCapabilities'
import {
  buildEditPrompts,
  buildResizePrompts,
  buildRestylePrompts,
  computeRatioExpansion,
  parseAspectRatioValue,
  resolveOperationRoute
} from '@shared/config/imageEditPrompts'
import sharp from 'sharp'

import { decodeImage, MAX_IMAGE_BYTES, validateCanvasModel, validateCanvasRequest, validateMaskAlpha } from '../protocol'
import type { ImageCanvasTaskStore } from '../TaskStore'
import { featherRadius } from './pixelBlend'
import { digest } from './preflight'
import { renderEditMask, renderProtectionMask } from './renderEditMask'
import { renderVisualGuide } from './renderVisualGuide'
import { resolveEditDimensions } from './resolveEditDimensions'
import type { CompiledEntry } from './storedTask'

export function validateEditPhase(value: unknown) {
  const input = value as Partial<ImageCanvasEditSubmitInput>
  if (!Array.isArray(input?.targets) || !input.targets.length || input.targets.length > 4)
    throw new Error('invalid_edit_input')
  if (!input.resize && !input.restyle && !input.annotations?.length && !input.prompt)
    throw new Error('invalid_edit_input')
}

const url = (bytes: Buffer, mime = 'image/png') => 'data:' + mime + ';base64,' + bytes.toString('base64')
type Copy = { bytes: Buffer; mime: string }
export async function fitEditBudget(images: Copy[], mask: Buffer | undefined, dashscope: boolean) {
  const limit = dashscope ? 10 * 1024 * 1024 : MAX_IMAGE_BYTES
  const fits = (copies: Copy[]) =>
    copies.every((c) => c.bytes.length <= limit) &&
    copies.reduce((n, c) => n + c.bytes.length, mask?.length ?? 0) <= MAX_IMAGE_BYTES
  if (mask && mask.length > limit) throw new Error('references_too_large')
  if (fits(images)) return images
  for (const [edge, quality] of [
    [4096, 88],
    [2560, 76],
    [1536, 60],
    [1024, 46]
  ]) {
    const copies: Copy[] = []
    for (const [i, copy] of images.entries()) {
      const image = sharp(copy.bytes, { limitInputPixels: 64_000_000 }).rotate()
      // A native mask must stay registered to its full-resolution source.
      if (!mask || i !== 0) image.resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      const bytes = await image.flatten({ background: 'white' }).jpeg({ quality, mozjpeg: true }).toBuffer()
      copies.push(bytes.length < copy.bytes.length ? { bytes, mime: 'image/jpeg' } : copy)
    }
    if (fits(copies)) return copies
  }
  throw new Error('references_too_large')
}

// Accept only validated, normalized IPC input. No provider secrets enter either prompt.
export async function compileEditBatch(
  store: ImageCanvasTaskStore,
  providers: ImageCanvasProvider[],
  edit: ImageCanvasEditSubmitInput,
  language?: string
): Promise<CompiledEntry[]> {
  validateEditPhase(edit)
  const { annotations, restyle, resize } = edit
  const targetMeta = edit.targets.map((target) => {
    const provider = providers.find((p) => p.id === target.providerId)
    const model = provider?.models.find((m) => m.id === target.modelId)
    if (!provider || !model) throw new Error('model_unavailable')
    const caps = model.capabilities ?? defaultImageCapabilities(model)
    return { target, model, provider, caps }
  })
  const sourceAssetId = edit.sourceAssetId ?? (await store.importLocalImage(edit.sourceDataUrl, edit.batchId)).assetId
  const source = store.sourceBuffer(sourceAssetId)
  const { width, height } = await sharp(source, { limitInputPixels: 64_000_000 }).metadata()
  const sourceSize = { width, height }
  const original: Copy = { bytes: source, mime: 'image/png' }
  const sourceDigest = digest(source)

  // Path A: Resize / Outpaint
  if (resize) {
    const expansion =
      'expansion' in resize
        ? {
            ...resize.expansion,
            targetWidth: width + resize.expansion.left + resize.expansion.right,
            targetHeight: height + resize.expansion.top + resize.expansion.bottom
          }
        : computeRatioExpansion(width, height, resize.targetRatio)
    if (
      'expansion' in resize &&
      (expansion.targetWidth > 8192 ||
        expansion.targetHeight > 8192 ||
        expansion.targetWidth * expansion.targetHeight > 64_000_000)
    ) {
      throw new Error('invalid_expansion')
    }
    const routes = targetMeta.map((item) => {
      const route = resolveOperationRoute({ annotations: [], resize, sourceSize }, item.caps)
      if (!route.supported) throw new Error('edit_reference_limit')
      return { ...item, strategy: route.strategy as 'outpaint-mask' | 'reframe' }
    })
    let outpaintAssets: { extended: Copy; mask: Buffer; uploadMask: string } | undefined
    const transfers = new Map<string, string[]>()
    const entries: CompiledEntry[] = []
    const targetAspectRatio =
      'targetRatio' in resize
        ? parseAspectRatioValue(resize.targetRatio)
        : expansion.targetWidth / Math.max(1, expansion.targetHeight)

    for (const { target, model, provider, caps, strategy } of routes) {
      const { prompt, displayPrompt } = buildResizePrompts({
        strategy,
        resize,
        expansion,
        sourceSize,
        extra: edit.prompt,
        language
      })
      if (Array.from(prompt).length > 16000) throw new Error('invalid_request')
      const dash = model.protocol === 'dashscope'
      let references: string[]
      let mask: string | undefined
      let dimension: ReturnType<typeof resolveEditDimensions>

      if (strategy === 'outpaint-mask') {
        if (!outpaintAssets) {
          const pad = {
            top: expansion.top,
            right: expansion.right,
            bottom: expansion.bottom,
            left: expansion.left,
            background: { r: 0, g: 0, b: 0, alpha: 0 }
          }
          const extendedBytes = await sharp(source, { limitInputPixels: 64_000_000 })
            .ensureAlpha()
            .extend(pad)
            .png()
            .toBuffer()
          const kept = await sharp({
            create: { width, height, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
          })
            .png()
            .toBuffer()
          const maskBytes = await sharp(kept).extend(pad).png().toBuffer()
          await validateMaskAlpha(maskBytes, expansion.targetWidth, expansion.targetHeight, true)
          outpaintAssets = {
            extended: { bytes: extendedBytes, mime: 'image/png' },
            mask: maskBytes,
            uploadMask: url(maskBytes)
          }
        }
        const key = 'outpaint-mask:' + dash
        let cached = transfers.get(key)
        if (!cached) {
          const copies = await fitEditBudget([outpaintAssets.extended], outpaintAssets.mask, dash)
          cached = copies.map((c) => url(c.bytes, c.mime))
          transfers.set(key, cached)
        }
        references = cached
        mask = outpaintAssets.uploadMask
        dimension = resolveEditDimensions(
          { width: expansion.targetWidth, height: expansion.targetHeight },
          'follow',
          caps,
          model.protocol,
          'outpaint-mask'
        )
      } else {
        const key = 'reframe:' + dash
        let cached = transfers.get(key)
        if (!cached) {
          const copies = await fitEditBudget([original], undefined, dash)
          cached = copies.map((c) => url(c.bytes, c.mime))
          transfers.set(key, cached)
        }
        references = cached
        dimension = resolveEditDimensions(
          sourceSize,
          edit.resolution,
          caps,
          model.protocol,
          'reframe',
          targetAspectRatio
        )
      }

      const input = {
        id: target.taskId,
        batchId: edit.batchId,
        providerId: provider.id,
        modelId: model.id,
        prompt,
        size: dimension.size,
        aspectRatio: dimension.aspectRatio,
        resolution: dimension.resolution,
        quality: 'auto',
        background: 'auto',
        count: 1,
        references,
        mask
      }
      validateCanvasRequest(input)
      validateCanvasModel(provider, input)
      entries.push({
        provider,
        input,
        sourceAssetId,
        displayPrompt,
        editFingerprint: digest(
          JSON.stringify([1, strategy, 'resize', resize, edit.prompt || '', dimension, sourceDigest])
        ),
        editMeta: { strategy, annotationCount: 0, protectOutside: false }
      })
    }
    return entries
  }

  // Path B: Restyle (whole image or selection)
  if (restyle) {
    const routes = targetMeta.map((item) => {
      const route = resolveOperationRoute({ annotations, restyle, sourceSize }, item.caps)
      if (!route.supported) throw new Error('references_exceed_model_limit')
      return { ...item, mode: route.mode! }
    })
    const styleRefCopy = restyle.referenceDataUrl ? decodeImage(restyle.referenceDataUrl) : undefined
    const styleRefDigest = restyle.referenceDataUrl ? digest(restyle.referenceDataUrl) : null
    const native =
      restyle.scope === 'selection' && routes.some((r) => r.mode === 'selection-mask')
        ? await renderEditMask(annotations, width, height)
        : undefined
    const protection =
      restyle.scope === 'selection' && edit.protectOutside
        ? {
            blendMask: await renderProtectionMask(annotations, width, height, native),
            featherPx: featherRadius(width, height),
            protectOutsideRequested: true
          }
        : undefined
    const uploadMask = native ? url(native) : undefined
    let visualGuideCopy: Copy | undefined
    const transfers = new Map<string, string[]>()
    const entries: CompiledEntry[] = []
    const intent = annotations.map((a) => [a.number, a.geometry, a.operation, a.label || ''])

    for (const { target, model, provider, caps, mode } of routes) {
      const { prompt, displayPrompt } = buildRestylePrompts({
        scope: restyle.scope,
        mode,
        stylePrompt: restyle.prompt,
        hasStyleRef: Boolean(styleRefCopy),
        annotations,
        extra: edit.prompt,
        language
      })
      if (Array.from(prompt).length > 16000) throw new Error('invalid_request')
      const dimStrategy = mode === 'selection-mask' ? 'native-mask' : 'restyle'
      const dimension = resolveEditDimensions(sourceSize, edit.resolution, caps, model.protocol, dimStrategy)
      const mask = mode === 'selection-mask' ? native : undefined
      const dash = model.protocol === 'dashscope'
      const key = mode + ':' + dash
      let references = transfers.get(key)
      if (!references) {
        let baseCopies: Copy[]
        if (mode === 'whole') {
          baseCopies = styleRefCopy ? [original, styleRefCopy] : [original]
        } else if (mode === 'selection-mask') {
          baseCopies = [original]
        } else {
          if (!visualGuideCopy) {
            visualGuideCopy = { bytes: await renderVisualGuide(source, annotations, width, height), mime: 'image/png' }
          }
          baseCopies = styleRefCopy ? [original, visualGuideCopy, styleRefCopy] : [original, visualGuideCopy]
        }
        const copies = await fitEditBudget(baseCopies, mask, dash)
        references = copies.map((c) => url(c.bytes, c.mime))
        transfers.set(key, references)
      }
      const input = {
        id: target.taskId,
        batchId: edit.batchId,
        providerId: provider.id,
        modelId: model.id,
        prompt,
        size: dimension.size,
        aspectRatio: dimension.aspectRatio,
        resolution: dimension.resolution,
        quality: 'auto',
        background: 'auto',
        count: 1,
        references,
        mask: mask ? uploadMask : undefined
      }
      validateCanvasRequest(input)
      validateCanvasModel(provider, input)
      entries.push({
        provider,
        input,
        sourceAssetId,
        displayPrompt,
        editFingerprint: digest(
          JSON.stringify([
            1,
            'restyle',
            mode,
            restyle.scope,
            restyle.prompt || '',
            styleRefDigest,
            intent,
            edit.prompt || '',
            dimension,
            sourceDigest,
            !!protection
          ])
        ),
        protection,
        editMeta: { strategy: 'restyle', annotationCount: annotations.length, protectOutside: !!protection }
      })
    }
    return entries
  }

  // Path C: Regular local annotations (markup / erase)
  if (!annotations.length) throw new Error('invalid_edit_input')
  const routes = targetMeta.map((item) => {
    const route = resolveOperationRoute({ annotations }, item.caps)
    if (!route.supported) throw new Error('edit_reference_limit')
    return { ...item, strategy: route.strategy as 'native-mask' | 'visual-guide' }
  })
  const native = routes.some((r) => r.strategy === 'native-mask')
    ? await renderEditMask(annotations, width, height)
    : undefined
  const protection = edit.protectOutside
    ? {
        blendMask: await renderProtectionMask(annotations, width, height, native),
        featherPx: featherRadius(width, height),
        protectOutsideRequested: true
      }
    : undefined
  let guided: Copy[] | undefined
  const transfers = new Map<string, string[]>()
  const entries: CompiledEntry[] = []
  const intent = annotations.map((a) => [
    a.number,
    a.geometry,
    a.operation,
    a.prompt || '',
    a.referenceDataUrl ? digest(a.referenceDataUrl) : null
  ])
  const uploadMask = native ? url(native) : undefined
  // Keep Sharp work sequential and share encoded copies across identical protocol budgets.
  for (const { target, model, provider, caps, strategy } of routes) {
    const { prompt, displayPrompt } = buildEditPrompts(strategy, annotations, edit.prompt, language)
    if (Array.from(prompt).length > 16000) throw new Error('invalid_request')
    const dimension = resolveEditDimensions(sourceSize, edit.resolution, caps, model.protocol, strategy)
    const mask = strategy === 'native-mask' ? native : undefined
    const dash = model.protocol === 'dashscope'
    const key = strategy + ':' + dash
    let references = transfers.get(key)
    if (!references) {
      if (!mask && !guided) {
        guided = [original, { bytes: await renderVisualGuide(source, annotations, width, height), mime: 'image/png' }]
        for (const a of annotations) if (a.referenceDataUrl) guided.push(decodeImage(a.referenceDataUrl))
      }
      const copies = await fitEditBudget(mask ? [original] : guided!, mask, dash)
      references = copies.map((c) => url(c.bytes, c.mime))
      transfers.set(key, references)
    }
    const input = {
      id: target.taskId,
      batchId: edit.batchId,
      providerId: provider.id,
      modelId: model.id,
      prompt,
      size: dimension.size,
      aspectRatio: dimension.aspectRatio,
      resolution: dimension.resolution,
      quality: 'auto',
      background: 'auto',
      count: 1,
      references,
      mask: mask ? uploadMask : undefined
    }
    validateCanvasRequest(input)
    validateCanvasModel(provider, input)
    entries.push({
      provider,
      input,
      sourceAssetId,
      displayPrompt,
      editFingerprint: digest(
        JSON.stringify([1, strategy, intent, edit.prompt || '', dimension, sourceDigest, !!protection])
      ),
      protection,
      editMeta: { strategy, annotationCount: annotations.length, protectOutside: !!protection }
    })
  }
  return entries
}
