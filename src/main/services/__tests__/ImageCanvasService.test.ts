import { pathToFileURL } from 'node:url'

import { imageCanvasChannels as channels } from '@shared/config/imageCanvas'
import { videoChannels } from '@shared/config/videoGeneration'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: any, input?: any) => any>(),
  listeners: new Map<string, (event: any) => void>(),
  views: [] as any[],
  viewerWindows: [] as any[],
  beforeRequest: vi.fn(),
  permissionRequestHandler: undefined as any,
  permissionCheckHandler: undefined as any,
  submit: vi.fn(),
  removeChain: vi.fn(),
  importLocalImage: vi.fn(),
  versionTree: vi.fn(),
  assetPreview: vi.fn(),
  task: vi.fn(),
  videoPrompt: vi.fn(),
  copyText: vi.fn()
}))
vi.mock('../imageCanvas/TaskStore', () => ({
  ImageCanvasTaskStore: class {
    removeChain = mocks.removeChain
    importLocalImage = mocks.importLocalImage
    versionTree = mocks.versionTree
    assetPreview = mocks.assetPreview
    submit = mocks.submit
    task = mocks.task
    history = () => []
  }
}))
vi.mock('../imageCanvas/VideoTasks', () => ({
  VideoTasks: class {
    prompt = mocks.videoPrompt
    resume = vi.fn()
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/mock/user-data' },
  net: { fetch: vi.fn() },
  clipboard: { writeText: mocks.copyText },
  nativeImage: {
    createFromDataURL: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      toPNG: () => Buffer.from('png')
    })
  },
  screen: {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })
  },
  BrowserWindow: class {
    private destroyed = false
    private visible = false
    private maximized = false
    private alwaysOnTop = false
    private onceHandlers = new Map<string, () => void>()
    webContents = {
      id: Math.floor(Math.random() * 100000) + 20000,
      mainFrame: { url: '' },
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      isDestroyed: () => this.destroyed,
      loadFile: vi.fn(async (filePath: string) => {
        this.webContents.mainFrame.url = pathToFileURL(filePath).href
      }),
      send: vi.fn()
    }
    setAlwaysOnTop = vi.fn((flag: boolean) => {
      this.alwaysOnTop = flag
    })
    isAlwaysOnTop = () => this.alwaysOnTop
    isMaximized = () => this.maximized
    maximize = vi.fn(() => {
      this.maximized = true
    })
    unmaximize = vi.fn(() => {
      this.maximized = false
    })
    isVisible = () => this.visible
    show = vi.fn(() => {
      this.visible = true
    })
    isDestroyed = () => this.destroyed
    once = vi.fn((event: string, cb: () => void) => {
      this.onceHandlers.set(event, cb)
    })
    close = vi.fn(() => {
      if (this.destroyed) return
      this.destroyed = true
      this.onceHandlers.get('closed')?.()
    })
    constructor(public options: any) {
      mocks.viewerWindows.push(this)
    }
  },
  ipcMain: {
    handle: (channel: string, handler: any) => mocks.handlers.set(channel, handler),
    removeHandler: vi.fn(),
    on: (channel: string, listener: any) => mocks.listeners.set(channel, listener),
    off: vi.fn()
  },
  systemPreferences: {
    getMediaAccessStatus: () => 'granted',
    askForMediaAccess: vi.fn(async () => true)
  },
  session: {
    fromPartition: () => ({
      setPermissionRequestHandler: vi.fn((fn: any) => {
        mocks.permissionRequestHandler = fn
      }),
      setPermissionCheckHandler: vi.fn((fn: any) => {
        mocks.permissionCheckHandler = fn
      }),
      webRequest: { onBeforeRequest: mocks.beforeRequest }
    })
  },
  WebContentsView: class {
    webContents = {
      id: Math.floor(Math.random() * 10000) + 1,
      mainFrame: { url: '' },
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      isDestroyed: () => false,
      loadFile: vi.fn(async (path: string) => {
        this.webContents.mainFrame.url = pathToFileURL(path).href
      }),
      close: vi.fn(),
      send: vi.fn((channel: string) => {
        if (channel === channels.flush)
          mocks.listeners.get(channels.flushed)?.({ sender: this.webContents, senderFrame: this.webContents.mainFrame })
      })
    }
    setBounds = vi.fn()
    setVisible = vi.fn()
    constructor(public options: unknown) {
      mocks.views.push(this)
    }
  }
}))

