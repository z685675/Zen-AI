import './appShell.css'

import AgentSearchPopup from '@renderer/components/Popups/AgentSearchPopup'
import SearchPopup from '@renderer/components/Popups/SearchPopup'
import { isMac } from '@renderer/config/constant'
import { useAnnouncements } from '@renderer/context/AnnouncementProvider'
import { SIDEBAR_RESIZED, useSidebarShell } from '@renderer/context/SidebarSlotProvider'
import { useTheme } from '@renderer/context/ThemeProvider'
import { formatDesktopShortcut, useDesktopControl } from '@renderer/hooks/useDesktopControl'
import { useFullscreen } from '@renderer/hooks/useFullscreen'
import { useMCPServers } from '@renderer/hooks/useMCPServers'
import { modelGenerating } from '@renderer/hooks/useRuntime'
import { useShortcutDisplay } from '@renderer/hooks/useShortcuts'
import store from '@renderer/store'
import { ThemeMode } from '@renderer/types'
import { Popover, Tooltip } from 'antd'
import { Bell, Check, Monitor, Moon, Palette, PanelLeftClose, PanelLeftOpen, Search, Settings, Sun } from 'lucide-react'
import { type PropsWithChildren, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, NavLink, useLocation } from 'react-router-dom'

import WindowControls from '../WindowControls'
import UnifiedSidebar from './UnifiedSidebar'

