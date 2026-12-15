/**
 * 搜索编排插件
 *
 * 功能：
 * 1. onRequestStart: 智能意图识别 - 分析是否需要网络搜索、知识库搜索、记忆搜索
 * 2. transformParams: 根据意图分析结果动态添加对应的工具
 * 3. onRequestEnd: 自动记忆存储
 */
import {
  type AiPlugin,
  type AiRequestContext,
  definePlugin,
  type StreamTextParams,
  type StreamTextResult
} from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
// import { generateObject } from '@cherrystudio/ai-core'
import { SEARCH_SUMMARY_PROMPT_KNOWLEDGE_ONLY } from '@renderer/config/prompts'
import { getDefaultModel, getProviderByModel } from '@renderer/services/AssistantService'
import store from '@renderer/store'
import { selectCurrentUserId, selectGlobalMemoryEnabled, selectMemoryConfig } from '@renderer/store/memory'
import type { Assistant, Message, Provider } from '@renderer/types'
import type { ExtractResults } from '@renderer/utils/extract'
import { extractInfoFromXML } from '@renderer/utils/extract'
import { findFileBlocks, findImageBlocks, getMainTextContent } from '@renderer/utils/messageUtils/find'
import { shouldSuppressAutoWebSearch } from '@shared/searchIntent'
import type { LanguageModel, ModelMessage } from 'ai'
import { generateText } from 'ai'
import { isEmpty } from 'lodash'

import { MemoryProcessor } from '../../services/MemoryProcessor'
import { knowledgeSearchTool } from '../tools/KnowledgeSearchTool'
import { memorySearchTool } from '../tools/MemorySearchTool'
import { webSearchToolWithPreExtractedKeywords } from '../tools/WebSearchTool'

const logger = loggerService.withContext('SearchOrchestrationPlugin')

export const getMessageContent = (message: ModelMessage) => {
  if (typeof message.content === 'string') return message.content
  return message.content.reduce((acc, part) => {
    if (part.type === 'text') {
      return acc + part.text + '\n'
    }
    return acc
  }, '')
}

