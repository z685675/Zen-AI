import { AgentWorkspaceContext } from '@renderer/context/AgentWorkspaceProvider'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  activeAgentId: 'zen-opencode-default' as string | null,
  activeSessionIdMap: { 'zen-opencode-default': null } as Record<string, string | null>,
  createDefaultSession: vi.fn(),
  creatingSession: false,
  canCreateSession: true
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))
vi.mock('@renderer/context/SidebarSlotProvider', () => ({
  useSidebarActiveModel: vi.fn()
}))
vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({ messageNavigation: 'none', messageStyle: 'plain' }),
  useEnableDeveloperMode: () => ({ enableDeveloperMode: false })
}))
vi.mock('@renderer/hooks/useRuntime', () => ({
  useRuntime: () => ({
    chat: {
      activeAgentId: mocks.activeAgentId,
      activeSessionIdMap: mocks.activeSessionIdMap,
      isMultiSelectMode: false
    }
  })
}))
vi.mock('@renderer/hooks/agents/useActiveAgent', () => ({
  useActiveAgent: () => ({
    agent: mocks.activeAgentId ? { id: mocks.activeAgentId, model: 'zen:gpt-6.2-sol' } : undefined,
    isLoading: false
  })
}))
vi.mock('@renderer/hooks/agents/useAgents', () => ({
  useAgents: () => ({
    agents: mocks.activeAgentId ? [{ id: mocks.activeAgentId, model: 'zen:gpt-6.2-sol' }] : [],
    isLoading: false
  })
}))
vi.mock('@renderer/hooks/agents/useAgentClient', () => ({
  useAgentClient: () => ({})
}))
vi.mock('@renderer/hooks/agents/useUpdateSession', () => ({
  useUpdateSession: () => ({ updateSession: vi.fn() })
}))
vi.mock('@renderer/hooks/agents/useCreateDefaultSession', () => ({
  useCreateDefaultSession: () => ({
    createDefaultSession: mocks.createDefaultSession,
    creatingSession: mocks.creatingSession,
    canCreateSession: mocks.canCreateSession
  })
}))
vi.mock('@renderer/hooks/agents/useSession', () => ({
  useSession: () => ({ session: undefined })
}))
vi.mock('@renderer/hooks/useBrowserLive', () => ({
  isBrowserLiveAvailable: () => false,
  useBrowserLive: () => ({ state: undefined })
}))
vi.mock('@renderer/hooks/useMessageOperations', () => ({
  useTopicMessages: () => []
}))
vi.mock('@renderer/store', () => ({
  default: {
    getState: () => ({
      messages: { loadingByTopic: {}, loadedByTopic: {} },
      llm: { providers: [], modelPolicy: undefined }
    })
  },
  useAppDispatch: () => vi.fn(),
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      messages: { loadingByTopic: {}, loadedByTopic: {} },
      llm: { providers: [], modelPolicy: undefined }
    })
}))
vi.mock('@renderer/services/db/DbService', () => ({
  DbService: { getInstance: () => ({ fetchMessages: vi.fn().mockResolvedValue({ messages: [] }) }) }
}))
vi.mock('@renderer/components/QuickPanel', () => ({ QuickPanelProvider: ({ children }: any) => children }))
vi.mock('@renderer/components/app/Navbar', () => ({ Navbar: ({ children }: any) => children }))
vi.mock('@renderer/components/app/ModelStatusPills', () => ({ default: () => null }))
vi.mock('@renderer/store/thunk/messageThunk', () => ({ loadTopicMessagesThunk: vi.fn() }))
vi.mock('@renderer/services/AgentAttachmentService', () => ({ cleanupAgentSessionAttachmentDirectory: vi.fn() }))
vi.mock('../../home/Inputbar/components/PinnedTodoPanel', () => ({ PinnedTodoPanel: () => null }))
vi.mock('../../home/Messages/ChatNavigation', () => ({ default: () => null }))
vi.mock('../../home/Messages/NarrowLayout', () => ({ default: ({ children }: any) => children }))
vi.mock('../components/AgentChatNavbar', () => ({ default: () => null }))
vi.mock('../components/AgentChatNavbar/OpenExternalAppButton', () => ({ default: () => null }))
vi.mock('../components/AgentChatNavbar/SessionInspectionMenu', () => ({ default: () => null }))
vi.mock('../components/AgentChatNavbar/SessionWorkspaceMeta', () => ({ default: () => null }))
vi.mock('../components/AgentChatNavbar/Tools', () => ({ default: () => null }))
vi.mock('../components/AgentQuickEntries', () => ({ default: () => null }))
vi.mock('../components/AgentSessionInputbar', () => ({ default: () => null }))
vi.mock('../components/AgentSessionMessages', () => ({ default: () => null }))
vi.mock('../components/AgentSessionPermissions', () => ({ default: () => null }))
vi.mock('../components/AgentTaskStatusBar', () => ({ default: () => null }))
vi.mock('../components/AssistantTransitionBanner', () => ({ default: () => null }))
vi.mock('../components/BrowserLivePane', () => ({ default: () => null }))
vi.mock('../components/SessionDeliverables', () => ({ default: () => null }))
vi.mock('../components/SessionFileChanges', () => ({ default: () => null }))
vi.mock('../components/SessionModelSelectButton', () => ({ default: () => null }))
vi.mock('../components/LegacyAssistantInputbar', () => ({
  default: () => <div data-testid="legacy-inputbar" />
}))

import AgentChat from '../AgentChat'

describe('AgentChat automatic first session creation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.activeAgentId = 'zen-opencode-default'
    mocks.activeSessionIdMap = { 'zen-opencode-default': null }
    mocks.creatingSession = false
    mocks.canCreateSession = true
    mocks.createDefaultSession.mockResolvedValue({ id: 'session-1' })
  })

  it('automatically creates a default session when entering opencode assistant with no active session', async () => {
    render(
      <AgentWorkspaceContext value="opencode">
        <AgentChat />
      </AgentWorkspaceContext>
    )

    await waitFor(() => {
      expect(mocks.createDefaultSession).toHaveBeenCalledTimes(1)
    })
  })

  it('does not auto-create a session in legacy read-only workspace', () => {
    render(
      <AgentWorkspaceContext value="legacy">
        <AgentChat />
      </AgentWorkspaceContext>
    )

    expect(mocks.createDefaultSession).not.toHaveBeenCalled()
    expect(screen.getByText('assistant_transition.legacy_read_only')).toBeTruthy()
  })

  it('shows a direct create-session button if automatic creation returns null without looping', async () => {
    mocks.createDefaultSession.mockResolvedValue(null)
    const { rerender } = render(
      <AgentWorkspaceContext value="opencode">
        <AgentChat />
      </AgentWorkspaceContext>
    )

    await waitFor(() => {
      expect(mocks.createDefaultSession).toHaveBeenCalledTimes(1)
    })

    // Trigger re-render after failed auto-create attempt settles
    rerender(
      <AgentWorkspaceContext value="opencode">
        <AgentChat />
      </AgentWorkspaceContext>
    )

    const button = await screen.findByRole('button', { name: 'agent.session.add.title' })
    expect(mocks.createDefaultSession).toHaveBeenCalledTimes(1)
    fireEvent.click(button)
    expect(mocks.createDefaultSession).toHaveBeenCalledTimes(2)
  })
})
