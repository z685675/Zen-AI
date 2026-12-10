import type { DesktopControlStateEvent, DesktopControlStatus } from '@shared/desktopControl'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  formatDesktopShortcut,
  needsMacDesktopPermissions,
  resetDesktopControlStoreForTest,
  useDesktopControl
} from '../useDesktopControl'

function makeStatus(overrides: Partial<DesktopControlStatus> = {}): DesktopControlStatus {
  return {
    enabled: false,
    elevated: false,
    daemonRunning: false,
    activeLease: null,
    emergencyShortcut: null,
    permissions: {
      platform: 'win32',
      binaryAvailable: true,
      canRequestElevation: false,
      daemonRunning: false,
      accessibility: 'not-applicable',
      screenRecording: 'not-applicable'
    },
    ...overrides
  }
}

describe('useDesktopControl', () => {
  let stateListener: ((event: DesktopControlStateEvent) => void) | undefined
  let apiMocks: {
    getStatus: ReturnType<typeof vi.fn>
    setEnabled: ReturnType<typeof vi.fn>
    checkPermissions: ReturnType<typeof vi.fn>
    openPermissionSettings: ReturnType<typeof vi.fn>
    emergencyStop: ReturnType<typeof vi.fn>
    onStateChanged: ReturnType<typeof vi.fn>
    unsubscribe: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    resetDesktopControlStoreForTest()
    stateListener = undefined
    const unsubscribe = vi.fn(() => {
      stateListener = undefined
    })
    apiMocks = {
      getStatus: vi.fn().mockResolvedValue(makeStatus()),
      setEnabled: vi.fn(),
      checkPermissions: vi.fn(),
      openPermissionSettings: vi.fn().mockResolvedValue(true),
      emergencyStop: vi.fn().mockResolvedValue(undefined),
      onStateChanged: vi.fn((cb: (event: DesktopControlStateEvent) => void) => {
        stateListener = cb
        return unsubscribe
      }),
      unsubscribe
    }
    vi.stubGlobal('api', { desktopControl: apiMocks })
  })

  it('loads initial status, reacts to live IPC state updates, and cleans up on unmount', async () => {
    const { result, unmount } = renderHook(() => useDesktopControl())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.status?.enabled).toBe(false)
    expect(apiMocks.onStateChanged).toHaveBeenCalledTimes(1)

    const activeStatus = makeStatus({
      enabled: true,
      daemonRunning: true,
      activeLease: { sessionId: 'sess-1', acquiredAt: 1234 },
      emergencyShortcut: 'CommandOrControl+Alt+Shift+Escape'
    })
    act(() => {
      stateListener?.({ reason: 'state-changed', status: activeStatus })
    })
    expect(result.current.status?.activeLease?.sessionId).toBe('sess-1')
    expect(result.current.status?.emergencyShortcut).toBe('CommandOrControl+Alt+Shift+Escape')

    unmount()
    expect(apiMocks.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale getStatus response that resolves after a newer IPC state push', async () => {
    let resolveInitial!: (value: DesktopControlStatus) => void
    apiMocks.getStatus.mockReturnValueOnce(
      new Promise<DesktopControlStatus>((resolve) => {
        resolveInitial = resolve
      })
    )

    const { result } = renderHook(() => useDesktopControl())
    expect(apiMocks.getStatus).toHaveBeenCalledTimes(1)

    const liveActive = makeStatus({
      enabled: true,
      daemonRunning: true,
      activeLease: { sessionId: 'live-session', acquiredAt: 9999 },
      emergencyShortcut: 'CommandOrControl+Alt+Shift+Escape'
    })
    act(() => {
      stateListener?.({ reason: 'state-changed', status: liveActive })
    })
    expect(result.current.status?.activeLease?.sessionId).toBe('live-session')

    // Now the earlier stale getStatus resolves with activeLease: null
    await act(async () => {
      resolveInitial(makeStatus({ enabled: true, activeLease: null }))
      await Promise.resolve()
    })

    // Newer live lease must NOT be clobbered by the late response
    expect(result.current.status?.activeLease?.sessionId).toBe('live-session')
    expect(result.current.status?.emergencyShortcut).toBe('CommandOrControl+Alt+Shift+Escape')
  })

  it('retries initial status loading on a subsequent mount after a transient load failure', async () => {
    apiMocks.getStatus
      .mockRejectedValueOnce(new Error('IPC not ready'))
      .mockResolvedValueOnce(makeStatus({ enabled: true }))

    const first = renderHook(() => useDesktopControl())
    await waitFor(() => expect(first.result.current.loadFailed).toBe(true))
    expect(first.result.current.loaded).toBe(false)
    expect(first.result.current.status).toBeNull()
    first.unmount()

    const second = renderHook(() => useDesktopControl())
    await waitFor(() => expect(second.result.current.loaded).toBe(true))
    expect(second.result.current.loadFailed).toBe(false)
    expect(second.result.current.status?.enabled).toBe(true)
    expect(apiMocks.getStatus).toHaveBeenCalledTimes(2)
  })

  it('retains stopFailed when emergencyStop rejects and clears it after a successful retry', async () => {
    const active = makeStatus({
      enabled: true,
      daemonRunning: true,
      activeLease: { sessionId: 'sess-stuck', acquiredAt: 100 }
    })
    const stuckAfterAbort = makeStatus({
      enabled: true,
      daemonRunning: true,
      activeLease: null
    })
    const stopped = makeStatus({
      enabled: true,
      daemonRunning: false,
      activeLease: null
    })
    apiMocks.getStatus
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(stuckAfterAbort)
      .mockResolvedValueOnce(stopped)
    apiMocks.emergencyStop.mockRejectedValueOnce(new Error('daemon exit timed out')).mockResolvedValueOnce(undefined)

    const { result } = renderHook(() => useDesktopControl())
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await expect(result.current.emergencyStop()).rejects.toThrow('daemon exit timed out')
    })
    expect(result.current.stopFailed).toBe(true)
    expect(result.current.status?.activeLease).toBeNull()

    await act(async () => {
      await result.current.emergencyStop()
    })
    expect(result.current.stopFailed).toBe(false)
    expect(result.current.status?.daemonRunning).toBe(false)
  })

  it('toggles enabled state, refreshes permissions, and triggers emergencyStop', async () => {
    const enabledStatus = makeStatus({ enabled: true })
    apiMocks.setEnabled.mockResolvedValue(enabledStatus)
    apiMocks.checkPermissions.mockResolvedValue(enabledStatus.permissions)
    apiMocks.getStatus.mockResolvedValueOnce(makeStatus()).mockResolvedValue(enabledStatus)

    const { result } = renderHook(() => useDesktopControl())
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setEnabled(true)
    })
    expect(apiMocks.setEnabled).toHaveBeenCalledWith(true)
    expect(result.current.status?.enabled).toBe(true)

    await act(async () => {
      await result.current.refreshPermissions()
    })
    expect(apiMocks.checkPermissions).toHaveBeenCalledTimes(1)

    await act(async () => {
      await result.current.emergencyStop()
    })
    expect(apiMocks.emergencyStop).toHaveBeenCalledTimes(1)
    expect(result.current.lastReason).toBe('emergency-stop')
  })

  it('handles missing desktopControl bridge gracefully', async () => {
    vi.stubGlobal('api', {})
    const { result } = renderHook(() => useDesktopControl())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.status).toBeNull()
  })

  it('formats shortcuts and checks macOS permissions accurately', () => {
    expect(formatDesktopShortcut('CommandOrControl+Alt+Shift+Escape', 'win32')).toBe('Ctrl+Alt+Shift+Esc')
    expect(formatDesktopShortcut('CommandOrControl+Shift+Escape', 'darwin')).toBe('⌘+⇧+Esc')
    expect(formatDesktopShortcut(null, 'win32')).toBe('')
    expect(
      needsMacDesktopPermissions({
        platform: 'darwin',
        binaryAvailable: true,
        canRequestElevation: false,
        daemonRunning: false,
        accessibility: 'not-granted',
        screenRecording: 'granted'
      })
    ).toBe(true)
    expect(
      needsMacDesktopPermissions({
        platform: 'darwin',
        binaryAvailable: true,
        canRequestElevation: false,
        daemonRunning: false,
        accessibility: 'granted',
        screenRecording: 'granted'
      })
    ).toBe(false)
    expect(
      needsMacDesktopPermissions({
        platform: 'win32',
        binaryAvailable: true,
        canRequestElevation: false,
        daemonRunning: false,
        accessibility: 'not-applicable',
        screenRecording: 'not-applicable'
      })
    ).toBe(false)
  })
})