// Prefer the authored text over compacted context, excerpts and tool annotations.
function chatSearchInput(message?: ModelMessage, uiMessage?: Message) {
  if (uiMessage?.blocks?.length) {
    return {
      query: getMainTextContent(uiMessage).trim(),
      hasAttachment: findFileBlocks(uiMessage).length > 0 || findImageBlocks(uiMessage).length > 0
    }
  }
  const parts = message?.content
  const fileMarker = /^\[附件资料，|^file: .+\n\n/m
  let hasAttachment = false
  const texts: string[] = []
  if (typeof parts === 'string') {
    hasAttachment = fileMarker.test(parts)
    texts.push(parts.split(fileMarker, 1)[0])
  } else {
    for (const part of parts ?? []) {
      if (part.type === 'file' || part.type === 'image') hasAttachment = true
      if (part.type !== 'text') continue
      if (fileMarker.test(part.text)) hasAttachment = true
      texts.push(part.text.split(fileMarker, 1)[0])
    }
  }
  const content = texts.join('\n')
  return {
    query: content.split(/<(?:web-page-context|local-resource-context|current-time)>/, 1)[0].trim(),
    hasAttachment: hasAttachment || /<local-resource-context>/.test(content)
  }
}

// === Schema Definitions ===

// const WebSearchSchema = z.object({
//   question: z
//     .array(z.string())
//     .describe('Search queries for web search. Use "not_needed" if no web search is required.'),
//   links: z.array(z.string()).optional().describe('Specific URLs to search or summarize if mentioned in the query.')
// })

// const KnowledgeSearchSchema = z.object({
//   question: z
//     .array(z.string())
//     .describe('Search queries for knowledge base. Use "not_needed" if no knowledge search is required.'),
//   rewrite: z
//     .string()
//     .describe('Rewritten query with alternative phrasing while preserving original intent and meaning.')
// })

// const SearchIntentAnalysisSchema = z.object({
//   websearch: WebSearchSchema.optional().describe('Web search intent analysis results.'),
//   knowledge: KnowledgeSearchSchema.optional().describe('Knowledge base search intent analysis results.')
// })

// type SearchIntentResult = z.infer<typeof SearchIntentAnalysisSchema>

// let isAnalyzing = false
/**
 * 🧠 意图分析函数 - 使用 XML 解析
 */
async function analyzeSearchIntent(
  lastUserMessage: ModelMessage,
  assistant: Assistant,
  options: {
    lastAnswer?: ModelMessage
    context: AiRequestContext
    topicId: string
  }
): Promise<ExtractResults | undefined> {
  const { lastAnswer, context } = options

  // 构建消息上下文 - 简化逻辑
  const chatHistory = lastAnswer ? `assistant: ${getMessageContent(lastAnswer)}` : ''
  const question = getMessageContent(lastUserMessage) || ''
  const formattedPrompt = SEARCH_SUMMARY_PROMPT_KNOWLEDGE_ONLY.replace('{chat_history}', chatHistory).replace(
    '{question}',
    question
  )

  // 获取模型和provider信息
  const model = assistant.model || getDefaultModel()
  const provider = getProviderByModel(model)

  if (!provider || isEmpty(provider.apiKey)) {
    logger.error('Provider not found or missing API key')
    return getFallbackResult()
  }
  try {
    logger.info('Starting intent analysis generateText call', {
      modelId: model.id,
      topicId: options.topicId,
      requestId: context.requestId
    })

    const { text: result } = await generateText({
      model: context.model as LanguageModel,
      prompt: formattedPrompt
    }).finally(() => {
      logger.info('Intent analysis generateText call completed', {
        modelId: model.id,
        topicId: options.topicId,
        requestId: context.requestId
      })
    })
    const parsedResult = extractInfoFromXML(result)
    logger.debug('Intent analysis result', { parsedResult })

    return { knowledge: parsedResult?.knowledge }
  } catch (e: any) {
    logger.error('Intent analysis failed', e as Error)
    return getFallbackResult()
  }

  function getFallbackResult(): ExtractResults {
    const query = question || 'search'
    return { knowledge: { question: [query], rewrite: query } }
  }
}

/**
 * 🧠 记忆存储函数 - 基于注释代码中的 processConversationMemory
 */
async function storeConversationMemory(
  messages: ModelMessage[],
  assistant: Assistant,
  context: AiRequestContext
): Promise<void> {
  const globalMemoryEnabled = selectGlobalMemoryEnabled(store.getState())

  if (!globalMemoryEnabled || !assistant.enableMemory) {
    return
  }

  try {
    const memoryConfig = selectMemoryConfig(store.getState())

    // 转换消息为记忆处理器期望的格式
    const conversationMessages = messages
      .filter((msg) => msg.role === 'user' || msg.role === 'assistant')
      .map((msg) => ({
        role: msg.role,
        content: getMessageContent(msg) || ''
      }))
      .filter((msg) => msg.content.trim().length > 0)
    logger.debug('conversationMessages', conversationMessages)
    if (conversationMessages.length < 2) {
      logger.info('Need at least a user message and assistant response for memory processing')
      return
    }

    const currentUserId = selectCurrentUserId(store.getState())
    // const lastUserMessage = messages.findLast((m) => m.role === 'user')

    const processorConfig = MemoryProcessor.getProcessorConfig(
      memoryConfig,
      assistant.id,
      currentUserId,
      context.requestId
    )

    logger.info('Processing conversation memory...', { messageCount: conversationMessages.length })

    // 后台处理对话记忆（不阻塞 UI）
    const memoryProcessor = new MemoryProcessor()
    memoryProcessor
      .processConversation(conversationMessages, processorConfig)
      .then((result) => {
        logger.info('Memory processing completed:', result)
        if (result.facts?.length > 0) {
          logger.info('Extracted facts from conversation:', result.facts)
          logger.info('Memory operations performed:', result.operations)
        } else {
          logger.info('No facts extracted from conversation')
        }
      })
      .catch((error) => {
        logger.error('Background memory processing failed:', error as Error)
      })
  } catch (error) {
    logger.error('Error in conversation memory processing:', error as Error)
    // 不抛出错误，避免影响主流程
  }
}

/**
 * 🎯 搜索编排插件
 */
export const searchOrchestrationPlugin = (
  assistant: Assistant,
  topicId: string,
  provider?: Provider,
  uiMessage?: Message
): AiPlugin<StreamTextParams, StreamTextResult> => {
  // 存储意图分析结果
  const intentAnalysisResults: { [requestId: string]: ExtractResults } = {}
  const userMessages: { [requestId: string]: ModelMessage } = {}

  return definePlugin<StreamTextParams, StreamTextResult>({
    name: 'search-orchestration',
    enforce: 'pre', // 确保在其他插件之前执行
    /**
     * 🔍 Step 1: 意图识别阶段
     */
    onRequestStart: async (context) => {
      // 没开启任何搜索则不进行意图分析
      if (!(assistant.webSearchProviderId || assistant.knowledge_bases?.length || assistant.enableMemory)) return

      try {
        const messages = context.originalParams.messages
        if (!messages || messages.length === 0) {
          return
        }

        const userIndex = messages.findLastIndex((message) => message.role === 'user')
        if (userIndex < 0) return
        const lastUserMessage = messages[userIndex]
        const lastAssistantMessage = messages.slice(0, userIndex).findLast((message) => message.role === 'assistant')

        // 存储用户消息用于后续记忆存储
        userMessages[context.requestId] = lastUserMessage

        // 判断是否需要各种搜索
        const knowledgeBaseIds = assistant.knowledge_bases?.map((base) => base.id)
        const hasKnowledgeBase = !isEmpty(knowledgeBaseIds)
        const knowledgeRecognition = assistant.knowledgeRecognition || 'off'
        const shouldKnowledgeSearch = hasKnowledgeBase && knowledgeRecognition === 'on'
        if (shouldKnowledgeSearch) {
          const analysis = await analyzeSearchIntent(lastUserMessage, assistant, {
            lastAnswer: lastAssistantMessage,
            context,
            topicId
          })
          if (analysis) intentAnalysisResults[context.requestId] = analysis
        }
      } catch (error) {
        logger.error('🧠 Intent analysis failed:', error as Error)
        // 不抛出错误，让流程继续
      }
    },

    /**
     * 🔧 Step 2: 工具配置阶段
     */
    transformParams: async (params, context) => {
      // logger.info('🔧 Configuring tools based on intent...', context.requestId)

      try {
        const analysisResult = intentAnalysisResults[context.requestId]
        // if (!analysisResult || !assistant) {
        //   logger.info('🔧 No analysis result or assistant, skipping tool configuration')
        //   return params
        // }

        // 确保 tools 对象存在
        if (!params.tools) {
          params.tools = {}
        }

        // 🌐 网络搜索工具配置
        delete params.tools.builtin_web_search
        const { query, hasAttachment } = chatSearchInput(userMessages[context.requestId], uiMessage)
        if (assistant.webSearchProviderId && assistant.enableWebSearch !== false) {
          const blocked = shouldSuppressAutoWebSearch(query, hasAttachment)
          params.tools.builtin_web_search = webSearchToolWithPreExtractedKeywords(
            assistant.webSearchProviderId,
            { question: [query], ...(hasAttachment ? { sensitive: true } : {}), ...(blocked ? { blocked } : {}) },
            context.requestId,
            provider
          )
          const guidance =
            'Use builtin_web_search only for current information, external fact checking or explicit search requests. Never search for greetings, private or local data, or when the user opts out. For today, latest, current or recent queries, anchor the query to the supplied current date, never invent a past date, and verify publication and effective dates before answering. Extract one concise public query without private data or chat history. Answer common knowledge, reasoning, creative writing and coding directly when reliable. Cite sources with [1], [2] and state when results are missing or incomplete.'
          params.system =
            typeof params.system === 'string'
              ? `${params.system}\n\n${guidance}`.trim()
              : [
                  ...(Array.isArray(params.system) ? params.system : params.system ? [params.system] : []),
                  { role: 'system', content: guidance }
                ]
        }

        // 📚 知识库搜索工具配置
        const knowledgeBaseIds = assistant.knowledge_bases?.map((base) => base.id)
        const hasKnowledgeBase = !isEmpty(knowledgeBaseIds)
        const knowledgeRecognition = assistant.knowledgeRecognition || 'off'
        const shouldKnowledgeSearch = hasKnowledgeBase && knowledgeRecognition === 'on'

        if (shouldKnowledgeSearch) {
          // on 模式：根据意图识别结果决定是否添加工具
          const needsKnowledgeSearch =
            analysisResult?.knowledge &&
            analysisResult.knowledge.question &&
            analysisResult.knowledge.question[0] !== 'not_needed'

          if (needsKnowledgeSearch && analysisResult.knowledge) {
            // logger.info('📚 Adding knowledge search tool (intent-based)')
            const userMessage = userMessages[context.requestId]
            params.tools['builtin_knowledge_search'] = knowledgeSearchTool(
              assistant,
              analysisResult.knowledge,
              topicId,
              getMessageContent(userMessage)
            )
          }
        }

        // 🧠 记忆搜索工具配置
        const globalMemoryEnabled = selectGlobalMemoryEnabled(store.getState())
        if (globalMemoryEnabled && assistant.enableMemory) {
          // logger.info('🧠 Adding memory search tool')
          params.tools['builtin_memory_search'] = memorySearchTool(assistant.id)
        }

        // logger.info('🔧 Tools configured:', Object.keys(params.tools))
        return params
      } catch (error) {
        logger.error('🔧 Tool configuration failed:', error as Error)
        return params
      }
    },

    /**
     * 💾 Step 3: 记忆存储阶段
     */

    onRequestEnd: async (context) => {
      // context.isAnalyzing = false
      // logger.info('context.isAnalyzing', context, result)
      // logger.info('💾 Starting memory storage...', context.requestId)
      try {
        // ✅ 类型安全访问：context.originalParams 已通过泛型正确类型化
        const messages = context.originalParams.messages

        if (messages && assistant) {
          await storeConversationMemory(messages, assistant, context)
        }

        // 清理缓存
        delete intentAnalysisResults[context.requestId]
        delete userMessages[context.requestId]
      } catch (error) {
        logger.error('💾 Memory storage failed:', error as Error)
        // 不抛出错误，避免影响主流程
      }
    }
  })
}

export default searchOrchestrationPlugin
