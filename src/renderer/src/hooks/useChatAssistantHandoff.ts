import { loggerService } from '@logger'
import { resolveAssistantFallbackModel } from '@renderer/config/agentModelPolicy'
import store, { useAppDispatch, useAppSelector } from '@renderer/store'
import { selectMessagesForTopic } from '@renderer/store/newMessage'
import { setActiveAgentId, setActiveSessionIdAction } from '@renderer/store/runtime'
import { sendMessage } from '@renderer/store/thunk/messageThunk'
import { type Assistant, type Model, type Topic, TopicType } from '@renderer/types'
import { type Message, MessageBlockStatus } from '@renderer/types/newMessage'
import { markAgentEntrySelection } from '@renderer/utils/agentEntrySelection'
import { buildAgentSessionTopicId } from '@renderer/utils/agentSession'
import { saveAgentSessionDraft } from '@renderer/utils/agentSessionDraft'
import {
  boundHandoffContext,
  getHandoffUserMessage,
  shouldRecommendAssistantHandoff
} from '@renderer/utils/chatAssistantHandoff'
import { markLocallyVerifiedEmptyConversation } from '@renderer/utils/conversationDraft'
import { isReadOnlyLegacySession } from '@renderer/utils/legacyMessageActions'
import { getMessageAttachmentPath } from '@renderer/utils/messageAttachmentPath'
import { createMainTextBlock, createMessage } from '@renderer/utils/messageUtils/create'
import { findFileBlocks, findImageBlocks, getMainTextContent } from '@renderer/utils/messageUtils/find'
import { isMessageProcessing } from '@renderer/utils/messageUtils/is'
import { AGENT_DEFAULT_REASONING_EFFORT, toAgentEffort } from '@renderer/utils/reasoningEffort'
import { DEFAULT_OPENCODE_AGENT_ID, isNewAssistantAgentId } from '@shared/config/agents'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuid } from 'uuid'

import { useAgentClient } from './agents/useAgentClient'

const logger = loggerService.withContext('ChatAssistantHandoff')
const agentId = DEFAULT_OPENCODE_AGENT_ID
const pendingTopics = new Set<string>()
const dismissedMessages = new Set<string>()

