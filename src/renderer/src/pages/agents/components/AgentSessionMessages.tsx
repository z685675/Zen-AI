import { loggerService } from '@logger'
import ContextMenu from '@renderer/components/ContextMenu'
import { LoadingIcon } from '@renderer/components/Icons'
import { useAgent } from '@renderer/hooks/agents/useAgent'
import { useSession } from '@renderer/hooks/agents/useSession'
import { useTopicMessages } from '@renderer/hooks/useMessageOperations'
import { getModel } from '@renderer/hooks/useModel'
import useScrollPosition from '@renderer/hooks/useScrollPosition'
import { useSettings } from '@renderer/hooks/useSettings'
import { MarkdownFileLinkContext } from '@renderer/pages/home/Markdown/MarkdownFileLinkContext'
import MessageAnchorLine from '@renderer/pages/home/Messages/MessageAnchorLine'
import MessageGroup from '@renderer/pages/home/Messages/MessageGroup'
import NarrowLayout from '@renderer/pages/home/Messages/NarrowLayout'
import { MessagesContainer, ScrollContainer } from '@renderer/pages/home/Messages/shared'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { getGroupedMessages } from '@renderer/services/MessagesService'
import store, { useAppDispatch } from '@renderer/store'
import { newMessagesActions } from '@renderer/store/newMessage'
import {
  addChannelUserMessage,
  type ChannelStreamController,
  loadTopicMessagesThunk,
  setupChannelStream
} from '@renderer/store/thunk/messageThunk'
import type { Assistant } from '@renderer/types'
import { type Topic, TopicType } from '@renderer/types'
import type { Message } from '@renderer/types/newMessage'
import { addAbortController } from '@renderer/utils/abortController'
import { buildAgentSessionTopicId } from '@renderer/utils/agentSession'
import { Spin } from 'antd'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import InfiniteScroll from 'react-infinite-scroll-component'
import styled from 'styled-components'

const logger = loggerService.withContext('AgentSessionMessages')

// Agent messages are typically long, so load in smaller batches
const AGENT_PAGE_SIZE = 5

type Props = {
  agentId: string
  sessionId: string
  readOnly?: boolean
}

