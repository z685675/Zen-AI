import sharp from 'sharp'
import { expect, it, vi } from 'vitest'

import type { AssistantProductOptions } from '../assistantProductTools'
import { inlinePreview, reviewRule, startVisualReview, VisualCheckError } from '../assistantVisualReview'

vi.mock('../assistantFileSafety', () => ({ writeAssistantOutput: async (file: string) => ({ path: file }) }))
const product = (): AssistantProductOptions => ({
  workspace: '.',
  approveOverwrite: async () => false,
  readNativeSkills: async () => []
})

const payload = (result: ReturnType<ReturnType<typeof startVisualReview>['finish']>) =>
  JSON.parse((result.content[0] as { text: string }).text)

it('returns five visual checks and only asks for repairs when there is a material defect', () => {
  const output = payload(startVisualReview(product(), 'deck.pptx').finish({ status: 'ok' }))
  expect(output.guidance).toBe(reviewRule)
  expect(output.guidance.match(/^[1-5]\. /gm)).toHaveLength(5)
  for (const key of ['clipping', 'table headers', 'KPI labels', 'match the source', 'jagged edges']) {
    expect(output.guidance).toContain(key)
  }
  expect(output.guidance).toContain('If all checks pass, deliver immediately')
  expect(output.guidance).toContain('Fix only material defects and recheck the affected views')
})

it('preserves the shared two-repair budget and stops if previews are unavailable', () => {
  const options = product()
  for (const [index, file] of ['deck.pptx', 'deck (1).pptx', 'deck (2).pptx'].entries()) {
    expect(payload(startVisualReview(options, file).finish({})).repairs_remaining).toBe(2 - index)
  }
  expect(() => startVisualReview(options, 'deck.pptx')).toThrow('Visual repair limit reached')
  const result = startVisualReview(options, 'page.html').failed(new VisualCheckError('Preview unavailable', true))
  expect(result.isError).toBe(true)
  expect(payload(result)).toMatchObject({ repairs_remaining: 0, guidance: expect.stringContaining('STOP repairs') })
})

it('shares the hard pixel and byte budget across calls and maps skipped pages', async () => {
  const options = { ...product(), vision: true }
  const png = await sharp({ create: { width: 960, height: 1200, channels: 3, background: '#ddd' } })
    .png()
    .toBuffer()
  for (let i = 0; i < 2; i++) expect(await inlinePreview(options, png)).toBeDefined()
  const review = startVisualReview(options, 'deck.pdf')
  for (let i = 1; i <= 4; i++) await review.save(i, png)
  const output = review.finish({})
  expect(payload(output)).toMatchObject({ attached_pages: [1, 2], unchecked_pages: [3, 4] })
  for (const item of output.content.slice(1))
    expect(item.type === 'image' && Buffer.from(item.data, 'base64').length).toBeLessThanOrEqual(45 * 1024)
})

it('never forwards a noisy JPEG above the page or contact sheet cap', async () => {
  const raw = Buffer.alloc(576 * 720 * 3)
  let x = 1
  for (let i = 0; i < raw.length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    raw[i] = x >>> 24
  }
  const noisy = await sharp(raw, { raw: { width: 576, height: 720, channels: 3 } })
    .png()
    .toBuffer()
  const options = { ...product(), vision: true }
  const atLowest = await sharp(noisy).jpeg({ quality: 48, mozjpeg: true }).toBuffer()
  expect(atLowest.length).toBeGreaterThan(45 * 1024)
  expect((await inlinePreview(options, noisy))?.data.length).toBeUndefined()
  const sheet = await inlinePreview(options, noisy, true)
  if (sheet) expect(Buffer.from(sheet.data, 'base64').length).toBeLessThanOrEqual(120 * 1024)
}, 15000)
