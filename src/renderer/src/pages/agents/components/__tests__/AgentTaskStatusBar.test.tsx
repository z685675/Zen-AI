import { act, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import AgentTaskStatusBar from '../AgentTaskStatusBar'

const mocks = vi.hoisted(() => ({
  state: { loading: true, messages: { messageIdsByTopic: { one: [] }, entities: {} }, messageBlocks: { entities: {} } },
  notify: (() => {}) as (event: { conversationId: string; detail: string }) => void,
  off: vi.fn()
}))
vi.mock('@renderer/components/Icons', () => ({ LoadingIcon: () => null }))
vi.mock('@renderer/context/AgentWorkspaceProvider', () => ({ useAgentWorkspace: () => 'opencode' }))
vi.mock('@renderer/hooks/useMessageOperations', () => ({
  selectNewTopicLoading: (state: typeof mocks.state) => state.loading
}))
vi.mock('@renderer/pages/home/Messages/Tools/MessageAgentTools/GenericTools', () => ({}))
vi.mock('@renderer/pages/home/Messages/Tools/toolDisplay', () => ({}))
vi.mock('@renderer/store', () => ({
  useAppSelector: (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state)
}))
vi.mock('@renderer/services/context/ContextTelemetryService', () => ({ getContextTelemetry: () => undefined }))
vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: { CONTEXT_STATUS_UPDATED: 'update' },
  EventEmitter: {
    on: (_: string, notify: typeof mocks.notify) => {
      mocks.notify = notify
      return mocks.off
    }
  }
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
it('shows progress on first render before the first token, isolates sessions and detaches on unmount', () => {
  const { rerender, unmount } = render(<AgentTaskStatusBar topicId="one" />)
  expect(screen.getByRole('status').textContent).toContain('new_assistant.working')
  act(() => mocks.notify({ conversationId: 'other', detail: 'reading' }))
  expect(screen.getByRole('status').textContent).not.toContain('reading')
  act(() => mocks.notify({ conversationId: 'one', detail: 'checking' }))
  expect(screen.getByRole('status').textContent).toContain('checking')
  mocks.state.loading = false
  rerender(<AgentTaskStatusBar topicId="one" />)
  expect(screen.queryByRole('status')).toBeNull()
  unmount()
  expect(mocks.off).toHaveBeenCalled()
})
