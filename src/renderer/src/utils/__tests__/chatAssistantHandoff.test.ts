import { AssistantMessageStatus, type Message } from '@renderer/types/newMessage'
import { describe, expect, it } from 'vitest'

import { boundHandoffContext, getHandoffUserMessage, shouldRecommendAssistantHandoff } from '../chatAssistantHandoff'

const eligible = {
  ordinaryChat: true,
  latest: true,
  loading: false,
  status: AssistantMessageStatus.SUCCESS,
  request: '请把预算整理成 Excel',
  reply: '好的，预算将按成本中心归类。'
}

describe('shouldRecommendAssistantHandoff', () => {
  it.each([
    '请把预算整理成 Excel',
    '請製作三頁投影片',
    'Create a PowerPoint deck from the data',
    'Organize the project files by month',
    '打开网页并填写表格'
  ])('recognizes a requested deliverable or action in %s', (request) => {
    expect(shouldRecommendAssistantHandoff({ ...eligible, request })).toBe(true)
  })

  it.each([
    { ordinaryChat: false },
    { latest: false },
    { loading: true },
    { status: AssistantMessageStatus.ERROR },
    { reply: '' }
  ])('requires an eligible completed reply (%j)', (constraints) => {
    expect(shouldRecommendAssistantHandoff({ ...eligible, ...constraints })).toBe(false)
  })

  const outline = Array.from(
    { length: 7 },
    (_, index) => `${index + 1}. ${'A specific recommendation. '.repeat(4)}`
  ).join('\n')
  it.each([
    'Translate this Excel report into French',
    'Explain how Excel charts work',
    '什么是财务报表？',
    '不用生成 PPT',
    '你好'
  ])('skips informational requests or small talk in %s even if an answer is structured', (request) => {
    expect(shouldRecommendAssistantHandoff({ ...eligible, request, reply: outline })).toBe(false)
  })

  it('recognizes a long structured reply to an open-ended task', () => {
    expect(
      shouldRecommendAssistantHandoff({ ...eligible, request: '帮我梳理这个季度的活动思路', reply: outline })
    ).toBe(true)
    expect(
      shouldRecommendAssistantHandoff({ ...eligible, request: '帮我梳理这个季度的活动思路', reply: '先明确目标。' })
    ).toBe(false)
  })
})

it('uses the matched request for grouped or historical replies', () => {
  const first = { id: 'first', role: 'user' } as Message
  const recent = { id: 'recent', role: 'user' } as Message
  const reply = { id: 'response', role: 'assistant', askId: first.id } as Message
  expect(getHandoffUserMessage([first, recent, reply], reply)).toBe(first)
  expect(getHandoffUserMessage([first, recent, reply], { ...reply, askId: undefined })).toBe(recent)
})

it('prioritizes the current pair and attachment paths with bounded recent context', () => {
  const recent = ['irrelevant history', ...Array(4).fill('early' + '🙂'.repeat(5000) + 'late')]
  const normal = { request: 'full request', reply: 'full outline', recent, attachments: ['C:/workspace/report.xlsx'] }
  expect(boundHandoffContext(normal, '[cut]')).toEqual({
    ...normal,
    recent: [expect.stringContaining('[cut]')]
  })
  const bounded = boundHandoffContext({ ...normal, request: 'start' + '🙂'.repeat(30_000) + 'end' }, '[cut]')
  expect(bounded.request).toMatch(/^start[\s\S]*\[cut\][\s\S]*end$/u)
  expect(bounded.request.length).toBeLessThanOrEqual(10000)
  expect(bounded.recent[0].length).toBeLessThan(2500)
  expect(bounded.recent[0]).not.toContain('irrelevant history')
})
