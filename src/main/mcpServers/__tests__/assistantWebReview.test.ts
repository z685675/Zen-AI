import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { reviewOfflinePage } from '../assistantWebReview'

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  load: vi.fn(),
  capture: vi.fn(),
  destroy: vi.fn(),
  unhandle: vi.fn(),
  webRequest: vi.fn(),
  input: vi.fn(),
  probe: vi.fn(),
  delay: vi.fn(),
  on: vi.fn(),
  window: vi.fn(),
  protocol: vi.fn()
}))
vi.mock('node:fs/promises', () => ({ default: { readFile: mocks.readFile } }))
vi.mock('node:timers/promises', () => ({ setTimeout: mocks.delay }))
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
      executeJavaScriptInIsolatedWorld: mocks.probe,
      sendInputEvent: mocks.input
    }
  }
}))
afterEach(() => vi.resetAllMocks())
const rect = { x: 0, y: 0, width: 600, height: 400 }
beforeEach(() => {
  mocks.readFile.mockResolvedValue('<canvas></canvas>')
  mocks.probe.mockResolvedValueOnce(rect).mockResolvedValue({ moved: true, consumed: false })
})
const frame = (value: number) => ({
  isEmpty: () => false,
  toPNG: () => Buffer.from([value]),
  crop: (bounds: typeof rect) => {
    expect(bounds).toEqual(rect)
    return { resize: () => ({ toBitmap: () => Buffer.alloc(32, value) }) }
  }
})
function frames(...values: number[]) {
  for (const v of values) mocks.capture.mockResolvedValueOnce(frame(v))
}

it('uses an isolated offline page, blocks dependencies and captures the drag result even on console errors', async () => {
  mocks.readFile.mockResolvedValue('<canvas></canvas>')
  frames(0, 0, 100, 0)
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
    ['default', Buffer.from([0])],
    ['after-drag', Buffer.from([100])]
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

it('keeps a static canvas unverified and observes a full control interval before issuing input', async () => {
  frames(0, 0, 0)
  const report = await reviewOfflinePage('example.html', vi.fn())
  expect(report).toMatchObject({
    static_render_verified: true,
    verified: false,
    interaction_verified: false,
    idle_changed: false,
    frame_changed: false
  })
  expect(report.warnings[0]).toMatch(/rotation unverified/i)
  expect(mocks.capture.mock.invocationCallOrder[1]).toBeLessThan(mocks.input.mock.invocationCallOrder[0])
  const waits = mocks.delay.mock.calls.map(([ms]) => ms)
  expect(waits[1]).toBe(waits.slice(2).reduce((sum, n) => sum + n, 0))
  expect(waits[1]).toBeLessThan(150)
  expect(mocks.probe.mock.calls[0][0]).toBeGreaterThan(0)
})

it('rejects automatic motion even when the browser delivered pointer events', async () => {
  mocks.readFile.mockResolvedValue('<script>document.body.append(document.createElement("canvas"))</script>')
  frames(0, 20, 40)
  const report = await reviewOfflinePage('example.html', vi.fn())
  expect(report).toMatchObject({
    static_render_verified: true,
    verified: false,
    interaction_verified: false,
    idle_changed: true,
    frame_changed: true
  })
  expect(report.warnings[0]).toMatch(/automatic animation.*drag/i)
})

it('rejects a console error even when the drag is reversible and there are no blocked dependencies', async () => {
  frames(0, 0, 100, 0)
  mocks.load.mockImplementation(async () => {
    mocks.on.mock.calls.find((call) => call[0] === 'console-message')![1]({ level: 'error', message: 'render failed' })
  })
  expect(await reviewOfflinePage('example.html', vi.fn())).toMatchObject({
    verified: false,
    static_render_verified: false,
    interaction_verified: false,
    errors: ['render failed']
  })
})

it.each([
  { name: 'stationary', samples: [0, 0, 100, 0], idle: false },
  { name: 'auto-rotating', samples: [0, 5, 110, 116, 22], idle: true }
])('confirms a responsive $name canvas with a forward and reverse drag', async ({ samples, idle }) => {
  frames(...samples)
  const save = vi.fn()
  const report = await reviewOfflinePage('example.html', save)
  expect(report).toMatchObject({
    static_render_verified: true,
    verified: true,
    interaction_verified: true,
    idle_changed: idle,
    warnings: []
  })
  const points = (type: string) => mocks.input.mock.calls.filter(([ev]) => ev.type === type).map(([ev]) => [ev.x, ev.y])
  expect(points('mouseDown')).toHaveLength(2)
  expect(points('mouseDown')).toEqual(points('mouseUp').reverse())
  expect(save.mock.calls.map(([label]) => label)).toEqual(['default', 'after-drag'])
})

it('does not count pointer capture alone when the animation accelerates during the drag', async () => {
  mocks.probe.mockResolvedValue({ moved: true, consumed: true })
  frames(0, 3, 40, 80, 120)
  expect(await reviewOfflinePage('example.html', vi.fn())).toMatchObject({
    idle_changed: true,
    interaction_verified: false,
    verified: false
  })
})

it('rejects an unrelated one-way frame change without a return or input consumption', async () => {
  frames(0, 0, 60, 120)
  expect(await reviewOfflinePage('example.html', vi.fn())).toMatchObject({
    static_render_verified: true,
    interaction_verified: false,
    verified: false
  })
})

it('requires input to have reached the surface', async () => {
  mocks.probe.mockResolvedValue({ moved: false, consumed: false })
  frames(0, 0, 100)
  expect(await reviewOfflinePage('example.html', vi.fn())).toMatchObject({
    static_render_verified: true,
    interaction_verified: false,
    verified: false
  })
})

it('keeps plain SVG verification static without any input or probe', async () => {
  mocks.readFile.mockResolvedValue('<svg/>')
  frames(0)
  expect(await reviewOfflinePage('example.svg', vi.fn())).toMatchObject({
    verified: true,
    static_render_verified: true,
    interaction_verified: false,
    drag_attempted: false
  })
  expect(mocks.input).not.toHaveBeenCalled()
  expect(mocks.probe).not.toHaveBeenCalled()
})

it('cancels a stuck isolated probe before sending input and tears down the sandbox', async () => {
  const controller = new AbortController()
  frames(0)
  mocks.probe.mockReset().mockImplementation(() => {
    controller.abort(new Error('cancelled probe'))
    return new Promise(() => {})
  })
  await expect(reviewOfflinePage('example.html', vi.fn(), controller.signal)).rejects.toThrow('cancelled probe')
  expect(mocks.input).not.toHaveBeenCalled()
  expect(mocks.destroy).toHaveBeenCalledTimes(1)
  expect(mocks.unhandle).toHaveBeenCalledWith('https')
})
