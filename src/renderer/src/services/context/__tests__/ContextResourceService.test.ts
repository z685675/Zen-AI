import type { ContextResource } from '@renderer/types'
import { approximateTokenSize } from 'tokenx'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const storedResources: ContextResource[] = []

vi.mock('@renderer/databases', () => ({
  default: {
    context_resources: {
      put: async (resource: ContextResource) => {
        storedResources.push(resource)
      },
      bulkDelete: async (ids: string[]) => {
        for (let index = storedResources.length - 1; index >= 0; index -= 1) {
          if (ids.includes(storedResources[index].id)) {
            storedResources.splice(index, 1)
          }
        }
      },
      where: (field: keyof ContextResource) => ({
        equals: (value: unknown) => {
          const matching = () => storedResources.filter((resource) => resource[field] === value)
          return {
            first: async () => matching()[0],
            and: (predicate: (resource: ContextResource) => boolean) => ({
              first: async () => matching().find(predicate)
            }),
            toArray: async () => matching(),
            delete: async () => {
              for (let index = storedResources.length - 1; index >= 0; index -= 1) {
                if (storedResources[index][field] === value) {
                  storedResources.splice(index, 1)
                }
              }
            }
          }
        }
      })
    }
  }
}))

import {
  chunkContextResourceText,
  deleteContextResourcesForMessages,
  fitAssistantResourceContext,
  fitResourceSearchContextToTokenBudget,
  formatResourceSearchContext,
  planContextResourceRetrieval,
  saveStructuredFileContextResource,
  saveTextContextResource,
  searchContextResources
} from '../ContextResourceService'

