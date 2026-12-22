import '@renderer/databases'

import { legacyToolsEnabled } from '@renderer/config/legacyTools'
import type { FC } from 'react'
import { useMemo } from 'react'
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom'

import { AppShell } from './components/app/AppShell'
import { ErrorBoundary } from './components/ErrorBoundary'
import { AgentWorkspaceContext } from './context/AgentWorkspaceProvider'
import { SidebarSlotProvider } from './context/SidebarSlotProvider'
import NavigationHandler from './handler/NavigationHandler'
import { useOnboardingState } from './hooks/useOnboardingState'
import AgentPage from './pages/agents/AgentPage'
import AnnouncementsPage from './pages/announcements/AnnouncementsPage'
import CodeToolsPage from './pages/code/CodeToolsPage'
import FilesPage from './pages/files/FilesPage'
import HomePage from './pages/home/HomePage'
import KnowledgePage from './pages/knowledge/KnowledgePage'
import LaunchpadPage from './pages/launchpad/LaunchpadPage'
import MinAppPage from './pages/minapps/MinAppPage'
import MinAppsPage from './pages/minapps/MinAppsPage'
import ModelStatusPage from './pages/model-status/ModelStatusPage'
import NotesPage from './pages/notes/NotesPage'
import { OnboardingPage } from './pages/onboarding'
import OpenClawPage from './pages/openclaw/OpenClawPage'
import PaintingsRoutePage from './pages/paintings/PaintingsRoutePage'
import SettingsPage from './pages/settings/SettingsPage'
import AssistantPresetsPage from './pages/store/assistants/presets/AssistantPresetsPage'
import TranslatePage from './pages/translate/TranslatePage'
import UsagePage from './pages/usage/UsagePage'
import { LEGACY_CONVERSATIONS_PATH } from './utils/legacyConversations'

const Router: FC = () => {
  const { onboardingCompleted, completeOnboarding } = useOnboardingState()

  const routes = useMemo(() => {
    return (
      <ErrorBoundary>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/agents" element={<Navigate to={LEGACY_CONVERSATIONS_PATH} replace />} />
          <Route
            path="/new-assistant"
            element={
              <AgentWorkspaceContext value="opencode">
                <AgentPage />
              </AgentWorkspaceContext>
            }
          />
          <Route path="/announcements" element={<AnnouncementsPage />} />
          <Route path="/usage" element={<UsagePage />} />
          <Route path="/model-status" element={<ModelStatusPage />} />
          <Route path="/store" element={<AssistantPresetsPage />} />
          <Route path="/paintings/*" element={<PaintingsRoutePage />} />
          <Route path="/translate" element={<TranslatePage />} />
          <Route path="/files" element={<FilesPage />} />
          <Route path="/notes" element={<NotesPage />} />
          <Route path="/knowledge" element={legacyToolsEnabled ? <KnowledgePage /> : <Navigate to="/" replace />} />
          <Route path="/apps/:appId" element={legacyToolsEnabled ? <MinAppPage /> : <Navigate to="/" replace />} />
          <Route path="/apps" element={legacyToolsEnabled ? <MinAppsPage /> : <Navigate to="/" replace />} />
          <Route path="/code" element={legacyToolsEnabled ? <CodeToolsPage /> : <Navigate to="/" replace />} />
          <Route path="/openclaw" element={<OpenClawPage />} />
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="/launchpad" element={<LaunchpadPage />} />
        </Routes>
      </ErrorBoundary>
    )
  }, [])

  if (!onboardingCompleted) {
    return <OnboardingPage onComplete={completeOnboarding} />
  }

  return (
    <HashRouter>
      <SidebarSlotProvider>
        <AppShell>{routes}</AppShell>
        <NavigationHandler />
      </SidebarSlotProvider>
    </HashRouter>
  )
}

export default Router
