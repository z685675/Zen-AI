import { expect, it } from 'vitest'

import type { AssistantProductOptions } from '../assistantProductTools'
import { reviewRule, startVisualReview, VisualCheckError } from '../assistantVisualReview'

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
