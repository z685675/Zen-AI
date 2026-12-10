import { EventEmitter } from 'node:events'

import { BrowserLiveService } from '@main/services/BrowserLiveService'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@main/utils/locales', () => ({ t: (key: string) => key }))

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn()
  },
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn()
}))

vi.mock('electron', () => {
  const sendCommand = vi.fn(async (command: string, params?: { expression?: string }) => {
    if (command === 'Runtime.evaluate') {
      if (params?.expression === 'document.documentElement.outerHTML') {
        return { result: { value: '<html><body><h1>Test</h1><p>Content</p></body></html>' } }
      }
      if (params?.expression === 'document.body.innerText') {
        return { result: { value: 'Test\nContent' } }
      }
      return { result: { value: 'ok' } }
    }
    return {}
  })

  const debuggerObj = {
    isAttached: vi.fn(() => true),
    attach: vi.fn(),
    detach: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    sendCommand
  }

  const createWebContents = () => ({
    debugger: debuggerObj,
    setUserAgent: vi.fn(),
    getURL: vi.fn(() => 'https://example.com/'),
    getTitle: vi.fn(() => 'Example Title'),
    loadURL: vi.fn(async () => {}),
    once: vi.fn(),
    removeListener: vi.fn(),
    on: vi.fn(),
    isDestroyed: vi.fn(() => false),
    canGoBack: vi.fn(() => false),
    canGoForward: vi.fn(() => false),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    stop: vi.fn(),
    close: vi.fn(),
    getBackgroundThrottling: vi.fn(() => true),
    setBackgroundThrottling: vi.fn(),
    capturePage: vi.fn(async () => ({ isEmpty: () => true })),
    executeJavaScript: vi.fn(async () => null),
    setWindowOpenHandler: vi.fn()
  })

  const windows: any[] = []
  const views: any[] = []

  class MockBrowserWindow {
    private destroyed = false
    public webContents = createWebContents()
    public isDestroyed = vi.fn(() => this.destroyed)
    public close = vi.fn(() => {
      this.destroyed = true
    })
    public destroy = vi.fn(() => {
      this.destroyed = true
    })
    public on = vi.fn()
    public setBrowserView = vi.fn()
    public addBrowserView = vi.fn()
    public removeBrowserView = vi.fn()
    public getContentSize = vi.fn(() => [1200, 800])
    public show = vi.fn()
    public showInactive = vi.fn()
    public hide = vi.fn()
    public setOpacity = vi.fn()
    public setIgnoreMouseEvents = vi.fn()
    public setSkipTaskbar = vi.fn()
    public setFocusable = vi.fn()
    public isMaximized = vi.fn(() => false)
    public setContentSize = vi.fn()
    public focus = vi.fn()

    constructor(public readonly options?: Electron.BrowserWindowConstructorOptions) {
      windows.push(this)
    }
  }

  class MockBrowserView {
    public webContents = createWebContents()
    public setBounds = vi.fn()
    public setAutoResize = vi.fn()
    public destroy = vi.fn()

    constructor() {
      views.push(this)
    }
  }

  const app = {
    isReady: vi.fn(() => true),
    whenReady: vi.fn(async () => {}),
    on: vi.fn(),
    getPath: vi.fn((key: string) => {
      if (key === 'userData') return '/mock/userData'
      if (key === 'temp') return '/tmp'
      return '/mock/unknown'
    }),
    getAppPath: vi.fn(() => '/mock/app'),
    setPath: vi.fn()
  }

  const nativeTheme = {
    on: vi.fn(),
    removeListener: vi.fn(),
    shouldUseDarkColors: false
  }

  const privateBrowserSession = {
    webRequest: { onBeforeRequest: vi.fn() },
    resolveHost: vi.fn(),
    setProxy: vi.fn(async () => {}),
    clearStorageData: vi.fn(async () => {}),
    clearCache: vi.fn(async () => {})
  }

  return {
    BrowserWindow: MockBrowserWindow as any,
    BrowserView: MockBrowserView as any,
    app,
    nativeTheme,
    shell: { openExternal: vi.fn(async () => {}) },
    dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
    __mockDebugger: debuggerObj,
    __mockSendCommand: sendCommand,
    __mockWindows: windows,
    __mockViews: views,
    session: {
      fromPartition: vi.fn(() => privateBrowserSession)
    },
    __mockPrivateBrowserSession: privateBrowserSession
  }
})

import { beforeEach } from 'vitest'

import { CdpBrowserController } from '../browser'
import { TAB_BAR_HEIGHT } from '../browser/constants'

