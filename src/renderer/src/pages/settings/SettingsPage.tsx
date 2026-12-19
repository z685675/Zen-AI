import { Navbar, NavbarCenter } from '@renderer/components/app/Navbar'
import { McpLogo } from '@renderer/components/Icons'
import Scrollbar from '@renderer/components/Scrollbar'
import { useSidebarShell } from '@renderer/context/SidebarSlotProvider'
import ModelSettings from '@renderer/pages/settings/ModelSettings/ModelSettings'
import { Divider as AntDivider, Tooltip } from 'antd'
import {
  ArrowLeft,
  Brain,
  Cloud,
  Command,
  FileCode,
  HardDrive,
  Info,
  MonitorCog,
  Package,
  PictureInPicture2,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Sparkles,
  TextCursorInput,
  X,
  Zap
} from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import styled from 'styled-components'

import AboutSettings from './AboutSettings'
import AssistantEnvironmentSettings from './AssistantEnvironmentSettings'
import AutomationSettings from './AutomationSettings'
import ChannelsSettings from './ChannelsSettings'
import DataSettings from './DataSettings/DataSettings'
import DisplaySettings from './DisplaySettings/DisplaySettings'
import DocProcessSettings from './DocProcessSettings'
import GeneralSettings from './GeneralSettings'
import MCPSettings from './MCPSettings'
import MemorySettings from './MemorySettings'
import { ProviderList } from './ProviderSettings'
import QuickAssistantSettings from './QuickAssistantSettings'
import QuickPhraseSettings from './QuickPhraseSettings'
import SelectionAssistantSettings from './SelectionAssistantSettings/SelectionAssistantSettings'
import ShortcutSettings from './ShortcutSettings'
import SkillsSettings from './SkillsSettings'
import TasksSettings from './TasksSettings'
import { ApiServerSettings } from './ToolSettings/ApiServerSettings'
import WebSearchSettings from './WebSearchSettings'