describe('ContextResourceService', () => {
  beforeEach(() => {
    storedResources.length = 0
  })

  it('chunks long text without dropping content', () => {
    const text = Array.from({ length: 20 }, (_, index) => `Section ${index}\n${'content '.repeat(100)}`).join('\n\n')
    const chunks = chunkContextResourceText(text, 300)

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.map((chunk) => chunk.text).join('\n\n')).toContain('Section 0')
    expect(chunks.map((chunk) => chunk.text).join('\n\n')).toContain('Section 19')
    expect(chunks.every((chunk) => chunk.tokenEstimate > 0)).toBe(true)
  })

  it('retrieves exact identifiers from persisted resources', async () => {
    const conversationId = `resource-test-${Date.now()}`
    await saveTextContextResource({
      conversationId,
      sourceName: 'research-notes.txt',
      text: `General introduction.

The exact project identifier is ZEN-CONTEXT-94731 and the approved budget is 18,640 yuan.

Closing notes.`
    })

    const results = await searchContextResources({
      conversationId,
      query: 'What was the identifier ZEN-CONTEXT-94731?'
    })

    expect(results[0]?.chunk.text).toContain('ZEN-CONTEXT-94731')
    expect(formatResourceSearchContext(results)).toContain('research-notes.txt')
  })

  it('deduplicates simultaneous writes for the same conversation and content', async () => {
    const writes = await Promise.all(
      Array.from({ length: 6 }, () =>
        saveTextContextResource({
          conversationId: 'concurrent-topic',
          sourceName: 'same-source.txt',
          text: 'The same content was submitted at the same time.'
        })
      )
    )

    expect(new Set(writes.map((resource) => resource.id)).size).toBe(1)
    expect(storedResources.filter((resource) => resource.conversationId === 'concurrent-topic')).toHaveLength(1)
  })

  it('uses semantic aliases when the query and source use different wording', async () => {
    const conversationId = `resource-semantic-${Date.now()}`
    await saveTextContextResource({
      conversationId,
      sourceName: 'finance-plan.txt',
      text: '项目的批准预算为 86 万元，主要投入内容制作和线下活动。'
    })

    const results = await searchContextResources({
      conversationId,
      query: '这个方案预计需要花费多少钱？'
    })

    expect(results[0]?.sourceName).toBe('finance-plan.txt')
    expect(results[0]?.semanticScore).toBeGreaterThan(0)
  })

  it('never lets one oversized retrieval chunk bypass the token budget', async () => {
    const conversationId = `resource-budget-${Date.now()}`
    const resource = await saveTextContextResource({
      conversationId,
      sourceName: 'large-table.xlsx',
      text: `年度销售表\n${Array.from({ length: 400 }, (_, index) => `第${index + 1}行：华东区域销售额为 ${index * 100} 元`).join('\n')}`
    })
    // Existing resource rows can still have 4k-token chunks.
    resource.chunks = chunkContextResourceText(resource.chunks.map((chunk) => chunk.text).join('\n'), 4_000)

    const results = await searchContextResources({
      conversationId,
      query: '华东区域销售额',
      tokenBudget: 900
    })

    expect(results.length).toBeGreaterThan(0)
    expect(results[0].chunk.tokenEstimate).toBeLessThanOrEqual(900)
    expect(results[0].chunk.metadata?.truncatedForBudget).toBe(true)
    expect(results[0].chunk.text).toContain('本段资料因当前上下文预算已截断')
  })

  it('excludes original messages and only retrieves omitted document or webpage passages', async () => {
    const conversationId = 'retrieval-coverage'
    const directPage = 'DIRECT_EVIDENCE The requested reference appears in the full webpage text.'
    const latestPage = await saveTextContextResource({
      conversationId,
      sourceMessageId: 'recent',
      sourceName: 'page',
      text: directPage,
      metadata: { sourceType: 'web-page' }
    })
    const directUser = await saveTextContextResource({
      conversationId,
      sourceMessageId: 'recent',
      sourceName: 'conversation-user',
      text: 'DIRECT_EVIDENCE is the original input.'
    })
    const prior = await saveTextContextResource({
      conversationId,
      sourceMessageId: 'archived',
      sourceName: 'old.txt',
      text: 'DIRECT_EVIDENCE ARCHIVED_ANSWER can be recalled.'
    })
    const sourceIds = ['recent']
    const messages = [{ role: 'user' as const, content: directPage }]
    const plan = planContextResourceRetrieval([latestPage, directUser, prior], sourceIds, messages, false)
    expect(plan).toEqual({ resources: [], unsentResources: [] })

    const partialPage = await saveTextContextResource({
      conversationId,
      sourceMessageId: 'recent',
      sourceName: 'partial-page',
      text: `${'already forwarded text '.repeat(6)}MISSING_EVIDENCE explains the omitted section.`,
      metadata: { sourceType: 'web-page' }
    })
    const directMessages = [...messages, { role: 'user' as const, content: 'already forwarded text '.repeat(6) }]
    const checkpoint = planContextResourceRetrieval(
      [latestPage, directUser, prior, partialPage],
      sourceIds,
      directMessages,
      true
    )
    const results = await searchContextResources({
      ...checkpoint,
      conversationId,
      excludeSourceMessageIds: sourceIds,
      query: 'DIRECT_EVIDENCE MISSING_EVIDENCE ARCHIVED_ANSWER'
    })
    expect(results.map(({ sourceName }) => sourceName).sort()).toEqual(['old.txt', 'partial-page'])
    expect(results.find(({ sourceName }) => sourceName === 'partial-page')?.chunk.text).toBe(
      'MISSING_EVIDENCE explains the omitted section.'
    )
    expect(
      await searchContextResources({ conversationId, excludeSourceMessageIds: sourceIds, query: 'DIRECT_EVIDENCE' })
    ).toEqual([expect.objectContaining({ sourceName: 'old.txt' })])
  })

  it('counts retrieval wrappers and locators in the final token budget', () => {
    const results = [
      {
        resourceId: 'resource-1',
        sourceName: 'large-table.xlsx',
        chunk: {
          id: 'chunk-1',
          index: 0,
          text: '表格内容 '.repeat(2_000),
          tokenEstimate: 2_000,
          metadata: { sheet: '年度汇总', cellRange: 'A1:Z200' }
        },
        lexicalScore: 20,
        semanticScore: 1,
        score: 38
      }
    ] as ContextResourceSearchResult[]

    const followUp = fitAssistantResourceContext([...results, ...results, ...results])
    expect(followUp).toContain('large-table.xlsx')
    expect(new TextEncoder().encode(followUp).length).toBeLessThanOrEqual(4096)
    expect(results[0].chunk.text).toHaveLength(10000)
    const formatted = fitResourceSearchContextToTokenBudget(results, 300)

    expect(approximateTokenSize(formatted)).toBeLessThanOrEqual(300)
    expect(formatted).toContain('large-table.xlsx')
    expect(formatted).toContain('最终上下文预算已截断')
  })

  it('preserves structured locators and reuses parsed file content', async () => {
    const read = vi.fn(async () => ({
      parserVersion: 1,
      format: 'pptx',
      sections: [
        {
          text: '年度增长目标为 35%。',
          metadata: { slide: 8, section: '年度目标' }
        }
      ]
    }))

    const first = await saveStructuredFileContextResource({
      conversationId: 'structured-topic',
      sourceMessageId: 'message-1',
      sourceName: 'annual-plan.pptx',
      fileFingerprint: 'file-1:100:pptx',
      read
    })
    const second = await saveStructuredFileContextResource({
      conversationId: 'structured-topic',
      sourceMessageId: 'message-1',
      sourceName: 'annual-plan.pptx',
      fileFingerprint: 'file-1:100:pptx',
      read
    })

    expect(first.resource.chunks[0].metadata).toMatchObject({ slide: 8, section: '年度目标' })
    expect(second.cacheHit).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('deletes resources associated with removed messages', async () => {
    const conversationId = `resource-delete-${Date.now()}`
    await saveTextContextResource({
      conversationId,
      sourceName: 'message-one',
      sourceMessageId: 'message-1',
      text: 'Keep this exact source relationship.'
    })
    await saveTextContextResource({
      conversationId,
      sourceName: 'message-two',
      sourceMessageId: 'message-2',
      text: 'This resource should remain.'
    })

    await deleteContextResourcesForMessages(conversationId, ['message-1'])

    expect(storedResources.map((resource) => resource.sourceMessageId)).toEqual(['message-2'])
  })
})