const AgentSessionMessages = ({ agentId, sessionId, readOnly = false }: Props) => {
  const { session } = useSession(agentId, sessionId)
  const sessionTopicId = useMemo(() => buildAgentSessionTopicId(sessionId), [sessionId])
  // Use the same hook as Messages.tsx for consistent behavior
  const messages = useTopicMessages(sessionTopicId)
  const { messageNavigation } = useSettings()
  const dispatch = useAppDispatch()

  // Use agent's model as fallback when session model is not yet available
  const { agent } = useAgent(agentId)
  const agentModelRef = useRef(agent?.model)
  agentModelRef.current = agent?.model

  const sessionAssistant = useMemo<Assistant | undefined>(() => {
    if (!agent) {
      return undefined
    }

    const [providerId, actualModelId] = session?.model?.split(':') ?? [undefined, undefined]
    const sessionModel = actualModelId ? getModel(actualModelId, providerId) : undefined
    const resolvedModel = sessionModel ?? agent.model

    return {
      id: agent.id,
      name: agent.name || 'Agent Session',
      prompt: session?.instructions ?? '',
      topics: [],
      type: 'agent-session',
      model: resolvedModel,
      defaultModel: resolvedModel,
      settings: {},
      tags: [],
      enableWebSearch: false
    }
  }, [agent, session?.instructions, session?.model])

  // Subscribe to real-time IM channel stream chunks and render via BlockManager pipeline
  const streamCtrlRef = useRef<ChannelStreamController | null>(null)
  const sessionRef = useRef(session)
  sessionRef.current = session

  // Guard flag: once the current exchange is done (complete/error), prevent
  // getOrCreateStream() from creating a second assistant message if any
  // late-arriving chunk events are processed after the controller is cleared.
  const exchangeDoneRef = useRef(false)

  useEffect(() => {
    if (readOnly) return
    let cancelled = false
    let cleanupChunk: (() => void) | null = null
    let currentExchange: string | undefined
    const completedExchanges = new Set<string>()
    exchangeDoneRef.current = false

    const getOrCreateStream = (askId?: string, persistence?: { userMessageId: string; assistantMessageId: string }) => {
      if (exchangeDoneRef.current) return streamCtrlRef.current
      if (!streamCtrlRef.current) {
        streamCtrlRef.current = setupChannelStream(
          dispatch,
          store.getState,
          sessionTopicId,
          agentId,
          sessionRef.current?.model ?? agentModelRef.current,
          persistence?.userMessageId ?? askId,
          persistence ? { messageId: persistence.assistantMessageId, persist: false } : undefined
        )
        if (persistence) {
          void streamCtrlRef.current.settled.then(() => {
            if (!cancelled && currentExchange === persistence.assistantMessageId)
              void dispatch(loadTopicMessagesThunk(sessionTopicId, true))
          })
        }
      }
      return streamCtrlRef.current
    }

    // Listen before asking main to subscribe: a fast answer can arrive while
    // the subscribe IPC promise is still resolving.
    const init = async () => {
      cleanupChunk = window.api.agentSessionStream.onChunk((event) => {
        if (event.sessionId !== sessionId) return
        if (event.persistence && completedExchanges.has(event.persistence.assistantMessageId)) return
        if (event.persistence && event.persistence.assistantMessageId !== currentExchange) {
          streamCtrlRef.current?.complete()
          streamCtrlRef.current = null
          currentExchange = event.persistence.assistantMessageId
          exchangeDoneRef.current = false
        }

        if (event.type === 'user-message' && event.userMessage) {
          // A new exchange starts — reset the done flag
          exchangeDoneRef.current = false
          const userMessageId = addChannelUserMessage(
            dispatch,
            sessionTopicId,
            agentId,
            event.userMessage.text,
            event.userMessage.images,
            event.userMessage.imagePaths,
            event.persistence ? { messageId: event.persistence.userMessageId, persist: false } : undefined
          )
          const ctrl = getOrCreateStream(userMessageId, event.persistence)
          if (ctrl) {
            ctrl.markUserMessageReceived()
            // Register abort callback so the input bar's stop button can abort the main process stream
            addAbortController(ctrl.assistantMessageId, () => {
              void window.api.agentSessionStream.abort(sessionId)
            })
          }
        } else if (event.type === 'chunk' && event.chunk) {
          const ctrl = getOrCreateStream(undefined, event.persistence)
          ctrl?.pushChunk(event.chunk)

          if (event.chunk.type === 'error' || event.chunk.type === 'abort') {
            if (currentExchange) completedExchanges.add(currentExchange)
            exchangeDoneRef.current = true
            ctrl?.complete()
            streamCtrlRef.current = null
          }
        } else if (event.type === 'complete') {
          if (currentExchange) completedExchanges.add(currentExchange)
          exchangeDoneRef.current = true
          streamCtrlRef.current?.complete()
          streamCtrlRef.current = null
        } else if (event.type === 'error') {
          if (currentExchange) completedExchanges.add(currentExchange)
          exchangeDoneRef.current = true
          // Push the error as a data chunk so the adapter can render it via
          // onError, then close the stream normally. Using complete() instead
          // of error() preserves any previously-enqueued chunks that the
          // adapter hasn't read yet (ReadableStream.error() discards them).
          if (streamCtrlRef.current) {
            streamCtrlRef.current.pushChunk({
              type: 'error',
              error: new Error(event.error?.message ?? 'Stream error')
            } as any)
            streamCtrlRef.current.complete()
          }
          streamCtrlRef.current = null
        }
      })
      await window.api.agentSessionStream.subscribe(sessionId)
      if (cancelled) void window.api.agentSessionStream.unsubscribe(sessionId)
    }

    void init().catch((error) => logger.warn('Could not subscribe to assistant session updates', { error }))

    return () => {
      cancelled = true
      cleanupChunk?.()
      streamCtrlRef.current?.complete()
      streamCtrlRef.current = null
      void window.api.agentSessionStream.unsubscribe(sessionId)
    }
  }, [sessionId, sessionTopicId, agentId, dispatch, readOnly])

  const {
    containerRef: scrollContainerRef,
    handleScroll: handleScrollPosition,
    getStoredPosition,
    restorePosition
  } = useScrollPosition(`agent-session-${sessionId}`, undefined, false)

  const [displayMessages, setDisplayMessages] = useState<Message[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [pendingArtifactMessage, setPendingArtifactMessage] = useState<string | null>(null)
  const displayCountRef = useRef(AGENT_PAGE_SIZE)
  const pendingRestorePositionRef = useRef<number | null | undefined>(undefined)

  // Guard: suppress InfiniteScroll triggers during scroll position restoration
  const isRestoringScrollRef = useRef(true)

  const finishScrollRestoration = useCallback(() => {
    pendingRestorePositionRef.current = null
    isRestoringScrollRef.current = false
  }, [])

  useEffect(() => {
    const displayed = computeDisplayMessages(messages, 0, displayCountRef.current)
    setDisplayMessages(displayed)
    setHasMore(messages.length > displayed.length)
  }, [messages])

  // NOTE: displayMessages is reversed, so each group is also reversed — need to reverse back
  const groupedMessages = useMemo(() => {
    const grouped = Object.entries(getGroupedMessages(displayMessages))
    const newGrouped: { [key: string]: (Message & { index: number })[] } = {}
    grouped.forEach(([key, group]) => {
      newGrouped[key] = group.toReversed()
    })
    return Object.entries(newGrouped)
  }, [displayMessages])

  const loadMoreMessages = useCallback(
    (fromRestore = false) => {
      if (!hasMore || isLoadingMore || (!fromRestore && isRestoringScrollRef.current)) return

      setIsLoadingMore(true)
      const currentLength = displayMessages.length
      const newMessages = computeDisplayMessages(messages, currentLength, AGENT_PAGE_SIZE)
      displayCountRef.current = currentLength + newMessages.length

      setDisplayMessages((prev) => [...prev, ...newMessages])
      setHasMore(currentLength + newMessages.length < messages.length)
      setIsLoadingMore(false)
    },
    [displayMessages.length, hasMore, isLoadingMore, messages]
  )

  const revealMessageForNavigation = useCallback(
    (message: Message) => {
      const targetIndex = messages.findIndex((item) => item.id === message.id)
      if (targetIndex < 0) return

      finishScrollRestoration()
      displayCountRef.current = messages.length - targetIndex

      setDisplayMessages(messages.slice(targetIndex).toReversed())
      setHasMore(targetIndex > 0)
    },
    [finishScrollRestoration, messages]
  )

  useEffect(() => {
    setPendingArtifactMessage(null)
  }, [sessionTopicId])

  useEffect(() => {
    return EventEmitter.on(EVENT_NAMES.LOCATE_MESSAGE, (data: { topicId: string; messageId: string }) => {
      if (data.topicId !== sessionTopicId) return
      const target = messages.find((message) => message.id === data.messageId)
      if (!target) return
      // A deliverable can originate outside the currently rendered history page.
      revealMessageForNavigation(target)
      for (const message of messages) {
        if (target.askId && message.askId === target.askId) {
          dispatch(
            newMessagesActions.updateMessage({
              topicId: sessionTopicId,
              messageId: message.id,
              updates: { foldSelected: message.id === target.id }
            })
          )
        }
      }
      setPendingArtifactMessage(target.id)
    })
  }, [sessionTopicId, messages, revealMessageForNavigation, dispatch])

  useEffect(() => {
    if (!pendingArtifactMessage || !displayMessages.some((message) => message.id === pendingArtifactMessage)) return
    const frame = requestAnimationFrame(() => {
      void EventEmitter.emit(EVENT_NAMES.LOCATE_MESSAGE + ':' + pendingArtifactMessage)
      setPendingArtifactMessage(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [displayMessages, pendingArtifactMessage])

  const sessionAssistantId = session?.agent_id ?? agentId
  const sessionName = session?.name ?? sessionId
  const sessionCreatedAt = session?.created_at ?? session?.updated_at ?? FALLBACK_TIMESTAMP
  const sessionUpdatedAt = session?.updated_at ?? session?.created_at ?? FALLBACK_TIMESTAMP

  const derivedTopic = useMemo<Topic>(
    () => ({
      id: sessionTopicId,
      type: TopicType.Session,
      assistantId: sessionAssistantId,
      name: sessionName,
      createdAt: sessionCreatedAt,
      updatedAt: sessionUpdatedAt,
      messages: []
    }),
    [sessionTopicId, sessionAssistantId, sessionName, sessionCreatedAt, sessionUpdatedAt]
  )

  logger.silly('Rendering agent session messages', {
    sessionId,
    messageCount: messages.length
  })

  // Scroll to bottom function
  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current
    if (container) {
      requestAnimationFrame(() => {
        if (container.isConnected) container.scrollTo({ top: 0 })
      })
    }
  }, [scrollContainerRef])

  useEffect(() => {
    if (displayMessages.length === 0) {
      return
    }

    if (pendingRestorePositionRef.current === undefined) {
      pendingRestorePositionRef.current = getStoredPosition() ?? 0
    }

    const targetPosition = pendingRestorePositionRef.current
    if (targetPosition === null) {
      return
    }

    let settleFrame: number | undefined
    const frame = requestAnimationFrame(() => {
      if (pendingRestorePositionRef.current !== targetPosition) return
      restorePosition(targetPosition)
      settleFrame = requestAnimationFrame(() => {
        if (pendingRestorePositionRef.current !== targetPosition) return
        const currentPosition = scrollContainerRef.current?.scrollTop ?? 0
        const positionReached = Math.abs(currentPosition - targetPosition) <= 2

        if (positionReached || !hasMore) {
          finishScrollRestoration()
          return
        }

        loadMoreMessages(true)
      })
    })

    return () => {
      cancelAnimationFrame(frame)
      if (settleFrame !== undefined) cancelAnimationFrame(settleFrame)
    }
  }, [
    displayMessages.length,
    finishScrollRestoration,
    getStoredPosition,
    hasMore,
    loadMoreMessages,
    restorePosition,
    scrollContainerRef
  ])

  // Listen for send message events to auto-scroll to bottom
  useEffect(() => {
    const unsubscribes = [
      EventEmitter.on(EVENT_NAMES.SEND_MESSAGE, (data?: { topicId?: string }) => {
        if (!data?.topicId || data.topicId === sessionTopicId) {
          finishScrollRestoration()
          scrollToBottom()
        }
      })
    ]
    return () => unsubscribes.forEach((unsub) => unsub())
  }, [finishScrollRestoration, scrollToBottom, sessionTopicId])

  const fileLinkContext = useMemo(
    () => ({ workspaceRoots: session?.accessible_paths }),
    [session?.accessible_paths]
  )

  return (
    <MessagesContainer
      id="messages"
      className="messages-container"
      ref={scrollContainerRef}
      onWheel={finishScrollRestoration}
      onTouchStart={finishScrollRestoration}
      onPointerDown={finishScrollRestoration}
      onKeyDown={(event) => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
          finishScrollRestoration()
        }
      }}
      onScroll={() => {
        // Restoring a position can temporarily hit the end of a partial history page.
        if (!isRestoringScrollRef.current) handleScrollPosition()
      }}>
      <NarrowLayout reading style={{ display: 'flex', flexDirection: 'column-reverse' }}>
        <InfiniteScroll
          dataLength={displayMessages.length}
          next={loadMoreMessages}
          hasMore={hasMore}
          loader={null}
          scrollableTarget="messages"
          inverse
          style={{ overflow: 'visible' }}>
          <ContextMenu>
            <ScrollContainer>
              <MarkdownFileLinkContext.Provider value={fileLinkContext}>
                {groupedMessages.length > 0 ? (
                  groupedMessages.map(([key, groupMessages]) => (
                    <MessageGroup key={key} messages={groupMessages} topic={derivedTopic} assistant={sessionAssistant} />
                  ))
                ) : !session ? (
                  <div className="flex items-center justify-center py-5">
                    <Spin size="small" />
                  </div>
                ) : null}
              </MarkdownFileLinkContext.Provider>
              {isLoadingMore && (
                <LoaderContainer>
                  <LoadingIcon color="var(--color-text-2)" />
                </LoaderContainer>
              )}
            </ScrollContainer>
          </ContextMenu>
        </InfiniteScroll>
      </NarrowLayout>
      {messageNavigation === 'anchor' && (
        <MessageAnchorLine
          messages={messages}
          renderedMessages={displayMessages}
          onRequestMessageRender={revealMessageForNavigation}
        />
      )}
    </MessagesContainer>
  )
}

const FALLBACK_TIMESTAMP = '1970-01-01T00:00:00.000Z'

const computeDisplayMessages = (messages: Message[], startIndex: number, displayCount: number) => {
  if (messages.length - startIndex <= displayCount) {
    const result: Message[] = []
    for (let i = messages.length - 1 - startIndex; i >= 0; i--) {
      result.push(messages[i])
    }
    return result
  }
  const userIdSet = new Set<string>()
  const assistantIdSet = new Set<string>()
  const displayMessages: Message[] = []

  const processMessage = (message: Message) => {
    if (!message) return
    const idSet = message.role === 'user' ? userIdSet : assistantIdSet
    const messageId = message.role === 'user' ? message.id : (message.askId ?? message.id)
    if (!idSet.has(messageId)) {
      idSet.add(messageId)
      displayMessages.push(message)
      return
    }
    displayMessages.push(message)
  }

  for (let i = messages.length - 1 - startIndex; i >= 0 && userIdSet.size + assistantIdSet.size < displayCount; i--) {
    processMessage(messages[i])
  }

  return displayMessages
}

const LoaderContainer = styled.div`
  display: flex;
  justify-content: center;
  padding: 10px;
  width: 100%;
  background: transparent;
  pointer-events: none;
`

export default memo(AgentSessionMessages)
