import { afterEach, expect, it, vi } from 'vitest'

import { reviewOfflinePage } from '../assistantWebReview'

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  load: vi.fn(),
  capture: vi.fn(),
  destroy: vi.fn(),
  unhandle: vi.fn(),
  webRequest: vi.fn(),
  input: vi.fn(),
  on: vi.fn(),
  window: vi.fn(),
  protocol: vi.fn()
}))
vi.mock('node:fs/promises', () => ({ default: { readFile: mocks.readFile } }))
vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }))
vi.mock('electron', () => ({
  session: {
    fromPartition: () => ({
      protocol: { handle: mocks.protocol, unhandle: mocks.unhandle },
      webRequest: { onBeforeRequest: mocks.webRequest },
      on: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      removeAllListeners: vi.fn()
    })
  },
  BrowserWindow: class {
    constructor(options: unknown) {
      mocks.window(options)
    }
    isDestroyed() {
      return mocks.destroy.mock.calls.length > 0
    }
    destroy = mocks.destroy
    webContents = {
      setWindowOpenHandler: vi.fn(),
      on: mocks.on,
      loadURL: mocks.load,
      capturePage: mocks.capture,
      executeJavaScript: async () => [100, 120],
      sendInputEvent: mocks.input
    }
  }
}))
afterEach(() => vi.resetAllMocks())
const frame = (text: string) => ({ isEmpty: () => false, toPNG: () => Buffer.from(text) })
it('uses an isolated offline page, blocks dependencies and captures the drag result even on console errors', async () => {
  mocks.readFile.mockResolvedValue('<canvas></canvas>')
  mocks.capture.mockResolvedValueOnce(frame('first')).mockResolvedValueOnce(frame('second'))
  mocks.load.mockImplementation(async () => {
    const reply = vi.fn()
    mocks.webRequest.mock.calls[0][0]({ url: 'https://outside.invalid/script.js', resourceType: 'script' }, reply)
    expect(reply).toHaveBeenCalledWith({ cancel: true })
    mocks.on.mock.calls.find((call) => call[0] === 'console-message')![1]({ level: 'error', message: 'layout failed' })
  })
  const save = vi.fn()
  const report = await reviewOfflinePage('example.html', save)
  expect(report).toMatchObject({
    verified: false,
    static_render_verified: false,
    interaction_verified: false,
    errors: ['Blocked dependency: script', 'layout failed'],
    frame_changed: true
  })
  expect(mocks.window).toHaveBeenCalledWith(
    expect.objectContaining({
      show: false,
      webPreferences: expect.objectContaining({ nodeIntegration: false, sandbox: true, contextIsolation: true })
    })
  )
  expect(save.mock.calls).toEqual([
    ['default', Buffer.from('first')],
    ['after-drag', Buffer.from('second')]
  ])
  expect(mocks.input).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'mouseUp' }))
  expect(mocks.destroy).toHaveBeenCalledTimes(1)
})
it('aborts a stuck capture and releases the protocol handler', async () => {
  const controller = new AbortController()
  mocks.readFile.mockResolvedValue('<svg/>')
  mocks.capture.mockImplementation(() => {
    controller.abort(new Error('cancelled'))
    return new Promise(() => {})
  })
  const save = vi.fn()
  await expect(reviewOfflinePage('example.svg', save, controller.signal)).rejects.toThrow('cancelled')
  expect(save).not.toHaveBeenCalled()
  expect(mocks.destroy).toHaveBeenCalledTimes(1)
  expect(mocks.unhandle).toHaveBeenCalledWith('https')
})

it.each([
  ['<canvas/>', 'first', false, false],
  ['<canvas/>', 'second', true, true],
  ['<svg/>', 'first', true, false]
] as const)(
  'separates static and interaction checks for %s with frame %s',
  async (source, second, verified, interaction) => {
    mocks.readFile.mockResolvedValue(source)
    mocks.capture.mockResolvedValueOnce(frame('first')).mockResolvedValueOnce(frame(second))
    const report = await reviewOfflinePage('example.html', vi.fn())
    expect(report).toMatchObject({ static_render_verified: true, interaction_verified: interaction, verified })
    if (!verified) expect(report.warnings[0]).toContain('rotation unverified')
  }
)
