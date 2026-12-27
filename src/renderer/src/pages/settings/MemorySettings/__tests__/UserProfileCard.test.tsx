import { configureStore } from '@reduxjs/toolkit'
import { MessageMemorySearchToolTitle } from '@renderer/pages/home/Messages/Tools/MessageMemorySearch'
import memoryReducer, { selectChatProfileEnabled } from '@renderer/store/memory'
import type { NormalToolResponse } from '@renderer/types'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, expect, it, vi } from 'vitest'

import MemorySettings from '../MemorySettings'
import UserProfileCard from '../UserProfileCard'
const getInstance = vi.hoisted(() => vi.fn())
vi.mock('@renderer/services/MemoryService', () => ({ default: { getInstance } }))
vi.mock('@renderer/context/ThemeProvider', () => ({ useTheme: () => ({ theme: 'light' }) }))
const createStore = () => configureStore({ reducer: { memory: memoryReducer } })

vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string, args?: { bytes: number }) => (args ? String(args.bytes) : key) })
}))
afterEach(() => vi.unstubAllGlobals())
it('counts UTF-8 bytes, prevents overflow and saves or confirms deletion without vector memory', async () => {
  const memory = {
    editUserProfile: vi.fn(async () => ({ content: 'initial', saved: 'initial', ticket: 'one' })),
    setUserProfile: vi.fn(async () => ({ ticket: 'two', content: 'concise', saved: 'concise' })),
    clearUserProfile: vi.fn(async () => ({ ticket: 'three', content: '', saved: '' }))
  }
  vi.stubGlobal('api', { memory })
  vi.stubGlobal('toast', { success: vi.fn() })
  render(
    <Provider store={createStore()}>
      <UserProfileCard />
    </Provider>
  )
  const field = await screen.findByDisplayValue('initial')
  const save = screen.getByRole('button', { name: 'memory.profile.save' }) as HTMLButtonElement
  fireEvent.change(field, { target: { value: '\u4e00'.repeat(1025) } })
  expect(screen.getByText('3075')).toBeTruthy()
  expect(save.disabled).toBe(true)
  fireEvent.change(field, { target: { value: 'concise' } })
  fireEvent.click(save)
  await waitFor(() => expect(memory.setUserProfile).toHaveBeenCalledWith('concise', 'one'))
  fireEvent.click(screen.getByRole('button', { name: 'memory.profile.clear' }))
  await screen.findByText('memory.profile.confirm')
  expect(memory.clearUserProfile).not.toHaveBeenCalled()
  fireEvent.click(screen.getAllByText('memory.profile.clear').at(-1)!)
  await waitFor(() => expect(memory.clearUserProfile).toHaveBeenCalledWith('two'))
  await waitFor(() => expect((field as HTMLTextAreaElement).value).toBe(''))
})

it('only mounts the profile with a default-on independent switch and never loads legacy statistics', async () => {
  vi.stubGlobal('api', {
    memory: {
      editUserProfile: vi
        .fn()
        .mockResolvedValue({ content: 'saved preferences', saved: 'saved preferences', ticket: 'one' })
    }
  })
  const store = createStore()
  const view = render(
    <Provider store={store}>
      <MemorySettings />
    </Provider>
  )
  await screen.findByDisplayValue('saved preferences')
  expect(screen.queryByText('Beta')).toBeNull()
  expect(screen.queryByText('memory.global_memory')).toBeNull()
  const control = screen.getByRole('switch', { name: 'memory.profile.useInChat' })
  expect(control.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(control)
  expect(selectChatProfileEnabled(store.getState())).toBe(false)
  expect(control.getAttribute('aria-checked')).toBe('false')
  view.unmount()
  expect(getInstance).not.toHaveBeenCalled()
})

it('renders stored memory results without fetching or reopening the database', () => {
  const search = vi.fn()
  vi.stubGlobal('api', { memory: { search } })
  const toolResponse = {
    status: 'done',
    arguments: { query: 'legacy' },
    response: [{ memory: 'history' }]
  } as unknown as NormalToolResponse
  render(<MessageMemorySearchToolTitle toolResponse={toolResponse} />)
  expect(screen.getByText('memory.memory')).toBeTruthy()
  expect(screen.getByText('1')).toBeTruthy()
  expect(search).not.toHaveBeenCalled()
  expect(getInstance).not.toHaveBeenCalled()
})
