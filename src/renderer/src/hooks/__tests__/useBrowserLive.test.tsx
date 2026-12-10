import type { BrowserLiveFrame, BrowserLiveState } from '@shared/browserLive'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { isBrowserLiveAvailable, useBrowserLive } from '../useBrowserLive'

function makeState(sessionId: string, overrides: Partial<BrowserLiveState> = {}): BrowserLiveState {
  return {
    sessionId,
    mode: 'idle',
    tabs: [],
    activeTabId: null,
    viewport: { width: 1280, height: 800 },
    viewportVersion: 1,
    handoff: null,
    steps: [],
    ...overrides
  }
}

describe('useBrowserLive', () => {
  let stateListener: ((state: BrowserLiveState) => void) | undefined
  let frameListener: ((frame: BrowserLiveFrame) => void) | undefined
  let apiMocks: {
    getState: ReturnType<typeof vi.fn>
    subscribe: ReturnType<typeof vi.fn>
    unsubscribe: ReturnType<typeof vi.fn>
    setViewport: ReturnType<typeof vi.fn>
    sendInput: ReturnType<typeof vi.fn>
    switchTab: ReturnType<typeof vi.fn>
    navigate: ReturnType<typeof vi.fn>
    takeControl: ReturnType<typeof vi.fn>
    continueHandoff: ReturnType<typeof vi.fn>
    popOutWindow: ReturnType<typeof vi.fn>
    dockWindow: ReturnType<typeof vi.fn>
    onStateChanged: ReturnType<typeof vi.fn>
    onFrame: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    stateListener = undefined
    frameListener = undefined
    apiMocks = {
      getState: vi.fn((sid: string) => Promise.resolve(makeState(sid))),
      subscribe: vi.fn((sid: string) => Promise.resolve(makeState(sid, { mode: 'automating' }))),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      setViewport: vi.fn().mockResolvedValue(true),
      sendInput: vi.fn().mockResolvedValue(true),
      switchTab: vi.fn().mockResolvedValue(true),
      navigate: vi.fn().mockResolvedValue(true),
      takeControl: vi.fn().mockResolvedValue(true),
      continueHandoff: vi.fn().mockResolvedValue(true),
      popOutWindow: vi.fn().mockResolvedValue(true),
      dockWindow: vi.fn().mockResolvedValue(true),
      onStateChanged: vi.fn((cb: (state: BrowserLiveState) => void) => {
        stateListener = cb
        return () => {
          stateListener = undefined
        }
      }),
      onFrame: vi.fn((cb: (frame: BrowserLiveFrame) => void) => {
        frameListener = cb
        return () => {
          frameListener = undefined
        }
      })
    }
    vi.stubGlobal('api', { browserLive: apiMocks })
  })

  it('uses getState when unsubscribed and subscribes/unsubscribes frames only when subscribed', async () => {
    const onFrame = vi.fn()
    const { result, rerender, unmount } = renderHook(
      ({ sessionId, subscribed }) => useBrowserLive(sessionId, { subscribed, onFrame }),
      { initialProps: { sessionId: 'sess-1', subscribed: false } }
    )

    await waitFor(() => expect(result.current.state?.sessionId).toBe('sess-1'))
    expect(apiMocks.getState).toHaveBeenCalledWith('sess-1')
    expect(apiMocks.subscribe).not.toHaveBeenCalled()
    expect(apiMocks.onFrame).not.toHaveBeenCalled()

    rerender({ sessionId: 'sess-1', subscribed: true })
    await waitFor(() => expect(result.current.state?.mode).toBe('automating'))
    expect(apiMocks.subscribe).toHaveBeenCalledWith('sess-1')

    const frame: BrowserLiveFrame = {
      sessionId: 'sess-1',
      tabId: 'tab-1',
      at: 100,
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1,
      jpeg: new Uint8Array([1, 2, 3])
    }
    act(() => {
      frameListener?.({ ...frame, sessionId: 'other-session' })
      frameListener?.(frame)
    })
    expect(onFrame).toHaveBeenCalledTimes(1)
    expect(onFrame).toHaveBeenCalledWith(frame)

    unmount()
    expect(apiMocks.unsubscribe).toHaveBeenCalledWith('sess-1')
  })

  it('forwards setViewport for the active session without toggling busyAction', async () => {
    const { result } = renderHook(() => useBrowserLive('sess-1', { subscribed: true }))
    await waitFor(() => expect(result.current.state?.sessionId).toBe('sess-1'))

    let ok = false
    await act(async () => {
      ok = await result.current.setViewport({ width: 920, height: 780 })
    })
    expect(ok).toBe(true)
    expect(apiMocks.setViewport).toHaveBeenCalledWith('sess-1', { width: 920, height: 780 })
    expect(result.current.busyAction).toBeNull()
  })

  it('ignores stale getState response when a newer onStateChanged push already arrived', async () => {
    let resolveInitial!: (value: BrowserLiveState) => void
    apiMocks.getState.mockReturnValueOnce(
      new Promise<BrowserLiveState>((resolve) => {
        resolveInitial = resolve
      })
    )

    const { result } = renderHook(() => useBrowserLive('sess-1', { subscribed: false }))

    act(() => {
      stateListener?.(
        makeState('sess-1', {
          mode: 'handoff',
          handoff: { tabId: 'tab-1', reason: 'login_required', since: 123 }
        })
      )
    })
    expect(result.current.state?.mode).toBe('handoff')

    await act(async () => {
      resolveInitial(makeState('sess-1', { mode: 'idle' }))
      await Promise.resolve()
    })
    expect(result.current.state?.mode).toBe('handoff')
    expect(isBrowserLiveAvailable(result.current.state)).toBe(true)
  })

  it('never leaks previous session handoff state during the synchronous render of a session switch', async () => {
    apiMocks.getState
      .mockResolvedValueOnce(
        makeState('sess-a', {
          mode: 'handoff',
          handoff: { tabId: 'tab-1', reason: 'login_required', since: 100 }
        })
      )
      .mockResolvedValueOnce(makeState('sess-b', { mode: 'idle' }))

    const observedDuringRender: Array<{ sessionId: string; returnedSessionId: string | null }> = []
    const { rerender } = renderHook(
      ({ sessionId }) => {
        const live = useBrowserLive(sessionId, { subscribed: false })
        observedDuringRender.push({ sessionId, returnedSessionId: live.state?.sessionId ?? null })
        return live
      },
      { initialProps: { sessionId: 'sess-a' } }
    )

    await waitFor(() =>
      expect(observedDuringRender.some((o) => o.sessionId === 'sess-a' && o.returnedSessionId === 'sess-a')).toBe(true)
    )

    rerender({ sessionId: 'sess-b' })
    const sessBLeak = observedDuringRender.find((o) => o.sessionId === 'sess-b' && o.returnedSessionId === 'sess-a')
    expect(sessBLeak).toBeUndefined()
  })
})
