import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { PairingDialog } from '../ProviderPairingDialog'
const mocks = vi.hoisted(() => ({ save: vi.fn(), sync: vi.fn(), init: vi.fn() }))
vi.mock('@renderer/services/ProviderImportService', () => ({
  configurePairedProvider: mocks.save,
  syncPairedModels: mocks.sync,
  initializePairedAssistant: mocks.init
}))
vi.mock('@renderer/components/TopView', () => ({ TopView: {} }))
vi.mock('@renderer/store', () => ({ default: { getState: () => ({ llm: { providers: [] } }) } }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})
it('only pastes on demand, requires confirmation and never redeems again on retry', async () => {
  const readText = vi.fn().mockResolvedValue('abcd efgh jkmn')
  vi.stubGlobal('navigator', { ...navigator, clipboard: { readText } })
  const redeem = vi.fn().mockResolvedValue({ ok: true, provider: { id: 'test' } })
  vi.stubGlobal('api', { providerPairing: { redeem, refresh: vi.fn().mockResolvedValue(undefined) } })
  mocks.save.mockReturnValue('saved')
  mocks.sync.mockResolvedValueOnce(0).mockResolvedValueOnce(3)
  mocks.init.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(undefined)
  const close = vi.fn()
  render(<PairingDialog selected={vi.fn()} close={close} />)
  const boxes = screen.getAllByRole('textbox') as HTMLInputElement[]
  expect(boxes).toHaveLength(4)
  expect(boxes.map((box) => box.placeholder)).toEqual(['___', '____', '____', '____'])
  for (const box of boxes) {
    expect(box.value).toBe('')
    expect(box.style.textAlign).toBe('left')
  }
  expect(readText).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('pairing.paste'))
  await screen.findByDisplayValue('ZEN')
  expect(boxes.map((box) => box.value)).toEqual(['ZEN', 'ABCD', 'EFGH', 'JKMN'])
  expect(redeem).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('pairing.submit'))
  fireEvent.click(await screen.findByText('pairing.retry'))
  fireEvent.click(await screen.findByText('pairing.retryAgent'))
  fireEvent.click(await screen.findByText('pairing.finish'))
  expect(close).toHaveBeenCalledOnce()
  expect(redeem).toHaveBeenCalledExactlyOnceWith('ZEN-ABCD-EFGH-JKMN')
  expect(mocks.save).toHaveBeenCalledOnce()
  expect(mocks.sync).toHaveBeenCalledTimes(2)
  expect(mocks.init).toHaveBeenCalledTimes(2)
})

it('does not overwrite an existing key without confirmation', async () => {
  const redeem = vi.fn().mockResolvedValue({ ok: true, provider: { id: 'test' } })
  vi.stubGlobal('api', { providerPairing: { redeem, refresh: vi.fn().mockResolvedValue(undefined) } })
  mocks.save.mockReturnValueOnce('replace').mockReturnValueOnce('saved')
  mocks.sync.mockResolvedValueOnce(1)
  mocks.init.mockResolvedValueOnce(undefined)
  render(<PairingDialog selected={vi.fn()} close={vi.fn()} />)
  const boxes = screen.getAllByRole('textbox') as HTMLInputElement[]
  fireEvent.change(boxes[0], { target: { value: 'ZEN-ABCD-EFGH-JKMN' } })
  expect(boxes.map((box) => box.value)).toEqual(['ZEN', 'ABCD', 'EFGH', 'JKMN'])
  fireEvent.click(screen.getByText('pairing.submit'))
  const confirm = await screen.findByText('pairing.replace')
  expect(mocks.sync).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  await screen.findByText('pairing.finish')
  expect(mocks.save).toHaveBeenLastCalledWith({ id: 'test' }, true)
  expect(redeem).toHaveBeenCalledOnce()
})

it('extracts a pairing code pasted inside a full instruction message without auto-submitting', async () => {
  const readText = vi.fn().mockResolvedValue('打开 Zen-AI，选择配对码并粘贴 ZEN-ABCD-EFGH-JKMN 确认，请勿转发。')
  vi.stubGlobal('navigator', { ...navigator, clipboard: { readText } })
  const redeem = vi.fn()
  vi.stubGlobal('api', { providerPairing: { redeem, refresh: vi.fn().mockResolvedValue(undefined) } })
  render(<PairingDialog selected={vi.fn()} close={vi.fn()} />)
  const boxes = screen.getAllByRole('textbox') as HTMLInputElement[]
  fireEvent.click(screen.getByText('pairing.paste'))
  await screen.findByDisplayValue('JKMN')
  expect(boxes.map((box) => box.value)).toEqual(['ZEN', 'ABCD', 'EFGH', 'JKMN'])
  expect(redeem).not.toHaveBeenCalled()
})

it('advances across segments when typing and supports backspace across segment boundaries', () => {
  vi.stubGlobal('api', { providerPairing: { redeem: vi.fn(), refresh: vi.fn().mockResolvedValue(undefined) } })
  render(<PairingDialog selected={vi.fn()} close={vi.fn()} />)
  const boxes = screen.getAllByRole('textbox') as HTMLInputElement[]
  fireEvent.change(boxes[0], { target: { value: 'zen' } })
  expect(boxes[0].value).toBe('ZEN')
  expect(document.activeElement).toBe(boxes[1])
  fireEvent.change(boxes[1], { target: { value: 'abcd' } })
  expect(boxes[1].value).toBe('ABCD')
  expect(document.activeElement).toBe(boxes[2])
  boxes[2].setSelectionRange(0, 0)
  fireEvent.keyDown(boxes[2], { key: 'Backspace' })
  expect(boxes[1].value).toBe('ABC')
})
