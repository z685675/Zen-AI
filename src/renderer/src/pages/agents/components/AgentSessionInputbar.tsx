import { loggerService } from '@logger'
import { getAnthropicReasoningParams } from '@renderer/aiCore/utils/reasoning'
import { SessionModelRecoveryNotice } from '@renderer/components/ModelRecoveryNotice'
import { isAssistantModelAllowed } from '@renderer/config/agentModelPolicy'
import { isGenerateImageModel, isVisionModel } from '@renderer/config/models'
import { useSession } from '@renderer/hooks/agents/useSession'
import { selectNewTopicLoading } from '@renderer/hooks/useMessageOperations'
import { useSettings } from '@renderer/hooks/useSettings'
import { useStopClickGuard } from '@renderer/hooks/useStopClickGuard'
import { useTextareaResize } from '@renderer/hooks/useTextareaResize'
import { InputbarCore } from '@renderer/pages/home/Inputbar/components/InputbarCore'
import ScrollToBottomButton from '@renderer/pages/home/Inputbar/components/ScrollToBottomButton'
import {
  InputbarToolsProvider,
  useInputbarToolsDispatch,
  useInputbarToolsInternalDispatch,
  useInputbarToolsState
} from '@renderer/pages/home/Inputbar/context/InputbarToolsProvider'
import InputbarTools from '@renderer/pages/home/Inputbar/InputbarTools'
import { getInputbarConfig } from '@renderer/pages/home/Inputbar/registry'
import type { ToolContext, ToolOrderConfig } from '@renderer/pages/home/Inputbar/types'
import { TopicType } from '@renderer/pages/home/Inputbar/types'
import type { AgentInboxEntry } from '@renderer/services/AgentSessionInboxService'
import { getAgentSessionInbox } from '@renderer/services/AgentSessionInboxService'
import { CacheService } from '@renderer/services/CacheService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import FileManager from '@renderer/services/FileManager'
import { pauseTrace } from '@renderer/services/SpanManagerService'
import { estimateUserPromptUsage } from '@renderer/services/TokenService'
import store, { useAppDispatch, useAppSelector } from '@renderer/store'
import { newMessagesActions, selectMessagesForTopic } from '@renderer/store/newMessage'
import { sendMessage as dispatchSendMessage } from '@renderer/store/thunk/messageThunk'
import type { Assistant, FileMetadata, Message, ThinkingOption } from '@renderer/types'
import { FILE_TYPE } from '@renderer/types'
import type { MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus } from '@renderer/types/newMessage'
import { abortCompletion } from '@renderer/utils/abortController'
import {
  classifyDeepResearchFollowUp,
  DEEP_RESEARCH_REASONING_EFFORT,
  findResumableDeepResearchTask,
  getAgentSessionDeepResearchCacheKey,
  shouldStartDeepResearchImmediately
} from '@renderer/utils/agentDeepResearch'
import { buildAgentSessionTopicId } from '@renderer/utils/agentSession'
import {
  getAgentSessionDraft,
  saveAgentSessionDraft,
  subscribeAgentSessionDraft
} from '@renderer/utils/agentSessionDraft'
import { expandAssistantTaskCommand, selectAssistantTaskCommand } from '@renderer/utils/assistantTaskCommands'
import { getSendMessageShortcutLabel } from '@renderer/utils/input'
import {
  createFileBlock,
  createImageBlock,
  createMainTextBlock,
  createMessage
} from '@renderer/utils/messageUtils/create'
import {
  AGENT_DEFAULT_REASONING_EFFORT,
  type AgentReasoningEffort,
  getAgentSessionReasoningEffortCacheKey,
  normalizeAgentReasoningEffort,
  toAgentEffort
} from '@renderer/utils/reasoningEffort'
import { isAssistantExecutionAllowed } from '@shared/agents/assistantAvailability'
import { agentMediaExts, getAgentMediaIssue } from '@shared/agents/attachmentMedia'
import type { FolderAttachmentChange } from '@shared/agents/folderAttachments'
import { getAgentProtocolBridgeTarget } from '@shared/agents/modelProtocol'
import { DEFAULT_OPENCODE_AGENT_ID } from '@shared/config/agents'
import { documentExts, imageExts, spatialModelExts, textExts } from '@shared/config/constant'
import { getModelCapabilities } from '@shared/modelCapabilities'
import { FolderPlus } from 'lucide-react'
import type { FC } from 'react'
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'
import { v4 as uuid } from 'uuid'