export function useChatAssistantHandoff(message: Message, topic: Topic, assistant: Assistant, model?: Model) {
  const { t } = useTranslation()
  const dispatch = useAppDispatch()
  const client = useAgentClient('opencode')
  const [busy, setBusy] = useState(false)
  const [dismissed, setDismissed] = useState<string>()
  const ordinaryChat =
    message.role === 'assistant' &&
    (topic.type === undefined || topic.type === TopicType.Chat) &&
    assistant.type !== 'agent-session' &&
    !isNewAssistantAgentId(message.assistantId) &&
    !isReadOnlyLegacySession(topic.id, message.assistantId) &&
    !message.providerMetadata?.legacyContinuation
  const canHandoff = ordinaryChat && !isMessageProcessing(message)
  const recommend = useAppSelector((state) => {
    if (!canHandoff || dismissed === message.id || dismissedMessages.has(message.id)) return false
    const history = selectMessagesForTopic(state, topic.id)
    if (
      history.at(-1)?.id !== message.id ||
      state.messages.loadingByTopic[topic.id] ||
      history.some(isMessageProcessing)
    )
      return false
    const user = getHandoffUserMessage(history, message)
    if (!user) return false
    return shouldRecommendAssistantHandoff({
      ordinaryChat,
      latest: true,
      loading: false,
      status: message.status,
      request: getMainTextContent(user),
      reply: getMainTextContent(message)
    })
  })

  const transfer = async (mode: 'execute' | 'edit') => {
    if (!canHandoff || pendingTopics.has(topic.id)) return
    const state = store.getState()
    const history = selectMessagesForTopic(state, topic.id)
    const latestCopy = history.find(({ id }) => id === message.id)
    if (!latestCopy || isMessageProcessing(latestCopy)) return
    if (
      mode === 'execute' &&
      (history.at(-1)?.id !== message.id ||
        state.messages.loadingByTopic[topic.id] ||
        history.some(isMessageProcessing))
    )
      return

    pendingTopics.add(topic.id)
    setBusy(true)
    try {
      const user = getHandoffUserMessage(history, latestCopy)
      const request = user ? getMainTextContent(user) : ''
      const reply = getMainTextContent(latestCopy)
      const attachmentItems = user
        ? [...findFileBlocks(user), ...findImageBlocks(user)].flatMap((block) => {
            if (!block.file) return []
            const filePath = getMessageAttachmentPath(block)
            const name = block.file.origin_name || block.file.name
            return [{ name, path: filePath }]
          })
        : []
      const attachments = attachmentItems.map((item) => `- ${item.name} (${item.path})`)
      if (!request.trim() && !reply.trim() && !attachments.length) {
        window.toast.info(t('assistantHandoff.empty'))
        return
      }

      let copyAttachments = false
      const copyableAttachments = attachmentItems.filter((item) => Boolean(item.path?.trim()))
      if (copyableAttachments.length > 0 && typeof window.modal?.confirm === 'function') {
        copyAttachments = await new Promise<boolean>((resolve) => {
          window.modal.confirm({
            title: t('assistantHandoff.copyAttachmentsTitle'),
            content: t('assistantHandoff.copyAttachmentsDesc', { count: copyableAttachments.length }),
            okText: t('assistantHandoff.copyAttachmentsYes'),
            cancelText: t('assistantHandoff.copyAttachmentsNo'),
            centered: true,
            maskClosable: false,
            closable: false,
            onOk: () => resolve(true),
            onCancel: () => resolve(false)
          })
        })
      }

      const end = user ? history.indexOf(user) : history.indexOf(latestCopy)
      const recent = history.slice(Math.max(0, end - 4), end).flatMap((turn) => {
        if (turn.role !== 'user' && turn.role !== 'assistant') return []
        const content = getMainTextContent(turn).trim()
        return content
          ? [`${t(turn.role === 'user' ? 'assistantHandoff.request' : 'assistantHandoff.reply')}\n${content}`]
          : []
      })

      let missingAgentError: unknown
      const defaultsReady = client.getAgent(agentId).catch(async (error: unknown) => {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'agent_not_found') throw error
        // The OpenCode list route awaits ensureOpenCodeAgent, just as opening the assistant does.
        await client.listAgents()
        return client.getAgent(agentId).catch((retryError: unknown) => {
          if (retryError instanceof Error && 'code' in retryError && retryError.code === 'agent_not_found') {
            missingAgentError = retryError
            return undefined
          }
          throw retryError
        })
      })
      const [{ data }, defaults] = await Promise.all([client.getModels(), defaultsReady])
      const current = store.getState()
      const localModels = new Map<string, Model>(
        current.llm.providers
          .filter((provider) => provider.enabled)
          .flatMap((provider) => provider.models.map((entry) => [`${provider.id}:${entry.id}`, entry] as const))
      )
      const preferred = model ?? latestCopy.model ?? topic.model ?? assistant.model
      const selected = resolveAssistantFallbackModel(
        data.filter((entry) => localModels.has(entry.id)),
        preferred && `${preferred.provider}:${preferred.id}`,
        current.llm.modelPolicy?.policy,
        current.settings.enableDeveloperMode,
        defaults?.model
      )
      const selectedModel = selected && localModels.get(selected.id)
      if (!selected || !selectedModel) {
        window.toast.warning(t('agent.modelPolicy.noFallback'))
        return
      }
      if (!defaults) {
        const missingRemotePolicy =
          (!current.llm.modelPolicy || current.llm.modelPolicy.source === 'builtin') &&
          (data.some((entry) => entry.is_official_provider) ||
            current.llm.providers.some((provider) => provider.enabled && isZenManagedApiHost(provider.apiHost)))
        if (missingAgentError && missingRemotePolicy) {
          window.toast.warning(t('assistantHandoff.policyUnavailable'))
          return
        }
        throw missingAgentError ?? Object.assign(new Error('Agent not found'), { code: 'agent_not_found' })
      }
      const session = await client.createSession(agentId, {
        ...defaults,
        id: undefined,
        model: selected.id,
        name: t('common.unnamed'),
        configuration: {
          ...defaults.configuration,
          permission_mode: mode === 'execute' ? 'default' : (defaults.configuration?.permission_mode ?? 'default'),
          max_turns: defaults.configuration?.max_turns ?? 100,
          env_vars: defaults.configuration?.env_vars ?? {},
          reasoning_effort: AGENT_DEFAULT_REASONING_EFFORT
        }
      })

      let finalAttachments = attachments
      let copiedCount = 0
      let failedCopyCount = 0
      if (copyAttachments && copyableAttachments.length > 0 && window.api?.agentLifecycle?.copyHandoffAttachments) {
        const copyRes = await window.api.agentLifecycle.copyHandoffAttachments(session.id, copyableAttachments)
        copiedCount = copyRes.copied.length
        failedCopyCount = copyRes.failed.length
        const copiedLines = copyRes.copied.map((item) => `- ${item.name} (${item.relativePath})`)
        const copiedNames = new Set(copyRes.copied.map((item) => item.name))
        const remainingLines = attachmentItems
          .filter((item) => !copiedNames.has(item.name) && copyRes.failed.some((f) => f.name === item.name))
          .map((item) => `- ${item.name} (${item.path})`)
        if (copiedLines.length > 0 || remainingLines.length > 0) {
          finalAttachments = [...copiedLines, ...remainingLines]
        }
      }

      const bounded = boundHandoffContext(
        { request, reply, attachments: finalAttachments, recent },
        t('assistantHandoff.omission')
      )
      const promptIntro = copiedCount > 0 ? t('assistantHandoff.promptWithCopiedFiles') : t('assistantHandoff.prompt')
      const attachmentsHeading =
        copiedCount > 0 ? t('assistantHandoff.copiedAttachments') : t('assistantHandoff.attachments')
      const prompt = [
        promptIntro,
        bounded.request && `## ${t('assistantHandoff.request')}\n${bounded.request}`,
        bounded.reply && `## ${t('assistantHandoff.reply')}\n${bounded.reply}`,
        bounded.recent.length && `## ${t('assistantHandoff.context')}\n${bounded.recent.join('\n')}`,
        bounded.attachments.length && `## ${attachmentsHeading}\n${bounded.attachments.join('\n')}`
      ]
        .filter(Boolean)
        .join('\n\n')

      const topicId = buildAgentSessionTopicId(session.id)
      markLocallyVerifiedEmptyConversation(topicId)
      if (mode === 'edit') saveAgentSessionDraft(agentId, session.id, prompt)
      markAgentEntrySelection('opencode', { agentId, sessionId: session.id })
      dispatch(setActiveAgentId(agentId))
      dispatch(setActiveSessionIdAction({ agentId, sessionId: session.id }))
      window.navigate('/new-assistant')
      if (copiedCount > 0 && failedCopyCount === 0) {
        window.toast.info(t('assistantHandoff.attachmentsCopied', { count: copiedCount }))
      } else if (copiedCount > 0 && failedCopyCount > 0) {
        window.toast.warning(
          t('assistantHandoff.attachmentsPartiallyCopied', { copied: copiedCount, failed: failedCopyCount })
        )
      } else if (copyAttachments && failedCopyCount > 0) {
        window.toast.warning(t('assistantHandoff.attachmentsCopyFailed'))
      } else if (attachments.length) {
        window.toast.info(t('assistantHandoff.attachmentNotice'))
      }
      if (mode === 'edit') return

      const id = uuid()
      const block = createMainTextBlock(id, prompt, { status: MessageBlockStatus.SUCCESS })
      const userMessage = createMessage('user', topicId, agentId, {
        id,
        blocks: [block.id],
        model: selectedModel,
        modelId: selectedModel.id
      })
      await dispatch(
        sendMessage(
          userMessage,
          [block],
          {
            id: agentId,
            name: session.name ?? t('common.unnamed'),
            prompt: session.instructions ?? '',
            topics: [],
            type: 'agent-session',
            model: selectedModel,
            defaultModel: selectedModel,
            settings: {},
            enableWebSearch: false
          },
          topicId,
          { agentId, sessionId: session.id, effort: toAgentEffort(AGENT_DEFAULT_REASONING_EFFORT) }
        )
      )
      if (!selectMessagesForTopic(store.getState(), topicId).some((entry) => entry.askId === id)) {
        saveAgentSessionDraft(agentId, session.id, prompt)
        window.toast.error(t('assistantHandoff.sendFailed'))
      }
    } catch (error) {
      logger.warn('Chat handoff failed', error as Error)
      window.toast.error(t('assistantHandoff.failed'))
    } finally {
      pendingTopics.delete(topic.id)
      setBusy(false)
    }
  }

  return {
    canHandoff,
    recommend,
    busy,
    transfer,
    dismiss: () => {
      dismissedMessages.add(message.id)
      setDismissed(message.id)
    }
  }
}
