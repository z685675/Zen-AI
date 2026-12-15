import { REFERENCE_PROMPT } from '@renderer/config/prompts'
import WebSearchService from '@renderer/services/WebSearchService'
import type { Provider, WebSearchProvider, WebSearchProviderResponse } from '@renderer/types'
import type { ExtractResults } from '@renderer/utils/extract'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { containsSensitiveSearchContent, refusesWebSearch, sanitizeWebSearchQuery } from '@shared/searchIntent'
import { type InferToolInput, type InferToolOutput, tool } from 'ai'
import * as z from 'zod'

function safeQuery(value: string) {
  return Array.from(sanitizeWebSearchQuery(value)).slice(0, 300).join('')
}

export const webSearchToolWithPreExtractedKeywords = (
  webSearchProviderId: WebSearchProvider['id'],
  extractedKeywords: {
    question: string[]
    sensitive?: boolean
    blocked?: boolean
    links?: string[]
  },
  requestId: string,
  provider?: Provider
) => {
  const webSearchProvider = WebSearchService.getWebSearchProvider(webSearchProviderId)
  const sensitive = extractedKeywords.sensitive || extractedKeywords.question.some(containsSensitiveSearchContent)
  const preparedQueries = sensitive ? [] : extractedKeywords.question.map(safeQuery).filter(Boolean)
  // Bind only the active request's rotated credential. Keep it out of traces and RequestInit.
  const baseURL = provider?.apiHost?.trim()
  const apiKey = provider?.apiKey?.trim()
  const useGateway =
    webSearchProviderId === 'auto-free' &&
    provider?.enabled !== false &&
    (provider?.type === 'new-api' || isZenManagedApiHost(baseURL)) &&
    baseURL &&
    apiKey &&
    !/[\s,]/.test(apiKey)

  return tool({
    description:
      'Search for current facts, source verification or explicit requests only. Provide one concise public query without personal details. For today, latest, current or recent queries use the supplied current date, never invent a past date, and verify freshness against source dates.',

    inputSchema: z.object({
      query: z.string().optional(),
      freshness: z.enum(['day', 'week', 'month', 'year']).optional()
    }),

    execute: async ({ query, freshness }) => {
      if (
        extractedKeywords.blocked ||
        extractedKeywords.question.some(refusesWebSearch) ||
        refusesWebSearch(query ?? '') ||
        containsSensitiveSearchContent(query ?? '') ||
        (sensitive && !query?.trim())
      ) {
        return {
          query: '',
          results: [],
          reason: 'Search blocked by privacy settings. Do not retry with private details.'
        }
      }
      const keyword = safeQuery(query ?? '')
      const finalQueries = keyword ? [keyword] : preparedQueries

      let searchResults: WebSearchProviderResponse = {
        query: '',
        results: []
      }
      // 检查是否需要搜索
      if (!webSearchProvider || !finalQueries.length || finalQueries[0] === 'not_needed') {
        return searchResults
      }

      // 构建 ExtractResults 结构用于 processWebsearch
      const extractResults: ExtractResults = {
        websearch: {
          question: finalQueries,
          links: sensitive ? undefined : extractedKeywords.links
        }
      }
      searchResults = await WebSearchService.processWebsearch(
        webSearchProvider,
        extractResults,
        requestId,
        useGateway
          ? (text, count) =>
              window.api.searchService.searchManagedGateway({ baseURL, apiKey, query: text, count, freshness })
          : undefined
      )

      return searchResults
    },
    toModelOutput: ({ output: results }) => {
      let summary =
        'reason' in results ? String(results.reason) : 'No usable sources were found. Disclose this limitation.'
      if (results.query && results.results.length > 0) {
        summary = `Found ${results.results.length} relevant sources. Use [number] format to cite specific information.`
      }

      const citationData = results.results.map((result, index) => ({
        number: index + 1,
        title: result.title,
        content: result.content,
        url: result.url
      }))

      // 🔑 返回引用友好的格式，复用 REFERENCE_PROMPT 逻辑
      const referenceContent = `\`\`\`json\n${JSON.stringify(citationData, null, 2)}\n\`\`\``
      const fullInstructions = REFERENCE_PROMPT.replace(
        '{question}',
        "Based on the search results, please answer the user's question with proper citations."
      ).replace('{references}', referenceContent)
      return {
        type: 'content',
        value: [
          {
            type: 'text',
            text: 'This tool searches for relevant information and formats results for easy citation. The returned sources should be cited using [1], [2], etc. format in your response.'
          },
          {
            type: 'text',
            text: summary
          },
          {
            type: 'text',
            text: fullInstructions
          }
        ]
      }
    }
  })
}

