import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CanvasEditAnnotation, ImageCanvasEditSubmitInput, ImageCanvasProvider } from '@shared/config/imageCanvas'
import { defaultImageCapabilities } from '@shared/config/imageCapabilities'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')

import { compileEditBatch, fitEditBudget } from '../edit/compileEditRequest'
import { pixelBlend } from '../edit/pixelBlend'
import { renderEditMask } from '../edit/renderEditMask'
import { renderVisualGuide, visualGuideSvg } from '../edit/renderVisualGuide'
import { resolveEditDimensions } from '../edit/resolveEditDimensions'
import { resolveEditStrategy } from '../edit/resolveEditStrategy'
import { validateEditInput } from '../edit/validateEditInput'
import { decodeImage, MAX_IMAGE_BYTES, validateMaskAlpha } from '../protocol'
import { ImageCanvasTaskStore } from '../TaskStore'
async function compileEditRequest(
  store: ImageCanvasTaskStore,
  provider: ImageCanvasProvider,
  edit: ImageCanvasEditSubmitInput,
  language?: string
) {
  return (await compileEditBatch(store, [provider], edit, language))[0]
}
const model = { id: 'gpt-image-2', name: 'Image', protocol: 'openai' as const }
const capabilities = defaultImageCapabilities(model)
const provider: ImageCanvasProvider = {
  id: 'p',
  name: 'Test',
  models: [{ ...model, capabilities }],
  apiHost: 'https://example.test',
  apiKey: 'offline'
}
const mark: CanvasEditAnnotation = {
  number: 1,
  color: '#ff00ff',
  operation: 'markup',
  prompt: 'blue',
  geometry: { type: 'box', x: 0.25, y: 0.25, width: 0.5, height: 0.5 }
}
const target = () => ({ taskId: randomUUID(), modelId: model.id, providerId: provider.id })
let path: string, source: Buffer, store: ImageCanvasTaskStore, edit: ImageCanvasEditSubmitInput
const request = vi.fn(async () => Response.json({ data: [{ b64_json: source.toString('base64') }] }))
const url = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64')
beforeEach(async () => {
  path = mkdtempSync(join(tmpdir(), 'zen-edit-'))
  request.mockClear()
  store = new ImageCanvasTaskStore(path, request)
  source = await sharp({ create: { width: 200, height: 100, channels: 3, background: 'white' } })
    .png()
    .toBuffer()
  edit = {
    sourceDataUrl: url(source),
    annotations: [mark],
    batchId: randomUUID(),
    targets: [target()],
    resolution: 'follow'
  }
})
afterEach(() => rmSync(path, { recursive: true, force: true }))

