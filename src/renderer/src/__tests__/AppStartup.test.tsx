import { render } from '@testing-library/react'
import { StrictMode } from 'react'
import { expect, it, vi } from 'vitest'

import App from '../App'

const startup = vi.hoisted(() => ({
  preflight: vi.fn(),
  models: vi.fn(),
  policy: vi.fn(),
  passthrough: ({ children }: { children: React.ReactNode }) => children
}))
vi.mock('@renderer/databases', () => ({}))
vi.mock('@renderer/store', () => ({ default: {}, persistor: {} }))
vi.mock('@renderer/services/AssistantEnvironmentService', () => ({
  runStartupAssistantEnvironmentPreflight: startup.preflight
}))
vi.mock('@renderer/services/ProviderModelSyncService', () => ({ startProviderModelSyncScheduler: startup.models }))
vi.mock('@renderer/services/RemoteModelPolicyService', () => ({ startRemoteModelPolicySync: startup.policy }))
vi.mock('react-redux', () => ({ Provider: startup.passthrough }))
vi.mock('redux-persist/integration/react', () => ({ PersistGate: startup.passthrough }))
vi.mock('../components/ErrorBoundary', () => ({ ErrorBoundary: startup.passthrough }))
vi.mock('../components/TopView', () => ({ default: startup.passthrough }))
vi.mock('../context/AnnouncementProvider', () => ({ AnnouncementProvider: startup.passthrough }))
vi.mock('../context/AntdProvider', () => ({ default: startup.passthrough }))
vi.mock('../context/CodeStyleProvider', () => ({ CodeStyleProvider: startup.passthrough }))
vi.mock('../context/NotificationProvider', () => ({ NotificationProvider: startup.passthrough }))
vi.mock('../context/ThemeProvider', () => ({ ThemeProvider: startup.passthrough }))
vi.mock('../context/StyleSheetManager', () => ({ default: startup.passthrough }))
vi.mock('../Router', () => ({ default: () => null }))

it('starts all background services once under StrictMode', () => {
  const tree = (
    <StrictMode>
      <App />
    </StrictMode>
  )
  const view = render(tree)
  view.rerender(tree)
  expect(startup.preflight).toHaveBeenCalledOnce()
  expect(startup.models).toHaveBeenCalledOnce()
  expect(startup.policy).toHaveBeenCalledOnce()
  view.unmount()
})
