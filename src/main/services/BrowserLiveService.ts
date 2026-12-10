import { randomUUID } from 'node:crypto'

import { loggerService } from '@logger'
import { DEFAULT_BROWSER_VIEWPORT } from '@main/mcpServers/browser/constants'
import type { CdpBrowserController } from '@main/mcpServers/browser/controller'
import type { BrowserLiveObservation, BrowserLiveWindow } from '@main/mcpServers/browser/types'
import type {
  BrowserLiveFrame,
  BrowserLiveInput,
  BrowserLiveNavigation,
  BrowserLivePageScroll,
  BrowserLiveScrollRequest,
  BrowserLiveState,
  BrowserLiveStep,
  BrowserLiveViewport
} from '@shared/browserLive'
import { IpcChannel } from '@shared/IpcChannel'
import { BrowserWindow, type MouseInputEvent, type WebContents } from 'electron'

import { readPageScroll } from './browserLiveScroll'

const logger = loggerService.withContext('BrowserLiveService')
const CDP_INTERVAL_MS = 110
const CAPTURE_INTERVAL_MS = 200
const CAPTURE_TIMEOUT_MS = 1_500
const CDP_FRAME_TIMEOUT_MS = 1_000
const MAX_HANDOFF_CAPTURE_FAILURES = 8
const MAX_STEPS = 30
const PAGE_SCROLL_WORLD = 1001

type Controller = Pick<
  CdpBrowserController,
  | 'observeLive'
  | 'getLiveWindows'
  | 'setLiveHostAvailable'
  | 'setLiveSubscribed'
  | 'setLiveViewport'
  | 'enterManualControl'
  | 'completeUserHandoff'
  | 'setWindowPoppedOut'
  | 'navigateHistory'
  | 'switchTab'
  | 'closeTab'
>

type LiveStream = {
  contents: WebContents
  tabId: string
  cdp: boolean
  viewportVersion: number
  documentChanged: () => void
  stop: () => void
}

type LiveViewport = {
  version: number
  size?: BrowserLiveViewport
  contents?: WebContents
  tabId?: string | null
  poppedOut?: boolean
}

type MouseButton = NonNullable<MouseInputEvent['button']>

type Entry = {
  controller: Controller
  unobserve: () => void
  privateMode?: boolean
  steps: BrowserLiveStep[]
  appliedViewport?: BrowserLiveViewport
  liveViewport?: LiveViewport
  pressedButtons: Map<MouseButton, WebContents>
  activeClicks: Map<boolean, number>
  stream?: LiveStream
}

export class BrowserLiveService {
  private readonly entries = new Map<string, Entry>()
  private readonly subscriptions = new Set<string>()
  private readonly viewports = new Map<string, BrowserLiveViewport>()
  private viewportVersion = 0
  private renderer?: WebContents
  private rendererAvailable = false
  private closed = false

  constructor(
    private readonly sendState = (state: BrowserLiveState) =>
      this.broadcast(IpcChannel.BrowserLive_StateChanged, state),
    private readonly sendFrame = (frame: BrowserLiveFrame) => this.broadcast(IpcChannel.BrowserLive_Frame, frame)
  ) {}