describe('refinement compiler', () => {
  it('routes only equivalent edits to a single native mask', () => {
    expect(resolveEditStrategy([mark, { ...mark, number: 2 }], capabilities)).toBe('native-mask')
    expect(resolveEditStrategy([mark, { ...mark, number: 2, prompt: 'red' }], capabilities)).toBe('visual-guide')
    expect(resolveEditStrategy([mark], { ...capabilities, supportsMask: false })).toBe('visual-guide')
    expect(() =>
      resolveEditStrategy([{ ...mark, referenceDataUrl: url(source) }], { ...capabilities, maxReferences: 2 })
    ).toThrow('edit_reference_limit')
  })
  it.each([
    mark.geometry,
    {
      type: 'polygon',
      points: [
        { x: 0.1, y: 0.1 },
        { x: 0.9, y: 0.1 },
        { x: 0.5, y: 0.9 }
      ]
    },
    {
      type: 'stroke',
      points: [
        { x: 0.25, y: 0.5 },
        { x: 0.75, y: 0.5 }
      ],
      radius: 0.1
    },
    { type: 'stroke', points: [{ x: 0.5, y: 0.5 }], radius: 0.1 }
  ] as const)('preserves alpha polarity for $type', async (geometry) => {
    const mask = await renderEditMask([{ ...mark, geometry: geometry as CanvasEditAnnotation['geometry'] }], 200, 100)
    expect(await validateMaskAlpha(mask, 200, 100, true)).toMatchObject({ min: 0, max: 255 })
    const bytes = await sharp(mask).raw().toBuffer()
    expect([...bytes.subarray(0, 4)]).toEqual([255, 255, 255, 255])
    expect(bytes[(50 * 200 + 100) * 4 + 3]).toBe(0)
    if (geometry.type === 'stroke') {
      expect(bytes[(58 * 200 + 100) * 4 + 3]).toBe(0)
      expect(bytes[(62 * 200 + 100) * 4 + 3]).toBe(255)
    }
  })
  it('rejects an accidental whole-image mask', async () => {
    await expect(
      renderEditMask([{ ...mark, geometry: { type: 'box', x: 0, y: 0, width: 1, height: 1 } }], 200, 100)
    ).rejects.toThrow('invalid_mask')
  })
  it('only paints trusted palette and numbers, ignoring XML in text and colors', async () => {
    const dirty = { ...mark, color: 'url(http://bad)', label: '<image href="x"/>', prompt: '<script>alert(1)</script>' }
    const svg = visualGuideSvg([dirty], 200, 100).toString()
    expect(svg).not.toMatch(/bad|<script|<image|href=/)
    expect(svg).toContain('>1</text>')
    expect(await renderVisualGuide(source, [dirty], 200, 100)).toEqual(
      await renderVisualGuide(source, [mark], 200, 100)
    )
    expect(() => visualGuideSvg([{ ...dirty, number: 9 }], 200, 100)).toThrow('invalid_edit_input')
  })
  it('maps actual reference order and omits mask on the visual path', async () => {
    const red = url(
      await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
        .png()
        .toBuffer()
    )
    const entry = await compileEditRequest(store, provider, {
      ...edit,
      annotations: [
        mark,
        { ...mark, number: 7, referenceDataUrl: red },
        { ...mark, number: 4, referenceDataUrl: url(source) }
      ]
    })
    expect(entry.input.references.slice(2)).toEqual([red, url(source)])
    expect(entry.input.mask).toBeUndefined()
    expect(entry.input.prompt).toMatch(/Image 1.*original/)
    expect(entry.input.prompt).toContain('Image 2')
    expect(entry.input.prompt).toContain('Image 3 as reference only for Region #7')
    expect(entry.input.prompt).toContain('Image 4 as reference only for Region #4')
    expect(entry.displayPrompt).not.toContain('Image 2')
  })
  it('persists a local root and forks from it once across retries and restart', async () => {
    const parsed = await validateEditInput(
      { ...edit, annotations: [{ ...mark, prompt: undefined, operation: 'erase' }] },
      [provider]
    )
    const entry = await compileEditRequest(store, provider, parsed)
    expect(entry.input.mask).toBeTruthy()
    expect(entry.input.references).toHaveLength(1)
    expect(entry.input.prompt).toContain('Reconstruct')
    expect(entry.input.resolution).not.toBe('follow')
    const [task] = await store.submitCompiledBatch([entry])
    await vi.waitFor(() => expect(store.task(task.id)?.status).toBe('completed'))
    const restored = new ImageCanvasTaskStore(path, request)
    const again = await compileEditRequest(restored, provider, parsed, 'en-US')
    expect(again.displayPrompt).toBe('#1 Erase')
    expect(entry.displayPrompt).toBe('#1 消除')
    expect(again.editFingerprint).toBe(entry.editFingerprint)
    await restored.submitCompiledBatch([again])
    expect(request).toHaveBeenCalledOnce()
    const tree = restored.versionTree(task.rootTaskId ?? '')
    expect(tree).toHaveLength(2)
    expect(tree[0].importedLocal).toBe(true)
    expect(tree[1].parentAssetId).toBe(entry.sourceAssetId)
    const fork = await compileEditRequest(restored, provider, {
      sourceAssetId: tree[1].assets[0],
      batchId: randomUUID(),
      targets: [target()],
      annotations: [mark]
    })
    const [leaf] = await restored.submitCompiledBatch([fork])
    await vi.waitFor(() => expect(restored.task(leaf.id)?.status).toBe('completed'))
    expect(new ImageCanvasTaskStore(path, request).versionTree(task.rootTaskId ?? '').map((t) => t.id)).toEqual([
      tree[0].id,
      task.id,
      leaf.id
    ])
  })
  it('selects a legal closest ratio and requested native resolution', () => {
    const options = [
      { ratio: '1:1', size: '1:1' },
      { ratio: '3:2', size: '3:2', resolution: '1K' as const },
      { ratio: '3:2', size: '3:2', resolution: '4K' as const }
    ]
    expect(
      resolveEditDimensions(
        { width: 1400, height: 1000 },
        '4K',
        { ...capabilities, dimensions: options },
        'gemini',
        'visual-guide'
      )
    ).toMatchObject({ size: '3:2', resolution: '4K' })
  })
  it('compresses only transfer copies to meet per-image and aggregate budgets', async () => {
    const root = await store.importLocalImage(url(source))
    const original = store.sourceBuffer(root.assetId)
    const large = Buffer.concat([original, Buffer.alloc(MAX_IMAGE_BYTES / 2 + 1)])
    const copy = { bytes: large, mime: 'image/png' }
    for (const dash of [true, false]) {
      const copies = await fitEditBudget(dash ? [copy] : [copy, copy], undefined, dash)
      expect(copies[0].mime).toBe('image/jpeg')
      expect(copies.reduce((n, c) => n + c.bytes.length, 0)).toBeLessThan(MAX_IMAGE_BYTES / 2)
      expect((await sharp(copies[0].bytes).metadata()).width).toBe(200)
    }
    expect(store.sourceBuffer(root.assetId)).toEqual(original)
    expect(decodeImage(await store.asset(root.assetId)).bytes).toEqual(original)
  })
  it('rejects empty edits, invalid target counts, and insufficient capacity with zero requests', async () => {
    await expect(compileEditBatch(store, [provider], { ...edit, annotations: [], prompt: '' })).rejects.toThrow(
      'invalid_edit_input'
    )
    await expect(
      compileEditBatch(store, [provider], { ...edit, targets: Array.from({ length: 5 }, target) })
    ).rejects.toThrow('invalid_edit_input')
    await expect(
      compileEditRequest(
        store,
        {
          ...provider,
          models: [{ ...model, capabilities: { ...capabilities, maxReferences: 1, supportsMask: false } }]
        },
        edit
      )
    ).rejects.toThrow('edit_reference_limit')
    expect(request).not.toHaveBeenCalled()
  })

  it('compiles whole-image restyle with prompt or style reference, rejects insufficient maxReferences, and distinguishes fingerprints', async () => {
    const styleRef = url(
      await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } })
        .png()
        .toBuffer()
    )
    const promptOnly = await compileEditRequest(
      store,
      provider,
      {
        ...edit,
        annotations: [],
        protectOutside: false,
        restyle: { scope: 'whole', prompt: 'Cinematic 35mm film' }
      },
      'zh-CN'
    )
    expect(promptOnly.editMeta).toEqual({ strategy: 'restyle', annotationCount: 0, protectOutside: false })
    expect(promptOnly.input.references).toHaveLength(1)
    expect(promptOnly.input.mask).toBeUndefined()
    expect(promptOnly.input.prompt).toContain('Restyle Image 1')
    expect(promptOnly.input.prompt).toContain('Cinematic 35mm film')
    expect(promptOnly.displayPrompt).toContain('风格重塑')
    expect(promptOnly.displayPrompt).not.toContain('Restyle Image 1')

    const withRef = await compileEditRequest(
      store,
      provider,
      {
        ...edit,
        annotations: [],
        protectOutside: false,
        restyle: { scope: 'whole', referenceDataUrl: styleRef }
      },
      'zh-CN'
    )
    expect(withRef.input.references).toHaveLength(2)
    expect(withRef.input.prompt).toContain('Image 2 is a style reference only')
    expect(withRef.displayPrompt).toBe('以图传风')
    expect(withRef.editFingerprint).not.toBe(promptOnly.editFingerprint)

    await expect(
      compileEditRequest(
        store,
        {
          ...provider,
          models: [{ ...model, capabilities: { ...capabilities, maxReferences: 1 } }]
        },
        {
          ...edit,
          annotations: [],
          protectOutside: false,
          restyle: { scope: 'whole', referenceDataUrl: styleRef }
        }
      )
    ).rejects.toThrow('references_exceed_model_limit')
  })

  it('compiles selection restyle via native mask or visual guide with protectOutside', async () => {
    const selMark: CanvasEditAnnotation = {
      number: 1,
      color: '#ff00ff',
      operation: 'selection',
      label: 'Sofa',
      geometry: { type: 'box', x: 0.25, y: 0.25, width: 0.5, height: 0.5 }
    }
    const maskEntry = await compileEditRequest(store, provider, {
      ...edit,
      annotations: [selMark],
      protectOutside: true,
      restyle: { scope: 'selection', prompt: 'Watercolor painting' }
    })
    expect(maskEntry.editMeta).toEqual({ strategy: 'restyle', annotationCount: 1, protectOutside: true })
    expect(maskEntry.input.references).toHaveLength(1)
    expect(maskEntry.input.mask).toBeTruthy()
    expect(maskEntry.protection?.protectOutsideRequested).toBe(true)

    const styleRef = url(
      await sharp({ create: { width: 16, height: 16, channels: 3, background: 'green' } })
        .png()
        .toBuffer()
    )
    const guideEntry = await compileEditRequest(store, provider, {
      ...edit,
      annotations: [selMark],
      protectOutside: true,
      restyle: { scope: 'selection', prompt: 'Oil painting', referenceDataUrl: styleRef }
    })
    expect(guideEntry.editMeta).toEqual({ strategy: 'restyle', annotationCount: 1, protectOutside: true })
    expect(guideEntry.input.references).toHaveLength(3)
    expect(guideEntry.input.mask).toBeUndefined()
    expect(guideEntry.input.prompt).toContain('Image 3 is a style reference only')
    expect(guideEntry.input.prompt).toContain('Sofa')
  })

  it('compiles resize via outpaint-mask and reframe across heterogeneous models and rejects oversized expansion', async () => {
    const geminiModel = { id: 'gemini-3-pro-image', name: 'Gemini', protocol: 'gemini' as const }
    const geminiCaps = defaultImageCapabilities(geminiModel)
    const multiProvider: ImageCanvasProvider = {
      ...provider,
      models: [
        { ...model, capabilities },
        { ...geminiModel, capabilities: geminiCaps }
      ]
    }
    const entries = await compileEditBatch(
      store,
      [multiProvider],
      {
        sourceDataUrl: url(source),
        annotations: [],
        batchId: randomUUID(),
        targets: [
          { taskId: randomUUID(), providerId: provider.id, modelId: model.id },
          { taskId: randomUUID(), providerId: provider.id, modelId: geminiModel.id }
        ],
        resolution: '2K',
        resize: { targetRatio: '1:1' }
      },
      'zh-CN'
    )
    expect(entries).toHaveLength(2)
    // OpenAI supports mask + auto -> outpaint-mask
    expect(entries[0].editMeta).toEqual({ strategy: 'outpaint-mask', annotationCount: 0, protectOutside: false })
    expect(entries[0].input.mask).toBeTruthy()
    expect(entries[0].input.references).toHaveLength(1)
    expect(entries[0].input.size).toBe('auto')
    const extMeta = await sharp(decodeImage(entries[0].input.references[0]).bytes).metadata()
    expect(extMeta.width).toBe(200)
    expect(extMeta.height).toBe(200)
    // Gemini does not support mask -> reframe with 1:1 ratio and 2K resolution
    expect(entries[1].editMeta).toEqual({ strategy: 'reframe', annotationCount: 0, protectOutside: false })
    expect(entries[1].input.mask).toBeUndefined()
    expect(entries[1].input.references).toHaveLength(1)
    expect(entries[1].input.aspectRatio).toBe('1:1')
    expect(entries[1].input.resolution).toBe('2K')
    expect(entries[0].displayPrompt).toContain('1:1')
    expect(entries[0].editFingerprint).not.toBe(entries[1].editFingerprint)

    // Asymmetric 4-side expansion
    const expEntry = await compileEditRequest(store, multiProvider, {
      sourceDataUrl: url(source),
      annotations: [],
      batchId: randomUUID(),
      targets: [{ taskId: randomUUID(), providerId: provider.id, modelId: geminiModel.id }],
      resize: { expansion: { top: 40, right: 0, bottom: 40, left: 60 } }
    })
    expect(expEntry.editMeta?.strategy).toBe('reframe')
    expect(expEntry.input.prompt).toContain('top')
    expect(expEntry.input.prompt).toContain('left')

    // Oversized expansion (> 8192) throws invalid_expansion
    const big = await sharp({ create: { width: 7000, height: 100, channels: 3, background: 'white' } })
      .png()
      .toBuffer()
    await expect(
      compileEditRequest(store, provider, {
        sourceDataUrl: url(big),
        annotations: [],
        batchId: randomUUID(),
        targets: [target()],
        resize: { expansion: { top: 0, right: 1500, bottom: 0, left: 0 } }
      })
    ).rejects.toThrow('invalid_expansion')
  })
})

