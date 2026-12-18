import { loggerService } from '@logger'
import { DEFAULT_SESSION_PAGE_SIZE } from '@renderer/api/agent'
import ModelStatusPills from '@renderer/components/app/ModelStatusPills'
import { Navbar } from '@renderer/components/app/Navbar'
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { isAssistantModelAllowed, resolveAssistantFallbackModel } from '@renderer/config/agentModelPolicy'
import { useAgentWorkspace } from '@renderer/context/AgentWorkspaceProvider'
import { useSidebarActiveModel } from '@renderer/context/SidebarSlotProvider'
import { useActiveAgent } from '@renderer/hooks/agents/useActiveAgent'
import { useAgentClient } from '@renderer/hooks/agents/useAgentClient'
import { useAgents } from '@renderer/hooks/agents/useAgents'
import { useCreateDefaultSession } from '@renderer/hooks/agents/useCreateDefaultSession'
import { useSession } from '@renderer/hooks/agents/useSession'
import { useUpdateSession } from '@renderer/hooks/agents/useUpdateSession'
import { isBrowserLiveAvailable, useBrowserLive } from '@renderer/hooks/useBrowserLive'
import { useTopicMessages } from '@renderer/hooks/useMessageOperations'
import { useRuntime } from '@renderer/hooks/useRuntime'
import { useEnableDeveloperMode, useSettings } from '@renderer/hooks/useSettings'
import { cleanupAgentSessionAttachmentDirectory } from '@renderer/services/AgentAttachmentService'
import { DbService } from '@renderer/services/db/DbService'
import store, { useAppDispatch, useAppSelector } from '@renderer/store'
import { newMessagesActions, selectMessagesForTopic } from '@renderer/store/newMessage'
import { setActiveSessionIdAction } from '@renderer/store/runtime'
import { loadTopicMessagesThunk } from '@renderer/store/thunk/messageThunk'
import type { GetAgentSessionResponse, ListAgentSessionsResponse } from '@renderer/types'
import { cn } from '@renderer/utils'
import { buildAgentSessionTopicId } from '@renderer/utils/agentSession'
import { clearAgentSessionDraft, getAgentSessionDraft } from '@renderer/utils/agentSessionDraft'
import { isUnnamedAgentSessionName } from '@renderer/utils/agentSessionTitle'
import {
  consumeLocallyVerifiedEmptyConversation,
  isLocallyVerifiedEmptyConversation,
  shouldDiscardEmptyConversation
} from '@renderer/utils/conversationDraft'
import { isAssistantExecutionAllowed } from '@shared/agents/assistantAvailability'
import type { BrowserLiveFrame } from '@shared/browserLive'
import { isNewAssistantAgentId } from '@shared/config/agents'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { Alert, Button, Spin } from 'antd'
import { Globe } from 'lucide-react'
import type { CSSProperties, PropsWithChildren } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'
import { mutate } from 'swr'
import { unstable_serialize } from 'swr/infinite'

import { PinnedTodoPanel } from '../home/Inputbar/components/PinnedTodoPanel'
import ChatNavigation from '../home/Messages/ChatNavigation'
import NarrowLayout from '../home/Messages/NarrowLayout'
import AgentChatNavbar from './components/AgentChatNavbar'
import OpenExternalAppButton from './components/AgentChatNavbar/OpenExternalAppButton'
import SessionInspectionMenu from './components/AgentChatNavbar/SessionInspectionMenu'
import SessionWorkspaceMeta from './components/AgentChatNavbar/SessionWorkspaceMeta'
import AgentTools from './components/AgentChatNavbar/Tools'
import AgentQuickEntries from './components/AgentQuickEntries'
import AgentSessionInputbar from './components/AgentSessionInputbar'
import AgentSessionMessages from './components/AgentSessionMessages'
import AgentSessionPermissions from './components/AgentSessionPermissions'
import AgentTaskStatusBar from './components/AgentTaskStatusBar'
import AssistantTransitionBanner from './components/AssistantTransitionBanner'
import BrowserLivePane from './components/BrowserLivePane'
import LegacyAssistantInputbar from './components/LegacyAssistantInputbar'
import SessionDeliverables from './components/SessionDeliverables'
import SessionFileChanges from './components/SessionFileChanges'
import SessionModelSelectButton from './components/SessionModelSelectButton'

