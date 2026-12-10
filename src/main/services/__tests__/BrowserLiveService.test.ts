import { EventEmitter } from 'node:events'

import { DEFAULT_BROWSER_VIEWPORT } from '@main/mcpServers/browser/constants'
import type { BrowserLiveObservation, BrowserLiveWindow } from '@main/mcpServers/browser/types'
import type { BrowserLiveViewport } from '@shared/browserLive'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BrowserLiveService } from '../BrowserLiveService'

function fixture(register = true) {
  let observe: ((event: BrowserLiveObservation) => void) | undefined
  let attached = true
  let dockedViewport: BrowserLiveViewport = DEFAULT_BROWSER_VIEWPORT
  const jpeg = vi.fn(() => Buffer.from('native frame'))
  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: vi.fn(),
    sendCommand: vi.fn(async () => ({}))
  })
  const contents = {
    isDestroyed: vi.fn(() => false),
    debugger: dbg,
    getBackgroundThrottling: vi.fn(() => true),
    setBackgroundThrottling: vi.fn(),
    capturePage: vi.fn(async () => ({ isEmpty: () => false, toJPEG: jpeg })),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => [
      {
        id: 'inner-region',
        x: { offset: 0, range: 200, clientSize: 400 },
        y: { offset: 0, range: 500, clientSize: 300 }
      }
    ]),
    insertText: vi.fn(async () => {}),
    sendInputEvent: vi.fn()
  }
  const view: BrowserLiveWindow = {
    contents: contents as unknown as WebContents,
    tabId: 'tab-a',
    viewport: DEFAULT_BROWSER_VIEWPORT,
    privateMode: false,
    poppedOut: false,
    manual: false,
    handoff: null,
    tabs: [
      {
        id: 'tab-a',
        url: 'https://example.test',
        title: 'Test',
        privateMode: false,
        canGoBack: false,
        canGoForward: false
      }
    ]
  }
  const controller = {
    observeLive: (listener: NonNullable<typeof observe>) => {
      observe = listener
      return () => {
        observe = undefined
      }
    },
    getLiveWindows: () => [view],
    setLiveHostAvailable: vi.fn(),
    setLiveSubscribed: vi.fn(),
    setLiveViewport: vi.fn((viewport: BrowserLiveViewport) => {
      dockedViewport = viewport
      if (!view.poppedOut) {
        view.viewport = viewport
        observe?.({ privateMode: view.privateMode })
      }
    }),
    enterManualControl: vi.fn(async () => {
      view.manual = true
      attached = false
      dbg.emit('detach')
      return true
    }),
    completeUserHandoff: vi.fn(() => {
      view.manual = false
      view.handoff = null
      observe?.({})
      return true
    }),
    setWindowPoppedOut: vi.fn((privateMode: boolean, poppedOut: boolean) => {
      view.poppedOut = poppedOut
      view.viewport = poppedOut ? { width: 950, height: 660 } : dockedViewport
      observe?.({ privateMode })
      return true
    }),
    navigateHistory: vi.fn(() => view.manual),
    switchTab: vi.fn(async () => {}),
    closeTab: vi.fn(async () => {})
  }
  const state = vi.fn()
  const frame = vi.fn()
  const service = new BrowserLiveService(state, frame)
  vi.useFakeTimers()
  const close = register ? service.register('session-a', controller) : () => {}
  return {
    service,
    controller,
    close,
    state,
    frame,
    contents,
    dbg,
    view,
    jpeg,
    change: (value = {}) => observe?.(value)
  }
}

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('BrowserLiveService', () => {
  it('caches viewports before registration, reuses them for replacement controllers and clears them on removal', () => {
    const { service, controller, state } = fixture(false)
    const viewport = { width: 760, height: 540 }
    expect(service.setViewport('session-a', viewport)).toBe(true)
    expect(service.setViewport('session-b', { width: 380, height: 300 })).toBe(true)
    expect(service.getState('session-a').viewport).toEqual(viewport)
    expect(controller.setLiveViewport).not.toHaveBeenCalled()

    const close = service.register('session-a', controller)
    expect(controller.setLiveViewport).toHaveBeenCalledExactlyOnceWith(viewport)
    expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'session-a', viewport }))

    const replacement = fixture(false).controller
    const closeReplacement = service.register('session-a', replacement)
    close()
    expect(replacement.setLiveViewport).toHaveBeenCalledExactlyOnceWith(viewport)
    expect(service.getState('session-a').viewport).toEqual(viewport)
    closeReplacement()
    expect(service.getState('session-a').viewport).toEqual(DEFAULT_BROWSER_VIEWPORT)
    expect(service.getState('session-b').viewport).toEqual({ width: 380, height: 300 })

    service.shutdown()
    expect(service.getState('session-b').viewport).toEqual(DEFAULT_BROWSER_VIEWPORT)
    expect(service.setViewport('session-a', viewport)).toBe(false)
  })

  it('tracks the live host independently of stream subscriptions across renderer lifecycle events', () => {
    const { service, controller, close } = fixture()
    const renderer = Object.assign(new EventEmitter(), { isDestroyed: vi.fn(() => false) })
    expect(controller.setLiveHostAvailable).toHaveBeenLastCalledWith(false)
    expect(controller.setLiveSubscribed).toHaveBeenLastCalledWith(false)

    service.bindRenderer(renderer as unknown as WebContents)
    expect(controller.setLiveHostAvailable).toHaveBeenLastCalledWith(true)
    expect(controller.setLiveSubscribed).toHaveBeenCalledExactlyOnceWith(false)

    const lateController = { ...controller, setLiveHostAvailable: vi.fn() }
    service.register('late', lateController)
    expect(lateController.setLiveHostAvailable).toHaveBeenLastCalledWith(true)
    renderer.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    renderer.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(lateController.setLiveHostAvailable).toHaveBeenCalledExactlyOnceWith(true)

    renderer.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(controller.setLiveHostAvailable).toHaveBeenLastCalledWith(false)
    expect(lateController.setLiveHostAvailable).toHaveBeenLastCalledWith(false)
    renderer.emit('did-finish-load')
    expect(controller.setLiveHostAvailable).toHaveBeenLastCalledWith(true)

    renderer.emit('render-process-gone')
    expect(controller.setLiveHostAvailable).toHaveBeenLastCalledWith(false)
    renderer.emit('did-finish-load')
    expect(controller.setLiveHostAvailable).toHaveBeenLastCalledWith(true)
    close()
    expect(controller.setLiveHostAvailable).toHaveBeenLastCalledWith(false, false)

    renderer.isDestroyed.mockReturnValue(true)
    renderer.emit('destroyed')
    expect(lateController.setLiveHostAvailable).toHaveBeenLastCalledWith(false)
    service.shutdown()
    expect(lateController.setLiveHostAvailable).toHaveBeenLastCalledWith(false, false)
  })

  it('opens CDP only when subscribed, acknowledges every frame and publishes the newest at a bounded rate', async () => {
    const { service, contents, dbg, frame, close } = fixture()
    expect(dbg.sendCommand).not.toHaveBeenCalled()
    expect(contents.capturePage).not.toHaveBeenCalled()
    service.subscribe('session-a')
    service.subscribe('session-a')
    await vi.advanceTimersByTimeAsync(0)
    expect(dbg.sendCommand).toHaveBeenCalledExactlyOnceWith('Page.startScreencast', {
      format: 'jpeg',
      quality: 70,
      maxWidth: 1280,
      maxHeight: 800,
      everyNthFrame: 1
    })
    dbg.emit('message', {}, 'Page.screencastFrame', { sessionId: 1, data: Buffer.from('first').toString('base64') })
    dbg.emit('message', {}, 'Page.screencastFrame', { sessionId: 2, data: Buffer.from('latest').toString('base64') })
    expect(dbg.sendCommand).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 1 })
    expect(dbg.sendCommand).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 2 })
    expect(frame).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(110)
    expect(frame).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: 'session-a',
        tabId: 'tab-a',
        jpeg: Buffer.from('latest'),
        viewport: DEFAULT_BROWSER_VIEWPORT
      })
    )
    dbg.emit('message', {}, 'Page.screencastFrame', { sessionId: 3, data: 'Zm9v' })
    service.unsubscribe('session-a')
    expect(dbg.sendCommand).toHaveBeenLastCalledWith('Page.stopScreencast')
    expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
    await vi.advanceTimersByTimeAsync(400)
    expect(frame).toHaveBeenCalledOnce()
    close()
  })

  it('restarts CDP at the new size and discards frames from before the resize', async () => {
    const { service, controller, state, dbg, frame, close } = fixture()
    const viewport = { width: 690, height: 480 }
    const emitFrame = (sessionId: number, data: string, timestamp = Date.now() / 1000) => {
      dbg.emit('message', {}, 'Page.screencastFrame', {
        sessionId,
        data: Buffer.from(data).toString('base64'),
        metadata: { timestamp }
      })
    }
    service.subscribe('session-a')
    const beforeResize = Date.now() / 1000
    emitFrame(1, 'queued old frame')
    await vi.advanceTimersByTimeAsync(10)
    dbg.sendCommand.mockClear()

    expect(service.setViewport('session-a', viewport)).toBe(true)
    expect(service.setViewport('session-a', { ...viewport })).toBe(true)
    expect(controller.setLiveViewport).toHaveBeenCalledExactlyOnceWith(viewport)
    expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ viewport }))
    expect(dbg.sendCommand.mock.calls).toEqual([
      ['Page.stopScreencast'],
      ['Page.startScreencast', expect.objectContaining({ maxWidth: 690, maxHeight: 480 })]
    ])

    emitFrame(2, 'late old frame', beforeResize)
    await vi.advanceTimersByTimeAsync(110)
    expect(frame).not.toHaveBeenCalled()
    emitFrame(3, 'new size')
    await vi.advanceTimersByTimeAsync(110)
    expect(frame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ viewport, jpeg: Buffer.from('new size') }))
    close()
  })

  it('defers docked sizes while popped out and starts the docked stream at the latest size', () => {
    const { service, controller, dbg, state, close } = fixture()
    service.subscribe('session-a')
    expect(service.setPoppedOut('session-a', true)).toBe(true)
    dbg.sendCommand.mockClear()
    expect(service.setViewport('session-a', { width: 800, height: 500 })).toBe(true)
    const latest = { width: 620, height: 450 }
    expect(service.setViewport('session-a', latest)).toBe(true)
    expect(controller.setLiveViewport).not.toHaveBeenCalled()
    expect(service.getState('session-a')).toMatchObject({ mode: 'popped-out', viewport: { width: 950, height: 660 } })
    expect(dbg.sendCommand).not.toHaveBeenCalled()

    expect(service.setPoppedOut('session-a', false)).toBe(true)
    expect(controller.setLiveViewport).toHaveBeenCalledExactlyOnceWith(latest)
    expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'automating', viewport: latest }))
    expect(dbg.sendCommand).toHaveBeenCalledExactlyOnceWith(
      'Page.startScreencast',
      expect.objectContaining({ maxWidth: 620, maxHeight: 450 })
    )
    close()
  })

  it('discards an in-flight native capture when a manual viewport is resized', async () => {
    const { service, contents, frame, close } = fixture()
    const capture = Promise.withResolvers<{ isEmpty: () => boolean; toJPEG: () => Buffer }>()
    contents.capturePage.mockReturnValueOnce(capture.promise)
    service.subscribe('session-a')
    await service.takeControl('session-a')
    expect(contents.capturePage).toHaveBeenCalledOnce()

    const viewport = { width: 700, height: 500 }
    expect(service.setViewport('session-a', viewport)).toBe(true)
    capture.resolve({ isEmpty: () => false, toJPEG: () => Buffer.from('old size') })
    await vi.advanceTimersByTimeAsync(0)
    expect(frame).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ viewport, jpeg: Buffer.from('native frame') })
    )
    close()
  })

  it('invalidates A→B→A input and releases the pressed mouse before the first resize', async () => {
    const { service, controller, contents, frame, close } = fixture()
    service.subscribe('session-a')
    await service.takeControl('session-a')
    await vi.advanceTimersByTimeAsync(0)
    const initial = service.getState('session-a')
    expect(frame).toHaveBeenLastCalledWith(expect.objectContaining({ viewportVersion: initial.viewportVersion }))

    const pointer = {
      tabId: 'tab-a',
      viewport: initial.viewport,
      viewportVersion: initial.viewportVersion,
      button: 'left' as const,
      nx: 0.5,
      ny: 0.5
    }
    expect(await service.sendInput('session-a', { ...pointer, type: 'mouseDown' })).toBe(true)
    expect(await service.sendInput('session-a', { ...pointer, type: 'mouseMove', nx: 0.75 })).toBe(true)
    service.setViewport('session-a', { width: 700, height: 500 })
    const resized = service.getState('session-a')
    expect(resized.viewportVersion).toBeGreaterThan(initial.viewportVersion)
    expect(contents.sendInputEvent.mock.calls.slice(-2)).toEqual([
      [{ type: 'mouseLeave', x: -1, y: -1 }],
      [{ type: 'mouseUp', button: 'left', x: -1, y: -1, clickCount: 0 }]
    ])
    expect(contents.sendInputEvent.mock.invocationCallOrder.at(-1)).toBeLessThan(
      controller.setLiveViewport.mock.invocationCallOrder[0]
    )
    expect(await service.sendInput('session-a', { ...pointer, type: 'mouseUp' })).toBe(false)

    service.setViewport('session-a', initial.viewport)
    const restored = service.getState('session-a')
    expect(restored.viewport).toEqual(initial.viewport)
    expect(restored.viewportVersion).toBeGreaterThan(resized.viewportVersion)
    service.setViewport('session-a', initial.viewport)
    expect(service.getState('session-a').viewportVersion).toBe(restored.viewportVersion)
    expect(await service.sendInput('session-a', { ...pointer, type: 'mouseDown' })).toBe(false)
    expect(await service.sendInput('session-a', { ...pointer, type: 'mouseWheel', deltaX: 0, deltaY: 1 })).toBe(false)
    expect(contents.sendInputEvent).toHaveBeenCalledTimes(4)

    await vi.advanceTimersByTimeAsync(0)
    expect(frame).toHaveBeenCalledTimes(2)
    expect(frame).toHaveBeenLastCalledWith(
      expect.objectContaining({ viewport: restored.viewport, viewportVersion: restored.viewportVersion })
    )
    const currentPointer = { ...pointer, viewportVersion: restored.viewportVersion }
    expect(await service.sendInput('session-a', { ...currentPointer, type: 'mouseUp' })).toBe(false)
    expect(await service.sendInput('session-a', { ...currentPointer, type: 'mouseDown' })).toBe(true)
    expect(await service.sendInput('session-a', { ...currentPointer, type: 'mouseUp' })).toBe(true)
    expect(contents.sendInputEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mouseUp', clickCount: 1 })
    )
    close()
  })

  it('keeps CDP running through navigation and uses native capture if the new document sends no frames', async () => {
    const { service, dbg, contents, frame, change, close } = fixture()
    const emitFrame = (data: string, offset = 0) => {
      dbg.emit('message', {}, 'Page.screencastFrame', {
        sessionId: 2,
        data: Buffer.from(data).toString('base64'),
        metadata: { timestamp: (Date.now() + offset) / 1000 }
      })
    }
    service.subscribe('session-a')
    change({ navigatedTabId: 'tab-a' })
    emitFrame('site A')
    await vi.advanceTimersByTimeAsync(110)
    expect(frame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jpeg: Buffer.from('site A') }))

    emitFrame('queued old frame')
    change({ navigatedTabId: 'tab-a' })
    emitFrame('late old frame', -5)
    await vi.advanceTimersByTimeAsync(999)
    expect(frame).toHaveBeenCalledOnce()
    expect(contents.capturePage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(dbg.sendCommand.mock.calls.filter(([method]) => method === 'Page.startScreencast')).toHaveLength(1)
    expect(dbg.sendCommand).toHaveBeenCalledWith('Page.stopScreencast')
    expect(frame).toHaveBeenLastCalledWith(expect.objectContaining({ jpeg: Buffer.from('native frame') }))
    close()
  })

  it('times out a stalled capture, continues polling and discards the late result', async () => {
    const { service, contents, frame, close } = fixture()
    const stuck = Promise.withResolvers<{ isEmpty: () => boolean; toJPEG: () => Buffer }>()
    contents.capturePage.mockReturnValueOnce(stuck.promise)
    service.subscribe('session-a')
    await vi.advanceTimersByTimeAsync(1000)
    expect(contents.capturePage).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1699)
    expect(frame).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(frame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jpeg: Buffer.from('native frame') }))
    stuck.resolve({ isEmpty: () => false, toJPEG: () => Buffer.from('expired frame') })
    await vi.advanceTimersByTimeAsync(0)
    expect(frame).toHaveBeenCalledOnce()
    close()
  })

  it('pops out when successive native captures time out during manual control', async () => {
    const { service, contents, controller, frame, close } = fixture()
    contents.capturePage.mockReturnValue(new Promise(() => {}))
    service.subscribe('session-a')
    await service.takeControl('session-a')
    await vi.advanceTimersByTimeAsync(1500 * 8 + 200 * 7)
    expect(controller.setWindowPoppedOut).toHaveBeenCalledExactlyOnceWith(false, true)
    expect(frame).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    close()
  })

  it('switches to any tab in the handoff window and rejects tabs in another window', async () => {
    const { service, controller, view, close } = fixture()
    view.handoff = { tabId: 'tab-a', reason: 'login_required', since: 20 }
    view.tabs.push({ ...view.tabs[0], id: 'tab-b' })
    vi.spyOn(controller, 'getLiveWindows').mockReturnValue([
      view,
      { ...view, privateMode: true, handoff: null, tabs: [{ ...view.tabs[0], id: 'tab-private' }] }
    ])

    expect(await service.switchTab('session-a', 'tab-b')).toBe(true)
    expect(await service.switchTab('session-a', 'tab-private')).toBe(false)
    expect(controller.switchTab).toHaveBeenCalledExactlyOnceWith(false, 'tab-b')
    close()
  })

  it('closes only tabs belonging to the subscribed session and uses their own window mode', async () => {
    const { service, controller, view, close } = fixture()
    const privateTab = { ...view.tabs[0], id: 'private-tab', privateMode: true }
    vi.spyOn(controller, 'getLiveWindows').mockReturnValue([
      view,
      { ...view, privateMode: true, tabId: privateTab.id, tabs: [privateTab] }
    ])
    expect(await service.closeTab('session-a', privateTab.id)).toBe(false)
    service.subscribe('session-a')
    expect(await service.closeTab('another-session', privateTab.id)).toBe(false)
    expect(await service.closeTab('session-a', 'stale-tab')).toBe(false)
    expect(await service.closeTab('session-a', privateTab.id)).toBe(true)
    expect(controller.closeTab).toHaveBeenCalledExactlyOnceWith(true, privateTab.id)
    close()
  })

  it('moves the identified scroll region only in the current docked tab and pauses moves during clicks', async () => {
    const { service, contents, change, close } = fixture()
    service.subscribe('session-a')
    const { viewportVersion } = service.getState('session-a')
    const targetId = 'inner-region'
    const request = { tabId: 'tab-a', viewportVersion, targetId, position: { axis: 'x' as const, fraction: 0.5 } }
    expect(await service.pageScroll('session-a', { ...request, tabId: 'stale-tab' })).toBeNull()
    expect(await service.pageScroll('session-a', { ...request, viewportVersion: viewportVersion + 1 })).toBeNull()
    expect(contents.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled()

    change({ privateMode: false, step: { tool: 'click', phase: 'started' } })
    expect(await service.pageScroll('session-a', request)).toMatchObject([{ id: targetId, x: { range: 200 } }])
    expect(contents.executeJavaScriptInIsolatedWorld).toHaveBeenLastCalledWith(1001, [
      { code: expect.stringContaining(')({"targetId":"inner-region"})') }
    ])
    change({ privateMode: false, step: { tool: 'click', phase: 'completed' } })
    expect(await service.pageScroll('session-a', request)).toMatchObject([{ id: targetId, x: { range: 200 } }])
    expect(contents.executeJavaScriptInIsolatedWorld).toHaveBeenLastCalledWith(1001, [
      { code: expect.stringContaining(')({"targetId":"inner-region","position":{"axis":"x","fraction":0.5}})') }
    ])
    expect(contents.sendInputEvent).not.toHaveBeenCalled()

    await service.takeControl('session-a')
    expect(await service.pageScroll('session-a', request)).toBeNull()
    close()
  })

  it('permits only current unmodified scroll input during automation outside active clicks', async () => {
    const { service, contents, change, close } = fixture()
    service.subscribe('session-a')
    const { viewport, viewportVersion } = service.getState('session-a')
    const pointer = { tabId: 'tab-a', nx: 0.5, ny: 0.25, viewport, viewportVersion }
    const wheel = { ...pointer, type: 'mouseWheel' as const, deltaX: -120, deltaY: -80 }
    expect(await service.sendInput('session-a', { ...pointer, type: 'mouseDown' })).toBe(false)
    expect(await service.sendInput('session-a', { ...wheel, viewportVersion: viewportVersion + 1 })).toBe(false)
    expect(await service.sendInput('session-a', { ...wheel, modifiers: ['control'] })).toBe(false)

    change({ privateMode: false, step: { tool: 'click', phase: 'started' } })
    change({ privateMode: false, step: { tool: 'click', phase: 'started' } })
    change({ privateMode: false, step: { tool: 'click', phase: 'completed' } })
    expect(await service.sendInput('session-a', wheel)).toBe(false)
    expect(contents.sendInputEvent).not.toHaveBeenCalled()
    change({ privateMode: false, step: { tool: 'click', phase: 'failed' } })
    expect(await service.sendInput('session-a', wheel)).toBe(true)
    expect(contents.sendInputEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'mouseWheel', x: 640, y: 200, deltaX: -120, deltaY: -80 })
    )
    close()
  })

  it('switches to native snapshots and forwards bounded inputs only in human control', async () => {
    const { service, controller, contents, frame, view, dbg, jpeg, change, close } = fixture()
    service.subscribe('session-a')
    await vi.advanceTimersByTimeAsync(0)
    expect(await service.sendInput('session-a', { tabId: 'tab-a', type: 'insertText', text: '不可转发' })).toBe(false)
    expect(contents.insertText).not.toHaveBeenCalled()
    expect(await service.takeControl('session-a')).toBe(true)
    const { viewportVersion } = service.getState('session-a')
    expect(controller.enterManualControl).toHaveBeenCalledWith(false, 'tab-a')
    await vi.advanceTimersByTimeAsync(0)
    expect(service.getState('session-a').mode).toBe('manual')
    expect(contents.capturePage).toHaveBeenCalledExactlyOnceWith(undefined, { stayHidden: true })
    expect(jpeg).toHaveBeenCalledWith(70)
    expect(dbg.attach).not.toHaveBeenCalled()
    expect(await service.sendInput('another-session', { tabId: 'tab-a', type: 'char', keyCode: 'a' })).toBe(false)
    expect(
      await service.sendInput('session-a', {
        tabId: 'tab-a',
        viewport: DEFAULT_BROWSER_VIEWPORT,
        viewportVersion,
        type: 'mouseDown',
        nx: 0.5,
        ny: 1.4
      })
    ).toBe(true)
    expect(contents.sendInputEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mouseDown', x: 640, y: 799 })
    )
    expect(
      await service.sendInput('session-a', {
        tabId: 'tab-a',
        viewport: DEFAULT_BROWSER_VIEWPORT,
        viewportVersion,
        type: 'mouseWheel',
        nx: -1,
        ny: 0.25,
        deltaX: 0,
        deltaY: -125
      })
    ).toBe(true)
    expect(contents.sendInputEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mouseWheel', x: 0, y: 200, deltaY: -125 })
    )
    expect(await service.sendInput('session-a', { tabId: 'tab-a', type: 'insertText', text: '中文输入' })).toBe(true)
    expect(contents.insertText).toHaveBeenCalledExactlyOnceWith('中文输入')
    expect(service.navigate('session-a', 'back')).toBe(true)
    view.handoff = { tabId: 'tab-a', reason: 'login_required', since: 20 }
    change()
    expect(service.getState('session-a').mode).toBe('handoff')
    await vi.advanceTimersByTimeAsync(400)
    expect(frame).toHaveBeenCalledTimes(3)

    expect(service.setPoppedOut('session-a', true)).toBe(true)
    expect(service.getState('session-a').mode).toBe('popped-out')
    expect(await service.sendInput('session-a', { tabId: 'tab-a', type: 'char', keyCode: 'a' })).toBe(false)
    await vi.advanceTimersByTimeAsync(400)
    expect(frame).toHaveBeenCalledTimes(3)
    expect(service.setPoppedOut('session-a', false)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(frame).toHaveBeenCalledTimes(4)
    expect(service.continueHandoff('session-a')).toBe(true)
    expect(controller.completeUserHandoff).toHaveBeenCalledWith(false)
    expect(await service.sendInput('session-a', { tabId: 'tab-a', type: 'char', keyCode: 'a' })).toBe(false)
    close()
    expect(service.getState('session-a').mode).toBe('idle')
    await vi.advanceTimersByTimeAsync(1000)
    expect(frame).toHaveBeenCalledTimes(4)
  })

  it('keeps 30 structured steps and excludes caller arguments and handoff message contents', () => {
    const { service, state, change, close } = fixture()
    for (let i = 0; i < 31; i++) {
      const step = {
        tool: 'click',
        phase: 'click' as const,
        tabId: `tab-${i}`,
        point: { nx: 0.2, ny: 0.5 },
        input: { password: 'secret' }
      }
      change({ privateMode: false, step })
    }
    const current = service.getState('session-a')
    expect(current.steps).toHaveLength(30)
    expect(current.steps[0].tabId).toBe('tab-1')
    expect(current.steps[29]).toMatchObject({ tool: 'click', phase: 'click', point: { nx: 0.2, ny: 0.5 } })
    expect(JSON.stringify(state.mock.calls)).not.toContain('secret')
    close()
  })

  it('never publishes a capture that resolves after the MCP session closes', async () => {
    const { service, contents, frame, close } = fixture()
    const capture = Promise.withResolvers<{ isEmpty: () => boolean; toJPEG: () => Buffer }>()
    contents.capturePage.mockReturnValueOnce(capture.promise)
    service.subscribe('session-a')
    await service.takeControl('session-a')
    await vi.advanceTimersByTimeAsync(0)
    expect(contents.capturePage).toHaveBeenCalledOnce()
    close()
    capture.resolve({ isEmpty: () => false, toJPEG: () => Buffer.from('old') })
    await vi.advanceTimersByTimeAsync(800)
    expect(frame).not.toHaveBeenCalled()
    expect(contents.capturePage).toHaveBeenCalledOnce()
  })

  it('falls back to the native window during handoff if the hidden compositor cannot supply frames', async () => {
    const { service, controller, contents, dbg, frame, close } = fixture()
    contents.capturePage.mockRejectedValue(new Error('Current display surface not available for capture'))
    service.subscribe('session-a')
    await vi.advanceTimersByTimeAsync(3000)
    expect(controller.setWindowPoppedOut).not.toHaveBeenCalled()

    await service.takeControl('session-a')
    await vi.advanceTimersByTimeAsync(1000)
    expect(service.getState('session-a').mode).toBe('manual')
    await vi.advanceTimersByTimeAsync(1000)
    expect(service.getState('session-a').mode).toBe('popped-out')
    expect(controller.setWindowPoppedOut).toHaveBeenCalledExactlyOnceWith(false, true)
    expect(dbg.attach).not.toHaveBeenCalled()
    expect(frame).not.toHaveBeenCalled()
    const captures = contents.capturePage.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(contents.capturePage).toHaveBeenCalledTimes(captures)
    close()
  })

  it('stops framing on a renderer crash and falls back if CDP emits no frames', async () => {
    const { service, contents, dbg, frame, close } = fixture()
    const renderer = Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false })
    service.bindRenderer(renderer as unknown as WebContents)
    expect(await service.takeControl('session-a')).toBe(false)
    service.subscribe('session-a')
    await vi.advanceTimersByTimeAsync(1000)
    expect(dbg.sendCommand).toHaveBeenLastCalledWith('Page.stopScreencast')
    expect(contents.capturePage).toHaveBeenCalledOnce()
    expect(frame).toHaveBeenCalledOnce()

    renderer.emit('render-process-gone')
    await vi.advanceTimersByTimeAsync(1000)
    expect(frame).toHaveBeenCalledOnce()
    expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
    close()
  })

  it('omits button/clickCount on hover mouseMove and attaches leftButtonDown on drag mouseMove', async () => {
    const { service, contents, close } = fixture()
    service.subscribe('session-a')
    await service.takeControl('session-a')
    const { viewportVersion } = service.getState('session-a')

    expect(
      await service.sendInput('session-a', {
        tabId: 'tab-a',
        viewport: DEFAULT_BROWSER_VIEWPORT,
        viewportVersion,
        type: 'mouseMove',
        nx: 0.25,
        ny: 0.5
      })
    ).toBe(true)
    expect(contents.sendInputEvent).toHaveBeenLastCalledWith({
      type: 'mouseMove',
      x: 320,
      y: 400,
      modifiers: undefined
    })

    expect(
      await service.sendInput('session-a', {
        tabId: 'tab-a',
        viewport: DEFAULT_BROWSER_VIEWPORT,
        viewportVersion,
        type: 'mouseMove',
        nx: 0.5,
        ny: 0.5,
        button: 'left',
        modifiers: ['shift']
      })
    ).toBe(true)
    expect(contents.sendInputEvent).toHaveBeenLastCalledWith({
      type: 'mouseMove',
      x: 640,
      y: 400,
      button: 'left',
      modifiers: ['shift', 'leftButtonDown']
    })

    // Reject input missing tabId, targeting a stale tabId, or targeting a stale viewport after resize
    expect(
      await service.sendInput('session-a', {
        type: 'mouseDown',
        viewport: DEFAULT_BROWSER_VIEWPORT,
        viewportVersion,
        nx: 0.5,
        ny: 0.5
      } as unknown as Parameters<typeof service.sendInput>[1])
    ).toBe(false)
    expect(
      await service.sendInput('session-a', {
        tabId: 'stale-tab',
        viewport: DEFAULT_BROWSER_VIEWPORT,
        viewportVersion,
        type: 'mouseDown',
        nx: 0.5,
        ny: 0.5
      })
    ).toBe(false)
    expect(
      await service.sendInput('session-a', {
        tabId: 'tab-a',
        viewport: { width: 500, height: 700 },
        viewportVersion,
        type: 'mouseDown',
        nx: 0.5,
        ny: 0.5
      })
    ).toBe(false)
    expect(
      await service.sendInput('session-a', {
        tabId: 'tab-a',
        viewport: DEFAULT_BROWSER_VIEWPORT,
        viewportVersion,
        type: 'mouseDown',
        nx: 0.5,
        ny: 0.5
      })
    ).toBe(true)
    close()
  })
})