function TitlebarActions() {
  const { t } = useTranslation()
  const { pathname, search } = useLocation()
  const shell = useSidebarShell()
  const { unreadCount } = useAnnouncements()
  const { preset, setPreset, settedTheme, setTheme } = useTheme()
  const searchShortcut = useShortcutDisplay('search_message')
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const isAgentRoute = pathname === '/new-assistant'
  const isSettingsRoute = pathname === '/settings' || pathname.startsWith('/settings/')
  const searchLabel = isAgentRoute ? t('agent.session.search.placeholder') : t('chat.assistant.search.placeholder')
  const searchTooltip = searchShortcut ? `${searchLabel} (${searchShortcut})` : searchLabel
  const presetName =
    preset === 'codex' ? t('settings.theme.preset.codex.name') : t('settings.theme.preset.zen-paper.name')
  const appearanceTooltip = `${t('settings.theme.preset.title')} · ${presetName}`

  const handleOpenSearch = () => {
    if (pathname === '/new-assistant') {
      const workspace = new URLSearchParams(search).get('history') === 'legacy' ? 'legacy' : 'opencode'
      void AgentSearchPopup.show(workspace)
      return
    }
    void SearchPopup.show()
  }

  const guardNavigation = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (store.getState().runtime.generating) {
      event.preventDefault()
      void modelGenerating().catch(() => {})
    }
  }

  const appearanceContent = (
    <div className="zen-appearance-popover">
      <div className="zen-appearance-section">
        <div className="zen-appearance-label">{t('settings.theme.preset.title')}</div>
        <div className="zen-appearance-presets">
          {(
            [
              { key: 'codex', label: t('settings.theme.preset.codex.name'), swatch: 'codex' },
              { key: 'zen-paper', label: t('settings.theme.preset.zen-paper.name'), swatch: 'zen-paper' }
            ] as const
          ).map((item) => {
            const active = preset === item.key
            return (
              <button
                key={item.key}
                type="button"
                className="zen-appearance-preset-item"
                aria-pressed={active}
                onClick={() => setPreset(item.key)}>
                <span className={`zen-appearance-swatch ${item.swatch}`} aria-hidden="true" />
                <span className="zen-appearance-preset-name">{item.label}</span>
                {active && <Check size={13} className="zen-appearance-check" />}
              </button>
            )
          })}
        </div>
      </div>
      <div className="zen-appearance-divider" />
      <div className="zen-appearance-section">
        <div className="zen-appearance-label">{t('settings.theme.mode')}</div>
        <div className="zen-appearance-modes" role="group" aria-label={t('settings.theme.mode')}>
          {(
            [
              { mode: ThemeMode.light, label: t('settings.theme.light'), Icon: Sun },
              { mode: ThemeMode.dark, label: t('settings.theme.dark'), Icon: Moon },
              { mode: ThemeMode.system, label: t('settings.theme.system'), Icon: Monitor }
            ] as const
          ).map(({ mode, label, Icon }) => {
            const active = settedTheme === mode
            return (
              <button
                key={mode}
                type="button"
                className="zen-appearance-mode-btn"
                aria-pressed={active}
                onClick={() => setTheme(mode)}>
                <Icon size={13} />
                <span>{label}</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )

  return (
    <div className="zen-titlebar-actions">
      <Tooltip title={searchTooltip} placement="bottom">
        <button type="button" className="zen-titlebar-icon" aria-label={searchLabel} onClick={handleOpenSearch}>
          <Search size={15} strokeWidth={1.75} />
        </button>
      </Tooltip>
      <Tooltip
        title={unreadCount > 0 ? `${t('announcements.title')} (${unreadCount})` : t('announcements.title')}
        placement="bottom">
        <NavLink
          to="/announcements"
          className="zen-titlebar-icon"
          aria-label={t('announcements.title')}
          onClick={guardNavigation}>
          <Bell size={15} strokeWidth={1.75} />
          {unreadCount > 0 && (
            <span className="zen-titlebar-unread tabular-nums">{unreadCount > 9 ? '9+' : unreadCount}</span>
          )}
        </NavLink>
      </Tooltip>
      <Popover
        open={appearanceOpen}
        onOpenChange={setAppearanceOpen}
        trigger={['click']}
        placement="bottomRight"
        arrow={false}
        styles={{ body: { padding: 10 } }}
        content={appearanceContent}>
        <Tooltip
          title={appearanceOpen ? null : appearanceTooltip}
          open={appearanceOpen ? false : undefined}
          placement="bottom">
          <button
            type="button"
            className="zen-titlebar-icon"
            aria-label={appearanceTooltip}
            aria-expanded={appearanceOpen}>
            <Palette size={15} strokeWidth={1.75} />
          </button>
        </Tooltip>
      </Popover>
      <Tooltip title={isSettingsRoute ? t('settings.navigation.close') : t('settings.title')} placement="bottom">
        <NavLink
          to="/settings"
          className="zen-titlebar-icon"
          aria-label={isSettingsRoute ? t('settings.navigation.close') : t('settings.title')}
          onClick={(event) => {
            if (isSettingsRoute && shell) {
              event.preventDefault()
              shell.exitSettings()
              return
            }
            guardNavigation(event)
          }}>
          <Settings size={15} strokeWidth={1.75} />
        </NavLink>
      </Tooltip>
    </div>
  )
}

export function AppShell({ children }: PropsWithChildren) {
  const shell = useSidebarShell()
  const isFullscreen = useFullscreen()
  const { pathname } = useLocation()
  const { activedMcpServers } = useMCPServers()
  const desktopControl = useDesktopControl()
  const { t } = useTranslation()
  if (!shell) return null
  const { collapsed, toggleSidebar, setTitleSlot } = shell
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose
  const toggleLabel = collapsed ? t('navbar.show_sidebar') : t('navbar.hide_sidebar')
  const showMcpStatus = activedMcpServers.length > 0 && (pathname === '/' || pathname === '/new-assistant')
  const desktopLeaseActive = Boolean(desktopControl.status?.activeLease)
  const showDesktopStop = desktopLeaseActive || desktopControl.stopFailed
  const desktopShortcutLabel = formatDesktopShortcut(
    desktopControl.status?.emergencyShortcut,
    desktopControl.status?.permissions.platform
  )
  const desktopStopLabel = desktopLeaseActive
    ? t('desktopControl.titlebarActiveStop')
    : t('desktopControl.titlebarRetryStop')
  const desktopStopTooltip = desktopLeaseActive
    ? desktopShortcutLabel
      ? t('desktopControl.titlebarStopTooltipWithShortcut', { shortcut: desktopShortcutLabel })
      : t('desktopControl.titlebarStopTooltip')
    : t('desktopControl.titlebarRetryStopTooltip')

  const handleDesktopEmergencyStop = async () => {
    try {
      await desktopControl.emergencyStop()
      window.toast?.info(t('desktopControl.stoppedToast'))
    } catch (error: any) {
      window.toast?.error(`${t('desktopControl.stopFailed')}: ${error?.message ?? String(error)}`)
    }
  }

  return (
    <div className="zen-app-shell" data-sidebar-collapsed={collapsed}>
      <header className="zen-titlebar" data-traffic-lights={isMac && !isFullscreen}>
        <button
          type="button"
          className="zen-titlebar-toggle"
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-controls="app-sidebar"
          aria-expanded={!collapsed}
          onClick={toggleSidebar}>
          <ToggleIcon size={16} />
        </button>
        <div className="zen-titlebar-slot" ref={setTitleSlot} />
        {showDesktopStop && (
          <Tooltip title={desktopStopTooltip} placement="bottom">
            <button
              type="button"
              className="zen-titlebar-desktop-stop"
              disabled={desktopControl.stopping}
              aria-label={desktopStopTooltip}
              onClick={handleDesktopEmergencyStop}>
              <span className="zen-status-dot zen-status-dot-pulse" data-tone="failed" aria-hidden="true" />
              <span>{desktopStopLabel}</span>
            </button>
          </Tooltip>
        )}
        {showMcpStatus && (
          <Tooltip title={t('settings.mcp.title')} placement="bottom">
            <Link to="/settings/mcp" className="zen-titlebar-mcp" aria-label={t('settings.mcp.title')}>
              <span className="zen-status-dot" data-tone="normal" aria-hidden="true" />
              <span>{t('app_shell.mcp')}</span>
              <span className="tabular-nums">{activedMcpServers.length}</span>
            </Link>
          </Tooltip>
        )}
        <TitlebarActions />
        {!isMac && <span className="zen-titlebar-divider" aria-hidden="true" />}
        <WindowControls />
      </header>
      <div className="zen-app-workspace">
        <aside
          id="app-sidebar"
          aria-hidden={collapsed || undefined}
          inert={collapsed}
          onTransitionEnd={(event) => {
            if (event.target === event.currentTarget && event.propertyName === 'width') {
              window.dispatchEvent(new Event(SIDEBAR_RESIZED))
            }
          }}>
          <UnifiedSidebar />
        </aside>
        <div className="zen-app-canvas">
          <div className="zen-route-view">{children}</div>
        </div>
      </div>
    </div>
  )
}
