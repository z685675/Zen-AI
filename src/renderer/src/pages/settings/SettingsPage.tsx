import { Navbar, NavbarCenter } from '@renderer/components/app/Navbar'
import { useSidebarShell } from '@renderer/context/SidebarSlotProvider'
import ModelSettings from '@renderer/pages/settings/ModelSettings/ModelSettings'
import { Tooltip } from 'antd'
import { ArrowLeft, X } from 'lucide-react'
import { type FC, lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom'
import styled from 'styled-components'

import AboutSettings from './AboutSettings'
import AssistantEnvironmentSettings from './AssistantEnvironmentSettings'
import AutomationSettings from './AutomationSettings'
import DisplaySettings from './DisplaySettings/DisplaySettings'
import DocProcessSettings from './DocProcessSettings'
import GeneralSettings from './GeneralSettings'
import MemorySettings from './MemorySettings'
import { ProviderList } from './ProviderSettings'
import QuickAssistantSettings from './QuickAssistantSettings'
import QuickPhraseSettings from './QuickPhraseSettings'
import SelectionAssistantSettings from './SelectionAssistantSettings/SelectionAssistantSettings'
import SettingsMenu from './SettingsMenu'
import ShortcutSettings from './ShortcutSettings'
import SkillsSettings from './SkillsSettings'
import { ApiServerSettings } from './ToolSettings/ApiServerSettings'
import WebSearchSettings from './WebSearchSettings'

const ChannelsSettings = lazy(() => import('./ChannelsSettings'))
const TasksSettings = lazy(() => import('./TasksSettings'))
const DataSettings = lazy(() => import('./DataSettings/DataSettings'))
const MCPSettings = lazy(() => import('./MCPSettings'))

const SettingsPage: FC = () => {
  const navigate = useNavigate()
  const shell = useSidebarShell()
  const { t } = useTranslation()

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
        <SettingsMenu />
        <SettingContent>
          <Suspense fallback={<LoadingPanel role="status" aria-label={t('common.loading')} />}>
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
          </Suspense>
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

const SettingContent = styled.div`
  display: flex;
  height: 100%;
  flex: 1;
`

const LoadingPanel = styled.div`
  flex: 1;
  margin: 24px;
  border-radius: var(--zen-radius-sm);
  background:
    linear-gradient(var(--zen-border-strong) 0 0) 0 0 / 30% 18px,
    linear-gradient(var(--zen-bg-subtle) 0 0) 0 40px / 100% 72px,
    linear-gradient(var(--zen-bg-subtle) 0 0) 0 124px / 100% 72px;
  background-repeat: no-repeat;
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
