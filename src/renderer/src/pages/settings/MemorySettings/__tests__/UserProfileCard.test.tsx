import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import UserProfileCard from '../UserProfileCard'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: { bytes: number }) => (args ? String(args.bytes) : key) })
}))
afterEach(() => vi.unstubAllGlobals())
it('counts UTF-8 bytes, prevents overflow and saves or confirms deletion without vector memory', async () => {
  const memory = {
    getUserProfile: vi.fn(async () => 'initial'),
    setUserProfile: vi.fn(async () => {}),
    clearUserProfile: vi.fn(async () => {})
  }
  vi.stubGlobal('api', { memory })
  vi.stubGlobal('toast', { success: vi.fn() })
  render(<UserProfileCard />)
  const field = await screen.findByDisplayValue('initial')
  const save = screen.getByRole('button', { name: 'memory.profile.save' }) as HTMLButtonElement
  fireEvent.change(field, { target: { value: '\u4e00'.repeat(1025) } })
  expect(screen.getByText('3075')).toBeTruthy()
  expect(save.disabled).toBe(true)
  fireEvent.change(field, { target: { value: 'concise' } })
  fireEvent.click(save)
  await waitFor(() => expect(memory.setUserProfile).toHaveBeenCalledWith('concise', 'initial'))
  fireEvent.click(screen.getByRole('button', { name: 'memory.profile.clear' }))
  await screen.findByText('memory.profile.confirm')
  expect(memory.clearUserProfile).not.toHaveBeenCalled()
  fireEvent.click(screen.getAllByText('memory.profile.clear').at(-1)!)
  await waitFor(() => expect(memory.clearUserProfile).toHaveBeenCalledWith('concise'))
  await waitFor(() => expect((field as HTMLTextAreaElement).value).toBe(''))
})
