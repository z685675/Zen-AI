import type {
  BrowserLiveFrame,
  BrowserLiveInput,
  BrowserLiveNavigation,
  BrowserLivePageScroll,
  BrowserLiveScrollRequest,
  BrowserLiveState,
  BrowserLiveViewport
} from '@shared/browserLive'
import { useCallback, useEffect, useRef, useState } from 'react'

function getBrowserLiveApi() {
  return typeof window !== 'undefined' ? window.api?.browserLive : undefined
}

export function isBrowserLiveAvailable(state: BrowserLiveState | null): boolean {
  if (!state) return false
  return state.mode !== 'idle' || state.tabs.length > 0 || state.steps.length > 0
}

export function useBrowserLive(
  sessionId: string | null | undefined,
  options?: {
    subscribed?: boolean
    onFrame?: (frame: BrowserLiveFrame) => void
  }
) {
  const subscribed = options?.subscribed ?? false
  const [state, setState] = useState<BrowserLiveState | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const onFrameRef = useRef(options?.onFrame)
  const prevSessionRef = useRef<string | null | undefined>(sessionId)
  onFrameRef.current = options?.onFrame

  useEffect(() => {
    const api = getBrowserLiveApi()
    const sessionChanged = prevSessionRef.current !== sessionId
    prevSessionRef.current = sessionId
    if (!sessionId || !api) {
      setState(null)
      return
    }

    let cancelled = false
    let revision = 0
    if (sessionChanged) setState(null)

    const applyState = (next: BrowserLiveState, expectedRevision?: number) => {
      if (cancelled || next.sessionId !== sessionId) return
      if (expectedRevision !== undefined && revision !== expectedRevision) return
      revision += 1
      setState(next)
    }

    const offState = api.onStateChanged((next) => {
      applyState(next)
    })

    const offFrame = subscribed
      ? api.onFrame((frame) => {
          if (cancelled || frame.sessionId !== sessionId) return
          onFrameRef.current?.(frame)
        })
      : undefined

    const startRevision = revision
    const initialRequest = subscribed ? api.subscribe(sessionId) : api.getState(sessionId)
    void initialRequest
      .then((next) => {
        if (next) applyState(next, startRevision)
      })
      .catch(() => {
        // Session may not have a browser controller registered yet.
      })

    return () => {
      cancelled = true
      offState()
      offFrame?.()
      if (subscribed) {
        void api.unsubscribe(sessionId).catch(() => {})
      }
    }
  }, [sessionId, subscribed])

  const sendInput = useCallback(
    async (input: BrowserLiveInput): Promise<boolean> => {
      const api = getBrowserLiveApi()
      if (!sessionId || !api) return false
      try {
        return await api.sendInput(sessionId, input)
      } catch {
        return false
      }
    },
    [sessionId]
  )

  const setViewport = useCallback(
    async (viewport: BrowserLiveViewport): Promise<boolean> => {
      const api = getBrowserLiveApi()
      if (!sessionId || !api?.setViewport) return false
      try {
        return await api.setViewport(sessionId, viewport)
      } catch {
        return false
      }
    },
    [sessionId]
  )

  const pageScroll = useCallback(
    async (request: BrowserLiveScrollRequest): Promise<BrowserLivePageScroll | null> => {
      const api = getBrowserLiveApi()
      if (!sessionId || !api?.pageScroll) return null
      try {
        return await api.pageScroll(sessionId, request)
      } catch {
        return null
      }
    },
    [sessionId]
  )

  const runAction = useCallback(
    async (
      actionName: string,
      fn: (api: NonNullable<ReturnType<typeof getBrowserLiveApi>>, sid: string) => Promise<boolean>
    ) => {
      const api = getBrowserLiveApi()
      if (!sessionId || !api) return false
      setBusyAction(actionName)
      try {
        return await fn(api, sessionId)
      } finally {
        setBusyAction((current) => (current === actionName ? null : current))
      }
    },
    [sessionId]
  )

  const switchTab = useCallback(
    (tabId: string) => runAction('switchTab', (api, sid) => api.switchTab(sid, tabId)),
    [runAction]
  )

  const closeTab = useCallback(
    (tabId: string) => runAction('closeTab', (api, sid) => api.closeTab(sid, tabId).catch(() => false)),
    [runAction]
  )

  const navigate = useCallback(
    (action: BrowserLiveNavigation) => runAction(`navigate:${action}`, (api, sid) => api.navigate(sid, action)),
    [runAction]
  )

  const takeControl = useCallback(() => runAction('takeControl', (api, sid) => api.takeControl(sid)), [runAction])

  const continueHandoff = useCallback(
    () => runAction('continueHandoff', (api, sid) => api.continueHandoff(sid)),
    [runAction]
  )

  const popOutWindow = useCallback(() => runAction('popOutWindow', (api, sid) => api.popOutWindow(sid)), [runAction])

  const dockWindow = useCallback(() => runAction('dockWindow', (api, sid) => api.dockWindow(sid)), [runAction])

  // Synchronously scope returned state to the active sessionId so callers never
  // observe a previous session's mode/handoff during the render before effects run.
  const scopedState = sessionId && state?.sessionId === sessionId ? state : null

  return {
    state: scopedState,
    busyAction,
    setViewport,
    pageScroll,
    sendInput,
    switchTab,
    closeTab,
    navigate,
    takeControl,
    continueHandoff,
    popOutWindow,
    dockWindow
  }
}