it.each(['openai', 'gemini', 'seedream', 'dashscope', 'comfyui'] as const)(
  'selects only declared %s dimensions',
  (protocol) => {
    const caps = defaultImageCapabilities({
      id: protocol === 'gemini' ? 'gemini-3-pro-image' : model.id,
      name: 'test',
      protocol
    })
    for (const pref of ['follow', '1K', '2K', '4K'] as const) {
      const d = resolveEditDimensions({ width: 1536, height: 1024 }, pref, caps, protocol, 'visual-guide')
      expect(
        caps.dimensions.some((v) => v.size === d.size && v.ratio === d.aspectRatio && v.resolution === d.resolution)
      ).toBe(true)
      if (protocol === 'gemini' && pref !== 'follow') expect(d.resolution).toBe(pref)
      if (protocol === 'comfyui')
        expect(
          d.size
            .split('x')
            .map(Number)
            .every((n) => n % 8 === 0)
        ).toBe(true)
      if (protocol === 'openai' && pref === 'follow') expect(d.matchesSource).toBe(true)
    }
  }
)
it('shares one imported root and one protection raster across heterogeneous models', async () => {
  const gemini = { ...model, id: 'gemini-3-pro-image', protocol: 'gemini' as const }
  const mixed = { ...provider, models: [...provider.models, gemini] }
  const input = { ...edit, protectOutside: true, targets: [target(), { ...target(), modelId: gemini.id }] }
  const ready = new ImageCanvasTaskStore(path, request, pixelBlend)
  const imported = vi.spyOn(ready, 'importLocalImage')
  const entries = await compileEditBatch(ready, [mixed], input)
  expect(imported).toHaveBeenCalledExactlyOnceWith(edit.sourceDataUrl, edit.batchId)
  expect(entries[0].sourceAssetId).toBe(entries[1].sourceAssetId)
  expect(entries[0].protection?.blendMask).toBe(entries[1].protection?.blendMask)
  expect(entries.map((v) => v.input.references.length)).toEqual([1, 2])
  expect(entries[0].input.mask).toBeTruthy()
  expect(entries[1].input.mask).toBeUndefined()
  const bad = {
    ...mixed,
    models: [...provider.models, { ...gemini, capabilities: { ...defaultImageCapabilities(gemini), dimensions: [] } }]
  }
  await expect(compileEditBatch(ready, [bad], input).then((v) => ready.submitCompiledBatch(v))).rejects.toThrow(
    'image_dimensions_unsupported'
  )
  expect(request).not.toHaveBeenCalled()
  expect(ready.history()).toHaveLength(1)
  request.mockImplementation(async () =>
    Response.json({
      data: [{ b64_json: source.toString('base64') }],
      candidates: [{ content: { parts: [{ inlineData: { data: source.toString('base64') } }] } }]
    })
  )
  const [a, b] = await ready.submitCompiledBatch(entries)
  expect(a.rootTaskId).toEqual(b.rootTaskId)
  expect(a.referenceAssets?.[0]).toBe(b.referenceAssets?.[0])
  const stored = ready['tasks'].filter((v) => v.batchId === input.batchId)
  expect(stored[0].postProcess?.blendMaskAssetId).toBe(stored[1].postProcess?.blendMaskAssetId)
  await vi.waitFor(() =>
    expect([ready.task(a.id)?.status, ready.task(b.id)?.status]).toEqual(['completed', 'completed'])
  )
  expect(request).toHaveBeenCalledTimes(2)
})