// export const webSearchToolWithExtraction = (
//   webSearchProviderId: WebSearchProvider['id'],
//   requestId: string,
//   assistant: Assistant
// ) => {
//   const webSearchService = WebSearchService.getInstance(webSearchProviderId)

//   return tool({
//     name: 'web_search_with_extraction',
//     description: 'Search the web for information with automatic keyword extraction from user messages',
//     inputSchema: z.object({
//       userMessage: z.object({
//         content: z.string().describe('The main content of the message'),
//         role: z.enum(['user', 'assistant', 'system']).describe('Message role')
//       }),
//       lastAnswer: z.object({
//         content: z.string().describe('The main content of the message'),
//         role: z.enum(['user', 'assistant', 'system']).describe('Message role')
//       })
//     }),
//     outputSchema: z.object({
//       extractedKeywords: z.object({
//         question: z.array(z.string()),
//         links: z.array(z.string()).optional()
//       }),
//       searchResults: z.array(
//         z.object({
//           query: z.string(),
//           results: WebSearchProviderResult
//         })
//       )
//     }),
//     execute: async ({ userMessage, lastAnswer }) => {
//       const lastUserMessage: Message = {
//         id: requestId,
//         role: userMessage.role,
//         assistantId: assistant.id,
//         topicId: 'temp',
//         createdAt: new Date().toISOString(),
//         status: UserMessageStatus.SUCCESS,
//         blocks: []
//       }

//       const lastAnswerMessage: Message | undefined = lastAnswer
//         ? {
//             id: requestId + '_answer',
//             role: lastAnswer.role,
//             assistantId: assistant.id,
//             topicId: 'temp',
//             createdAt: new Date().toISOString(),
//             status: UserMessageStatus.SUCCESS,
//             blocks: []
//           }
//         : undefined

//       const extractResults = await extractSearchKeywords(lastUserMessage, assistant, {
//         shouldWebSearch: true,
//         shouldKnowledgeSearch: false,
//         lastAnswer: lastAnswerMessage
//       })

//       if (!extractResults?.websearch || extractResults.websearch.question[0] === 'not_needed') {
//         return 'No search needed or extraction failed'
//       }

//       const searchQueries = extractResults.websearch.question
//       const searchResults: Array<{ query: string; results: any }> = []

//       for (const query of searchQueries) {
//         // 构建单个查询的ExtractResults结构
//         const queryExtractResults: ExtractResults = {
//           websearch: {
//             question: [query],
//             links: extractResults.websearch.links
//           }
//         }
//         const response = await webSearchService.processWebsearch(queryExtractResults, requestId)
//         searchResults.push({
//           query,
//           results: response
//         })
//       }

//       return { extractedKeywords: extractResults.websearch, searchResults }
//     }
//   })
// }

// export type WebSearchToolWithExtractionOutput = InferToolOutput<ReturnType<typeof webSearchToolWithExtraction>>

export type WebSearchToolOutput = InferToolOutput<ReturnType<typeof webSearchToolWithPreExtractedKeywords>>
export type WebSearchToolInput = InferToolInput<ReturnType<typeof webSearchToolWithPreExtractedKeywords>>