import { ImageCanvasService } from '../ImageCanvasService'

describe('bundled canvas isolation', () => {
  it('exposes a secret-free catalog only to the exact local canvas main frame', async () => {
    const host = {
      once: vi.fn(),
      isDestroyed: () => false,
      webContents: { getZoomFactor: () => 1 },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    }
    const service = new ImageCanvasService(host as unknown as BrowserWindow)
    const provider = {
      id: 'p',
      name: 'Configured provider',
      apiHost: 'https://secret-host.example',
      apiKey: 'private-key',
      models: [{ id: 'image', name: 'Image', protocol: 'openai' as const }]
    }
    expect(await service.open({ providers: [provider], bounds: { x: 0, y: 0, width: 640, height: 480 } })).toEqual({
      ok: true
    })
    const view = mocks.views.at(-1)
    expect(view.options.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    })
    expect(view.options.webPreferences.preload).toContain('imageCanvas.js')
    const handler = mocks.handlers.get(channels.catalog)!
    const sender = { sender: view.webContents, senderFrame: view.webContents.mainFrame }
    const catalog = await handler(sender)
    expect(JSON.stringify(catalog)).not.toContain('private-key')
    expect(JSON.stringify(catalog)).not.toContain('secret-host')
    expect(catalog[0].models[0].id).toBe('image')
    expect(() => handler({ ...sender, senderFrame: {} })).toThrow('invalid_canvas_sender')
    expect(() => handler({ ...sender, sender: {} })).toThrow('invalid_canvas_sender')
    const copyPrompt = mocks.handlers.get(channels.copyPrompt)!
    const id = '12345678-1234-1234-1234-123456789abc'
    const preview = mocks.handlers.get(channels.assetPreview)!
    const tree = mocks.handlers.get(channels.versionTree)!
    const local = mocks.handlers.get(channels.importLocal)!
    const edit = mocks.handlers.get(channels.submitEdit)!
    const removeChain = mocks.handlers.get(channels.removeChain)!
    for (const invoke of [preview, tree, local, edit, removeChain]) {
      expect(() => invoke({ ...sender, senderFrame: { ...sender.senderFrame } })).toThrow('invalid_canvas_sender')
      expect(() => invoke({ ...sender, sender: {} })).toThrow('invalid_canvas_sender')
      const url = sender.senderFrame.url
      sender.senderFrame.url = 'https://example.test/'
      expect(() => invoke(sender)).toThrow('invalid_canvas_sender')
      sender.senderFrame.url = url
    }
    for (const maxEdge of [255, 1025, NaN, 512.5, '512'])
      expect(() => preview(sender, { id, maxEdge })).toThrow('invalid_preview_size')
    expect(() => removeChain(sender, '../secret')).toThrow('invalid_id')
    expect(mocks.removeChain).not.toHaveBeenCalled()
    removeChain(sender, id)
    expect(mocks.removeChain).toHaveBeenCalledWith(id)
    await expect(edit(sender, { targets: [{}, {}, {}, {}, {}] })).rejects.toThrow('invalid_edit_input')
    await expect(edit(sender, { targets: [{}], annotations: [{}], protectOutside: true })).rejects.toThrow(
      'invalid_edit_input'
    )
    await expect(edit(sender, { targets: [{}], resize: {} })).rejects.toThrow('invalid_edit_input')
    await expect(edit(sender, { targets: [{}], restyle: {} })).rejects.toThrow('invalid_edit_input')
    await expect(edit(sender, { targets: [{}], annotations: [{}] })).rejects.toThrow('invalid_edit_input')
    expect(() => tree(sender, '-'.repeat(36))).toThrow('invalid_id')
    expect(() => local(sender, 'file:///etc/passwd')).toThrow('invalid_image')
    expect(mocks.importLocalImage).not.toHaveBeenCalled()
    expect(mocks.assetPreview).not.toHaveBeenCalled()
    expect(mocks.versionTree).not.toHaveBeenCalled()
    mocks.assetPreview.mockRejectedValueOnce(new Error('sharp failed C:\\private\\test.png'))
    await expect(preview(sender, { id, maxEdge: 512 })).rejects.toThrow(/^canvas_operation_failed$/)
    expect(mocks.assetPreview).toHaveBeenCalledWith(id, 512)
    tree(sender, id)
    expect(mocks.versionTree).toHaveBeenCalledWith(id)
    local(sender, 'data:image/png;base64,iVBORw0KGgo=')
    expect(mocks.importLocalImage).toHaveBeenCalledOnce()
    const prompt = 'A peach on a plate.\nKeep the natural colors.'
    mocks.task.mockReturnValueOnce({ prompt })
    expect(() => copyPrompt({ ...sender, senderFrame: {} }, id)).toThrow('invalid_canvas_sender')
    expect(() => copyPrompt(sender, 'invalid')).toThrow('invalid_id')
    expect(mocks.copyText).not.toHaveBeenCalled()
    copyPrompt(sender, id)
    expect(mocks.task).toHaveBeenCalledWith(id)
    expect(mocks.copyText).toHaveBeenCalledExactlyOnceWith(prompt)
    expect(() => copyPrompt(sender, id)).toThrow('prompt_unavailable')
    const copyVideoPrompt = mocks.handlers.get(videoChannels.copyPrompt)!
    const videoPrompt = 'Slowly zoom in.\nKeep the peach centered.'
    mocks.videoPrompt.mockReturnValueOnce(videoPrompt)
    expect(() => copyVideoPrompt({ ...sender, senderFrame: {} }, id)).toThrow('invalid_canvas_sender')
    expect(() => copyVideoPrompt(sender, 'invalid')).toThrow('invalid_id')
    expect(mocks.videoPrompt).not.toHaveBeenCalled()
    copyVideoPrompt(sender, id)
    expect(mocks.videoPrompt).toHaveBeenCalledExactlyOnceWith(id)
    expect(mocks.copyText.mock.calls).toEqual([[prompt], [videoPrompt]])
    const filter = mocks.beforeRequest.mock.calls[0][0]
    const callback = vi.fn()
    filter({ url: 'https://external.example/analytics.js' }, callback)
    expect(callback).toHaveBeenLastCalledWith({ cancel: true })
    filter({ url: 'file:///C:/Users/other/private.txt' }, callback)
    expect(callback).toHaveBeenLastCalledWith({ cancel: true })
    await service.close()
    expect(() => handler(sender)).toThrow('invalid_canvas_sender')
    expect(view.webContents.close).toHaveBeenCalledOnce()
  })
  it('loads the separate workbench in the same restricted bridge and rejects the legacy frame', async () => {
    const host = {
      once: vi.fn(),
      isDestroyed: () => false,
      webContents: { getZoomFactor: () => 1 },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    }
    const service = new ImageCanvasService(host as unknown as BrowserWindow)
    const fontFamily = 'A "Rounded" 字体'
    await service.open({
      providers: [],
      bounds: { x: 0, y: 0, width: 900, height: 700 },
      theme: 'dark',
      themePreset: 'zen-paper',
      userFontFamily: fontFamily
    })
    const view = mocks.views.at(-1)
    expect(view.webContents.loadFile.mock.calls[0][0]).toContain('image-workbench')
    const appearance = new URLSearchParams(view.webContents.loadFile.mock.calls[0][1].hash)
    expect(appearance.get('fontFamily')).toBe(fontFamily)
    expect(appearance.get('theme')).toBe('dark')
    expect(appearance.get('themePreset')).toBe('zen-paper')
    expect(appearance.get('os')).toBe(
      process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux'
    )
    service.setAppearance({ theme: 'light', themePreset: 'codex', language: 'en-US' })
    expect(view.webContents.send).toHaveBeenCalledWith(channels.appearance, {
      theme: 'light',
      themePreset: 'codex',
      language: 'en-US',
      userFontFamily: ''
    })
    expect(view.webContents.loadFile).toHaveBeenCalledTimes(1)
    const handler = mocks.handlers.get(channels.catalog)!
    const frame = view.webContents.mainFrame
    expect(await handler({ sender: view.webContents, senderFrame: frame })).toEqual([])
    frame.url = frame.url.replace('image-workbench', 'image-canvas')
    expect(() => handler({ sender: view.webContents, senderFrame: frame })).toThrow('invalid_canvas_sender')
    frame.url = frame.url.replace('image-canvas', 'image-workbench')
    await service.close()
  })
  it('exposes visionCatalog independently of image models/bootstrap and enforces sender/input validation on vision IPC', async () => {
    const host = {
      once: vi.fn(),
      isDestroyed: () => false,
      webContents: { getZoomFactor: () => 1 },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    }
    const service = new ImageCanvasService(host as unknown as BrowserWindow)
    const pureVisionProvider = {
      id: 'bailian',
      name: 'Bailian Vision',
      apiHost: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'secret-bailian-key',
      models: [],
      visionModels: [{ id: 'qwen3-vl-plus', name: 'Qwen3-VL Plus', protocol: 'chat' as const }]
    }
    expect(
      await service.open({ providers: [pureVisionProvider], bounds: { x: 0, y: 0, width: 640, height: 480 } })
    ).toEqual({ ok: true })
    const view = mocks.views.at(-1)
    const sender = { sender: view.webContents, senderFrame: view.webContents.mainFrame }

    const visionCatalogHandler = mocks.handlers.get(channels.visionCatalog)!
    const analyzeHandler = mocks.handlers.get(channels.analyzeElements)!
    const cancelHandler = mocks.handlers.get(channels.cancelAnalyzeElements)!

    for (const invoke of [visionCatalogHandler, analyzeHandler, cancelHandler]) {
      expect(() => invoke({ ...sender, senderFrame: {} })).toThrow('invalid_canvas_sender')
      expect(() => invoke({ ...sender, sender: {} })).toThrow('invalid_canvas_sender')
    }

    const visionCatalog = await visionCatalogHandler(sender)
    expect(visionCatalog).toEqual([
      {
        id: 'bailian',
        name: 'Bailian Vision',
        visionModels: [{ id: 'qwen3-vl-plus', name: 'Qwen3-VL Plus', protocol: 'chat' }]
      }
    ])
    expect(JSON.stringify(visionCatalog)).not.toContain('secret-bailian-key')
    expect(JSON.stringify(visionCatalog)).not.toContain('dashscope.aliyuncs.com')

    await expect(analyzeHandler(sender, { providerId: 'bailian' })).rejects.toThrow('vision_invalid_request')
    await expect(
      analyzeHandler(sender, {
        providerId: 'bailian',
        modelId: 'missing-model',
        assetId: '12345678-1234-1234-1234-123456789abc'
      })
    ).rejects.toThrow('vision_model_unavailable')
    expect(() => cancelHandler(sender, 12345)).toThrow('vision_invalid_request')
    expect(() => cancelHandler(sender, 'req-1')).not.toThrow()

    expect(() =>
      service.sync([
        {
          ...pureVisionProvider,
          visionModels: [{ id: 'bad', name: 'Bad', protocol: 'openai' as unknown as 'chat' }]
        }
      ])
    ).toThrow('invalid_provider')

    await service.close()
  })

  it('enforces sender/frame auth, requestId validation, duplicate rejection, and cross-workbench cancel isolation for prompt enhancement', async () => {
    const { net } = await import('electron')
    const fetchMock = vi.mocked(net.fetch)
    fetchMock.mockReset()

    const host = {
      once: vi.fn(),
      isDestroyed: () => false,
      webContents: { getZoomFactor: () => 1 },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    }
    const service = new ImageCanvasService(host as unknown as BrowserWindow)
    const directProvider = {
      id: 'zhipu-test',
      name: 'Zhipu Test',
      apiHost: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'sk-test-zhipu',
      models: [],
      visionModels: [{ id: 'glm-4.6v-flash', name: 'GLM-4.6V Flash', protocol: 'chat' as const }]
    }
    expect(
      await service.open({ providers: [directProvider], bounds: { x: 0, y: 0, width: 640, height: 480 } })
    ).toEqual({ ok: true })
    const view = mocks.views.at(-1)
    const sender = { sender: view.webContents, senderFrame: view.webContents.mainFrame }

    const enhanceHandler = mocks.handlers.get(channels.enhancePrompt)!
    const cancelEnhanceHandler = mocks.handlers.get(channels.cancelEnhancePrompt)!

    // Unauthorized sender & sub-frame must be rejected
    for (const invoke of [enhanceHandler, cancelEnhanceHandler]) {
      expect(() => invoke({ ...sender, senderFrame: {} }, {})).toThrow('invalid_canvas_sender')
      expect(() => invoke({ ...sender, sender: {} }, {})).toThrow('invalid_canvas_sender')
    }

    // Missing / invalid requestId rejected
    await expect(enhanceHandler(sender, { media: 'image', prompt: 'cat' })).rejects.toThrow('vision_invalid_request')
    await expect(
      enhanceHandler(sender, { requestId: 'bad id with spaces', media: 'image', prompt: 'cat' })
    ).rejects.toThrow('vision_invalid_request')
    expect(() => cancelEnhanceHandler(sender, undefined)).toThrow('vision_invalid_request')
    expect(() => cancelEnhanceHandler(sender, '')).toThrow('vision_invalid_request')

    // Start two concurrent requests (A from image workbench, B from video workbench)
    const resolvers: Array<(res: Response) => void> = []
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          resolvers.push(resolve)
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('aborted', 'AbortError'))
            },
            { once: true }
          )
        })
    )

    const reqA = enhanceHandler(sender, {
      requestId: 'req-image-a',
      media: 'image',
      prompt: 'orange cat',
      confirmThirdParty: true
    })
    await vi.waitFor(() => {
      expect(resolvers.length).toBe(1)
    })

    // Duplicate in-flight requestId must be rejected
    await expect(
      enhanceHandler(sender, {
        requestId: 'req-image-a',
        media: 'image',
        prompt: 'duplicate',
        confirmThirdParty: true
      })
    ).rejects.toThrow('request_id_conflict')

    const reqB = enhanceHandler(sender, {
      requestId: 'req-video-b',
      media: 'video',
      prompt: 'ocean waves',
      durationSeconds: 5,
      confirmThirdParty: true
    })
    await vi.waitFor(() => {
      expect(resolvers.length).toBe(2)
    })

    // Cancelling A must NOT affect B
    cancelEnhanceHandler(sender, 'req-image-a')
    await expect(reqA).rejects.toThrow('vision_request_cancelled')

    resolvers[1](
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: '{"prompt":"Smooth aerial glide over ocean waves."}' } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const resB = await reqB
    expect(resB.requestId).toBe('req-video-b')
    expect(resB.mode).toBe('text2video')
    expect(resB.prompt).toBe('Smooth aerial glide over ocean waves.')

    await service.close()
  })

  it('enforces strengthened S1 dual permission handlers, blocks unauthorized audio IPC, and revokes grants on hide/sync/close', async () => {
    const host = {
      once: vi.fn(),
      isDestroyed: () => false,
      webContents: { getZoomFactor: () => 1 },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    }
    const service = new ImageCanvasService(host as unknown as BrowserWindow)
    const managedProvider = {
      id: 'zen',
      name: 'Zen Managed',
      apiHost: 'https://zenai.925636.xyz',
      apiKey: 'sk-managed-voice-secret',
      models: [{ id: 'image', name: 'Image', protocol: 'openai' as const }]
    }
    expect(await service.open({ providers: [managedProvider], bounds: { x: 0, y: 0, width: 640, height: 480 } })).toEqual({
      ok: true
    })
    const view = mocks.views.at(-1)
    const sender = { sender: view.webContents, senderFrame: view.webContents.mainFrame }
    const pageUrl = view.webContents.mainFrame.url

    const reqPerm = mocks.permissionRequestHandler as (
      wc: unknown,
      permission: string,
      cb: (allowed: boolean) => void,
      details?: Record<string, unknown>
    ) => void
    const checkPerm = mocks.permissionCheckHandler as (
      wc: unknown,
      permission: string,
      origin: string,
      details?: Record<string, unknown>
    ) => boolean

    const askReq = (wc: unknown, permission: string, details?: Record<string, unknown>) => {
      let granted = false
      reqPerm(wc, permission, (ok) => {
        granted = ok
      }, details)
      return granted
    }

    // 1. Capabilities never leak apiKey or apiHost
    const capsHandler = mocks.handlers.get(channels.audioCapabilities)!
    const caps = await capsHandler(sender)
    expect(caps.streamingEnabled).toBe(true)
    expect(JSON.stringify(caps)).not.toContain('sk-managed-voice-secret')
    expect(JSON.stringify(caps)).not.toContain('zenai.925636.xyz')

    // 2. While view is hidden (setVisible(false)), permission request is denied and no grant is issued
    const micPermHandler = mocks.handlers.get(channels.audioRequestMicPermission)!
    expect(await micPermHandler(sender)).toBe('denied')
    expect(askReq(view.webContents, 'media', { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: true })).toBe(false)
    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(false)

    // 3. Make view visible and request mic grant -> ONLY exact audio on local main frame is allowed
    service.setVisible(true)
    expect(await micPermHandler(sender)).toBe('granted')
    expect(askReq(view.webContents, 'media', { mediaTypes: ['audio'], requestingUrl: pageUrl + '#theme=dark', isMainFrame: true })).toBe(true)
    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(true)

    // 4. Reject video, audio+video, unknown, empty, non-media, subframe, external URL, foreign webContents, non-file origin
    expect(askReq(view.webContents, 'media', { mediaTypes: ['video'], requestingUrl: pageUrl, isMainFrame: true })).toBe(false)
    expect(askReq(view.webContents, 'media', { mediaTypes: ['audio', 'video'], requestingUrl: pageUrl, isMainFrame: true })).toBe(false)
    expect(askReq(view.webContents, 'media', { mediaTypes: [], requestingUrl: pageUrl, isMainFrame: true })).toBe(false)
    expect(askReq(view.webContents, 'media', { mediaTypes: ['audio'], requestingUrl: '', isMainFrame: true })).toBe(false)
    expect(askReq(view.webContents, 'media', { mediaTypes: ['audio'], requestingUrl: 'https://evil.example/', isMainFrame: true })).toBe(false)
    expect(askReq(view.webContents, 'media', { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: false })).toBe(false)
    expect(askReq({}, 'media', { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: true })).toBe(false)
    expect(askReq(view.webContents, 'geolocation', { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: true })).toBe(false)

    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'video', isMainFrame: true })).toBe(false)
    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'unknown', isMainFrame: true })).toBe(false)
    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'audio', isMainFrame: false })).toBe(false)
    expect(checkPerm(view.webContents, 'media', 'https://evil.example', { mediaType: 'audio', isMainFrame: true })).toBe(false)
    expect(checkPerm({}, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(false)

    // 5. Unauthorized IPC sender blocked (invoke + ipcMain.on chunk)
    const startHandler = mocks.handlers.get(channels.audioStreamStart)!
    expect(() => startHandler({ sender: {}, senderFrame: {} }, { sessionId: '11111111-1111-4111-8111-111111111111' })).toThrow(
      'invalid_canvas_sender'
    )
    const chunkListener = mocks.listeners.get(channels.audioStreamChunk)!
    expect(() => chunkListener({ sender: {}, senderFrame: {} })).not.toThrow()

    // 6. setVisible(false) immediately revokes grant
    service.setVisible(false)
    expect(askReq(view.webContents, 'media', { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: true })).toBe(false)
    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(false)

    // 7. Re-grant, then sync() immediately revokes grant
    service.setVisible(true)
    expect(await micPermHandler(sender)).toBe('granted')
    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(true)
    service.sync([managedProvider])
    expect(checkPerm(view.webContents, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(false)

    await service.close()
  })

  it('opens isolated native cross-monitor floating image viewer windows with pin/maximize/appearance sync', async () => {
    mocks.viewerWindows.length = 0
    let onMainClosed: (() => void) | undefined
    const mainWin = {
      isDestroyed: () => false,
      getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }),
      once: vi.fn((event: string, cb: () => void) => {
        if (event === 'closed') onMainClosed = cb
      }),
      webContents: { getZoomFactor: () => 1, send: vi.fn() },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    } as unknown as BrowserWindow

    const service = new ImageCanvasService(mainWin)
    await service.open({
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      providers: [],
      theme: 'dark',
      themePreset: 'codex',
      language: 'zh-CN'
    })
    const view = mocks.views.at(-1)
    const canvasSender = { sender: view.webContents, senderFrame: view.webContents.mainFrame }
    const validPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='

    const openViewer = mocks.handlers.get(channels.openImageViewer)!
    // Reject non-data URLs (e.g., remote https or SVG)
    await expect(openViewer(canvasSender, { src: 'https://evil.example/a.png', title: 'Evil' })).rejects.toThrow()
    await expect(openViewer(canvasSender, { src: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', title: 'SVG' })).rejects.toThrow()

    // Open a valid native floating viewer window
    expect(await openViewer(canvasSender, { src: validPng, title: '参考图 1' })).toBe(true)
    expect(mocks.viewerWindows).toHaveLength(1)
    const viewerWin = mocks.viewerWindows[0]
    expect(viewerWin.options.frame).toBe(false)
    expect(viewerWin.options.resizable).toBe(true)
    expect(viewerWin.options.webPreferences.sandbox).toBe(true)
    expect(viewerWin.options.webPreferences.contextIsolation).toBe(true)
    expect(viewerWin.options.webPreferences.nodeIntegration).toBe(false)
    expect(viewerWin.show).toHaveBeenCalled()

    const viewerSender = { sender: viewerWin.webContents, senderFrame: viewerWin.webContents.mainFrame }
    const getPayload = mocks.handlers.get(channels.viewerGetPayload)!
    const setPin = mocks.handlers.get(channels.viewerSetAlwaysOnTop)!
    const toggleMax = mocks.handlers.get(channels.viewerToggleMaximize)!

    // Viewer can read its own payload, toggle alwaysOnTop & maximize; workbench view cannot spoof viewer IPC
    expect(() => getPayload(canvasSender)).toThrow('invalid_canvas_sender')
    expect(getPayload(viewerSender)).toEqual({ src: validPng, title: '参考图 1', alwaysOnTop: false })
    expect(viewerWin.webContents.send).toHaveBeenCalledWith(channels.viewerPayload, {
      src: validPng,
      title: '参考图 1',
      alwaysOnTop: false
    })

    // Windows drive-letter casing & app.asar.unpacked equivalence must still authorize viewer IPC
    const originalUrl = viewerWin.webContents.mainFrame.url
    if (process.platform === 'win32') {
      viewerWin.webContents.mainFrame.url = originalUrl.replace(
        /^file:\/\/\/([a-z]):/i,
        (_, drive: string) => `file:///${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}:`
      )
      expect(getPayload(viewerSender)).toEqual({ src: validPng, title: '参考图 1', alwaysOnTop: false })
    }
    viewerWin.webContents.mainFrame.url = originalUrl.replace('/resources/', '/app.asar.unpacked/resources/')
    // Only app.asar <-> app.asar.unpacked equivalence is allowed; arbitrary path injection still rejected
    expect(() => getPayload(viewerSender)).toThrow('invalid_canvas_sender')
    viewerWin.webContents.mainFrame.url = originalUrl

    expect(setPin(viewerSender, true)).toBe(true)
    expect(viewerWin.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating')
    expect(toggleMax(viewerSender)).toBe(true)
    expect(viewerWin.maximize).toHaveBeenCalledOnce()

    // Local raster reference image with mismatched extension/MIME (e.g. PNG bytes labelled as image/jpeg) is normalized safely
    const pngBase64 = validPng.slice('data:image/png;base64,'.length)
    expect(await openViewer(canvasSender, { src: `data:image/jpeg;base64,${pngBase64}`, title: '参考图 2' })).toBe(true)
    const viewerWin2 = mocks.viewerWindows[1]
    expect(getPayload({ sender: viewerWin2.webContents, senderFrame: viewerWin2.webContents.mainFrame })).toEqual({
      src: validPng,
      title: '参考图 2',
      alwaysOnTop: false
    })

    // Appearance sync propagates to open floating viewer windows
    service.setAppearance({ theme: 'light', themePreset: 'zen-paper', language: 'en-US' })
    expect(viewerWin.webContents.send).toHaveBeenCalledWith(
      channels.appearance,
      expect.objectContaining({ theme: 'light', themePreset: 'zen-paper', language: 'en-US' })
    )

    // Closing the main window cleans up all open floating viewer windows
    onMainClosed?.()
    expect(viewerWin.close).toHaveBeenCalledOnce()
    expect(viewerWin2.close).toHaveBeenCalledOnce()
  })
})