  bindRenderer(contents: WebContents) {
    if (this.closed || this.renderer === contents) return
    this.unsubscribeAll()
    this.renderer = contents
    this.setRendererAvailable(!contents.isDestroyed())
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument && this.renderer === contents) this.setRendererAvailable(false)
    })
    contents.on('did-finish-load', () => {
      if (this.renderer === contents && !contents.isDestroyed()) this.setRendererAvailable(true)
    })
    contents.once('destroyed', () => {
      if (this.renderer !== contents) return
      this.renderer = undefined
      this.setRendererAvailable(false)
    })
    contents.on('render-process-gone', () => {
      if (this.renderer === contents) this.setRendererAvailable(false)
    })
  }

  private setRendererAvailable(available: boolean) {
    this.rendererAvailable = available
    if (!available) this.unsubscribeAll()
    for (const { controller } of this.entries.values()) controller.setLiveHostAvailable(available)
  }

  private broadcast(channel: IpcChannel, value: BrowserLiveState | BrowserLiveFrame) {
    const renderer = this.renderer
    if (this.rendererAvailable && renderer && !renderer.isDestroyed()) renderer.send(channel, value)
  }

  register(sessionId: string, controller: Controller): () => void {
    if (this.closed) return () => {}
    const prior = this.entries.get(sessionId)
    if (prior) this.remove(prior, prior.controller !== controller)
    const viewport = this.viewports.get(sessionId)
    if (viewport) controller.setLiveViewport(viewport)
    const entry: Entry = {
      controller,
      appliedViewport: viewport,
      steps: [],
      pressedButtons: new Map(),
      activeClicks: new Map(),
      unobserve: controller.observeLive((event) => this.observe(sessionId, entry, event))
    }
    this.entries.set(sessionId, entry)
    controller.setLiveHostAvailable(this.rendererAvailable && this.renderer?.isDestroyed() === false)
    controller.setLiveSubscribed(this.subscriptions.has(sessionId))
    this.update(sessionId, entry)
    return () => {
      if (this.entries.get(sessionId) !== entry) return
      this.entries.delete(sessionId)
      this.viewports.delete(sessionId)
      this.remove(entry)
      this.sendState(this.getState(sessionId))
    }
  }

  getState(sessionId: string): BrowserLiveState {
    const entry = this.entries.get(sessionId)
    const windows = entry?.controller.getLiveWindows() ?? []
    const active = this.activeWindow(entry, windows)
    return {
      sessionId,
      mode: active?.poppedOut
        ? 'popped-out'
        : active?.handoff
          ? 'handoff'
          : active?.manual
            ? 'manual'
            : active?.tabId
              ? 'automating'
              : 'idle',
      tabs: windows.flatMap((window) => window.tabs),
      activeTabId: active?.tabId ?? null,
      viewport: active?.viewport ?? { ...(this.viewports.get(sessionId) ?? DEFAULT_BROWSER_VIEWPORT) },
      viewportVersion: entry?.liveViewport?.version ?? this.viewportVersion,
      handoff: active?.handoff ?? null,
      steps: entry ? [...entry.steps] : []
    }
  }

  subscribe(sessionId: string): BrowserLiveState {
    if (this.closed) return this.getState(sessionId)
    this.subscriptions.add(sessionId)
    const entry = this.entries.get(sessionId)
    if (entry) {
      entry.controller.setLiveSubscribed(true)
      this.update(sessionId, entry)
    }
    return this.getState(sessionId)
  }

  unsubscribe(sessionId: string): void {
    if (!this.subscriptions.delete(sessionId)) return
    const entry = this.entries.get(sessionId)
    if (!entry) return
    this.releasePressedButtons(entry)
    this.stopStream(entry)
    entry.controller.setLiveSubscribed(false)
  }

  unsubscribeAll(): void {
    for (const sessionId of this.subscriptions) this.unsubscribe(sessionId)
  }

  setViewport(sessionId: string, viewport: BrowserLiveViewport): boolean {
    if (this.closed) return false
    const { width, height } = viewport
    const current = this.viewports.get(sessionId)
    if (current?.width === width && current.height === height) return true

    this.viewports.set(sessionId, { width, height })
    const entry = this.entries.get(sessionId)
    if (entry && !this.activeWindow(entry)?.poppedOut) this.applyViewport(sessionId, entry)
    return true
  }

  private applyViewport(sessionId: string, entry: Entry) {
    const viewport = this.viewports.get(sessionId)
    if (!viewport || entry.appliedViewport === viewport) return
    // Resizing can synchronously notify the observer.
    entry.appliedViewport = viewport
    if (!sameViewport(entry.liveViewport?.size, viewport)) this.releasePressedButtons(entry)
    entry.controller.setLiveViewport(viewport)
  }

  shutdown(): void {
    this.closed = true
    this.renderer = undefined
    this.rendererAvailable = false
    this.subscriptions.clear()
    this.viewports.clear()
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of entries) this.remove(entry)
  }

  async pageScroll(sessionId: string, request: BrowserLiveScrollRequest): Promise<BrowserLivePageScroll | null> {
    const entry = this.entries.get(sessionId)
    const window = this.activeWindow(entry)
    const contents = window?.contents
    if (
      !this.subscriptions.has(sessionId) ||
      !entry ||
      !window ||
      !contents ||
      contents.isDestroyed() ||
      window.poppedOut ||
      window.manual ||
      window.handoff ||
      request.tabId !== window.tabId ||
      request.viewportVersion !== entry.liveViewport?.version
    )
      return null

    const position = entry.activeClicks.has(window.privateMode) ? undefined : request.position
    try {
      const scroll = await contents.executeJavaScriptInIsolatedWorld(PAGE_SCROLL_WORLD, [
        {
          code: `(${readPageScroll})(${JSON.stringify({ point: request.point, targetId: request.targetId, position })})`
        }
      ])
      return this.subscriptions.has(sessionId) &&
        this.entries.get(sessionId) === entry &&
        entry.liveViewport?.version === request.viewportVersion
        ? scroll
        : null
    } catch {
      return null
    }
  }

  async sendInput(sessionId: string, input: BrowserLiveInput): Promise<boolean> {
    const entry = this.entries.get(sessionId)
    const window = this.activeWindow(entry)
    const contents = window?.contents
    if (
      !this.subscriptions.has(sessionId) ||
      !entry ||
      !window ||
      !contents ||
      contents.isDestroyed() ||
      window.poppedOut ||
      !input.tabId ||
      input.tabId !== window.tabId
    )
      return false

    const { type, modifiers } = input
    const underUserControl = window.manual || window.handoff?.tabId === window.tabId
    if (
      !underUserControl &&
      (type !== 'mouseWheel' || window.handoff || modifiers?.length || entry.activeClicks.has(window.privateMode))
    )
      return false

    try {
      if (type === 'insertText') {
        await contents.insertText(input.text)
      } else if ('keyCode' in input) {
        contents.sendInputEvent({ type: input.type, keyCode: input.keyCode, modifiers })
      } else {
        if (
          !entry.liveViewport ||
          input.viewportVersion !== entry.liveViewport.version ||
          !sameViewport(input.viewport, window.viewport)
        )
          return false
        const x = viewportPixel(input.nx, window.viewport.width)
        const y = viewportPixel(input.ny, window.viewport.height)
        if (type === 'mouseWheel') {
          contents.sendInputEvent({ type, x, y, modifiers, deltaX: input.deltaX, deltaY: input.deltaY })
        } else if (type === 'mouseMove') {
          const buttonModifier = input.button ? (`${input.button}ButtonDown` as const) : undefined
          const moveModifiers = buttonModifier
            ? ([...(modifiers ?? []), buttonModifier] as Parameters<WebContents['sendInputEvent']>[0]['modifiers'])
            : modifiers
          contents.sendInputEvent({
            type,
            x,
            y,
            modifiers: moveModifiers,
            ...(input.button ? { button: input.button } : {})
          })
        } else {
          const button = input.button ?? 'left'
          if (type === 'mouseUp' && entry.pressedButtons.get(button) !== contents) return false
          contents.sendInputEvent({
            type: input.type,
            x,
            y,
            modifiers,
            button,
            clickCount: input.clickCount ?? 1
          })
          if (type === 'mouseDown') entry.pressedButtons.set(button, contents)
          else entry.pressedButtons.delete(button)
        }
      }
      return true
    } catch {
      logger.debug('Browser live input could not be delivered')
      return false
    }
  }

  private releasePressedButtons(entry: Entry) {
    const presses = [...entry.pressedButtons]
    entry.pressedButtons.clear()
    for (const [button, contents] of presses) {
      if (contents.isDestroyed()) continue
      try {
        // A mouse-up alone can activate the captured element. Leave the page before resetting the button.
        contents.sendInputEvent({ type: 'mouseLeave', x: -1, y: -1 })
        contents.sendInputEvent({ type: 'mouseUp', button, x: -1, y: -1, clickCount: 0 })
      } catch {
        logger.debug('Browser live mouse press could not be released')
      }
    }
  }

  async switchTab(sessionId: string, tabId: string): Promise<boolean> {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    const windows = entry.controller.getLiveWindows()
    const active = this.activeWindow(entry, windows)
    const target = windows.find((window) => window.tabs.some((tab) => tab.id === tabId))
    if (!target) return false
    if ((active?.manual || active?.handoff) && target !== active) return false
    entry.privateMode = target.privateMode
    await entry.controller.switchTab(target.privateMode, tabId)
    return true
  }

  async closeTab(sessionId: string, tabId: string): Promise<boolean> {
    const entry = this.entries.get(sessionId)
    if (!entry || !this.subscriptions.has(sessionId)) return false
    const target = entry.controller.getLiveWindows().find((window) => window.tabs.some((tab) => tab.id === tabId))
    if (!target) return false
    if (target.tabId === tabId && this.activeWindow(entry)?.contents === target.contents)
      this.releasePressedButtons(entry)
    await entry.controller.closeTab(target.privateMode, tabId)
    return true
  }

  navigate(sessionId: string, action: BrowserLiveNavigation): boolean {
    const entry = this.entries.get(sessionId)
    const window = this.activeWindow(entry)
    return Boolean(entry && window && !window.poppedOut && entry.controller.navigateHistory(window.privateMode, action))
  }

  async takeControl(sessionId: string): Promise<boolean> {
    if (!this.subscriptions.has(sessionId)) return false
    const entry = this.entries.get(sessionId)
    const window = this.activeWindow(entry)
    return Boolean(
      entry && window?.tabId && (await entry.controller.enterManualControl(window.privateMode, window.tabId))
    )
  }

  continueHandoff(sessionId: string): boolean {
    const entry = this.entries.get(sessionId)
    const window = this.activeWindow(entry)
    return Boolean(entry && window && entry.controller.completeUserHandoff(window.privateMode))
  }

  setPoppedOut(sessionId: string, poppedOut: boolean): boolean {
    if (!poppedOut && !this.subscriptions.has(sessionId)) return false
    const entry = this.entries.get(sessionId)
    const window = this.activeWindow(entry)
    if (!entry || !window) return false
    const wasPoppedOut = window.poppedOut
    if (!poppedOut) this.applyViewport(sessionId, entry)
    if (!entry.controller.setWindowPoppedOut(window.privateMode, poppedOut)) return false
    if (!poppedOut && wasPoppedOut && this.renderer && !this.renderer.isDestroyed()) {
      BrowserWindow.fromWebContents(this.renderer)?.focus()
    }
    return true
  }

  private activeWindow(
    entry?: Entry,
    windows = entry?.controller.getLiveWindows() ?? []
  ): BrowserLiveWindow | undefined {
    return (
      windows.find((window) => window.handoff || window.manual) ??
      windows.find((window) => window.privateMode === entry?.privateMode && window.tabId) ??
      windows.find((window) => window.tabId)
    )
  }

  private observe(sessionId: string, entry: Entry, event: BrowserLiveObservation) {
    if (this.entries.get(sessionId) !== entry) return
    if (event.step) {
      const { tool, phase, tabId, point } = event.step
      if (tool === 'click' && phase !== 'click') {
        const privateMode = event.privateMode === true
        const count = entry.activeClicks.get(privateMode) ?? 0
        if (phase === 'started') entry.activeClicks.set(privateMode, count + 1)
        else if (count > 1) entry.activeClicks.set(privateMode, count - 1)
        else entry.activeClicks.delete(privateMode)
      }
      entry.steps.push({ id: randomUUID(), at: Date.now(), tool, phase, tabId, point })
      if (entry.steps.length > MAX_STEPS) entry.steps.shift()
      entry.privateMode = event.privateMode
    }
    this.update(sessionId, entry, event.navigatedTabId)
  }

  private update(sessionId: string, entry: Entry, navigatedTabId?: string) {
    if (!this.activeWindow(entry)?.poppedOut) this.applyViewport(sessionId, entry)
    const window = this.activeWindow(entry)
    const viewportVersion = this.updateViewport(entry, window)
    this.sendState(this.getState(sessionId))
    const { contents, tabId } = window ?? {}
    if (
      !window ||
      !tabId ||
      !contents ||
      contents.isDestroyed() ||
      window.poppedOut ||
      !this.subscriptions.has(sessionId)
    ) {
      this.stopStream(entry)
      return
    }
    const cdp = !window.handoff && !window.manual && contents.debugger.isAttached()
    if (
      entry.stream?.contents === contents &&
      entry.stream.tabId === tabId &&
      entry.stream.cdp === cdp &&
      entry.stream.viewportVersion === viewportVersion
    ) {
      if (navigatedTabId === tabId) entry.stream.documentChanged()
      return
    }
    this.stopStream(entry)
    entry.stream = this.startStream(sessionId, entry, window, contents, tabId, cdp, viewportVersion)
  }

  private updateViewport(entry: Entry, window?: BrowserLiveWindow): number {
    const previous = entry.liveViewport
    if (
      previous &&
      previous.contents === window?.contents &&
      previous.tabId === window?.tabId &&
      previous.poppedOut === window?.poppedOut &&
      sameViewport(previous.size, window?.viewport)
    ) {
      return previous.version
    }
    this.releasePressedButtons(entry)
    entry.liveViewport = {
      version: ++this.viewportVersion,
      size: window && { ...window.viewport },
      contents: window?.contents,
      tabId: window?.tabId,
      poppedOut: window?.poppedOut
    }
    return entry.liveViewport.version
  }

  private stopStream(entry: Entry) {
    const stream = entry.stream
    entry.stream = undefined
    stream?.stop()
  }

  private remove(entry: Entry, restoreNativeHandoff = false) {
    this.releasePressedButtons(entry)
    this.stopStream(entry)
    entry.unobserve()
    entry.controller.setLiveSubscribed(false, restoreNativeHandoff)
    entry.controller.setLiveHostAvailable(false, restoreNativeHandoff)
  }

  private startStream(
    sessionId: string,
    entry: Entry,
    window: BrowserLiveWindow,
    contents: WebContents,
    tabId: string,
    cdp: boolean,
    viewportVersion: number
  ): LiveStream {
    const viewport = { ...window.viewport }
    const abort = new AbortController()
    const { signal } = abort
    const dbg = contents.debugger
    const originalThrottling = contents.getBackgroundThrottling()
    contents.setBackgroundThrottling(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    let firstFrameTimer: ReturnType<typeof setTimeout> | undefined
    let latest: string | undefined
    let casting = false
    let captureFailures = 0
    let documentVersion = 0
    let committedAt = Date.now() / 1000
    const publish = (jpeg: Uint8Array) => {
      if (!signal.aborted && jpeg.byteLength > 0)
        this.sendFrame({ sessionId, tabId, at: Date.now(), viewport, viewportVersion, jpeg })
    }
    const schedule = (next: () => void, ms: number) => {
      if (signal.aborted) return
      timer = setTimeout(next, ms)
      timer.unref()
    }
    const tick = async () => {
      if (signal.aborted || contents.isDestroyed()) return
      const version = documentVersion
      const jpeg = await captureLivePage(contents, signal)
      if (signal.aborted) return
      if (version === documentVersion) {
        if (jpeg?.byteLength) {
          captureFailures = 0
          publish(jpeg)
        } else if (++captureFailures >= MAX_HANDOFF_CAPTURE_FAILURES) {
          const active = this.activeWindow(entry)
          if (active?.tabId === tabId && (active.manual || active.handoff) && this.setPoppedOut(sessionId, true)) return
        }
      }
      schedule(() => void tick(), CAPTURE_INTERVAL_MS)
    }
    const onFrame = (
      _event: unknown,
      method: string,
      params: { sessionId?: number; data?: string; metadata?: { timestamp?: number } }
    ) => {
      if (method !== 'Page.screencastFrame' || typeof params.sessionId !== 'number') return
      void dbg.sendCommand('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined)
      if (!params.data || (params.metadata?.timestamp && params.metadata.timestamp < committedAt)) return
      clearTimeout(firstFrameTimer)
      latest = params.data
      if (timer) return
      schedule(() => {
        timer = undefined
        if (latest) publish(Buffer.from(latest, 'base64'))
        latest = undefined
      }, CDP_INTERVAL_MS)
    }
    const endCast = () => {
      clearTimeout(firstFrameTimer)
      dbg.off('message', onFrame)
      if (casting && dbg.isAttached()) void dbg.sendCommand('Page.stopScreencast').catch(() => undefined)
      casting = false
    }
    const refresh = () => this.update(sessionId, entry)
    dbg.on('detach', refresh)
    const fallbackToCapture = () => {
      if (signal.aborted || !casting) return
      endCast()
      clearTimeout(timer)
      timer = undefined
      void tick()
    }
    const awaitCdpFrame = () => {
      clearTimeout(firstFrameTimer)
      firstFrameTimer = setTimeout(fallbackToCapture, CDP_FRAME_TIMEOUT_MS).unref()
    }
    const start = async () => {
      if (!cdp) return tick()
      casting = true
      dbg.on('message', onFrame)
      awaitCdpFrame()
      try {
        await dbg.sendCommand('Page.startScreencast', {
          format: 'jpeg',
          quality: 70,
          maxWidth: viewport.width,
          maxHeight: viewport.height,
          everyNthFrame: 1
        })
      } catch {
        fallbackToCapture()
      }
    }
    void start()
    return {
      contents,
      tabId,
      cdp,
      viewportVersion,
      documentChanged: () => {
        documentVersion++
        committedAt = Date.now() / 1000
        captureFailures = 0
        if (casting) {
          clearTimeout(timer)
          timer = undefined
          latest = undefined
          awaitCdpFrame()
        }
      },
      stop: () => {
        abort.abort()
        clearTimeout(timer)
        dbg.off('detach', refresh)
        endCast()
        if (!contents.isDestroyed()) contents.setBackgroundThrottling(originalThrottling)
      }
    }
  }
}

function sameViewport(first?: BrowserLiveViewport, second?: BrowserLiveViewport): boolean {
  return first?.width === second?.width && first?.height === second?.height
}

function captureLivePage(contents: WebContents, signal: AbortSignal): Promise<Buffer | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    let finished = false
    const finish = (jpeg?: Buffer) => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      resolve(jpeg)
    }
    const cancel = () => finish()
    const timeout = setTimeout(cancel, CAPTURE_TIMEOUT_MS).unref()
    signal.addEventListener('abort', cancel, { once: true })
    // Electron does not accept a signal here. The stream can stop waiting regardless of native completion.
    void Promise.resolve()
      .then(() => (signal.aborted ? undefined : contents.capturePage(undefined, { stayHidden: true })))
      .then((image) => {
        if (!finished) finish(image && !image.isEmpty() ? image.toJPEG(70) : undefined)
      })
      .catch(cancel)
  })
}

function viewportPixel(normalized: number, extent: number) {
  const clamped = Math.max(0, Math.min(1, normalized))
  return Math.min(extent - 1, Math.floor(clamped * extent))
}

export const browserLiveService = new BrowserLiveService()
