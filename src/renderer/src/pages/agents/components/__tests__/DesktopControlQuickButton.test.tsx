import { resetDesktopControlStoreForTest } from '@renderer/hooks/useDesktopControl'
import type { DesktopControlStatus } from '@shared/desktopControl'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const navigateMock = vi.hoisted(() => vi.fn())
const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn()
}))

vi.mock('react-router-dom', () => ({ useNavigate: () => navigateMock }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

import DesktopControlQuickButton from '../DesktopControlQuickButton'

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

describe('DesktopControlQuickButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetDesktopControlStoreForTest()
    vi.stubGlobal('toast', toastMocks)
  })

  it('opens popover, toggles desktop control, and navigates to environment settings', async () => {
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

    render(<DesktopControlQuickButton />)
    const trigger = await screen.findByRole('button', { name: 'settings.desktopControl.title' })
    fireEvent.click(trigger)

    const toggle = await screen.findByRole('switch')
    fireEvent.click(toggle)
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true))

    const settingsBtn = screen.getByRole('button', { name: 'desktopControl.openSettings' })
    fireEvent.click(settingsBtn)
    expect(navigateMock).toHaveBeenCalledWith('/settings/assistant-environment')
  })
})