describe('CdpBrowserController', () => {
  // Reset mock state before each test to prevent state leakage
  beforeEach(() => {
    // Clear mock call history
    vi.clearAllMocks()
  })

  it('prepares an independent system-proxy session before browsing and leaves the native user agent intact', async () => {
    const electron = await import('electron')
    const browserSession = (electron as any).__mockPrivateBrowserSession
    let release!: () => void
    browserSession.setProxy.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
    const controller = new CdpBrowserController()
    const opening = controller.open('https://example.com/')
    await vi.waitFor(() => expect(browserSession.setProxy).toHaveBeenCalledWith({ mode: 'system' }))
    expect(electron.session.fromPartition).toHaveBeenCalledWith('persist:default')
    expect((electron as any).__mockViews).not.toBeUndefined()
    const viewCount = (electron as any).__mockViews.length
    release()
    await opening
    const views = (electron as any).__mockViews
    expect(views.length).toBeGreaterThan(viewCount)
    expect(views.at(-1).webContents.setUserAgent).not.toHaveBeenCalled()
    await controller.execute('1+1')
    expect(browserSession.setProxy).toHaveBeenCalledOnce()
    await controller.dispose()
  })

  it('also gives the private browser its own system-proxy session', async () => {
    const electron = await import('electron')
    const controller = new CdpBrowserController()
    await controller.open('https://example.com/', 5000, true)
    expect(electron.session.fromPartition).toHaveBeenCalledWith('private')
    expect((electron as any).__mockPrivateBrowserSession.setProxy).toHaveBeenCalledWith({ mode: 'system' })
    await controller.dispose()
  })

  it('reports system-proxy setup failure and permits a later retry without loading a page on the wrong route', async () => {
    const electron = await import('electron')
    const controller = new CdpBrowserController()
    const browserSession = (electron as any).__mockPrivateBrowserSession
    browserSession.setProxy.mockRejectedValueOnce(new Error('system proxy unavailable'))
    await expect(controller.open('https://example.com/')).rejects.toThrow('system proxy unavailable')
    expect((controller as any).windows.size).toBe(0)
    await expect(controller.open('https://example.com/')).resolves.toMatchObject({ tabId: expect.any(String) })
    await controller.dispose()
  })

  it('does not let a delayed native close event tear down the replacement browser', async () => {
    const controller = new CdpBrowserController()
    await controller.open('https://example.com/')
    const oldWindow = [...(controller as any).windows.values()][0].window
    const closed = oldWindow.on.mock.calls.find(([event]: [string]) => event === 'closed')[1]
    await controller.reset(false)
    const reopened = await controller.open('https://example.com/')
    const newWindow = [...(controller as any).windows.values()][0]
    closed()
    expect((controller as any).windows.get('default')).toBe(newWindow)
    expect(newWindow.tabs.has(reopened.tabId)).toBe(true)
    await expect(controller.execute('1+1', 5000, false, reopened.tabId)).resolves.toBe('ok')
    await controller.dispose()
  })

  it('executes single-line code via Runtime.evaluate', async () => {
    const controller = new CdpBrowserController()
    const result = await controller.execute('1+1')
    expect(result).toBe('ok')
    const electronMock = await import('electron')
    expect((electronMock as any).__mockSendCommand).toHaveBeenCalledWith(
      'Runtime.evaluate',
      expect.objectContaining({ expression: '1+1', replMode: true })
    )
  })

  it('does not instantiate or clear an unused private session on close', async () => {
    const controller = new CdpBrowserController()
    await controller.dispose()
    const electronMock = await import('electron')
    expect(electronMock.session.fromPartition).not.toHaveBeenCalled()
    expect((electronMock as any).__mockPrivateBrowserSession.clearStorageData).not.toHaveBeenCalled()
    expect(electronMock.nativeTheme.removeListener).toHaveBeenCalledWith('updated', expect.any(Function))
    await expect(controller.open('https://example.com/')).rejects.toThrow('Browser controller is closed')
  })

  it('waits for native storage clearing of a used private window before disposal completes', async () => {
    const controller = new CdpBrowserController()
    await controller.open('https://example.com/', 5000, true)
    const electronMock = await import('electron')
    const privateSession = (electronMock as any).__mockPrivateBrowserSession
    let release!: () => void
    privateSession.clearStorageData.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
    let complete = false
    const closing = controller.dispose().then(() => (complete = true))
    await vi.waitFor(() => expect(privateSession.clearStorageData).toHaveBeenCalledOnce())
    expect(complete).toBe(false)
    release()
    await closing
    expect(complete).toBe(true)
    await controller.dispose()
    expect(privateSession.clearStorageData).toHaveBeenCalledOnce()
  })

  it('opens a URL in normal mode and returns current page info', async () => {
    const controller = new CdpBrowserController()
    const result = await controller.open('https://foo.bar/', 5000, false)
    expect(result.currentUrl).toBe('https://example.com/')
    expect(result.title).toBe('Example Title')
  })

  it('opens a URL in private mode', async () => {
    const controller = new CdpBrowserController()
    const result = await controller.open('https://foo.bar/', 5000, true)
    expect(result.currentUrl).toBe('https://example.com/')
    expect(result.title).toBe('Example Title')
  })

  it('reuses session for execute and supports multiline', async () => {
    const controller = new CdpBrowserController()
    await controller.open('https://foo.bar/', 5000, false)
    const result = await controller.execute('const a=1; const b=2; a+b;', 5000, false)
    expect(result).toBe('ok')
  })

  it('normal and private modes are isolated', async () => {
    const controller = new CdpBrowserController()
    await controller.open('https://foo.bar/', 5000, false)
    await controller.open('https://foo.bar/', 5000, true)
    const normalResult = await controller.execute('1+1', 5000, false)
    const privateResult = await controller.execute('1+1', 5000, true)
    expect(normalResult).toBe('ok')
    expect(privateResult).toBe('ok')
  })

  it('fetches URL and returns html format with tabId', async () => {
    const controller = new CdpBrowserController()
    const result = await controller.fetch('https://example.com/', 'html')
    expect(result.tabId).toBeDefined()
    expect(result.content).toBe('<html><body><h1>Test</h1><p>Content</p></body></html>')
  })

  it('fetches URL and returns txt format with tabId', async () => {
    const controller = new CdpBrowserController()
    const result = await controller.fetch('https://example.com/', 'txt')
    expect(result.tabId).toBeDefined()
    expect(result.content).toBe('Test\nContent')
  })

  it('fetches URL and returns markdown format (default) with tabId', async () => {
    const controller = new CdpBrowserController()
    const result = await controller.fetch('https://example.com/')
    expect(result.tabId).toBeDefined()
    expect(typeof result.content).toBe('string')
    expect(result.content).toContain('Test')
  })

  it('fetches URL in private mode with tabId', async () => {
    const controller = new CdpBrowserController()
    const result = await controller.fetch('https://example.com/', 'html', 10000, true)
    expect(result.tabId).toBeDefined()
    expect(result.content).toBe('<html><body><h1>Test</h1><p>Content</p></body></html>')
  })

  it('waits on the same page when DOM ready precedes the first readable body', async () => {
    const electron = await import('electron')
    const controller = new CdpBrowserController()
    const sendCommand = (electron as any).__mockSendCommand
    sendCommand.mockResolvedValueOnce({ result: { value: '' } })
    sendCommand.mockResolvedValueOnce({ result: { value: 'Article rendered after DOM ready' } })
    const result = await controller.fetch('https://example.com/', 'txt')
    expect(result.content).toBe('Article rendered after DOM ready')
    const tab = [...(controller as any).windows.values()][0].tabs.get(result.tabId)
    expect(tab.view.webContents.loadURL).toHaveBeenCalledTimes(1)
    await controller.dispose()
  })

  it('reports an empty body instead of a successful article retrieval', async () => {
    const electron = await import('electron')
    const controller = new CdpBrowserController()
    const sendCommand = (electron as any).__mockSendCommand
    sendCommand.mockResolvedValueOnce({ result: { value: '' } })
    sendCommand.mockResolvedValueOnce({ result: { value: '' } })
    await expect(controller.fetch('https://example.com/', 'txt')).rejects.toThrow('no readable content')
    await controller.dispose()
  })

  it('hands off a late challenge found in extracted content without reporting it as article text', async () => {
    const electron = await import('electron')
    const controller = new CdpBrowserController()
    const challenge = 'Are you a robot?\nPlease confirm you are a human by completing the captcha challenge below.'
    ;(electron as any).__mockSendCommand.mockResolvedValueOnce({ result: { value: challenge } })
    const result = await controller.fetch('https://example.com/', 'txt')
    expect(JSON.parse(result.content as string)).toMatchObject({
      userAction: { reason: 'captcha' },
      guidance: 'Call wait_for_user.'
    })
    expect(result.content).not.toContain('captcha challenge below')
    expect(controller.getUserAction(false, result.tabId)).toMatchObject({ reason: 'captcha' })
    await controller.dispose()
  })

  describe('Multi-tab support', () => {
    it('isolates overlapping default opens instead of cancelling the first page navigation', async () => {
      const controller = new CdpBrowserController()
      const { tabId } = await controller.open('https://example.com/')
      const windowInfo = [...(controller as any).windows.values()][0]
      const webContents = windowInfo.tabs.get(tabId).view.webContents
      let release!: () => void
      const blocker = new Promise<void>((resolve) => (release = resolve))
      webContents.loadURL.mockImplementation(() => blocker)
      const first = controller.fetch('https://first.example/', 'txt')
      await vi.waitFor(() => expect(webContents.loadURL).toHaveBeenCalledWith('https://first.example/'))
      const second = controller.fetch('https://second.example/', 'txt')
      await vi.waitFor(() => {
        expect(windowInfo.tabs.size > 1 || webContents.loadURL.mock.calls.length > 2).toBe(true)
      })
      release()
      const [one, two] = await Promise.all([first, second])
      expect(one.tabId).toBe(tabId)
      expect(two.tabId).not.toBe(one.tabId)
      expect(webContents.loadURL).not.toHaveBeenCalledWith('https://second.example/')
      await controller.dispose()
    })

    it('keeps a tab reserved until content extraction finishes', async () => {
      const controller = new CdpBrowserController()
      const electron = await import('electron')
      const { tabId } = await controller.open('https://example.com/')
      let release!: (value: any) => void
      ;(electron as any).__mockSendCommand.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
      const reading = controller.fetch('https://first.example/', 'txt')
      await vi.waitFor(() => expect(release).toBeDefined())
      const second = await controller.open('https://second.example/')
      release({ result: { value: 'First article body' } })
      const first = await reading
      expect(first).toMatchObject({ tabId, content: 'First article body' })
      expect(second.tabId).not.toBe(tabId)
      await controller.dispose()
    })

    it('creates new tab with newTab parameter', async () => {
      const controller = new CdpBrowserController()
      const result1 = await controller.open('https://site1.com/', 5000, false, true)
      const result2 = await controller.open('https://site2.com/', 5000, false, true)

      expect(result1.tabId).toBeDefined()
      expect(result2.tabId).toBeDefined()
      expect(result1.tabId).not.toBe(result2.tabId)
    })

    it('reuses same tab without newTab parameter', async () => {
      const controller = new CdpBrowserController()
      const result1 = await controller.open('https://site1.com/', 5000, false)
      const result2 = await controller.open('https://site2.com/', 5000, false)

      expect(result1.tabId).toBe(result2.tabId)
    })

    it('fetches in new tab with newTab parameter', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, false)
      const tabs = await controller.listTabs(false)
      const initialTabCount = tabs.length

      await controller.fetch('https://other.com/', 'html', 10000, false, true)
      const tabsAfter = await controller.listTabs(false)

      expect(tabsAfter.length).toBe(initialTabCount + 1)
    })
  })

  describe('Tab management', () => {
    it('lists tabs in a window', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, false)

      const tabs = await controller.listTabs(false)
      expect(tabs.length).toBeGreaterThan(0)
      expect(tabs[0].tabId).toBeDefined()
    })

    it('lists tabs separately for normal and private modes', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, false)
      await controller.open('https://example.com/', 5000, true)

      const normalTabs = await controller.listTabs(false)
      const privateTabs = await controller.listTabs(true)

      expect(normalTabs.length).toBe(1)
      expect(privateTabs.length).toBe(1)
      expect(normalTabs[0].tabId).not.toBe(privateTabs[0].tabId)
    })

    it('closes specific tab', async () => {
      const controller = new CdpBrowserController()
      const result1 = await controller.open('https://site1.com/', 5000, false, true)
      const result2 = await controller.open('https://site2.com/', 5000, false, true)
      await controller.switchTab(false, result1.tabId)

      const tabsBefore = await controller.listTabs(false)
      expect(tabsBefore.length).toBe(2)

      await controller.closeTab(false, result1.tabId)

      const tabsAfter = await controller.listTabs(false)
      expect(tabsAfter.length).toBe(1)
      expect(tabsAfter.find((t) => t.tabId === result1.tabId)).toBeUndefined()
      expect(controller.getLiveWindows()[0].tabId).toBe(result2.tabId)

      await controller.closeTab(false, result2.tabId)
      expect(controller.getLiveWindows()).toEqual([])
    })

    it('switches active tab', async () => {
      const controller = new CdpBrowserController()
      const result1 = await controller.open('https://site1.com/', 5000, false, true)
      const result2 = await controller.open('https://site2.com/', 5000, false, true)

      await controller.switchTab(false, result1.tabId)
      await controller.switchTab(false, result2.tabId)
    })

    it('throws error when switching to non-existent tab', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, false)

      await expect(controller.switchTab(false, 'non-existent-tab')).rejects.toThrow('Tab non-existent-tab not found')
    })

    it('does not fall back to the active tab when an explicit tab ID is invalid', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, false)

      await expect(controller.execute('1+1', 5000, false, 'missing-tab')).rejects.toThrow('Tab missing-tab not found')
    })
  })

  describe('Reset behavior', () => {
    it('waits for old private tabs to close before clearing storage or creating a replacement window', async () => {
      const controller = new CdpBrowserController()
      const { tabId } = await controller.open('https://example.com/', 5000, true)
      const oldWindowInfo = [...(controller as any).windows.values()][0]
      const electron = await import('electron')
      const contents = oldWindowInfo.tabs.get(tabId).view.webContents
      const closed = oldWindowInfo.window.on.mock.calls.find(([event]: [string]) => event === 'closed')[1]
      const browserSession = (electron as any).__mockPrivateBrowserSession
      let release!: () => void
      browserSession.clearStorageData.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      closed()
      expect(contents.close).not.toHaveBeenCalled()
      const replacement = controller.open('https://example.com/reopened', 5000, true)
      await vi.waitFor(() => expect(browserSession.clearStorageData).toHaveBeenCalledOnce())
      expect(contents.close).toHaveBeenCalledOnce()
      expect((controller as any).windows.size).toBe(0)
      release()
      await replacement
      await controller.dispose()
    })

    it('leaves the native navigation callback before explicitly closing a detached view, once per tab', async () => {
      const controller = new CdpBrowserController()
      const { tabId } = await controller.open('https://example.com/')
      const windowInfo = [...(controller as any).windows.values()][0]
      const view = windowInfo.tabs.get(tabId).view
      const first = controller.reset(false, tabId)
      const second = controller.reset(false, tabId)
      expect(view.webContents.close).not.toHaveBeenCalled()
      expect(windowInfo.window.close).not.toHaveBeenCalled()
      await Promise.all([first, second])
      expect(view.webContents.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false })
      expect(view.destroy).not.toHaveBeenCalled()
      await controller.dispose()
    })

    it('preserves a replacement page when the previous navigation was aborted', async () => {
      const controller = new CdpBrowserController()
      const { tabId } = await controller.open('https://example.com/')
      const contents = [...(controller as any).windows.values()][0].tabs.get(tabId).view.webContents
      contents.loadURL.mockRejectedValueOnce(new Error('ERR_ABORTED (-3)'))
      await expect(controller.open('https://example.com/old')).rejects.toThrow('ERR_ABORTED')
      expect(contents.stop).not.toHaveBeenCalled()
      await expect(controller.open('https://example.com/replacement')).resolves.toMatchObject({ tabId })
      await controller.dispose()
    })

    it('still stops a timed-out page before allowing the same tab to be reused', async () => {
      const controller = new CdpBrowserController()
      const { tabId } = await controller.open('https://example.com/')
      const contents = [...(controller as any).windows.values()][0].tabs.get(tabId).view.webContents
      contents.loadURL.mockImplementationOnce(() => new Promise(() => {}))
      await expect(controller.open('https://example.com/slow', 5)).rejects.toThrow('Navigation timed out')
      expect(contents.stop).toHaveBeenCalledOnce()
      await expect(controller.open('https://example.com/next')).resolves.toMatchObject({ tabId })
      await controller.dispose()
    })

    it('resets specific tab only', async () => {
      const controller = new CdpBrowserController()
      const result1 = await controller.open('https://site1.com/', 5000, false, true)
      await controller.open('https://site2.com/', 5000, false, true)

      await controller.reset(false, result1.tabId)

      const tabs = await controller.listTabs(false)
      expect(tabs.length).toBe(1)
    })

    it('resets specific window only', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, false)
      await controller.open('https://example.com/', 5000, true)

      await controller.reset(false)

      const normalTabs = await controller.listTabs(false)
      const privateTabs = await controller.listTabs(true)

      expect(normalTabs.length).toBe(0)
      expect(privateTabs.length).toBe(1)
    })

    it('resets all windows', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, false)
      await controller.open('https://example.com/', 5000, true)

      await controller.reset()

      const normalTabs = await controller.listTabs(false)
      const privateTabs = await controller.listTabs(true)

      expect(normalTabs.length).toBe(0)
      expect(privateTabs.length).toBe(0)
    })

    it('clears private storage when the private window is reset', async () => {
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, true)

      await controller.reset(true)

      const electronMock = await import('electron')
      const privateSession = (electronMock as any).__mockPrivateBrowserSession
      expect(privateSession.clearStorageData).toHaveBeenCalled()
      expect(privateSession.clearCache).toHaveBeenCalled()
    })
  })

  describe('showWindow parameter', () => {
    it('resizes docked windows and both views while retaining an independent native pop-out size', async () => {
      const controller = new CdpBrowserController()
      const { __mockWindows: windows } = (await import('electron')) as any
      const observer = vi.fn()
      controller.observeLive(observer)
      try {
        controller.setLiveViewport({ width: 743.6, height: 532.2 })
        await controller.createTab()
        const normal = windows.at(-1)
        await controller.createTab(true)
        const privateWindow = windows.at(-1)
        for (const window of [normal, privateWindow]) {
          expect(window.options).toMatchObject({ width: 744, height: 532 + TAB_BAR_HEIGHT })
        }
        expect(controller.getLiveWindows().map(({ viewport }) => viewport)).toEqual([
          { width: 744, height: 532 },
          { width: 744, height: 532 }
        ])

        observer.mockClear()
        controller.setLiveViewport({ width: 333, height: 550 })
        for (const window of [normal, privateWindow]) {
          const [[tabBar], [tab]] = window.addBrowserView.mock.calls
          expect(window.setContentSize).toHaveBeenCalledExactlyOnceWith(333, 550 + TAB_BAR_HEIGHT)
          expect(tabBar.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 333, height: TAB_BAR_HEIGHT })
          expect(tab.setBounds).toHaveBeenLastCalledWith({ x: 0, y: TAB_BAR_HEIGHT, width: 333, height: 550 })
        }
        expect(observer).toHaveBeenCalledTimes(2)

        controller.setLiveViewport({ width: 333.2, height: 550.1 })
        expect(normal.setContentSize).toHaveBeenCalledOnce()
        expect(observer).toHaveBeenCalledTimes(2)

        normal.getContentSize.mockReturnValue([918, 680 + TAB_BAR_HEIGHT])
        expect(controller.setWindowPoppedOut(false, true)).toBe(true)
        normal.setContentSize.mockClear()
        controller.setLiveViewport({ width: 100, height: 1700 })
        expect(normal.setContentSize).not.toHaveBeenCalled()
        expect(privateWindow.setContentSize).toHaveBeenLastCalledWith(320, 1600 + TAB_BAR_HEIGHT)
        expect(controller.getLiveWindows()[0].viewport).toEqual({ width: 918, height: 680 })

        expect(controller.setWindowPoppedOut(false, false)).toBe(true)
        expect(normal.setContentSize).toHaveBeenCalledExactlyOnceWith(320, 1600 + TAB_BAR_HEIGHT)
        expect(controller.getLiveWindows()[0].viewport).toEqual({ width: 320, height: 1600 })
      } finally {
        await controller.dispose()
      }
    })

    it('keeps the docked host transparent until unsubscribe and restores it for a pop-out', async () => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
      const controller = new CdpBrowserController()
      try {
        const { tabId } = await controller.createTab()
        const win = ((await import('electron')) as any).__mockWindows.at(-1)
        expect(win.options.show).toBe(false)
        controller.setLiveSubscribed(true)
        expect(win.showInactive).toHaveBeenCalledOnce()
        expect(win.setOpacity).toHaveBeenLastCalledWith(0)
        expect(win.setFocusable).toHaveBeenLastCalledWith(false)
        expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true)
        expect(win.setSkipTaskbar).toHaveBeenLastCalledWith(true)

        const other = await controller.createTab()
        await controller.switchTab(false, other.tabId)
        await controller.switchTab(false, tabId)
        expect(win.showInactive).toHaveBeenCalledOnce()
        expect(win.hide).not.toHaveBeenCalled()

        controller.setWindowPoppedOut(false, true)
        expect(win.show).toHaveBeenCalledOnce()
        expect(win.focus).toHaveBeenCalledOnce()
        expect(win.setFocusable).toHaveBeenLastCalledWith(true)
        expect(win.setOpacity).toHaveBeenLastCalledWith(1)

        controller.setWindowPoppedOut(false, false)
        expect(win.setContentSize).toHaveBeenLastCalledWith(1280, 892)
        expect(win.showInactive).toHaveBeenCalledTimes(2)
        expect(win.hide).not.toHaveBeenCalled()

        controller.setLiveSubscribed(false)
        expect(win.hide).toHaveBeenCalledOnce()
        expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
        expect(win.setSkipTaskbar).toHaveBeenLastCalledWith(false)
      } finally {
        Object.defineProperty(process, 'platform', platform)
        await controller.dispose()
      }
    })

    it('publishes automating without showing a native window before a live renderer subscribes', async () => {
      const controller = new CdpBrowserController()
      const state = vi.fn()
      const frame = vi.fn()
      const service = new BrowserLiveService(state, frame)
      const renderer = Object.assign(new EventEmitter(), { isDestroyed: () => false })
      service.bindRenderer(renderer as unknown as Electron.WebContents)
      const viewport = { width: 840, height: 560 }
      service.setViewport('official', viewport)
      const unregister = service.register('official', controller)
      const electron = await import('electron')

      try {
        const { tabId } = await controller.open('https://example.com/', 5000, false, false, true)
        const win = (electron as any).__mockWindows.at(-1)
        expect(win.options).toMatchObject({ show: false, width: 840, height: 560 + TAB_BAR_HEIGHT })
        expect(state).toHaveBeenLastCalledWith(
          expect.objectContaining({ sessionId: 'official', mode: 'automating', activeTabId: tabId, viewport })
        )
        await controller.open('https://example.com/next', 5000, false, false, true)
        expect(win.show).not.toHaveBeenCalled()
        expect(win.focus).not.toHaveBeenCalled()
        expect(frame).not.toHaveBeenCalled()
      } finally {
        unregister()
        await controller.dispose()
      }
    })

    it('passes showWindow parameter through open', async () => {
      const controller = new CdpBrowserController()
      const result = await controller.open('https://example.com/', 5000, false, false, true)
      expect(result.currentUrl).toBe('https://example.com/')
      expect(result.tabId).toBeDefined()
    })

    it('passes showWindow parameter through fetch', async () => {
      const controller = new CdpBrowserController()
      const result = await controller.fetch('https://example.com/', 'html', 10000, false, false, true)
      expect(result.tabId).toBeDefined()
      expect(result.content).toBe('<html><body><h1>Test</h1><p>Content</p></body></html>')
    })

    it('passes showWindow parameter through createTab', async () => {
      const controller = new CdpBrowserController()
      const { tabId, view } = await controller.createTab(false, true)
      expect(tabId).toBeDefined()
      expect(view).toBeDefined()
    })

    it('shows existing window when showWindow=true on subsequent calls', async () => {
      const controller = new CdpBrowserController()
      // First call creates window
      await controller.open('https://example.com/', 5000, false, false, false)
      // Second call with showWindow=true should show existing window
      const result = await controller.open('https://example.com/', 5000, false, false, true)
      expect(result.currentUrl).toBe('https://example.com/')
      expect(controller.getLiveWindows()[0].poppedOut).toBe(true)
      await controller.dispose()
    })

    it('creates a visible native window for showWindow=true without a live host', async () => {
      const controller = new CdpBrowserController()
      const electron = await import('electron')
      await controller.open('https://example.com/', 5000, false, false, true)
      expect((electron as any).__mockWindows.at(-1).options.show).toBe(true)
      expect(controller.getLiveWindows()[0].poppedOut).toBe(true)
      await controller.dispose()
    })
  })

  describe('User handoff', () => {
    it.each([true, false])(
      'keeps a pending handoff reachable when the live connection is replaced (%s)',
      async (subscribed) => {
        const old = new CdpBrowserController()
        const replacement = new CdpBrowserController()
        const service = new BrowserLiveService(vi.fn(), vi.fn())
        const renderer = Object.assign(new EventEmitter(), { isDestroyed: () => false })
        service.bindRenderer(renderer as unknown as Electron.WebContents)
        const unregister = service.register('official', old)
        if (subscribed) service.subscribe('official')
        const { tabId } = await old.createTab()
        const win = ((await import('electron')) as any).__mockWindows.at(-1)

        vi.useFakeTimers()
        try {
          const wait = old.waitForUser('Sign in', 'login_required', 5000, false, tabId)
          await vi.advanceTimersByTimeAsync(0)
          expect(old.getLiveWindows()[0]).toMatchObject({ poppedOut: false, handoff: { tabId } })

          const unregisterReplacement = service.register('official', replacement)
          unregister()
          expect(old.getLiveWindows()[0]).toMatchObject({ poppedOut: true, handoff: { tabId } })
          expect(win.show).toHaveBeenCalledOnce()
          expect(old.completeUserHandoff(false)).toBe(true)
          await expect(wait).resolves.toMatchObject({ status: 'continued' })
          unregisterReplacement()
        } finally {
          service.shutdown()
          await old.dispose()
          await replacement.dispose()
          vi.useRealTimers()
        }
      }
    )

    it.each([true, false])(
      'allows a live renderer to subscribe before handoff fallback (subscribes: %s)',
      async (subscribe) => {
        const controller = new CdpBrowserController()
        const state = vi.fn()
        const service = new BrowserLiveService(state, vi.fn())
        const renderer = Object.assign(new EventEmitter(), { isDestroyed: () => false })
        service.bindRenderer(renderer as unknown as Electron.WebContents)
        const unregister = service.register('official', controller)
        const { tabId } = await controller.createTab()
        const electron = await import('electron')
        const win = (electron as any).__mockWindows.at(-1)

        vi.useFakeTimers()
        try {
          const wait = controller.waitForUser('Sign in', 'login_required', 5000, false, tabId)
          await vi.advanceTimersByTimeAsync(0)
          expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'handoff', activeTabId: tabId }))
          await vi.advanceTimersByTimeAsync(1499)
          expect(win.show).not.toHaveBeenCalled()
          if (subscribe) service.subscribe('official')
          await vi.advanceTimersByTimeAsync(1)

          expect(win.show).toHaveBeenCalledTimes(subscribe ? 0 : 1)
          expect(service.getState('official').mode).toBe(subscribe ? 'handoff' : 'popped-out')
          if (subscribe) {
            service.unsubscribe('official')
            expect(win.show).toHaveBeenCalledOnce()
            expect(service.getState('official').mode).toBe('popped-out')
          }
          expect(controller.completeUserHandoff(false)).toBe(true)
          await expect(wait).resolves.toMatchObject({ status: 'continued' })
        } finally {
          vi.useRealTimers()
          unregister()
          await controller.dispose()
        }
      }
    )

    it('clears the native fallback when handoff completes before a subscriber arrives', async () => {
      const controller = new CdpBrowserController()
      controller.setLiveHostAvailable(true)
      const { tabId } = await controller.createTab()
      const electron = await import('electron')
      const win = (electron as any).__mockWindows.at(-1)

      vi.useFakeTimers()
      try {
        const wait = controller.waitForUser('Sign in', 'login_required', 5000, false, tabId)
        await vi.advanceTimersByTimeAsync(0)
        expect(vi.getTimerCount()).toBe(2)
        expect(controller.completeUserHandoff(false)).toBe(true)
        await expect(wait).resolves.toMatchObject({ status: 'continued' })
        expect(vi.getTimerCount()).toBe(0)
        expect(win.show).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
        await controller.dispose()
      }
    })

    it('opens a native handoff without waiting for a subscription when no live host exists', async () => {
      const controller = new CdpBrowserController()
      const { tabId } = await controller.createTab()
      const electron = await import('electron')
      const win = (electron as any).__mockWindows.at(-1)

      vi.useFakeTimers()
      try {
        const wait = controller.waitForUser('Sign in', 'login_required', 5000, false, tabId)
        await vi.advanceTimersByTimeAsync(0)
        expect(win.show).toHaveBeenCalledOnce()
        expect(win.focus).toHaveBeenCalledOnce()
        expect(controller.getLiveWindows()[0]).toMatchObject({ poppedOut: true, handoff: { tabId } })
        expect(controller.completeUserHandoff(false)).toBe(true)
        await expect(wait).resolves.toMatchObject({ status: 'continued' })
      } finally {
        vi.useRealTimers()
        await controller.dispose()
      }
    })

    it('continues a docked wait on the same tab and keeps the desktop viewport while hidden', async () => {
      const controller = new CdpBrowserController()
      controller.setLiveHostAvailable(true)
      controller.setLiveSubscribed(true)
      const { tabId, view } = await controller.createTab()
      expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 92, width: 1280, height: 800 })
      const electron = await import('electron')
      const win = (electron as any).__mockWindows.at(-1)
      const wait = controller.waitForUser('Paste your secret here', 'login_required', 5000, false, tabId)
      await vi.waitFor(() => expect(controller.getLiveWindows()[0].handoff?.tabId).toBe(tabId))
      expect(win.show).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
      expect(JSON.stringify(controller.getLiveWindows()[0].handoff)).not.toContain('secret')
      await expect(controller.execute('1+1', 5000, false, tabId)).rejects.toThrow('under user control')
      expect(controller.completeUserHandoff(false)).toBe(true)
      await expect(wait).resolves.toMatchObject({ status: 'continued' })
      expect(controller.getLiveWindows()[0]).toMatchObject({ tabId, handoff: null, manual: false, poppedOut: false })
      await expect(controller.execute('1+1', 5000, false, tabId)).resolves.toBe('ok')
      await controller.dispose()
    })

    it('pauses new and existing tabs selected during handoff and resumes on the final active tab', async () => {
      const controller = new CdpBrowserController()
      controller.setLiveHostAvailable(true)
      controller.setLiveSubscribed(true)
      const { tabId, view } = await controller.createTab()
      const existing = await controller.createTab()
      const wait = controller.waitForUser('Sign in', 'login_required', 5000, false, tabId)
      await vi.waitFor(() => expect(controller.getLiveWindows()[0].handoff?.tabId).toBe(tabId))
      const openPopup = vi.mocked(view.webContents.setWindowOpenHandler).mock.calls[0][0]
      expect(openPopup({ url: 'https://example.com/login' } as Electron.HandlerDetails)).toEqual({ action: 'deny' })
      await vi.waitFor(() => expect(controller.getLiveWindows()[0].tabs).toHaveLength(3))
      const popup = controller.getLiveWindows()[0]
      expect(popup.tabId).not.toBe(tabId)
      expect(popup.manual).toBe(true)
      await expect(controller.screenshot({}, false, popup.tabId!)).rejects.toThrow('under user control')
      await controller.switchTab(false, existing.tabId)
      expect(controller.navigateHistory(false, 'reload')).toBe(true)
      expect(controller.completeUserHandoff(false)).toBe(true)
      await expect(wait).resolves.toMatchObject({
        status: 'continued',
        activeTabId: existing.tabId,
        currentUrl: 'https://example.com/',
        title: 'Example Title'
      })
      expect(controller.getLiveWindows()[0]).toMatchObject({ tabId: existing.tabId, handoff: null, manual: false })
      await expect(controller.execute('1+1', 5000, false, tabId)).resolves.toBe('ok')
      await controller.dispose()
    })

    it('keeps Continue reachable in the native window when a manually controlled live stream is closed', async () => {
      const controller = new CdpBrowserController()
      controller.setLiveHostAvailable(true)
      controller.setLiveSubscribed(true)
      const { tabId } = await controller.createTab()
      expect(await controller.enterManualControl(false, tabId)).toBe(true)
      const info = [...(controller as any).windows.values()][0]
      expect(info.tabBarView.webContents.executeJavaScript).toHaveBeenLastCalledWith(
        expect.stringContaining('window.showHandoff("browser.handoff_default"')
      )
      controller.setLiveSubscribed(false)
      expect(info.window.show).toHaveBeenCalled()
      expect(controller.getLiveWindows()[0]).toMatchObject({ tabId, poppedOut: true, manual: true })
      expect(controller.completeUserHandoff(false)).toBe(true)
      await controller.dispose()
    })

    it('keeps an automatic handoff reachable after the user switches to another tab', async () => {
      const controller = new CdpBrowserController()
      const opened = await controller.open('https://example.com/')
      const windowInfo = [...(controller as any).windows.values()][0]
      const originalTab = windowInfo.tabs.get(opened.tabId)
      originalTab.userAction = { reason: 'captcha', message: 'Verify manually', url: 'https://example.com/' }
      ;(controller as any).pauseForUser(originalTab)
      const other = await controller.createTab()
      await controller.switchTab(false, other.tabId)
      ;(controller as any).sendHandoffUpdate(windowInfo)
      expect(windowInfo.tabBarView.webContents.executeJavaScript).toHaveBeenLastCalledWith(
        expect.stringContaining('Verify manually')
      )
      ;(controller as any).handleTabBarAction(windowInfo, { type: 'handoff-continue' })
      expect(originalTab.manualControl).toBe(false)
      await expect(controller.execute('1+1', 5000, false, other.tabId)).resolves.toBe('ok')
      await controller.dispose()
    })

    it('releases an explicit handoff after timeout when no automatic verification prompt remains', async () => {
      const controller = new CdpBrowserController()
      const opened = await controller.open('https://example.com/')
      await expect(controller.waitForUser('Wait', undefined, 20, false, opened.tabId)).rejects.toThrow('Timed out')
      await expect(controller.execute('1+1', 5000, false, opened.tabId)).resolves.toBe('ok')
      await controller.dispose()
    })

    it('detaches page automation while the user verifies, preserves control through redirects, and resumes on Continue', async () => {
      const electron = await import('electron')
      const controller = new CdpBrowserController()
      const { tabId } = await controller.open('https://example.com/')
      const windowInfo = [...(controller as any).windows.values()][0]
      const tab = windowInfo.tabs.get(tabId)
      const wait = controller.waitForUser('Verify manually', 'captcha', 5000, false, tabId)
      await vi.waitFor(() => expect(tab.manualControl).toBe(true))
      expect((electron as any).__mockDebugger.detach).toHaveBeenCalled()
      const probes = tab.view.webContents.executeJavaScript.mock.calls.length
      ;(controller as any).clearUserActionForNavigation(tab, true)
      ;(controller as any).scheduleUserActionDetection(windowInfo, tab)
      await (controller as any).detectUserActionForTab(windowInfo, tab)
      expect(tab.view.webContents.executeJavaScript.mock.calls.length).toBe(probes)
      await expect(controller.execute('1+1', 5000, false, tabId)).rejects.toThrow('under user control')
      await expect(controller.screenshot({}, false, tabId)).rejects.toThrow('under user control')
      await expect(controller.open('https://other.example/')).rejects.toThrow('under user control')
      windowInfo.lastActive = 0
      ;(controller as any).sweepIdle()
      expect(windowInfo.window.isDestroyed()).toBe(false)
      ;(controller as any).handleTabBarAction(windowInfo, { type: 'handoff-continue' })
      await expect(wait).resolves.toMatchObject({ status: 'continued' })
      expect(tab.manualControl).toBe(false)
      ;(electron as any).__mockDebugger.isAttached.mockReturnValueOnce(false)
      await expect(controller.execute('1+1', 5000, false, tabId)).resolves.toBe('ok')
      expect((electron as any).__mockDebugger.attach).toHaveBeenCalled()
      await controller.dispose()
    })

    it('hands a challenge to the user before attempting content extraction', async () => {
      const electron = await import('electron')
      const controller = new CdpBrowserController()
      // The first probe belongs to the page opened below.
      const { tabId } = await controller.open('https://example.com/')
      const tab = [...(controller as any).windows.values()][0].tabs.get(tabId)
      tab.view.webContents.executeJavaScript.mockResolvedValue({
        url: 'https://example.com/',
        title: 'Just a moment...',
        text: 'Verify you are human',
        hasBrowserChallenge: true
      })
      ;(electron as any).__mockSendCommand.mockClear()
      const result = await controller.fetch('https://example.com/', 'markdown', 5000, false, false, false)
      expect(result.tabId).toBe(tabId)
      expect(JSON.parse(result.content as string).userAction.reason).toBe('captcha')
      expect((electron as any).__mockSendCommand).not.toHaveBeenCalled()
      expect(tab.manualControl).toBe(true)
      await controller.dispose()
    })

    it('opens only the current HTTP(S) page externally and reports that verification is not shared', async () => {
      const electron = await import('electron')
      const controller = new CdpBrowserController()
      const { tabId } = await controller.open('https://example.com/')
      const windowInfo = [...(controller as any).windows.values()][0]
      const wait = controller.waitForUser('Verify', 'captcha', 5000, false, tabId)
      await vi.waitFor(() => expect(windowInfo.handoff).toBeDefined())
      await (controller as any).openInSystemBrowser(windowInfo)
      expect(electron.shell.openExternal).toHaveBeenCalledWith('https://example.com/')
      expect(windowInfo.handoff).toBeDefined()
      ;(controller as any).handleTabBarAction(windowInfo, { type: 'handoff-continue' })
      await expect(wait).resolves.toMatchObject({
        status: 'continued',
        externalBrowserOpened: true,
        guidance: expect.stringContaining('not shared')
      })
      windowInfo.tabs.get(tabId).view.webContents.getURL.mockReturnValue('file:///C:/danger.exe')
      await expect((controller as any).openInSystemBrowser(windowInfo)).rejects.toThrow('Only HTTP(S)')
      expect(electron.shell.openExternal).toHaveBeenCalledOnce()
      await controller.dispose()
    })

    it('requires a user choice before moving a private page into the system browser', async () => {
      const electron = await import('electron')
      const controller = new CdpBrowserController()
      await controller.open('https://example.com/', 5000, true)
      const windowInfo = [...(controller as any).windows.values()][0]
      await (controller as any).openInSystemBrowser(windowInfo)
      expect(electron.dialog.showMessageBox).toHaveBeenCalled()
      expect(electron.shell.openExternal).not.toHaveBeenCalled()
      vi.mocked(electron.dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      await (controller as any).openInSystemBrowser(windowInfo)
      expect(electron.shell.openExternal).toHaveBeenCalledOnce()
      await controller.dispose()
    })
    it('waits until the user continues from the visible browser', async () => {
      const controller = new CdpBrowserController()
      const waitPromise = controller.waitForUser('Please sign in, then continue.', 'login_required', 1000)

      await vi.waitFor(() => {
        const windows = (controller as any).windows as Map<string, any>
        expect(windows.size).toBe(1)
        expect(Array.from(windows.values())[0].handoff).toBeDefined()
      })

      const windows = (controller as any).windows as Map<string, any>
      const windowInfo = Array.from(windows.values())[0]
      ;(controller as any).handleTabBarAction(windowInfo, { type: 'handoff-continue' })

      await expect(waitPromise).resolves.toMatchObject({ status: 'continued' })
      expect(windowInfo.handoff).toBeUndefined()
    })

    it('continues immediately when the user clicks an automatic handoff before wait_for_user starts', async () => {
      const controller = new CdpBrowserController()
      const opened = await controller.open('https://example.com/', 5000, false)
      const windows = (controller as any).windows as Map<string, any>
      const windowInfo = Array.from(windows.values())[0]
      const tab = windowInfo.tabs.get(opened.tabId)

      tab.userAction = {
        reason: 'login_required',
        message: '请完成登录。',
        url: 'https://example.com/login',
        detectedAt: Date.now()
      }
      tab.userActionFingerprint = 'login_required:https://example.com/login'
      ;(controller as any).handleTabBarAction(windowInfo, { type: 'handoff-continue' })

      await expect(
        controller.waitForUser('请完成登录。', 'login_required', 1000, false, opened.tabId)
      ).resolves.toMatchObject({ status: 'continued' })
      expect(windowInfo.handoff).toBeUndefined()
    })

    it('rejects a handoff for a non-existent tab instead of creating a window-level handoff', async () => {
      const controller = new CdpBrowserController()

      await expect(
        controller.waitForUser('请完成登录。', 'login_required', 1000, false, 'missing-tab')
      ).rejects.toThrow('Tab missing-tab not found')
    })
  })

  it('reports normalized click coordinates without publishing element text', async () => {
    const electron = await import('electron')
    const dbg = (electron as any).__mockDebugger
    const controller = new CdpBrowserController()
    const { tabId } = await controller.createTab()
    const observer = vi.fn()
    const unobserve = controller.observeLive(observer)
    dbg.sendCommand.mockResolvedValueOnce({ result: { value: { x: 320, y: 600, text: 'private page text' } } })
    try {
      await expect(controller.click('observed', 1, undefined, 100, false, tabId)).resolves.toMatchObject({
        clicked: true
      })
      expect(observer).toHaveBeenCalledWith({
        privateMode: false,
        step: { tool: 'click', phase: 'click', tabId, point: { nx: 0.25, ny: 0.75 } }
      })
      expect(JSON.stringify(observer.mock.calls)).not.toContain('private page text')
    } finally {
      unobserve()
      await controller.dispose()
    }
  })

  it('reports the opened tab when the native popup arrives after the click is dispatched', async () => {
    const { __mockSendCommand: sendCommand } = (await import('electron')) as any
    const controller = new CdpBrowserController()
    const { tabId, view } = await controller.createTab()
    const openPopup = vi.mocked(view.webContents.setWindowOpenHandler).mock.calls[0][0]
    sendCommand
      .mockResolvedValueOnce({ result: { value: { x: 120, y: 90, text: 'new page', opensNewTab: true } } })
      .mockResolvedValueOnce({})
      .mockImplementationOnce(async () => {
        setTimeout(() => openPopup({ url: 'https://example.com/next' } as Electron.HandlerDetails), 20)
        return {}
      })
    try {
      const result = await controller.click('observed', 1, undefined, 100, false, tabId)
      const activeTabId = controller.getLiveWindows()[0].tabId
      expect(activeTabId).not.toBe(tabId)
      expect(result).toMatchObject({ clicked: true, activeTabId, openedTabId: activeTabId })
    } finally {
      await controller.dispose()
    }
  })

  it('resolves an outstanding handoff when the browser window is disposed', async () => {
    const controller = new CdpBrowserController()
    const { tabId } = await controller.createTab()
    const pending = controller.waitForUser('Sign in', 'confirmation', 5000, false, tabId)
    await vi.waitFor(() => expect(controller.getLiveWindows()[0].handoff?.tabId).toBe(tabId))
    await controller.dispose()
    await expect(pending).resolves.toMatchObject({ status: 'closed' })
  })

  describe('Window limits and eviction', () => {
    it('respects maxWindows limit', async () => {
      const controller = new CdpBrowserController({ maxWindows: 1 })
      await controller.open('https://example.com/', 5000, false)
      await controller.open('https://example.com/', 5000, true)

      const normalTabs = await controller.listTabs(false)
      const privateTabs = await controller.listTabs(true)

      expect(privateTabs.length).toBe(1)
      expect(normalTabs.length).toBe(0)
    })

    it('cleans up idle windows on next access', async () => {
      const controller = new CdpBrowserController({ idleTimeoutMs: 50 })
      await controller.open('https://example.com/', 5000, false)

      await new Promise((r) => setTimeout(r, 100))

      await controller.open('https://example.com/', 5000, true)

      const normalTabs = await controller.listTabs(false)
      expect(normalTabs.length).toBe(0)
    })
  })
})