const SettingsPage: FC = () => {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const shell = useSidebarShell()
  const { t } = useTranslation()

  const isRoute = (path: string): string => (pathname.startsWith(path) ? 'active' : '')
  const returnPathname = shell?.lastNonSettingsRoute.pathname ?? '/'
  const backLabel =
    returnPathname === '/'
      ? t('settings.navigation.backToChat')
      : returnPathname === '/new-assistant'
        ? t('settings.navigation.backToAssistant')
        : returnPathname === '/paintings' || returnPathname.startsWith('/paintings/')
          ? t('settings.navigation.backToPaintings')
          : t('settings.navigation.back')

  const handleExitSettings = () => {
    if (shell) {
      shell.exitSettings()
      return
    }
    navigate('/')
  }

  return (
    <Container>
      <Navbar>
        <NavbarCenter style={{ borderRight: 'none' }}>
          <SettingsTopBar>
            <SettingsTopBarLeft>
              <BackButton type="button" onClick={handleExitSettings} aria-label={backLabel}>
                <ArrowLeft size={14} strokeWidth={2} />
                <span>{backLabel}</span>
              </BackButton>
              <TopBarDivider aria-hidden="true" />
              <SettingsTitle>{t('settings.title')}</SettingsTitle>
            </SettingsTopBarLeft>
            <Tooltip title={t('settings.navigation.close')} placement="bottom">
              <CloseSettingsButton
                type="button"
                onClick={handleExitSettings}
                aria-label={t('settings.navigation.close')}>
                <X size={15} strokeWidth={1.9} />
              </CloseSettingsButton>
            </Tooltip>
          </SettingsTopBar>
        </NavbarCenter>
      </Navbar>
      <ContentContainer id="content-container">
        <SettingMenus>
          <MenuItemLink to="/settings/provider">
            <MenuItem className={isRoute('/settings/provider')}>
              <Cloud size={18} />
              {t('settings.provider.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/model">
            <MenuItem className={isRoute('/settings/model')}>
              <Package size={18} />
              {t('settings.model')}
            </MenuItem>
          </MenuItemLink>
          <Divider />
          <MenuItemLink to="/settings/general">
            <MenuItem className={isRoute('/settings/general')}>
              <Settings2 size={18} />
              {t('settings.general.label')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/display">
            <MenuItem className={isRoute('/settings/display')}>
              <MonitorCog size={18} />
              {t('settings.display.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/data">
            <MenuItem className={isRoute('/settings/data')}>
              <HardDrive size={18} />
              {t('settings.data.title')}
            </MenuItem>
          </MenuItemLink>
          <Divider />
          <MenuItemLink to="/settings/mcp">
            <MenuItem className={isRoute('/settings/mcp')}>
              <McpLogo width={18} height={18} style={{ opacity: 0.8 }} />
              {t('settings.mcp.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/skills">
            <MenuItem className={isRoute('/settings/skills')}>
              <Sparkles size={18} />
              {t('settings.skills.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/assistant-environment">
            <MenuItem className={isRoute('/settings/assistant-environment')}>
              <ShieldCheck size={18} />
              {t('settings.assistantEnvironment.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/websearch">
            <MenuItem className={isRoute('/settings/websearch')}>
              <Search size={18} />
              {t('settings.tool.websearch.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/assistant-automation">
            <MenuItem className={isRoute('/settings/assistant-automation')}>
              <ShieldCheck size={18} />
              {t('automation.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/memory">
            <MenuItem className={isRoute('/settings/memory')}>
              <Brain size={18} />
              {t('memory.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/api-server">
            <MenuItem className={isRoute('/settings/api-server')}>
              <Server size={18} />
              {t('apiServer.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/docprocess">
            <MenuItem className={isRoute('/settings/docprocess')}>
              <FileCode size={18} />
              {t('settings.tool.preprocess.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/quickphrase">
            <MenuItem className={isRoute('/settings/quickphrase')}>
              <Zap size={18} />
              {t('settings.quickPhrase.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/shortcut">
            <MenuItem className={isRoute('/settings/shortcut')}>
              <Command size={18} />
              {t('settings.shortcuts.title')}
            </MenuItem>
          </MenuItemLink>
          <Divider />
          <MenuItemLink to="/settings/quickAssistant">
            <MenuItem className={isRoute('/settings/quickAssistant')}>
              <PictureInPicture2 size={18} />
              {t('settings.quickAssistant.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/selectionAssistant">
            <MenuItem className={isRoute('/settings/selectionAssistant')}>
              <TextCursorInput size={18} />
              {t('selection.name')}
            </MenuItem>
          </MenuItemLink>
          <Divider />
          <MenuItemLink to="/settings/about">
            <MenuItem className={isRoute('/settings/about')}>
              <Info size={18} />
              {t('settings.about.label')}
            </MenuItem>
          </MenuItemLink>
        </SettingMenus>
        <SettingContent>
          <Routes>
            <Route index element={<Navigate to="provider" replace />} />
            <Route path="provider" element={<ProviderList />} />
            <Route path="model" element={<ModelSettings />} />
            <Route path="websearch/*" element={<WebSearchSettings />} />
            <Route path="api-server" element={<ApiServerSettings />} />
            <Route path="channels" element={<ChannelsSettings />} />
            <Route path="scheduled-tasks" element={<TasksSettings />} />
            <Route path="assistant-automation" element={<AutomationSettings />} />
            <Route path="docprocess" element={<DocProcessSettings />} />
            <Route path="quickphrase" element={<QuickPhraseSettings />} />
            <Route path="mcp/*" element={<MCPSettings />} />
            <Route path="skills" element={<SkillsSettings />} />
            <Route path="assistant-environment" element={<AssistantEnvironmentSettings />} />
            <Route path="memory" element={<MemorySettings />} />
            <Route path="general/*" element={<GeneralSettings />} />
            <Route path="display" element={<DisplaySettings />} />
            <Route path="shortcut" element={<ShortcutSettings />} />
            <Route path="quickAssistant" element={<QuickAssistantSettings />} />
            <Route path="selectionAssistant" element={<SelectionAssistantSettings />} />
            <Route path="data" element={<DataSettings />} />
            <Route path="about" element={<AboutSettings />} />
          </Routes>
        </SettingContent>
      </ContentContainer>
    </Container>
  )
}

const Container = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
`

const ContentContainer = styled.div`
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  flex-direction: row;
  height: 100%;
  overflow: hidden;
`

const SettingMenus = styled(Scrollbar)`
  display: flex;
  flex-direction: column;
  min-width: var(--settings-width);
  border-right: 0.5px solid var(--zen-border);
  padding: 14px 12px;
  user-select: none;
  gap: 3px;
`

const MenuItemLink = styled(Link)`
  text-decoration: none;
  color: var(--color-text-1);
`

const MenuItem = styled.li`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  width: 100%;
  cursor: pointer;
  border-radius: var(--zen-radius-sm);
  font-size: 13.5px;
  font-weight: 500;
  color: var(--zen-text-2);
  transition:
    background 150ms ease,
    box-shadow 160ms ease,
    color 150ms ease;
  border: 0;
  .anticon {
    font-size: 16px;
    opacity: 0.8;
  }
  &:hover {
    color: var(--zen-text-1);
    background: var(--zen-bg-hover);
  }
  &.active {
    color: var(--zen-text-1);
    background: var(--zen-glass-active);
    box-shadow: var(--zen-shadow-active);
  }
`

const SettingContent = styled.div`
  display: flex;
  height: 100%;
  flex: 1;
`

const Divider = styled(AntDivider)`
  margin: 3px 0;
`

const SettingsTopBar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-width: 0;
  gap: 12px;
`

const SettingsTopBarLeft = styled.div`
  display: inline-flex;
  align-items: center;
  min-width: 0;
  gap: 10px;
`

const BackButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px 0 9px;
  border-radius: var(--zen-radius-sm);
  border: 0.5px solid var(--zen-border);
  background: var(--zen-glass-active);
  box-shadow: var(--zen-shadow-active);
  color: var(--zen-text-1);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  -webkit-app-region: no-drag;
  transition:
    background 150ms ease,
    border-color 150ms ease,
    color 150ms ease,
    transform 130ms ease;

  &:hover {
    background: var(--zen-bg-hover);
    border-color: var(--zen-border-strong);
  }

  &:active {
    transform: scale(0.97);
  }
`

const TopBarDivider = styled.span`
  width: 1px;
  height: 13px;
  background: var(--zen-border-strong);
  opacity: 0.65;
  flex-shrink: 0;
`

const SettingsTitle = styled.span`
  font-size: 13px;
  font-weight: 500;
  color: var(--zen-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const CloseSettingsButton = styled.button`
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--zen-radius-sm);
  background: transparent;
  color: var(--zen-text-2);
  cursor: pointer;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
  transition:
    background 150ms ease,
    color 150ms ease,
    box-shadow 160ms ease,
    transform 130ms ease;

  &:hover {
    color: var(--zen-text-1);
    background: var(--zen-glass-active);
    box-shadow: var(--zen-shadow-active);
  }

  &:active {
    transform: scale(0.94);
  }
`

export default SettingsPage
