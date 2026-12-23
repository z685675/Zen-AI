import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { validateEditInput } from '../edit/validateEditInput'
import { canvasErrorCode } from '../errors'

const providers = [
  {
    id: 'p',
    name: 'Provider',
    apiHost: 'https://example.test',
    apiKey: 'test',
    models: [
      { id: 'a', name: 'A', protocol: 'openai' as const },
      { id: 'b', name: 'B', protocol: 'openai' as const }
    ]
  }
]
const target = { taskId: randomUUID(), providerId: 'p', modelId: 'a' }
const geometry = { type: 'box', x: 0, y: 0, width: 1, height: 1 }
const annotation = { number: 1, geometry, operation: 'markup', color: '#EEaa00', prompt: 'blue' }
const input = { batchId: randomUUID(), targets: [target], sourceAssetId: randomUUID(), annotations: [annotation] }
const check = (patch: object) => validateEditInput({ ...input, ...patch }, providers)
const points = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 0, y: 1 }
]
const resize = { targetRatio: '16:9' }
const restyle = { scope: 'whole', prompt: 'oil' }
describe('edit input boundary', () => {
  it('accepts a dot, polygon and rectangle together with distinct models', async () => {
    const annotations = [
      annotation,
      { ...annotation, number: 2, geometry: { type: 'stroke', radius: 0.1, points: [points[0]] } },
      { ...annotation, number: 3, geometry: { type: 'polygon', points } }
    ]
    expect(
      (await check({ annotations, targets: [target, { ...target, modelId: 'b', taskId: randomUUID() }] })).annotations
    ).toEqual(annotations)
  })
  it.each([
    { ...geometry, width: 0 },
    { ...geometry, x: NaN },
    { ...geometry, height: Infinity },
    { ...geometry, y: 0.1 },
    { type: 'polygon', points: points.slice(1) },
    { type: 'polygon', points: Array(257).fill(points[0]) },
    { type: 'polygon', points: [points[0], points[1], points[0]] },
    { type: 'stroke', radius: -1, points },
    { type: 'stroke', radius: 0.1, points: [] },
    { type: 'stroke', radius: 0.1, points: [{ x: 0, y: 1.001 }] }
  ])('rejects invalid geometry %#', async (geometry) => {
    await expect(check({ annotations: [{ ...annotation, geometry }] })).rejects.toThrow('invalid_edit_input')
  })
  it.each([
    { parentTaskId: randomUUID() },
    { sourceAssetId: undefined },
    { sourceAssetId: '../path' },
    { sourceDataUrl: 'data:image/png;base64,bad' },
    { sourceAssetId: undefined, sourceDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
    { targets: [] },
    { targets: Array(5).fill(target) },
    { targets: [target, { ...target, modelId: 'b' }] },
    { targets: [target, { ...target, taskId: randomUUID() }] },
    { targets: [{ ...target, providerId: 'other' }] },
    { annotations: [annotation, annotation] },
    { annotations: Array(9).fill(annotation) },
    { annotations: [{ ...annotation, color: 'url(http://evil)' }] },
    { annotations: [{ ...annotation, label: 'x'.repeat(121) }] },
    { annotations: [{ ...annotation, prompt: 'x'.repeat(2001) }] },
    { prompt: 'x'.repeat(16000) },
    { resolution: '3K' },
    { protectOutside: 'no' },
    { resize: { targetRatio: '2:0' }, annotations: [] },
    { resize: { expansion: { left: 2049, right: 0, top: 1, bottom: 2 } }, annotations: [] }
  ])('rejects malformed fields %#', async (patch) => {
    await expect(check(patch)).rejects.toThrow()
  })
  it.each([
    { resize },
    { resize, annotations: [], protectOutside: true },
    { resize, restyle, annotations: [] },
    { restyle, annotations: [], protectOutside: true },
    { annotations: [], restyle: { ...restyle, scope: 'selection' } }
  ])('rejects incompatible operations %#', async (patch) => {
    await expect(check(patch)).rejects.toThrow('incompatible_edit_operations')
  })
  it('allows selection-scoped style protection', async () => {
    await check({
      annotations: [{ ...annotation, operation: 'selection', prompt: undefined }],
      restyle: { ...restyle, scope: 'selection' },
      protectOutside: true
    })
  })
  it('only allows complete known error codes', () => {
    for (const message of [
      'C:\\private\\source.png',
      'sharp: bad header',
      'studio_server_private_token',
      'invalid_mask {"secret":true}'
    ])
      expect(canvasErrorCode(new Error(message))).toBe('canvas_operation_failed')
    expect(canvasErrorCode(new Error('invalid_mask'))).toBe('invalid_mask')
  })
})