it('persists all four protected branches before running at most two jobs at a time', async () => {
  const models = Array.from({ length: 4 }, (_, i) => ({ ...model, id: model.id + '-' + i, capabilities }))
  let active = 0,
    peak = 0
  const dir = path
  const local = vi.fn(async () => {
    const persisted = JSON.parse(readFileSync(join(dir, 'tasks.json'), 'utf8'))
    expect(persisted.filter((item: { postProcess?: unknown }) => item.postProcess)).toHaveLength(4)
    peak = Math.max(peak, ++active)
    await new Promise((resolve) => setTimeout(resolve, 30))
    active--
    return Response.json({ data: [{ b64_json: source.toString('base64') }] })
  })
  const ready = new ImageCanvasTaskStore(path, local, pixelBlend)
  const entries = await compileEditBatch(ready, [{ ...provider, models }], {
    ...edit,
    protectOutside: true,
    targets: models.map((m) => ({ ...target(), modelId: m.id }))
  })
  const tasks = await ready.submitCompiledBatch(entries)
  expect(tasks.slice(2).map((v) => v.phase)).toEqual(['queued', 'queued'])
  await vi.waitFor(() =>
    expect(tasks.map((v) => ready.task(v.id)?.protectOutsideState)).toEqual(Array(4).fill('applied'))
  )
  expect(peak).toBe(2)
  expect(local).toHaveBeenCalledTimes(4)
  ready.remove(tasks[0].id)
  const desc = ready['tasks'].find((v) => v.id === tasks[1].id)!
  expect((await ready['finalizeResult'](desc, source)).remoteEquivalent).toBe(false)
})