import { AgentSessionInboxPanel } from './AgentSessionInbox'
import AssistantTaskCommands from './AssistantTaskCommands'
import DesktopControlQuickButton from './DesktopControlQuickButton'
import LegacyAssistantInputbar from './LegacyAssistantInputbar'

const logger = loggerService.withContext('AgentSessionInputbar')

const DRAFT_CACHE_TTL = 24 * 60 * 60 * 1000 // 24 hours

type Props = {
  agentId: string
  sessionId: string
  variant?: 'default' | 'hero'
}

const AgentSessionInputbar = ({ agentId, sessionId, variant = 'default' }: Props) => {
  if (!isAssistantExecutionAllowed(agentId)) return <LegacyAssistantInputbar />
  return <ActiveAgentSessionInputbar agentId={agentId} sessionId={sessionId} variant={variant} />
}

const ActiveAgentSessionInputbar = ({ agentId, sessionId, variant = 'default' }: Props) => {
  const { session, updateSession, mutate } = useSession(agentId, sessionId)
  const { t } = useTranslation()
  const [changingFolders, setChangingFolders] = useState(false)
  const changingFoldersRef = useRef(false)
  const changeFolders = useCallback(
    async (change: FolderAttachmentChange) => {
      if (changingFoldersRef.current) {
        window.toast.info(t('new_assistant.folders.busy'))
        return
      }
      changingFoldersRef.current = true
      setChangingFolders(true)
      try {
        const result = await window.api.agentLifecycle.changeAttachedFolders(sessionId, change)
        if (result.status === 'busy') {
          window.toast.info(t('new_assistant.folders.busy'))
          return
        }
        const paths = result.paths
        if (paths) {
          await mutate((previous) => (previous ? { ...previous, accessible_paths: paths } : previous), {
            revalidate: false
          })
        }
        const blocked = result.rejected.filter((item) => item.reason === 'blocked')
        if (blocked.length) window.toast.warning(t('new_assistant.folders.blocked', { path: blocked[0].path }))
        if (result.status === 'unavailable' || result.rejected.some((item) => item.reason === 'unavailable'))
          window.toast.warning(t('new_assistant.folders.unavailable'))
        if (result.changed.length) {
          window.toast.success(
            t(change.action === 'add' ? 'new_assistant.folders.added' : 'new_assistant.folders.removed', {
              count: result.changed.length
            })
          )
        } else if (result.status === 'unchanged' && !result.rejected.length && change.action === 'add') {
          window.toast.info(t('new_assistant.folders.already_added'))
        }
      } catch (error) {
        logger.warn('Could not change attached folders', error as Error)
        window.toast.warning(t('new_assistant.folders.unavailable'))
      } finally {
        changingFoldersRef.current = false
        setChangingFolders(false)
      }
    },
    [mutate, sessionId, t]
  )
  const providers = useAppSelector((state) => state.llm.providers)
  // FIXME: 不应该使用ref将action传到context提供给tool，权宜之计
  const actionsRef = useRef({
    resizeTextArea: () => {},
    // oxlint-disable-next-line no-unused-vars
    onTextChange: (_updater: React.SetStateAction<string> | ((prev: string) => string)) => {},
    toggleExpanded: () => {}
  })

  // Create assistant stub with session data
  const assistantStub = useMemo<Assistant | null>(() => {
    if (!session) return null

    // Extract model info
    const separatorIndex = session.model?.indexOf(':') ?? -1
    const providerId = separatorIndex > 0 ? session.model.slice(0, separatorIndex) : undefined
    const actualModelId = separatorIndex > 0 ? session.model.slice(separatorIndex + 1) : undefined
    const provider = providers.find((candidate) => candidate.enabled && candidate.id === providerId)
    const actualModel = provider?.models.find((candidate) => candidate.id === actualModelId)

    return {
      id: session.agent_id ?? agentId,
      name: session.name ?? 'Agent Session',
      prompt: session.instructions ?? '',
      topics: [],
      type: 'agent-session',
      model: actualModel,
      defaultModel: actualModel,
      tags: [],
      enableWebSearch: false
    } satisfies Assistant
  }, [session, agentId, providers])

  // Prepare session data for tools
  const sessionData = useMemo(() => {
    if (!session) return undefined
    return {
      agentId,
      sessionId,
      tools: session.tools,
      accessiblePaths: session.accessible_paths ?? []
    }
  }, [session, agentId, sessionId])

  const initialState = useMemo(
    () => ({
      mentionedModels: [],
      selectedKnowledgeBases: [],
      files: [] as FileMetadata[],
      isExpanded: false
    }),
    []
  )

  if (!session || !assistantStub) {
    return null // Wait for session to load
  }

  const reasoningEffortCacheKey = getAgentSessionReasoningEffortCacheKey(agentId, sessionId)
  const initialReasoningEffort = normalizeAgentReasoningEffort(
    CacheService.get<ThinkingOption>(reasoningEffortCacheKey) ?? session.configuration?.reasoning_effort
  )
  const initialDeepResearchEnabled =
    CacheService.get<boolean>(getAgentSessionDeepResearchCacheKey(agentId, sessionId)) === true
  const handleReasoningEffortChange = (option: ThinkingOption) => {
    const reasoningEffort = normalizeAgentReasoningEffort(option)
    CacheService.set(reasoningEffortCacheKey, reasoningEffort, DRAFT_CACHE_TTL)
    void updateSession(
      {
        id: sessionId,
        configuration: {
          ...session.configuration,
          permission_mode: session.configuration?.permission_mode ?? 'default',
          max_turns: session.configuration?.max_turns ?? 100,
          env_vars: session.configuration?.env_vars ?? {},
          reasoning_effort: reasoningEffort
        }
      },
      { showSuccessToast: false }
    )
  }

  return (
    <InputbarToolsProvider
      key={`${agentId}:${sessionId}`}
      initialState={initialState}
      actions={{
        resizeTextArea: () => actionsRef.current.resizeTextArea(),
        onTextChange: (updater) => actionsRef.current.onTextChange(updater),
        // Agent Session specific actions
        addNewTopic: () => {},
        clearTopic: () => {},
        onNewContext: () => {},
        toggleExpanded: () => actionsRef.current.toggleExpanded()
      }}>
      <AgentSessionInputbarInner
        assistant={assistantStub}
        agentId={agentId}
        sessionId={sessionId}
        sessionModel={session.model}
        sessionData={sessionData}
        changingFolders={changingFolders}
        changeFolders={changeFolders}
        initialReasoningEffort={initialReasoningEffort}
        initialDeepResearchEnabled={initialDeepResearchEnabled}
        onReasoningEffortChange={handleReasoningEffortChange}
        actionsRef={actionsRef}
        variant={variant}
      />
    </InputbarToolsProvider>
  )
}

