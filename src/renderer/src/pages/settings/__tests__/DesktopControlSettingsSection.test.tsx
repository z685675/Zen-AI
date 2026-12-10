import { resetDesktopControlStoreForTest } from '@renderer/hooks/useDesktopControl'
import type { DesktopControlStatus } from '@shared/desktopControl'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn()
}))

vi.mock('@renderer/context/ThemeProvider', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))
vi.mock('..', () => {
  const container = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return {
    SettingDescription: container,
    SettingDivider: container,
    SettingGroup: container,
    SettingRow: container,
    SettingRowTitle: container
  }
})

import DesktopControlSettingsSection from '../DesktopControlSettingsSection'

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

describe('DesktopControlSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetDesktopControlStoreForTest()
    vi.stubGlobal('toast', toastMocks)
  })

  it('toggles desktop control when driver binary is available', async () => {
    const setEnabled = vi.fn().mockResolvedValue(makeStatus({ enabled: true }))
    vi.stubGlobal('api', {
      desktopControl: {
        getStatus: vi.fn().mockResolvedValue(makeStatus()),
        setEnabled,
        checkPermissions: vi.fn(),
        openPermissionSettings: vi.fn(),
        emergencyStop: vi.fn(),
        onStateChanged: vi.fn(() => () => {})
      }
    })

    render(<DesktopControlSettingsSection />)
    const toggle = await screen.findByRole('switch')
    expect(toggle).toBeEnabled()
    fireEvent.click(toggle)
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true))
    expect(toastMocks.success).toHaveBeenCalledWith('settings.desktopControl.enableSuccess')
  })

  it('disables toggle and shows missing hint when driver binary is unavailable', async () => {
    const setEnabled = vi.fn()
    vi.stubGlobal('api', {
      desktopControl: {
        getStatus: vi.fn().mockResolvedValue(
          makeStatus({
            enabled: false,
            permissions: {
              platform: 'win32',
              binaryAvailable: false,
              canRequestElevation: false,
              daemonRunning: false,
              accessibility: 'not-applicable',
              screenRecording: 'not-applicable'
            }
          })
        ),
        setEnabled,
        checkPermissions: vi.fn(),
        openPermissionSettings: vi.fn(),
        emergencyStop: vi.fn(),
        onStateChanged: vi.fn(() => () => {})
      }
    })

    render(<DesktopControlSettingsSection />)
    const toggle = await screen.findByRole('switch')
    expect(toggle).toBeDisabled()
    expect(screen.getByText('settings.desktopControl.driverMissingHint')).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(setEnabled).not.toHaveBeenCalled()
  })

  it('does not display an unregistered shortcut and retains retry stop banner when emergencyStop fails', async () => {
    const activeNoShortcut = makeStatus({
      enabled: true,
      daemonRunning: true,
      activeLease: { sessionId: 'sess-1', acquiredAt: 1000 },
      emergencyShortcut: null
    })
    const stuckAfterFailure = makeStatus({
      enabled: true,
      daemonRunning: true,
      activeLease: null,
      emergencyShortcut: null
    })
    const stopped = makeStatus({
      enabled: true,
      daemonRunning: false,
      activeLease: null,
      emergencyShortcut: null
    })
    const emergencyStop = vi
      .fn()
      .mockRejectedValueOnce(new Error('daemon did not exit'))
      .mockResolvedValueOnce(undefined)

    vi.stubGlobal('api', {
      desktopControl: {
        getStatus: vi
          .fn()
          .mockResolvedValueOnce(activeNoShortcut)
          .mockResolvedValueOnce(stuckAfterFailure)
          .mockResolvedValueOnce(stopped),
        setEnabled: vi.fn(),
        checkPermissions: vi.fn(),
        openPermissionSettings: vi.fn(),
        emergencyStop,
        onStateChanged: vi.fn(() => () => {})
      }
    })

    render(<DesktopControlSettingsSection />)
    expect(await screen.findByText('desktopControl.activeBannerDescriptionNoShortcut')).toBeInTheDocument()
    expect(screen.queryByText(/Ctrl\+Alt\+Shift\+Esc|Ctrl\+Shift\+Esc/)).not.toBeInTheDocument()

    // First stop fails; retry stop banner must remain visible even though activeLease cleared
    fireEvent.click(screen.getByRole('button', { name: /desktopControl\.emergencyStop/ }))
    await waitFor(() => expect(screen.getByText('desktopControl.retryStopBannerTitle')).toBeInTheDocument())
    expect(toastMocks.error).toHaveBeenCalled()

    // Clicking retry succeeds and clears the banner
    fireEvent.click(screen.getByRole('button', { name: /desktopControl\.retryEmergencyStop/ }))
    await waitFor(() => expect(screen.queryByText('desktopControl.retryStopBannerTitle')).not.toBeInTheDocument())
    expect(emergencyStop).toHaveBeenCalledTimes(2)
    expect(toastMocks.info).toHaveBeenCalledWith('desktopControl.stoppedToast')
  })

  it('shows macOS permission buttons and active emergency stop controls', async () => {
    const openPermissionSettings = vi.fn().mockResolvedValue(true)
    const emergencyStop = vi.fn().mockResolvedValue(undefined)
    const activeMacStatus = makeStatus({
      enabled: true,
      daemonRunning: true,
      activeLease: { sessionId: 'sess-mac', acquiredAt: 1000 },
      emergencyShortcut: 'CommandOrControl+Shift+Escape',
      permissions: {
        platform: 'darwin',
        binaryAvailable: true,
        canRequestElevation: false,
        daemonRunning: true,
        accessibility: 'not-granted',
        screenRecording: 'denied'
      }
    })
    vi.stubGlobal('api', {
      desktopControl: {
        getStatus: vi.fn().mockResolvedValue(activeMacStatus),
        setEnabled: vi.fn(),
        checkPermissions: vi.fn().mockResolvedValue(activeMacStatus.permissions),
        openPermissionSettings,
        emergencyStop,
        onStateChanged: vi.fn(() => () => {})
      }
    })

    render(<DesktopControlSettingsSection />)
    const accessibilityBtn = await screen.findByRole('button', { name: 'settings.desktopControl.openAccessibility' })
    fireEvent.click(accessibilityBtn)
    await waitFor(() => expect(openPermissionSettings).toHaveBeenCalledWith('accessibility'))

    const screenBtn = screen.getByRole('button', { name: 'settings.desktopControl.openScreenRecording' })
    fireEvent.click(screenBtn)
    await waitFor(() => expect(openPermissionSettings).toHaveBeenCalledWith('screenRecording'))

    const stopBtn = screen.getByRole('button', { name: /desktopControl\.emergencyStop/ })
    fireEvent.click(stopBtn)
    await waitFor(() => expect(emergencyStop).toHaveBeenCalledTimes(1))
    expect(toastMocks.info).toHaveBeenCalledWith('desktopControl.stoppedToast')
  })
})