type TrackedAgentSession = {
  agentId: string
  session: GetAgentSessionResponse
}

const logger = loggerService.withContext('AgentChat')
const dbService = DbService.getInstance()
const EMPTY_SESSION_LOADING_RETRY_DELAY_MS = 100
const EMPTY_SESSION_LOADING_RETRY_ATTEMPTS = 30

const AgentChat = () => {
  const { t } = useTranslation()
  const { messageNavigation, messageStyle } = useSettings()
  const workspace = useAgentWorkspace()
  const { enableDeveloperMode } = useEnableDeveloperMode()
  const dispatch = useAppDispatch()
  const { chat } = useRuntime()
  const { activeAgentId, activeSessionIdMap, isMultiSelectMode } = chat
  const activeSessionId = activeAgentId ? activeSessionIdMap[activeAgentId] : null
  const isSessionInitialized = !activeAgentId || activeAgentId in activeSessionIdMap
  const { agent: activeAgent, isLoading: isAgentLoading } = useActiveAgent()
  const { isLoading: isAgentsLoading, agents } = useAgents()
  const client = useAgentClient()
  const { updateSession } = useUpdateSession(activeAgentId)
  const { createDefaultSession, creatingSession, canCreateSession } = useCreateDefaultSession(activeAgentId)
  const { session: activeSession } = useSession(activeAgentId, activeSessionId)
  const sessionTopicId = activeSessionId ? buildAgentSessionTopicId(activeSessionId) : ''
  const messages = useTopicMessages(sessionTopicId)
  const hasLoadedSessionMessages = useAppSelector((state) =>
    sessionTopicId ? !!state.messages.loadedByTopic[sessionTopicId] : false
  )
  const isActiveSessionLoading = useAppSelector((state) =>
    sessionTopicId ? Boolean(state.messages.loadingByTopic[sessionTopicId]) : false
  )
  const modelPolicy = useAppSelector((state) => state.llm.modelPolicy)
  const providers = useAppSelector((state) => state.llm.providers)
  const activeSidebarModel = useMemo(() => {
    const raw = activeSession?.model
    if (!raw) return undefined
    const sep = raw.indexOf(':')
    const providerId = sep > 0 ? raw.slice(0, sep) : undefined
    const modelId = sep > 0 ? raw.slice(sep + 1) : raw
    const matchedModel = providers
      .find((provider) => (providerId ? provider.id === providerId : provider.enabled))
      ?.models.find((model) => model.id === modelId)
    return {
      id: modelId,
      name: matchedModel?.name ?? modelId,
      provider: providerId ?? matchedModel?.provider
    }
  }, [activeSession?.model, providers])
  useSidebarActiveModel(activeSidebarModel)
  const isKnownEmptySession = Boolean(sessionTopicId && isLocallyVerifiedEmptyConversation(sessionTopicId))
  const isWelcomeState =
    messages.length === 0 && (isKnownEmptySession || (hasLoadedSessionMessages && !isActiveSessionLoading))

  useEffect(() => {
    if (sessionTopicId && messages.length > 0 && isLocallyVerifiedEmptyConversation(sessionTopicId)) {
      consumeLocallyVerifiedEmptyConversation(sessionTopicId)
    }
  }, [messages.length, sessionTopicId])
  const trackedSessionRef = useRef<TrackedAgentSession | undefined>(undefined)
  const sessionsBeingDiscardedRef = useRef(new Set<string>())
  const modelRepairAttemptsRef = useRef(new Set<string>())
  const autoCreateAttemptedForAgentRef = useRef<string | null>(null)
  const floatingDockRef = useRef<HTMLDivElement>(null)
  const topBarRef = useRef<HTMLDivElement>(null)
  const [composerInset, setComposerInset] = useState(160)
  const [topBarInset, setTopBarInset] = useState(68)
  const [openBrowserSessionId, setOpenBrowserSessionId] = useState<string | null>(null)
  const dismissedBrowserSessionsRef = useRef(new Set<string>())
  const seenHandoffKeyRef = useRef<string | null>(null)
  const browserFrameHandlerRef = useRef<((frame: BrowserLiveFrame) => void) | null>(null)

  const liveBrowserSessionId = workspace === 'opencode' && activeSessionId ? activeSessionId : null
  const browserPaneOpen = Boolean(liveBrowserSessionId && openBrowserSessionId === liveBrowserSessionId)
  const handleLiveBrowserFrame = useCallback((frame: BrowserLiveFrame) => {
    browserFrameHandlerRef.current?.(frame)
  }, [])
  const registerBrowserFrameHandler = useCallback((handler: ((frame: BrowserLiveFrame) => void) | null) => {
    browserFrameHandlerRef.current = handler
  }, [])
  const browserLive = useBrowserLive(liveBrowserSessionId, {
    subscribed: browserPaneOpen,
    onFrame: handleLiveBrowserFrame
  })
  const showBrowserPill = Boolean(liveBrowserSessionId && isBrowserLiveAvailable(browserLive.state))

  useEffect(() => {
    seenHandoffKeyRef.current = null
  }, [liveBrowserSessionId])

  useEffect(() => {
    const live = browserLive.state
    if (!liveBrowserSessionId || !live || live.sessionId !== liveBrowserSessionId) return
    if (live.mode === 'handoff' && live.handoff) {
      const handoffKey = `${liveBrowserSessionId}:${live.handoff.since}`
      if (seenHandoffKeyRef.current !== handoffKey) {
        seenHandoffKeyRef.current = handoffKey
        dismissedBrowserSessionsRef.current.delete(liveBrowserSessionId)
        setOpenBrowserSessionId(liveBrowserSessionId)
      }
      return
    }
    if (
      (live.mode === 'automating' || live.mode === 'manual') &&
      !dismissedBrowserSessionsRef.current.has(liveBrowserSessionId)
    ) {
      setOpenBrowserSessionId(liveBrowserSessionId)
    } else if (live.mode === 'idle' && live.tabs.length === 0) {
      setOpenBrowserSessionId((current) => (current === liveBrowserSessionId ? null : current))
    }
  }, [browserLive.state, liveBrowserSessionId])

  const handleToggleBrowserPane = useCallback(() => {
    if (!liveBrowserSessionId) return
    setOpenBrowserSessionId((current) => {
      const nextOpen = current !== liveBrowserSessionId
      if (nextOpen) dismissedBrowserSessionsRef.current.delete(liveBrowserSessionId)
      else dismissedBrowserSessionsRef.current.add(liveBrowserSessionId)
      return nextOpen ? liveBrowserSessionId : null
    })
  }, [liveBrowserSessionId])

  const handleCloseBrowserPane = useCallback(() => {
    if (liveBrowserSessionId) dismissedBrowserSessionsRef.current.add(liveBrowserSessionId)
    setOpenBrowserSessionId((current) => (current === liveBrowserSessionId ? null : current))
  }, [liveBrowserSessionId])

  useEffect(() => {
    const dock = floatingDockRef.current
    if (!dock || isWelcomeState) return
    const update = () => {
      const next = Math.max(132, Math.round(dock.getBoundingClientRect().height + 14))
      setComposerInset((prev) => (Math.abs(prev - next) > 2 ? next : prev))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(dock)
    return () => observer.disconnect()
  }, [isWelcomeState])

  useEffect(() => {
    const topBar = topBarRef.current
    if (!topBar || isWelcomeState) return
    const update = () => {
      const next = Math.max(68, Math.round(topBar.getBoundingClientRect().height + 8))
      setTopBarInset((prev) => (Math.abs(prev - next) > 2 ? next : prev))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(topBar)
    return () => observer.disconnect()
  }, [isWelcomeState, browserPaneOpen, showBrowserPill])

  const discardAbandonedSession = useCallback(
    async ({ agentId, session }: TrackedAgentSession) => {
      if (workspace === 'legacy') return
      if (!isUnnamedAgentSessionName(session.name, t('common.unnamed'))) {
        return
      }

      const sessionKey = `${agentId}:${session.id}`
      if (sessionsBeingDiscardedRef.current.has(sessionKey)) {
        return
      }

      const topicId = buildAgentSessionTopicId(session.id)
      sessionsBeingDiscardedRef.current.add(sessionKey)
      try {
        let latestState = store.getState()
        for (let attempt = 0; attempt < EMPTY_SESSION_LOADING_RETRY_ATTEMPTS; attempt += 1) {
          const messageCount = selectMessagesForTopic(latestState, topicId).length
          if (
            !shouldDiscardEmptyConversation({
              draft: getAgentSessionDraft(agentId, session.id),
              isLoading: false,
              messageCount
            })
          ) {
            return
          }

          if (!latestState.messages.loadingByTopic[topicId]) {
            break
          }

          await new Promise((resolve) => setTimeout(resolve, EMPTY_SESSION_LOADING_RETRY_DELAY_MS))
          latestState = store.getState()
        }

        if (
          !shouldDiscardEmptyConversation({
            draft: getAgentSessionDraft(agentId, session.id),
            isLoading: Boolean(latestState.messages.loadingByTopic[topicId]),
            messageCount: selectMessagesForTopic(latestState, topicId).length
          })
        ) {
          return
        }

        const persisted = await dbService.fetchMessages(topicId, true)
        latestState = store.getState()
        const messageCount = Math.max(persisted.messages.length, selectMessagesForTopic(latestState, topicId).length)

        if (
          !shouldDiscardEmptyConversation({
            draft: getAgentSessionDraft(agentId, session.id),
            isLoading: Boolean(latestState.messages.loadingByTopic[topicId]),
            messageCount
          })
        ) {
          return
        }

        await client.deleteSession(agentId, session.id)
        const workspace = session.accessible_paths?.[0]
        if (workspace) {
          await cleanupAgentSessionAttachmentDirectory(workspace, session.id)
        }
        clearAgentSessionDraft(agentId, session.id)
        dispatch(newMessagesActions.clearTopicMessages(topicId))

        if (store.getState().runtime.chat.activeSessionIdMap[agentId] === session.id) {
          dispatch(setActiveSessionIdAction({ agentId, sessionId: null }))
        }

        const paths = client.getSessionPaths(agentId)
        const sessionListKey = unstable_serialize(() => [paths.base, 0, DEFAULT_SESSION_PAGE_SIZE])
        const archivedFilters = session.is_archived ? (['include', 'only'] as const) : (['exclude', 'include'] as const)
        const allSessionListKeys = archivedFilters.map((archived) =>
          unstable_serialize(() => [client.allSessionsPath, archived, 0, DEFAULT_SESSION_PAGE_SIZE])
        )
        const removeSessionFromPages = (pages: ListAgentSessionsResponse[] | undefined) => {
          if (!pages?.some((page) => page.data.some((item) => item.id === session.id))) {
            return pages
          }

          return pages.map((page) => ({
            ...page,
            data: page.data.filter((item) => item.id !== session.id),
            total: Math.max(0, page.total - 1)
          }))
        }

        await Promise.all([
          mutate(paths.withId(session.id), undefined, { revalidate: false }),
          mutate<ListAgentSessionsResponse[]>(sessionListKey, removeSessionFromPages, { revalidate: true }),
          ...allSessionListKeys.map((key) =>
            mutate<ListAgentSessionsResponse[]>(key, removeSessionFromPages, { revalidate: true })
          )
        ])
      } catch (error) {
        logger.warn('Failed to discard an abandoned empty Agent session', error as Error)
      } finally {
        sessionsBeingDiscardedRef.current.delete(sessionKey)
      }
    },
    [client, dispatch, t, workspace]
  )

  const discardAbandonedSessionRef = useRef(discardAbandonedSession)
  discardAbandonedSessionRef.current = discardAbandonedSession

  useEffect(() => {
    const previousSession = trackedSessionRef.current
    let loadedCurrentSession: TrackedAgentSession | undefined
    if (activeAgentId && activeSessionId && activeSession && activeSession.id === activeSessionId) {
      loadedCurrentSession = { agentId: activeAgentId, session: activeSession }
    }
    const currentSession =
      loadedCurrentSession ??
      (previousSession && previousSession.agentId === activeAgentId && previousSession.session.id === activeSessionId
        ? previousSession
        : undefined)
    trackedSessionRef.current = currentSession

    if (
      previousSession &&
      (!currentSession ||
        previousSession.agentId !== currentSession.agentId ||
        previousSession.session.id !== currentSession.session.id)
    ) {
      void discardAbandonedSession(previousSession)
    }
  }, [activeAgentId, activeSession, activeSessionId, discardAbandonedSession])

  useEffect(
    () => () => {
      const currentSession = trackedSessionRef.current
      if (currentSession) {
        void discardAbandonedSessionRef.current(currentSession)
      }
    },
    []
  )

  // Recheck after a selection, mode or Provider change. Previously a successful
  // check was remembered for the whole session, even after its model disappeared.
  useEffect(() => {
    modelRepairAttemptsRef.current.clear()
  }, [activeSession?.id, activeSession?.model, enableDeveloperMode, modelPolicy, providers])

  useEffect(() => {
    if (
      workspace === 'legacy' ||
      !activeAgentId ||
      !activeSession ||
      !hasLoadedSessionMessages ||
      isActiveSessionLoading ||
      modelRepairAttemptsRef.current.has(activeSession.id)
    ) {
      return
    }

    const repairAttempts = modelRepairAttemptsRef.current
    repairAttempts.add(activeSession.id)
    let cancelled = false
    const repairUnavailableModel = async () => {
      try {
        const selectedProviderId = activeSession.model?.split(':')[0]
        const selectedProvider = providers.find((provider) => provider.id === selectedProviderId)
        if (!activeSession.model || (selectedProvider && isZenManagedApiHost(selectedProvider.apiHost))) {
          await window.api.modelPolicy.reconcileSessions()
          return
        }
        const { data } = await client.getModels()
        if (cancelled) return
        const currentModel = data.find((model) => model.id === activeSession.model)
        if (currentModel && isAssistantModelAllowed(currentModel, enableDeveloperMode, modelPolicy?.policy)) return

        const fallbackModel = resolveAssistantFallbackModel(
          data,
          activeSession.model,
          modelPolicy?.policy,
          enableDeveloperMode
        )

        if (!fallbackModel) {
          window.toast.error(
            t(
              'agent.modelPolicy.noFallback',
              '当前会话使用的模型已停用或下架，且没有可用的备用模型，请先配置可用模型。'
            )
          )
          return
        }

        const currentState = store.getState()
        if (
          cancelled ||
          currentState.runtime.chat.activeSessionIdMap[activeAgentId] !== activeSession.id ||
          trackedSessionRef.current?.session.model !== activeSession.model
        )
          return

        const updated = await updateSession(
          {
            id: activeSession.id,
            model: fallbackModel.id
          },
          { showSuccessToast: false }
        )
        if (updated && !cancelled) {
          window.toast.info(
            t(
              'agent.modelPolicy.switched',
              '当前会话使用的模型已停用或下架，本次会话已切换至备用模型，原有上下文已保留。'
            )
          )
        }
      } catch (error) {
        if (cancelled) return
        repairAttempts.delete(activeSession.id)
        logger.warn('Failed to switch an existing Agent session away from an unavailable model', error as Error)
      }
    }

    void repairUnavailableModel()
    return () => {
      cancelled = true
      repairAttempts.delete(activeSession.id)
    }
  }, [
    activeAgentId,
    activeSession,
    client,
    enableDeveloperMode,
    hasLoadedSessionMessages,
    isActiveSessionLoading,
    messages.length,
    modelPolicy?.policy,
    providers,
    t,
    updateSession,
    workspace
  ])

  useEffect(() => {
    if (!activeSessionId || !sessionTopicId) {
      return
    }

    void dispatch(loadTopicMessagesThunk(sessionTopicId))
  }, [activeSessionId, dispatch, sessionTopicId])

  const isInitializing =
    isAgentsLoading || isAgentLoading || !isSessionInitialized || !agents || (!activeAgentId && agents.length > 0)

  const shouldAutoCreateFirstSession =
    workspace !== 'legacy' &&
    !isInitializing &&
    Boolean(activeAgentId && activeAgent && !activeSessionId && canCreateSession)

  useEffect(() => {
    if (activeSessionId) {
      autoCreateAttemptedForAgentRef.current = null
      return
    }
    if (!shouldAutoCreateFirstSession || !activeAgentId) return
    if (autoCreateAttemptedForAgentRef.current === activeAgentId) return
    autoCreateAttemptedForAgentRef.current = activeAgentId
    void createDefaultSession()
  }, [activeAgentId, activeSessionId, createDefaultSession, shouldAutoCreateFirstSession])

  if (
    isInitializing ||
    creatingSession ||
    (shouldAutoCreateFirstSession && autoCreateAttemptedForAgentRef.current !== activeAgentId)
  ) {
    return (
      <Container className="flex flex-1 flex-col items-center justify-center">
        <Spin />
      </Container>
    )
  }

  if (!activeAgentId) {
    return (
      <Container className="flex flex-1 flex-col justify-between">
        <div className="flex h-full w-full items-center justify-center">
          <Alert type="info" message={t('chat.alerts.select_agent')} style={{ margin: '5px 16px' }} />
        </div>
      </Container>
    )
  }

  if (!activeSessionId) {
    return (
      <Container className="flex flex-1 flex-col justify-between">
        <div className="flex h-full w-full flex-col items-center justify-center gap-3">
          <Alert
            type="info"
            message={t(workspace === 'legacy' ? 'assistant_transition.legacy_read_only' : 'chat.alerts.create_session')}
            style={{ margin: '5px 16px' }}
          />
          {workspace !== 'legacy' && canCreateSession && (
            <Button type="primary" loading={creatingSession} onClick={() => void createDefaultSession()}>
              {t('agent.session.add.title')}
            </Button>
          )}
        </div>
        {workspace === 'legacy' && <LegacyAssistantInputbar />}
      </Container>
    )
  }

  return (
    <Container className={cn(messageStyle, { 'multi-select-mode': isMultiSelectMode })}>
      <QuickPanelProvider>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {(workspace === 'legacy' ||
            messages.some(
              ({ providerMetadata }) =>
                providerMetadata?.legacyContinuation && !providerMetadata.legacyContinuation.openCodeV1
            )) && (
            <AssistantTransitionBanner
              agentId={activeAgentId}
              session={activeSession}
              welcome={isWelcomeState}
              running={isActiveSessionLoading}
            />
          )}
          {messages.some(({ providerMetadata }) => providerMetadata?.legacyContinuation?.openCodeV1) && (
            <Alert
              type="info"
              message={t('assistant_transition.legacy_history_read_only')}
              style={{ margin: '8px 16px', flexShrink: 0 }}
            />
          )}
          <Navbar>{activeAgent && <AgentChatNavbar activeAgent={activeAgent} />}</Navbar>

          {isWelcomeState ? (
            <div className="zen-view-enter translate-z-0 relative flex min-h-0 w-full flex-1 flex-col overflow-hidden">
              {showBrowserPill && (
                <div className="pointer-events-auto absolute top-3 right-6 z-20">
                  <button
                    type="button"
                    className="zen-browser-live-topbar-pill"
                    data-handoff={browserLive.state?.mode === 'handoff'}
                    aria-pressed={browserPaneOpen}
                    onClick={handleToggleBrowserPane}>
                    <Globe size={13} />
                    <span>
                      {browserLive.state?.mode === 'handoff' ? t('browserLive.mode.handoff') : t('browserLive.title')}
                    </span>
                  </button>
                </div>
              )}
              <WelcomeState>
                <WelcomeInner>
                  <WelcomeTitle>
                    {t(workspace === 'legacy' ? 'assistant_transition.legacy_read_only' : 'agent.welcome.title')}
                  </WelcomeTitle>
                  {workspace !== 'legacy' &&
                    activeSession &&
                    activeAgent &&
                    isAssistantExecutionAllowed(activeAgent.id) && (
                      <WelcomeSelectors>
                        <SessionModelSelectButton agentId={activeAgentId} session={activeSession} persistAsDefault />
                        <ModelStatusPills />
                      </WelcomeSelectors>
                    )}
                  <WelcomeComposer>
                    <AgentSessionInputbar agentId={activeAgentId} sessionId={activeSessionId} variant="hero" />
                  </WelcomeComposer>
                  <AgentQuickEntries />
                </WelcomeInner>
              </WelcomeState>
            </div>
          ) : (
            <div
              className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              style={
                {
                  '--zen-composer-inset': `${composerInset}px`,
                  '--zen-topbar-inset': `${topBarInset}px`
                } as CSSProperties
              }>
              {activeAgent && activeSession && (
                <WorkspaceTopBar ref={topBarRef}>
                  <WorkspaceSelectors>
                    {isAssistantExecutionAllowed(activeAgent.id) ? (
                      <SessionModelSelectButton
                        agentId={activeAgentId}
                        session={activeSession}
                        persistAsDefault={false}
                      />
                    ) : (
                      <span className="truncate font-mono text-(--zen-text-2) text-xs">{activeSession.model}</span>
                    )}
                    <ModelStatusPills />
                    <SessionWorkspaceMeta agent={activeAgent} session={activeSession} />
                  </WorkspaceSelectors>
                  <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
                    {workspace !== 'legacy' && (
                      <>
                        <SessionDeliverables
                          key={sessionTopicId}
                          topicId={sessionTopicId}
                          sessionId={workspace === 'opencode' ? activeSession.id : undefined}
                        />
                        {workspace === 'opencode' && (
                          <SessionFileChanges
                            key={activeSession.id}
                            sessionId={activeSession.id}
                            topicId={sessionTopicId}
                            running={isActiveSessionLoading}
                          />
                        )}
                        {showBrowserPill && (
                          <button
                            type="button"
                            className="zen-browser-live-topbar-pill"
                            data-handoff={browserLive.state?.mode === 'handoff'}
                            aria-pressed={browserPaneOpen}
                            onClick={handleToggleBrowserPane}>
                            <Globe size={13} />
                            <span>
                              {browserLive.state?.mode === 'handoff'
                                ? t('browserLive.mode.handoff')
                                : t('browserLive.title')}
                            </span>
                          </button>
                        )}
                      </>
                    )}
                    {activeSession.accessible_paths?.[0] && (
                      <OpenExternalAppButton workdir={activeSession.accessible_paths[0]} />
                    )}
                    {isAssistantExecutionAllowed(activeAgent.id) && <AgentTools />}
                    {isNewAssistantAgentId(activeAgent.id) && <SessionInspectionMenu session={activeSession} />}
                  </div>
                </WorkspaceTopBar>
              )}
              <div
                key={activeSessionId}
                className={cn(
                  'relative flex min-h-0 w-full flex-1 flex-col overflow-hidden',
                  hasLoadedSessionMessages || messages.length > 0 ? 'zen-content-enter' : 'opacity-0'
                )}>
                <AgentSessionMessages agentId={activeAgentId} sessionId={activeSessionId} />
                {messageNavigation === 'buttons' && <ChatNavigation containerId="messages" />}
              </div>
              <FloatingComposerDock ref={floatingDockRef}>
                <FloatingComposerInner>
                  <div className="shrink-0 pb-1.5">
                    <NarrowLayout reading>
                      <AgentTaskStatusBar topicId={buildAgentSessionTopicId(activeSessionId)} />
                      <PinnedTodoPanel topicId={buildAgentSessionTopicId(activeSessionId)} />
                    </NarrowLayout>
                  </div>
                  {workspace !== 'legacy' && <AgentSessionPermissions sessionId={activeSessionId} />}
                  <AgentSessionInputbar agentId={activeAgentId} sessionId={activeSessionId} />
                </FloatingComposerInner>
              </FloatingComposerDock>
            </div>
          )}
        </div>
        {browserPaneOpen && liveBrowserSessionId && browserLive.state && (
          <BrowserLivePane
            sessionId={liveBrowserSessionId}
            state={browserLive.state}
            busyAction={browserLive.busyAction}
            registerFrameHandler={registerBrowserFrameHandler}
            onSetViewport={browserLive.setViewport}
            onPageScroll={browserLive.pageScroll}
            onSendInput={browserLive.sendInput}
            onSwitchTab={browserLive.switchTab}
            onCloseTab={browserLive.closeTab}
            onNavigate={browserLive.navigate}
            onTakeControl={browserLive.takeControl}
            onContinueHandoff={browserLive.continueHandoff}
            onPopOutWindow={browserLive.popOutWindow}
            onDockWindow={browserLive.dockWindow}
            onClose={handleCloseBrowserPane}
          />
        )}
      </QuickPanelProvider>
    </Container>
  )
}

const WorkspaceTopBar = styled.div`
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 24px 18px;
  background: var(--zen-veil-top);
  pointer-events: none;
`

const WorkspaceSelectors = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  min-width: 0;
  pointer-events: auto;
`

const FloatingComposerDock = styled.div`
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  padding-top: 22px;
  background: var(--zen-veil-bottom);
  pointer-events: none;
`

const FloatingComposerInner = styled.div`
  pointer-events: auto;
`

const WelcomeSelectors = styled.div`
  width: calc(100% + 64px);
  max-width: var(--zen-composer-width);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 20px;
`

const WelcomeState = styled.div`
  display: flex;
  flex: 1;
  justify-content: center;
  padding: 48px 36px 56px;
  position: relative;
  overflow-x: hidden;
  overflow-y: auto;
`

const WelcomeInner = styled.div`
  width: 100%;
  max-width: var(--zen-composer-width);
  margin: auto 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  position: relative;
  z-index: 1;
  padding: 12px 0 24px;
`

const WelcomeTitle = styled.h1`
  margin: 0;
  font-size: 28px;
  line-height: 1.25;
  font-weight: 500;
  color: var(--zen-text-1);
  text-align: center;
  letter-spacing: -0.025em;
`

const WelcomeComposer = styled.div`
  width: calc(100% + 64px);
  margin-inline: -32px;
  margin-top: 18px;
`

const Container = ({ children, className }: PropsWithChildren<{ className?: string }>) => (
  <div className={cn('flex h-full min-h-0 min-w-0 flex-1 overflow-hidden', className)}>{children}</div>
)

export default AgentChat