interface InnerProps {
  assistant: Assistant
  agentId: string
  sessionId: string
  sessionModel?: string
  sessionData?: ToolContext['session']
  changingFolders: boolean
  changeFolders: (change: FolderAttachmentChange) => Promise<void>
  initialReasoningEffort: AgentReasoningEffort
  initialDeepResearchEnabled: boolean
  onReasoningEffortChange: (option: ThinkingOption) => void
  variant: 'default' | 'hero'
  actionsRef: React.MutableRefObject<{
    resizeTextArea: () => void
    onTextChange: (updater: React.SetStateAction<string> | ((prev: string) => string)) => void
    toggleExpanded: (nextState?: boolean) => void
  }>
}

const AgentSessionInputbarInner: FC<InnerProps> = ({
  assistant,
  agentId,
  sessionId,
  sessionModel,
  sessionData,
  changingFolders,
  changeFolders,
  initialReasoningEffort,
  initialDeepResearchEnabled,
  onReasoningEffortChange,
  variant,
  actionsRef
}) => {
  const scope = TopicType.Session
  const config = getInputbarConfig(scope)
  const isHero = variant === 'hero'

  // The welcome and conversation layouts mount different composers. Subscribe
  // to the same draft so completion of the original send also clears the new one.
  const subscribeDraft = useCallback(
    (listener: () => void) => subscribeAgentSessionDraft(agentId, sessionId, listener),
    [agentId, sessionId]
  )
  const text = useSyncExternalStore(subscribeDraft, () => getAgentSessionDraft(agentId, sessionId))
  const setText = useCallback(
    (value: React.SetStateAction<string>) => {
      saveAgentSessionDraft(
        agentId,
        sessionId,
        typeof value === 'function' ? value(getAgentSessionDraft(agentId, sessionId)) : value
      )
    },
    [agentId, sessionId]
  )
  const inputEmpty = text.trim().length === 0
  const {
    textareaRef,
    resize: resizeTextArea,
    focus: focusTextarea,
    setExpanded,
    isExpanded: textareaIsExpanded,
    customHeight,
    setCustomHeight
  } = useTextareaResize({ maxHeight: 220, minHeight: 44 })
  const { sendMessageShortcut, apiServer } = useSettings()

  const { t } = useTranslation()
  const inbox = getAgentSessionInbox()
  const inboxEntries = useSyncExternalStore(inbox.subscribe, inbox.snapshot)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const filesRef = useRef<FileMetadata[]>([])

  const [reasoningEffort, setReasoningEffort] = useState<AgentReasoningEffort>(
    initialReasoningEffort ?? AGENT_DEFAULT_REASONING_EFFORT
  )
  const [deepResearchEnabled, setDeepResearchEnabled] = useState(initialDeepResearchEnabled)
  const deepResearchCacheKey = getAgentSessionDeepResearchCacheKey(agentId, sessionId)
  const handleReasoningEffortChange = useCallback(
    (option: ThinkingOption) => {
      const normalizedOption = normalizeAgentReasoningEffort(option)
      setReasoningEffort(normalizedOption)
      onReasoningEffortChange(normalizedOption)
    },
    [onReasoningEffortChange]
  )
  const handleDeepResearchChange = useCallback(
    (enabled: boolean) => {
      setDeepResearchEnabled(enabled)
      if (enabled) {
        CacheService.set(deepResearchCacheKey, true, DRAFT_CACHE_TTL)
      } else {
        CacheService.remove(deepResearchCacheKey)
      }
    },
    [deepResearchCacheKey]
  )

  const { files } = useInputbarToolsState()
  filesRef.current = files
  const { setIsExpanded, setFiles } = useInputbarToolsDispatch()
  const { setCouldAddImageFile } = useInputbarToolsInternalDispatch()

  const dispatch = useAppDispatch()
  const sessionTopicId = buildAgentSessionTopicId(sessionId)
  const topicMessages = useAppSelector((state) => selectMessagesForTopic(state, sessionTopicId))
  const loading = useAppSelector((state) => selectNewTopicLoading(state, sessionTopicId))
  const modelPolicy = useAppSelector((state) => state.llm.modelPolicy?.policy)
  const provider = useAppSelector((state) =>
    state.llm.providers.find((candidate) => candidate.enabled && candidate.id === assistant.model?.provider)
  )
  const enableDeveloperMode = useAppSelector((state) => state.settings.enableDeveloperMode)

  // Calculate vision and image generation support
  const isVisionAssistant = useMemo(() => (assistant.model ? isVisionModel(assistant.model) : false), [assistant.model])
  const isGenerateImageAssistant = useMemo(
    () => (assistant.model ? isGenerateImageModel(assistant.model) : false),
    [assistant.model]
  )

  // Agent sessions don't support model mentions yet, so we only check the assistant's model
  const canAddImageFile = useMemo(() => {
    return isVisionAssistant || isGenerateImageAssistant
  }, [isVisionAssistant, isGenerateImageAssistant])

  const canAddTextFile = useMemo(() => {
    return isVisionAssistant || (!isVisionAssistant && !isGenerateImageAssistant)
  }, [isVisionAssistant, isGenerateImageAssistant])

  // Update the couldAddImageFile state when the model changes
  useEffect(() => {
    setCouldAddImageFile(canAddImageFile)
  }, [canAddImageFile, setCouldAddImageFile])

  const syncExpandedState = useCallback(
    (expanded: boolean) => {
      setExpanded(expanded)
      setIsExpanded(expanded)
    },
    [setExpanded, setIsExpanded]
  )
  const handleToggleExpanded = useCallback(
    (nextState?: boolean) => {
      const target = typeof nextState === 'boolean' ? nextState : !textareaIsExpanded
      syncExpandedState(target)
      focusTextarea()
    },
    [focusTextarea, syncExpandedState, textareaIsExpanded]
  )

  // Update actionsRef for InputbarTools
  useEffect(() => {
    actionsRef.current = {
      resizeTextArea,
      onTextChange: setText,
      toggleExpanded: handleToggleExpanded
    }
  }, [resizeTextArea, setText, actionsRef, handleToggleExpanded])

  const sendDisabled = (inputEmpty && files.length === 0) || !apiServer.enabled || changingFolders

  const streamingAskIds = useMemo(() => {
    if (!topicMessages) {
      return []
    }

    const askIdSet = new Set<string>()
    for (const message of topicMessages) {
      if (!message) continue
      if (message.status === 'processing' || message.status === 'pending') {
        if (message.askId) {
          askIdSet.add(message.askId)
        } else if (message.id) {
          askIdSet.add(message.id)
        }
      }
    }

    return Array.from(askIdSet)
  }, [topicMessages])

  const canAbort = loading && streamingAskIds.length > 0
  const { markSent, canStop } = useStopClickGuard(sessionTopicId)

  const abortAgentSession = useCallback(async () => {
    inbox.pause(sessionId)
    if (!streamingAskIds.length) {
      logger.debug('No active agent session streams to abort', { sessionTopicId })
      return
    }

    logger.info('Aborting agent session message generation', {
      sessionTopicId,
      askIds: streamingAskIds
    })

    for (const askId of streamingAskIds) {
      window.keyv.set(`agent-session-interrupted-${askId}`, Date.now())
      abortCompletion(askId)
    }

    window.toast.info(t('new_assistant.stopped'))
    void pauseTrace(sessionTopicId)
    dispatch(newMessagesActions.setTopicLoading({ topicId: sessionTopicId, loading: false }))
  }, [dispatch, sessionTopicId, streamingAskIds, t, inbox, sessionId])

  const sendMessage = useCallback(async () => {
    if (sendDisabled || submittingRef.current) {
      return
    }

    // The session repair runs asynchronously after the current Provider model
    // list is loaded. Keep a final guard here so a stale or empty model can
    // never be submitted while that repair is still in progress.
    if (
      !assistant.model ||
      !isAssistantModelAllowed(
        {
          id: `${assistant.model.provider}:${assistant.model.id}`,
          provider_model_id: assistant.model.id,
          name: assistant.model.name
        },
        enableDeveloperMode,
        modelPolicy
      )
    ) {
      window.toast.warning(
        t('agent.modelPolicy.noFallback', '当前会话没有可用模型，请先配置模型或等待系统完成模型切换。')
      )
      return
    }

    const mediaIssue = getAgentMediaIssue(
      files,
      getAgentProtocolBridgeTarget(provider, assistant.model),
      getModelCapabilities(assistant.model)?.input_modalities,
      { allowGatewayAudio: true }
    )
    if (mediaIssue) {
      let key: string =
        mediaIssue.kind === 'format'
          ? 'new_assistant.media_attachment.unsupported_format'
          : mediaIssue.kind === 'size'
            ? 'new_assistant.media_attachment.too_large'
            : 'new_assistant.media_attachment.gemini_required'
      if (mediaIssue.kind === 'model' && mediaIssue.modality === 'video') {
        const hasPermittedGeminiVideo = store.getState().llm.providers.some(
          (candidateProvider) =>
            candidateProvider.enabled &&
            candidateProvider.models.some(
              (candidateModel) =>
                getAgentProtocolBridgeTarget(candidateProvider, candidateModel) === 'gemini' &&
                isAssistantModelAllowed(
                  {
                    id: `${candidateProvider.id}:${candidateModel.id}`,
                    provider_model_id: candidateModel.id,
                    name: candidateModel.name
                  },
                  enableDeveloperMode,
                  modelPolicy
                )
            )
        )
        key = hasPermittedGeminiVideo
          ? 'new_assistant.media_attachment.video_gemini_required'
          : 'new_assistant.media_attachment.video_permission_required'
      }
      window.toast.warning(t(key, { name: mediaIssue.file.origin_name }))
      return
    }

    if (!loading) markSent()
    logger.info('Starting to send message')
    submittingRef.current = true
    setSubmitting(true)
    try {
      const userMessageId = uuid()

      // Agent sessions still use the Agent workspace as the source of truth, but
      // attachments must be persisted as message blocks first. This lets the
      // request layer copy them into the workspace and extract Office/PDF text.
      const uploadedFiles = files.length > 0 ? await FileManager.uploadFiles(files) : []
      const expandedText = agentId === DEFAULT_OPENCODE_AGENT_ID ? await expandAssistantTaskCommand(text, t) : text
      const mainBlock = createMainTextBlock(userMessageId, expandedText, {
        status: MessageBlockStatus.SUCCESS
      })
      const attachmentBlocks: MessageBlock[] = uploadedFiles.map((file) =>
        file.type === FILE_TYPE.IMAGE
          ? createImageBlock(userMessageId, {
              file,
              status: MessageBlockStatus.SUCCESS
            })
          : createFileBlock(userMessageId, file, {
              status: MessageBlockStatus.SUCCESS
            })
      )
      const userMessageBlocks: MessageBlock[] = [mainBlock, ...attachmentBlocks]

      // Calculate token usage for the user message
      const usage = await estimateUserPromptUsage({ content: expandedText })
      const now = new Date().toISOString()
      const resumableDeepResearchTask = findResumableDeepResearchTask(topicMessages)
      const deepResearchAction = deepResearchEnabled
        ? shouldStartDeepResearchImmediately(text)
          ? 'start'
          : 'plan'
        : resumableDeepResearchTask
          ? classifyDeepResearchFollowUp(text)
          : undefined
      const deepResearchTask = deepResearchAction
        ? {
            taskId: deepResearchEnabled ? userMessageId : resumableDeepResearchTask!.taskId,
            version: 1 as const,
            requestedAt: deepResearchEnabled ? now : resumableDeepResearchTask!.requestedAt,
            action: deepResearchAction,
            status: deepResearchAction === 'start' ? ('researching' as const) : ('planning' as const),
            reasoningEffort: DEEP_RESEARCH_REASONING_EFFORT,
            updatedAt: now
          }
        : undefined

      const userMessage: Message = createMessage('user', sessionTopicId, agentId, {
        id: userMessageId,
        blocks: userMessageBlocks.map((block) => block?.id),
        model: assistant.model,
        modelId: assistant.model?.id,
        ...(deepResearchTask
          ? {
              providerMetadata: {
                deepResearch: deepResearchTask
              }
            }
          : {}),
        usage
      })

      const requestReasoningEffort = deepResearchTask ? DEEP_RESEARCH_REASONING_EFFORT : reasoningEffort
      const thinkingParams = assistant.model
        ? {
            ...getAnthropicReasoningParams(
              { ...assistant, settings: { ...assistant.settings, reasoning_effort: requestReasoningEffort } },
              assistant.model
            ),
            effort: toAgentEffort(requestReasoningEffort)
          }
        : {}

      const context = {
        agentId,
        sessionId,
        deepResearch: deepResearchEnabled,
        ...(deepResearchTask
          ? {
              deepResearchTask: {
                task_id: deepResearchTask.taskId,
                action: deepResearchTask.action
              }
            }
          : {}),
        ...thinkingParams
      }
      const queued = inbox
        .snapshot()
        .some(
          (entry) =>
            entry.sessionId === sessionId && entry.delivery === 'queue' && ['queued', 'sending'].includes(entry.state)
        )
      if (loading || queued) {
        inbox.add(
          {
            args: [userMessage, userMessageBlocks, assistant, sessionTopicId, context],
            text,
            files: uploadedFiles,
            workspace: sessionData?.accessiblePaths?.[0]
          },
          'queue'
        )
      } else {
        // Wait for persistence/queue admission, not for model completion. This
        // closes the small gap before the normal pipeline marks the task busy.
        await dispatch(dispatchSendMessage(userMessage, userMessageBlocks, assistant, sessionTopicId, context, text))
      }

      // Emit event to trigger scroll to bottom in AgentSessionMessages
      void EventEmitter.emit(EVENT_NAMES.SEND_MESSAGE, { topicId: sessionTopicId })

      // Check the live session draft, not the possibly unmounted composer: a
      // user may have navigated back and started a new draft while saving.
      if (getAgentSessionDraft(agentId, sessionId) === text) setText('')
      if (filesRef.current === files) setFiles([])
      setDeepResearchEnabled(false)
      CacheService.remove(deepResearchCacheKey)
      // Restore focus to textarea after sending to maintain IME state (fcitx5 issue)
      focusTextarea()
    } catch (error) {
      logger.warn('Failed to send message:', error as Error)
      window.toast.error(t('agent.inbox.saveFailed'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [
    markSent,
    provider,
    sendDisabled,
    agentId,
    dispatch,
    assistant,
    enableDeveloperMode,
    modelPolicy,
    sessionId,
    inbox,
    loading,
    sessionData,
    sessionTopicId,
    setText,
    setFiles,
    text,
    files,
    focusTextarea,
    reasoningEffort,
    deepResearchEnabled,
    deepResearchCacheKey,
    topicMessages,
    t
  ])

  useEffect(() => {
    if (!document.querySelector('.topview-fullscreen-container')) {
      focusTextarea()
    }
  }, [focusTextarea])

  const supportedExts = useMemo(
    () => [
      ...(canAddImageFile ? imageExts : []),
      ...(canAddTextFile ? [...documentExts, ...textExts] : []),
      ...agentMediaExts,
      ...spatialModelExts
    ],
    [canAddImageFile, canAddTextFile]
  )

  const toolsSession = useMemo(() => {
    if (!sessionData) return undefined
    return {
      ...sessionData,
      reasoningEffort,
      onReasoningEffortChange: handleReasoningEffortChange,
      deepResearchEnabled,
      onDeepResearchChange: handleDeepResearchChange
    }
  }, [deepResearchEnabled, handleDeepResearchChange, handleReasoningEffortChange, sessionData, reasoningEffort])
  const sessionToolOrderOverride = useMemo<ToolOrderConfig>(
    () => ({
      visible: ['attachment', 'permission_mode', 'thinking', 'deep_research', 'session_more'],
      hidden: ['create_session', 'resource_panel', 'toggle_expand']
    }),
    []
  )

  const chooseFolder = useCallback(async () => {
    try {
      const path = await window.api.file.selectFolder()
      if (path) await changeFolders({ action: 'add', paths: [path] })
    } catch (error) {
      logger.warn('Could not select a folder', error as Error)
      window.toast.warning(t('new_assistant.folders.unavailable'))
    }
  }, [changeFolders, t])
  const leftToolbar = useMemo(
    () => (
      <ToolbarGroup>
        {config.showTools && (
          <InputbarTools
            scope={scope}
            assistant={assistant}
            model={assistant.model}
            session={toolsSession}
            toolOrderOverride={sessionToolOrderOverride}
          />
        )}
        {agentId === DEFAULT_OPENCODE_AGENT_ID && (
          <>
            <button
              type="button"
              className="flex size-7 items-center justify-center rounded-md text-(--color-text-2) hover:bg-(--color-hover) disabled:opacity-50"
              disabled={changingFolders || loading}
              title={t('new_assistant.folders.add')}
              aria-label={t('new_assistant.folders.add')}
              onClick={() => void chooseFolder()}>
              <FolderPlus size={17} aria-hidden />
            </button>
            <AssistantTaskCommands
              onSelect={(command) => {
                setText((previous) => selectAssistantTaskCommand(previous, command))
                focusTextarea()
              }}
            />
            <DesktopControlQuickButton />
          </>
        )}
      </ToolbarGroup>
    ),
    [
      agentId,
      config.showTools,
      scope,
      assistant,
      sessionToolOrderOverride,
      toolsSession,
      setText,
      focusTextarea,
      changingFolders,
      loading,
      t,
      chooseFolder
    ]
  )
  const placeholderText = useMemo(() => {
    if (isHero) {
      return t('agent.input.hero_placeholder', '比如：帮我搜索资料、总结重点，再整理成结果给我')
    }
    return t('agent.input.placeholder', {
      key: getSendMessageShortcutLabel(sendMessageShortcut)
    })
  }, [isHero, sendMessageShortcut, t])

  const editInboxEntry = (entry: AgentInboxEntry) => {
    if (text.trim() || files.length) {
      window.toast.info(t('agent.inbox.draftOccupied'))
      return
    }
    if (!inbox.remove(entry.id)) return
    setText(entry.text)
    setFiles(entry.files)
    focusTextarea()
    window.toast.info(t('agent.inbox.restored'))
  }

  return (
    <InputbarCore
      scope={TopicType.Session}
      voiceContextId={`${agentId}:${sessionId}`}
      text={text}
      onTextChange={setText}
      textareaRef={textareaRef}
      height={customHeight}
      onHeightChange={setCustomHeight}
      resizeTextArea={resizeTextArea}
      focusTextarea={focusTextarea}
      placeholder={placeholderText}
      supportedExts={supportedExts}
      onPause={() => {
        if (canStop()) void abortAgentSession()
      }}
      isLoading={canAbort}
      allowSendWhileLoading
      sendDisabled={sendDisabled || submitting}
      handleSendMessage={sendMessage}
      folderAttachments={
        agentId === DEFAULT_OPENCODE_AGENT_ID
          ? {
              paths: sessionData?.accessiblePaths?.slice(1) ?? [],
              busy: changingFolders || loading,
              onDrop: (paths) => changeFolders({ action: 'add', paths }),
              onRemove: (path) => void changeFolders({ action: 'remove', paths: [path] })
            }
          : undefined
      }
      topContent={
        <AgentSessionInboxPanel
          entries={inboxEntries}
          inbox={inbox}
          sessionId={sessionId}
          running={loading}
          onEdit={editInboxEntry}
        />
      }
      statusContent={
        !isHero && (
          <SessionModelRecoveryNotice key={sessionId} agentId={agentId} sessionId={sessionId} model={sessionModel} />
        )
      }
      leftToolbar={leftToolbar}
      pinnedContent={
        isHero ? undefined : (
          <>
            <ScrollToBottomButton conversationKey={sessionId} />
          </>
        )
      }
      forceEnableQuickPanelTriggers
      enableAttachmentMentionMenu
      enableRootMenuTrigger={false}
      minimal={isHero}
    />
  )
}

const ToolbarGroup = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
`

export default AgentSessionInputbar
