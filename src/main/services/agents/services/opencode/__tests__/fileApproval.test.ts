import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ window: vi.fn(), destroyed: vi.fn(), show: vi.fn() }))
vi.mock('@main/services/WindowService', () => ({ windowService: { getMainWindow: mocks.window } }))
vi.mock('@main/utils/locales', () => ({ t: (key: string) => key }))
vi.mock('electron', () => ({ dialog: { showMessageBox: mocks.show } }))

import { confirmAssistantFileOverwrite, confirmPythonPackages, confirmSkillInstall } from '../fileApproval'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.window.mockReturnValue({ isDestroyed: mocks.destroyed })
  mocks.destroyed.mockReturnValue(false)
  mocks.show.mockResolvedValue({ response: 1 })
})
afterEach(() => vi.useRealTimers())

describe('visible file overwrite confirmation', () => {
  it('shows a clear non-alarming prompt with exact path and requires an explicit non-default confirm', async () => {
    expect(await confirmAssistantFileOverwrite('/data/预算.xlsx', new AbortController().signal)).toBe(true)
    expect(mocks.show).toHaveBeenCalledWith(
      mocks.window(),
      expect.objectContaining({
        type: 'question',
        title: 'assistantFileSafety.title',
        message: 'assistantFileSafety.message',
        detail: 'assistantFileSafety.detail\n\nassistantFileSafety.pathLabel/data/预算.xlsx',
        defaultId: 0,
        cancelId: 0,
        buttons: ['assistantFileSafety.cancelButton', 'assistantFileSafety.confirmButton']
      })
    )
    mocks.show.mockResolvedValue({ response: 0 })
    expect(await confirmAssistantFileOverwrite('/data/预算.xlsx', new AbortController().signal)).toBe(false)
  })
  it('fails closed without an active window or after cancellation', async () => {
    const abort = new AbortController()
    abort.abort()
    expect(await confirmAssistantFileOverwrite('/data/report.xlsx', abort.signal)).toBe(false)
    mocks.window.mockReturnValue(undefined)
    expect(await confirmAssistantFileOverwrite('/data/report.xlsx', new AbortController().signal)).toBe(false)
    expect(mocks.show).not.toHaveBeenCalled()
  })
  it('cannot approve after a cancellation while the dialog is open or a dialog failure', async () => {
    const abort = new AbortController()
    mocks.show.mockImplementationOnce(async (_window, options) => {
      expect(options.signal.aborted).toBe(false)
      abort.abort()
      expect(options.signal.aborted).toBe(true)
      return { response: 1 }
    })
    expect(await confirmAssistantFileOverwrite('/data/report.xlsx', abort.signal)).toBe(false)
    mocks.show.mockRejectedValueOnce(new Error('window closed'))
    expect(await confirmAssistantFileOverwrite('/data/report.xlsx', new AbortController().signal)).toBe(false)
  })
})

it('defaults package installation to cancel, displays pinned requirements and fails closed', async () => {
  const signal = new AbortController().signal
  expect(await confirmPythonPackages(['ezdxf==1.4.2'], [], true, signal)).toBe(true)
  expect(mocks.show).toHaveBeenCalledWith(
    mocks.window(),
    expect.objectContaining({
      detail: 'assistantFileSafety.installOffline\n\nassistantFileSafety.curatedPackages\nezdxf==1.4.2',
      cancelId: 0,
      defaultId: 0
    })
  )
  mocks.show.mockResolvedValue({ response: 0 })
  expect(await confirmPythonPackages(['ezdxf==1.4.2'], [], false, signal)).toBe(false)
  mocks.window.mockReturnValue(undefined)
  expect(await confirmPythonPackages(['ezdxf==1.4.2'], [], false, signal)).toBe(false)
})

it('shows community risks and both package tiers', async () => {
  expect(await confirmPythonPackages(['numpy==2.2.6'], ['qrcode'], false, new AbortController().signal)).toBe(true)
  const options = mocks.show.mock.calls[0][1]
  expect(options.detail).toContain('communityPackages\nqrcode')
  expect(options.detail).toContain('curatedPackages\nnumpy')
  expect(options.defaultId).toBe(0)
})
it('labels origin and cancels pending approvals after 90 seconds', async () => {
  vi.useFakeTimers()
  mocks.show.mockReturnValueOnce(new Promise(() => {}))
  const decision = confirmSkillInstall(
    { tier: 'official', id: 'official:openai/plugins/plugins/test', url: 'https://github.com/openai/plugins' },
    'layout',
    new AbortController().signal
  )
  expect(mocks.show.mock.calls[0][1]).toMatchObject({
    defaultId: 0,
    cancelId: 0,
    detail: expect.stringMatching(/skillOfficial[\s\S]*github.com[\s\S]*layout/)
  })
  await vi.advanceTimersByTimeAsync(90000)
  expect(await decision).toBe(false)
})
