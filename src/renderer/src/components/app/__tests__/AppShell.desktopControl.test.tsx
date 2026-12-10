import { resetDesktopControlStoreForTest } from '@renderer/hooks/useDesktopControl'
import type { DesktopControlStatus } from '@shared/desktopControl'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const toastMocks = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn()
}))

vi.mock('@renderer/components/Popups/AgentSearchPopup', () => ({ default: { show: vi.fn() } }))
vi.mock('@renderer/components/Popups/SearchPopup', () => ({ default: { show: vi.fn() } }))
vi.mock('@renderer/config/constant', () => ({ isMac: false }))
vi.mock('@renderer/context/AnnouncementProvider', () => ({ useAnnouncements: () => ({ unreadCount: 0 }) }))
vi.mock('@renderer/context/SidebarSlotProvider', () => ({
  SIDEBAR_RESIZED: 'sidebar-resized',
  useSidebarShell: () => ({ collapsed: false, toggleSidebar: vi.fn(), setTitleSlot: vi.fn() })
}))
vi.mock('@renderer/context/ThemeProvider', () => ({
  useTheme: () => ({ preset: 'codex', setPreset: vi.fn(), settedTheme: 'light', setTheme: vi.fn() })
}))
vi.mock('@renderer/hooks/useFullscreen', () => ({ useFullscreen: () => false }))
vi.mock('@renderer/hooks/useMCPServers', () => ({ useMCPServers: () => ({ activedMcpServers: [] }) }))
vi.mock('@renderer/hooks/useRuntime', () => ({ modelGenerating: vi.fn() }))
vi.mock('@renderer/hooks/useShortcuts', () => ({ useShortcutDisplay: () => '' }))
vi.mock('@renderer/store', () => ({ default: { getState: () => ({ runtime: { generating: false } }) } }))
vi.mock('../../WindowControls', () => ({ default: () => <div data-testid="window-controls" /> }))
vi.mock('../UnifiedSidebar', () => ({ default: () => <div data-testid="unified-sidebar" /> }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/new-assistant', search: '' }),
  Link: ({ children, to }: { children?: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  NavLink: ({ children, to }: { children?: React.ReactNode; to: string }) => <a href={to}>{children}</a>
}))

import { AppShell } from '../AppShell'

function makeStatus(overrides: Partial<DesktopControlStatus> = {}): DesktopControlStatus {
  return {
    enabled: true,
    elevated: false,
    daemonRunning: true,
    activeLease: { sessionId: 'sess-1', acquiredAt: 1000 },
    emergencyShortcut: 'CommandOrControl+Alt+Shift+Escape',
    permissions: {
      platform: 'win32',
      binaryAvailable: true,
      canRequestElevation: false,
      daemonRunning: true,
      accessibility: 'not-applicable',
      screenRecording: 'not-applicable'
    },
    ...overrides
  }
}

describe('AppShell desktop control emergency stop', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetDesktopControlStoreForTest()
    vi.stubGlobal('toast', toastMocks)
  })

  it('keeps a retry stop button in the titlebar when emergencyStop fails and clears it after retry succeeds', async () => {
    const emergencyStop = vi.fn().mockRejectedValueOnce(new Error('daemon timeout')).mockResolvedValueOnce(undefined)

    vi.stubGlobal('api', {
      desktopControl: {
        getStatus: vi
          .fn()
          .mockResolvedValueOnce(makeStatus())
          .mockResolvedValueOnce(makeStatus({ activeLease: null, daemonRunning: true, emergencyShortcut: null }))
          .mockResolvedValueOnce(makeStatus({ activeLease: null, daemonRunning: false, emergencyShortcut: null })),
        setEnabled: vi.fn(),
        checkPermissions: vi.fn(),
        openPermissionSettings: vi.fn(),
        emergencyStop,
        onStateChanged: vi.fn(() => () => {})
      }
    })

    render(
      <AppShell>
        <div>workspace</div>
      </AppShell>
    )

    const stopBtn = await screen.findByRole('button', { name: /desktopControl\.titlebarStopTooltipWithShortcut/ })
    expect(stopBtn).toHaveTextContent('desktopControl.titlebarActiveStop')

    // First emergency stop fails while activeLease clears -> retry button MUST stay visible
    fireEvent.click(stopBtn)
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalled())
    const retryBtn = await screen.findByRole('button', { name: 'desktopControl.titlebarRetryStopTooltip' })
    expect(retryBtn).toHaveTextContent('desktopControl.titlebarRetryStop')

    // Second click retries and succeeds -> button disappears cleanly
    fireEvent.click(retryBtn)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'desktopControl.titlebarRetryStopTooltip' })).not.toBeInTheDocument()
    )
    expect(emergencyStop).toHaveBeenCalledTimes(2)
    expect(toastMocks.info).toHaveBeenCalledWith('desktopControl.stoppedToast')
  })
})
