import { loggerService } from '@logger'
import { autoRenameTopic } from '@renderer/hooks/useTopic'
import i18n from '@renderer/i18n'
import { notifyAssistantTask } from '@renderer/services/AssistantNotificationService'
import { getDiagnosticEvidence, recordDiagnostic } from '@renderer/services/DiagnosticEvidenceService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { NotificationService } from '@renderer/services/NotificationService'
import { estimateMessagesUsage } from '@renderer/services/TokenService'
import { isTodoWriteBlock, updateOneBlock } from '@renderer/store/messageBlock'
import { selectMessagesForTopic } from '@renderer/store/newMessage'
import { newMessagesActions } from '@renderer/store/newMessage'
import { type ToolPermissionEntry, toolPermissionsActions } from '@renderer/store/toolPermissions'
import type { Assistant } from '@renderer/types'
import { ERROR_I18N_KEY_REQUEST_TIMEOUT, ERROR_I18N_KEY_STREAM_PAUSED } from '@renderer/types/error'
import type {
  MessageBlock,
  MessageResponseTiming,
  PlaceholderMessageBlock,
  Response,
  ThinkingMessageBlock,
  ToolMessageBlock
} from '@renderer/types/newMessage'
import { AssistantMessageStatus, MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { uuid } from '@renderer/utils'
import { extractAgentSessionIdFromTopicId, isAgentSessionTopicId } from '@renderer/utils/agentSession'
import { trackTokenUsage } from '@renderer/utils/analytics'
import { isAbortError, isTimeoutError, serializeError } from '@renderer/utils/error'
import { createBaseMessageBlock, createErrorBlock } from '@renderer/utils/messageUtils/create'
import { findAllBlocks, getMainTextContent } from '@renderer/utils/messageUtils/find'
import { isFocused, isOnHomePage } from '@renderer/utils/window'
import { getAgentTaskLimitDetails } from '@shared/agents/taskConcurrency'
import { isNewAssistantAgentId } from '@shared/config/agents'
import type { AISDKError } from 'ai'

import type { BlockManager } from '../BlockManager'

const logger = loggerService.withContext('BaseCallbacks')
interface BaseCallbacksDependencies {
  blockManager: BlockManager
  dispatch: any
  getState: any
  topicId: string
  assistantMsgId: string
  saveUpdatesToDB: any
  assistant: Assistant
  getCurrentThinkingInfo?: () => { blockId: string | null; millsec: number }
  getResponseTiming: (outcome: MessageResponseTiming['outcome']) => MessageResponseTiming
}

export const createBaseCallbacks = (deps: BaseCallbacksDependencies) => {
  const {
    blockManager,
    dispatch,
    getState,
    topicId,
    assistantMsgId,
    saveUpdatesToDB,
    assistant,
    getCurrentThinkingInfo,
    getResponseTiming
  } = deps

  const startTime = Date.now()
  const notificationService = NotificationService.getInstance()
  let terminalStatus: AssistantMessageStatus | null = null

  // 通用的 block 查找函数
  const findBlockIdForCompletion = (message?: any) => {
    // 优先使用 BlockManager 中的 activeBlockInfo
    const activeBlockInfo = blockManager.activeBlockInfo

    if (activeBlockInfo) {
      return activeBlockInfo.id
    }

    // 如果没有活跃的block，从message中查找最新的block作为备选
    const targetMessage = message || getState().messages.entities[assistantMsgId]
    if (targetMessage) {
      const allBlocks = findAllBlocks(targetMessage)
      if (allBlocks.length > 0) {
        return allBlocks[allBlocks.length - 1].id // 返回最新的block
      }
    }

    // 最后的备选方案：从 blockManager 获取占位符块ID
    return blockManager.initialPlaceholderBlockId
  }

  /**
   * Mark in_progress todos as completed when stream ends,
   * since the model will no longer update them.
   */
  const cleanupInProgressTodos = (): string[] => {
    const currentMessage = getState().messages.entities[assistantMsgId]
    if (!currentMessage) return []

    const allBlockRefs = findAllBlocks(currentMessage)
    const blockState = getState().messageBlocks
    const cleanedBlockIds: string[] = []

    for (const blockRef of allBlockRefs) {
      const block = blockState.entities[blockRef.id]
      if (!isTodoWriteBlock(block)) continue

      const toolResponse = block.metadata.rawMcpToolResponse
      // The native planner is the source of truth for OpenCode task status.
      if (toolResponse.tool.name !== 'TodoWrite') continue
      const todos = toolResponse.arguments.todos
      if (!todos.some((todo) => todo.status === 'in_progress')) continue

      const updatedTodos = todos.map((todo) =>
        todo.status === 'in_progress' ? { ...todo, status: 'completed' as const } : todo
      )

      dispatch(
        updateOneBlock({
          id: block.id,
          changes: {
            metadata: {
              ...block.metadata,
              rawMcpToolResponse: {
                ...toolResponse,
                arguments: { todos: updatedTodos }
              }
            }
          }
        })
      )
      cleanedBlockIds.push(block.id)
    }

    return cleanedBlockIds
  }

  const callbacks = {
    onLLMResponseCreated: async () => {
      const baseBlock = createBaseMessageBlock(assistantMsgId, MessageBlockType.UNKNOWN, {
        status: MessageBlockStatus.PROCESSING
      })
      await blockManager.handleBlockTransition(baseBlock as PlaceholderMessageBlock, MessageBlockType.UNKNOWN)
    },

    onError: async (error: AISDKError) => {
      if (terminalStatus !== null) {
        logger.debug('Ignoring duplicate stream error after terminal state', {
          assistantMsgId,
          terminalStatus,
          error: error?.message
        })
        return
      }

      logger.debug('onError', error)
      const isErrorTypeAbort = isAbortError(error)
      const responseTiming = getResponseTiming(isErrorTypeAbort ? 'cancelled' : 'failed')
      terminalStatus = isErrorTypeAbort ? AssistantMessageStatus.SUCCESS : AssistantMessageStatus.ERROR
      const isErrorTypeTimeout = isTimeoutError(error)
      const serializableError = serializeError(error)
      const taskLimit = getAgentTaskLimitDetails(error)
      if (!getDiagnosticEvidence(assistantMsgId)?.events.some((event) => event.event === 'failed')) {
        const startup = (serializableError as Record<string, unknown>).zenFailureStage === 'runtime-startup'
        recordDiagnostic(
          assistantMsgId,
          taskLimit ? 'preparation' : startup ? 'runtime' : 'response',
          taskLimit ? 'blocked' : isErrorTypeAbort ? 'cancelled' : 'failed',
          {
            error: serializableError,
            ...(taskLimit ? { phase: 'local-task-admission', ...taskLimit } : {}),
            startup
          }
        )
      }
      if (isErrorTypeAbort) {
        serializableError.i18nKey = ERROR_I18N_KEY_STREAM_PAUSED
      } else if (isErrorTypeTimeout) {
        serializableError.i18nKey = ERROR_I18N_KEY_REQUEST_TIMEOUT
      }

      const duration = Date.now() - startTime
      // 发送错误通知（除了中止错误）
      if (!isErrorTypeAbort && !taskLimit) {
        if (!isNewAssistantAgentId(assistant.id)) {
          const timeOut = duration > 30 * 1000
          if ((!isOnHomePage() && timeOut) || (!isFocused() && timeOut)) {
            await notificationService.send({
              id: uuid(),
              type: 'error',
              title: i18n.t('notification.assistant'),
              message: serializableError.message ?? '',
              silent: false,
              timestamp: Date.now(),
              source: 'assistant'
            })
          }
        }
      }

      const possibleBlockId = findBlockIdForCompletion()

      if (possibleBlockId) {
        // 更改上一个block的状态为ERROR/PAUSED
        const changes: Partial<ThinkingMessageBlock> = {
          status: isErrorTypeAbort ? MessageBlockStatus.PAUSED : MessageBlockStatus.ERROR
        }
        // 如果是 thinking block，保留实际思考时间
        if (blockManager.lastBlockType === MessageBlockType.THINKING) {
          const thinkingInfo = getCurrentThinkingInfo?.()
          if (thinkingInfo?.blockId === possibleBlockId && thinkingInfo?.millsec && thinkingInfo.millsec > 0) {
            changes.thinking_millsec = thinkingInfo.millsec
          }
        }
        blockManager.smartBlockUpdate(possibleBlockId, changes, blockManager.lastBlockType!, true)
      }

      // Fix: 更新所有仍处于 STREAMING 状态的 blocks 为 PAUSED/ERROR
      // 这修复了停止回复时思考计时器继续运行的问题
      const currentMessage = getState().messages.entities[assistantMsgId]
      const updatedBlockIds: string[] = []
      if (currentMessage) {
        const allBlockRefs = findAllBlocks(currentMessage)
        const blockState = getState().messageBlocks
        // 获取当前思考信息（如果有），用于保留实际思考时间
        const thinkingInfo = getCurrentThinkingInfo?.()
        for (const blockRef of allBlockRefs) {
          const block = blockState.entities[blockRef.id]
          if (!block) continue

          // 更新非 possibleBlockId 的 STREAMING blocks（possibleBlockId 已在上面处理）
          // 跳过 TOOL 类型 blocks，它们在下面的 tool block 分支中统一处理
          if (
            block.id !== possibleBlockId &&
            block.status === MessageBlockStatus.STREAMING &&
            block.type !== MessageBlockType.TOOL
          ) {
            const changes: Partial<ThinkingMessageBlock> = {
              status: isErrorTypeAbort ? MessageBlockStatus.PAUSED : MessageBlockStatus.ERROR
            }
            if (
              block.type === MessageBlockType.THINKING &&
              thinkingInfo?.blockId === block.id &&
              thinkingInfo?.millsec &&
              thinkingInfo.millsec > 0
            ) {
              changes.thinking_millsec = thinkingInfo.millsec
            }
            dispatch(updateOneBlock({ id: block.id, changes }))
            updatedBlockIds.push(block.id)
          }

          // Fix: 更新所有仍处于非完成状态的 tool blocks 的 rawMcpToolResponse.status
          // 当用户点击停止时，tool blocks 的 UI 状态依赖 rawMcpToolResponse.status，
          // 而不是 MessageBlockStatus，所以需要单独更新
          if (block.type === MessageBlockType.TOOL) {
            const toolBlock = block as ToolMessageBlock
            const toolResponse = toolBlock.metadata?.rawMcpToolResponse
            const toolStatus = toolResponse?.status
            if (
              toolResponse &&
              toolStatus &&
              toolStatus !== 'done' &&
              toolStatus !== 'error' &&
              toolStatus !== 'cancelled'
            ) {
              dispatch(
                updateOneBlock({
                  id: block.id,
                  changes: {
                    status: isErrorTypeAbort ? MessageBlockStatus.PAUSED : MessageBlockStatus.ERROR,
                    metadata: {
                      ...toolBlock.metadata,
                      rawMcpToolResponse: {
                        ...toolResponse,
                        status: isErrorTypeAbort ? 'cancelled' : 'error'
                      }
                    }
                  }
                })
              )
              updatedBlockIds.push(block.id)
            }
          }
        }
      }

      // Clean up only this message's pending permissions. A rejected task has
      // started no tools and must not clear permissions of another running task.
      if (currentMessage && !taskLimit) {
        const state = getState()
        const toolCallIds = new Set<string>()
        for (const id of currentMessage.blocks) {
          const block = state.messageBlocks.entities[id] as MessageBlock | undefined
          if (block?.type === MessageBlockType.TOOL) {
            const callId = block.metadata?.rawMcpToolResponse?.id || block.toolId
            if (callId) toolCallIds.add(callId)
          }
        }
        const permissions = state.toolPermissions?.requests as Record<string, ToolPermissionEntry> | undefined
        for (const entry of Object.values(permissions ?? {})) {
          if (entry.status !== 'invoking' && toolCallIds.has(entry.toolCallId)) {
            dispatch(toolPermissionsActions.removeByToolCallId({ toolCallId: entry.toolCallId }))
          }
        }
      }

      // Mark in_progress todos as completed since stream ended
      const todoCleanupIds = cleanupInProgressTodos()
      updatedBlockIds.push(...todoCleanupIds)

      const errorBlock = createErrorBlock(assistantMsgId, serializableError, { status: MessageBlockStatus.SUCCESS })
      await blockManager.handleBlockTransition(errorBlock, MessageBlockType.ERROR)
      const messageErrorUpdate = {
        status: isErrorTypeAbort ? AssistantMessageStatus.SUCCESS : AssistantMessageStatus.ERROR,
        updatedAt: responseTiming.finishedAt,
        providerMetadata: {
          ...getState().messages.entities[assistantMsgId]?.providerMetadata,
          responseTiming
        }
      }
      dispatch(
        newMessagesActions.updateMessage({
          topicId,
          messageId: assistantMsgId,
          updates: messageErrorUpdate
        })
      )

      // 从更新后的 state 中获取需要持久化的 blocks
      const blocksToSave = updatedBlockIds
        .map((id) => getState().messageBlocks.entities[id])
        .filter(Boolean) as MessageBlock[]
      await saveUpdatesToDB(assistantMsgId, topicId, messageErrorUpdate, blocksToSave)
      if (isNewAssistantAgentId(assistant.id) && !isErrorTypeAbort && !taskLimit) {
        void notifyAssistantTask(
          { agentId: assistant.id, sessionId: extractAgentSessionIdFromTopicId(topicId) },
          assistantMsgId,
          'error'
        )
      }

      // A failed or cancelled response should still leave the conversation with
      // a useful title derived from the user's first message.
      void autoRenameTopic(assistant, topicId)

      void EventEmitter.emit(EVENT_NAMES.MESSAGE_COMPLETE, {
        id: assistantMsgId,
        topicId,
        status: isErrorTypeAbort ? 'pause' : 'error',
        error: error.message
      })
    },

    onComplete: async (status: AssistantMessageStatus, response?: Response) => {
      if (terminalStatus !== null) {
        logger.debug('Ignoring duplicate stream completion after terminal state', {
          assistantMsgId,
          terminalStatus,
          incomingStatus: status
        })
        return
      }
      terminalStatus = status
      // Capture the terminal event before notifications, token estimation or
      // persistence. Those background operations are not model response time.
      const responseTiming = getResponseTiming(status === AssistantMessageStatus.SUCCESS ? 'completed' : 'failed')

      const finalStateOnComplete = getState()
      const finalAssistantMsg = finalStateOnComplete.messages.entities[assistantMsgId]

      if (status === 'success' && finalAssistantMsg) {
        const userMsgId = finalAssistantMsg.askId
        const orderedMsgs = selectMessagesForTopic(finalStateOnComplete, topicId)
        const userMsgIndex = orderedMsgs.findIndex((m) => m.id === userMsgId)
        const contextForUsage = userMsgIndex !== -1 ? orderedMsgs.slice(0, userMsgIndex + 1) : []
        const finalContextWithAssistant = [...contextForUsage, finalAssistantMsg]

        const possibleBlockId = findBlockIdForCompletion(finalAssistantMsg)

        if (possibleBlockId && getState().messageBlocks.entities[possibleBlockId]?.type !== MessageBlockType.TOOL) {
          const changes = {
            status: MessageBlockStatus.SUCCESS
          }
          blockManager.smartBlockUpdate(possibleBlockId, changes, blockManager.lastBlockType!, true)
        }

        // 处理usage估算
        // For OpenRouter, always use the accurate usage data from API, don't estimate
        const isOpenRouter = assistant.model?.provider === 'openrouter'
        if (
          !finalAssistantMsg.providerMetadata?.opencodeDiagnostics &&
          !isOpenRouter &&
          response &&
          (response.usage?.total_tokens === 0 ||
            response?.usage?.prompt_tokens === 0 ||
            response?.usage?.completion_tokens === 0)
        ) {
          const usage = await estimateMessagesUsage({ assistant, messages: finalContextWithAssistant })
          response.usage = usage
        }
      }

      if (response && response.metrics) {
        if (response.metrics.completion_tokens === 0 && response.usage?.completion_tokens) {
          response = {
            ...response,
            metrics: {
              ...response.metrics,
              completion_tokens: response.usage.completion_tokens
            }
          }
        }
      }

      // Mark in_progress todos as completed since stream ended
      cleanupInProgressTodos()
      // Persist every observed block, including completed present_files results.
      // A terminal message is not evidence that an unfinished tool succeeded.
      const completedState = getState()
      const finalBlocksToSave = (completedState.messages.entities[assistantMsgId]?.blocks ?? [])
        .map((id: string) => completedState.messageBlocks.entities[id])
        .filter(Boolean) as MessageBlock[]

      const messageUpdates = {
        status,
        ...(completedState.messages.entities[assistantMsgId]?.blocks && {
          blocks: completedState.messages.entities[assistantMsgId].blocks
        }),
        metrics: response?.metrics,
        usage: response?.usage,
        updatedAt: responseTiming.finishedAt,
        providerMetadata: {
          ...getState().messages.entities[assistantMsgId]?.providerMetadata,
          responseTiming
        }
      }
      try {
        await saveUpdatesToDB(assistantMsgId, topicId, messageUpdates, finalBlocksToSave, true)
      } catch (error) {
        terminalStatus = null
        await callbacks.onError(error as AISDKError)
        return
      }
      dispatch(
        newMessagesActions.updateMessage({
          topicId,
          messageId: assistantMsgId,
          updates: messageUpdates
        })
      )
      if (status === AssistantMessageStatus.SUCCESS) {
        void autoRenameTopic(assistant, topicId)
        if (
          finalAssistantMsg &&
          !isNewAssistantAgentId(assistant.id) &&
          Date.now() - startTime > 30_000 &&
          (!isOnHomePage() || !isFocused())
        ) {
          const content = getMainTextContent(finalAssistantMsg)
          void notificationService.send({
            id: uuid(),
            type: 'success',
            title: i18n.t('notification.assistant'),
            message: content.length > 50 ? content.slice(0, 47) + '...' : content,
            silent: false,
            timestamp: Date.now(),
            source: 'assistant',
            channel: 'system'
          })
        }
      }
      if (
        isNewAssistantAgentId(assistant.id) &&
        (status === AssistantMessageStatus.SUCCESS || status === AssistantMessageStatus.ERROR)
      ) {
        void notifyAssistantTask(
          { agentId: assistant.id, sessionId: extractAgentSessionIdFromTopicId(topicId) },
          assistantMsgId,
          status === AssistantMessageStatus.SUCCESS ? 'success' : 'error'
        )
      }
      recordDiagnostic(assistantMsgId, 'ui', 'state-applied', { status, usage: response?.usage })

      // Track token usage for agent sessions (chat sessions are tracked in fetchChatCompletion)
      if (status === 'success' && isAgentSessionTopicId(topicId)) {
        trackTokenUsage({ usage: response?.usage, model: assistant?.model, source: 'agent' })
      }

      void EventEmitter.emit(EVENT_NAMES.MESSAGE_COMPLETE, { id: assistantMsgId, topicId, status })
      logger.debug('onComplete finished')
    }
  }
  return callbacks
}
