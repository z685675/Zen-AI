import { afterEach, expect, it, vi } from 'vitest'

import { captureScope, invalidateScope } from '../../services/accountScope'
import { fetchImageStudioBootstrap, studioModels } from '../../services/imageCanvas/studio'
import { chooseImage, probeAssistantImageAccess } from '../assistantImageAccess'
const provider = {
  id: 'zen',
  name: 'Zen',
  apiHost: 'https://mock.invalid/tenant/v1',
  apiKey: 'fixture',
  models: [{ id: 'fixed', name: 'Fixed', protocol: 'openai' as const }]
}
const models = [
  { id: 'fixed', protocol: 'images', sizes: ['1536x1024'], max_images: 1, max_references: 0 },
  {
    id: 'dynamic',
    protocol: 'gemini',
    sizes: ['1K', '2K', '4K'],
    aspect_ratios: ['16:9'],
    max_images: 1,
    max_references: 3
  },
  { id: 'hidden', protocol: 'images', priced: false, max_images: 1, max_references: 0 }
]
const response = (data: object = {}) =>
  Response.json({ success: true, data: { models, submission_lookup: true, ...data } })
afterEach(() => {
  vi.useRealTimers()
  invalidateScope({ reason: 'account-switch' })
})
it.each([true, false])('supports old and new consumers with optional recommendations %s', async (advice) => {
  const request = vi.fn(async () =>
    response(
      advice
        ? {
            assistant_default_image_model: 'dynamic',
            assistant_recommended_models: ['hidden', 'gone', 'dynamic', 'dynamic']
          }
        : {}
    )
  )
  expect((await studioModels(provider, request)).map((m) => m.id)).toEqual(['fixed'])
  const data = await fetchImageStudioBootstrap(provider, request)
  expect(chooseImage(data, {}, 0, false).modelId).toBe(advice ? 'dynamic' : 'fixed')
  expect(chooseImage(data, { aspect_ratio: '16:9', resolution: '2K' }, 2, false)).toMatchObject({
    modelId: 'dynamic',
    size: '16:9',
    resolution: '2K'
  })
  expect(chooseImage(data, { aspect_ratio: '3:2' }, 0, false).size).toBe('1536x1024')
  for (const model of ['hidden', 'gone', 'fixed'])
    expect(() => chooseImage(data, { model, aspect_ratio: '16:9' }, 0, false)).toThrow('Available combinations')
  expect(() => chooseImage(data, {}, 4, false)).toThrow()
  expect(() => chooseImage(data, {}, 1, true)).toThrow()
  expect(request.mock.calls[0][0]).toBe('https://mock.invalid/tenant/api/image-studio/bootstrap')
})
it('disallows paid admission if submission lookup is missing', async () => {
  const data = await fetchImageStudioBootstrap(provider, async () => response({ submission_lookup: undefined }))
  expect(data.submissionLookup).toBe(false)
  expect(() => chooseImage(data, {}, 0, false)).toThrow()
})
it('shares only the same tenant, owner, generation and key, refreshes on expiry', async () => {
  vi.useFakeTimers()
  const lease = await captureScope({ credential: 'A' })
  const request = vi.fn(async () => response())
  const first = probeAssistantImageAccess(provider, lease, request)
  expect(probeAssistantImageAccess(provider, lease, request)).toBe(first)
  await first
  await probeAssistantImageAccess({ ...provider, apiHost: 'https://mock.invalid/other/v1' }, lease, request)
  await probeAssistantImageAccess({ ...provider, apiKey: 'other' }, lease, request)
  await probeAssistantImageAccess(provider, await captureScope({ credential: 'B' }), request)
  expect(request).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(31000)
  const changed = await probeAssistantImageAccess(provider, lease, async () => response({ models: [] }))
  expect(changed?.models).toEqual([])
})
it('drops delayed results after account changes and bounds a stalled transport', async () => {
  vi.useFakeTimers()
  const gate = Promise.withResolvers<Response>()
  const lease = await captureScope({ credential: 'A' })
  const first = probeAssistantImageAccess(provider, lease, () => gate.promise)
  invalidateScope({ reason: 'account-switch' })
  gate.resolve(response())
  expect(await first).toBeUndefined()
  const next = probeAssistantImageAccess(provider, await captureScope({ credential: 'B' }), () => new Promise(() => {}))
  await vi.advanceTimersByTimeAsync(3000)
  expect(await next).toBeUndefined()
})
