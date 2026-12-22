import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { useAppInit } from '../useAppInit'

const legacy = vi.hoisted(() => ({ instance: vi.fn(), check: vi.fn(), config: vi.fn(), dispatch: vi.fn() }))
vi.mock('@renderer/services/MemoryService', () => ({ default: { getInstance: legacy.instance } }))
vi.mock('@renderer/queue/KnowledgeQueue', () => ({ default: { checkAllBases: legacy.check } }))
vi.mock('@renderer/store/memory', () => ({ selectMemoryConfig: legacy.config }))
vi.mock('@renderer/store', () => ({
  useAppDispatch: () => legacy.dispatch,
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({ memory: { globalMemoryEnabled: true, memoryConfig: {} } })
}))
vi.mock('@renderer/config/env', () => ({ isLocalAi: false }))
vi.mock('@renderer/config/constant', () => ({ isMac: false }))
vi.mock('@renderer/context/ThemeProvider', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/databases', () => ({ default: {} }))
vi.mock('@renderer/i18n', () => ({ default: { changeLanguage: vi.fn() }, setDayjsLocale: vi.fn() }))
vi.mock('@renderer/services/AssistantNotificationService', () => ({}))
vi.mock('@renderer/store/runtime', () => ({ setFilesPath: vi.fn(), setResourcesPath: vi.fn() }))
vi.mock('@renderer/store/toolPermissions', () => ({}))
vi.mock('@renderer/utils', () => ({ checkDataLimit: vi.fn() }))
vi.mock('@renderer/utils/userConfirmation', () => ({}))
vi.mock('@renderer/utils/zenClientHeaders', () => ({ cacheZenClientInfo: vi.fn() }))
vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: vi.fn() }) }))
vi.mock('../../utils/appUpdate', () => ({}))
vi.mock('../useAppUpdateState', () => ({ useAppUpdateState: () => ({ updateState: {} }) }))
vi.mock('../useAssistant', () => ({ useDefaultModel: () => ({}) }))
vi.mock('../useFullScreenNotice', () => ({ default: vi.fn() }))
vi.mock('../useRuntime', () => ({ useRuntime: () => ({}) }))
vi.mock('../useSettings', () => ({ useNavbarPosition: () => ({}), useSettings: () => ({ enableDeveloperMode: true }) }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it('skips legacy services on startup and repeated settings updates even in developer mode', async () => {
  vi.spyOn(console, 'timeEnd').mockImplementation(() => {})
  vi.stubGlobal('root', document.createElement('div'))
  vi.stubGlobal('electron', { ipcRenderer: { on: () => vi.fn() } })
  vi.stubGlobal('api', {
    getDataPathFromArgs: async () => undefined,
    getAppInfo: async () => ({}),
    setProxy: vi.fn(),
    update: { onDownloaded: () => vi.fn() }
  })
  const hook = renderHook(() => useAppInit())
  await Promise.resolve()
  hook.rerender()
  expect(legacy.dispatch).toHaveBeenCalled()
  expect(legacy.instance).not.toHaveBeenCalled()
  expect(legacy.config).not.toHaveBeenCalled()
  expect(legacy.check).not.toHaveBeenCalled()
  hook.unmount()
})
