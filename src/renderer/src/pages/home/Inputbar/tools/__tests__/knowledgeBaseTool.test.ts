import '../knowledgeBaseTool'

import { availableSidebarEntries, uiSidebarPlacements } from '@renderer/config/unifiedSidebar'
import { useSidebarIconShow } from '@renderer/hooks/useSidebarIcon'
import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { getTool } from '../../types'

vi.mock('@renderer/hooks/useAssistant', () => ({ useAssistant: vi.fn() }))
vi.mock('@renderer/utils/assistant', () => ({ isPromptToolUse: () => true, isSupportedToolUse: () => true }))
vi.mock('../components/KnowledgeBaseButton', () => ({ default: vi.fn() }))
vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({ sidebarIcons: { visible: ['knowledge', 'minapp', 'code_tools'] }, enableDeveloperMode: true })
}))
afterEach(() => localStorage.removeItem('zen-ui:sidebar-placements'))

it('cannot restore knowledge via the chat registry, assistant settings or display settings', () => {
  localStorage.setItem(
    'zen-ui:sidebar-placements',
    JSON.stringify({ apps: 'more', knowledge: 'primary', code: 'more' })
  )
  expect(uiSidebarPlacements.get().knowledge).toBe('primary')
  const entries = availableSidebarEntries(true).map((e) => e.id)
  for (const id of ['knowledge', 'apps', 'code']) expect(entries).not.toContain(id)
  expect(entries).toContain('files')
  expect(renderHook(() => useSidebarIconShow('knowledge')).result.current).toBe(false)
  expect(getTool('knowledge_base')).toBeUndefined()
})
