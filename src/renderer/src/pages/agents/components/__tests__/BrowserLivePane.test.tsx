import type { BrowserLiveFrame, BrowserLiveScrollRequest, BrowserLiveState } from '@shared/browserLive'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && 'defaultValue' in params ? String(params.defaultValue) : key
  })
}))

import BrowserLivePane from '../BrowserLivePane'

function makeState(overrides: Partial<BrowserLiveState> = {}): BrowserLiveState {
  return {
    sessionId: 'sess-1',
    mode: 'automating',
    activeTabId: 'tab-1',
    viewport: { width: 1280, height: 800 },
    viewportVersion: 1,
    handoff: null,
    tabs: [
      {
        id: 'tab-1',
        title: 'NAS Admin',
        url: 'https://nas.local/login',
        privateMode: false,
        canGoBack: true,
        canGoForward: false
      },
      {
        id: 'tab-2',
        title: 'Docs',
        url: 'https://docs.example.com',
        privateMode: true,
        canGoBack: false,
        canGoForward: false
      }
    ],
    steps: [
      {
        id: 'step-1',
        tool: 'click',
        phase: 'click',
        at: Date.now(),
        tabId: 'tab-1',
        point: { nx: 0.5, ny: 0.25 }
      }
    ],
    ...overrides
  }
}

describe('BrowserLivePane', () => {
  let drawImageMock: ReturnType<typeof vi.fn>
  let clearRectMock: ReturnType<typeof vi.fn>
  const callbacks = {
    registerFrameHandler: vi.fn(),
    onSetViewport: vi.fn().mockResolvedValue(true),
    onPageScroll: vi.fn().mockResolvedValue(null),
    onSendInput: vi.fn().mockResolvedValue(true),
    onSwitchTab: vi.fn().mockResolvedValue(true),
    onCloseTab: vi.fn().mockResolvedValue(true),
    onNavigate: vi.fn().mockResolvedValue(true),
    onTakeControl: vi.fn().mockResolvedValue(true),
    onContinueHandoff: vi.fn().mockResolvedValue(true),
    onPopOutWindow: vi.fn().mockResolvedValue(true),
    onDockWindow: vi.fn().mockResolvedValue(true),
    onClose: vi.fn()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    callbacks.onPageScroll.mockResolvedValue(null)
    callbacks.onSetViewport.mockResolvedValue(true)
    callbacks.onSendInput.mockResolvedValue(true)
    callbacks.onSwitchTab.mockResolvedValue(true)
    callbacks.onNavigate.mockResolvedValue(true)
    callbacks.onTakeControl.mockResolvedValue(true)
    callbacks.onContinueHandoff.mockResolvedValue(true)
    callbacks.onPopOutWindow.mockResolvedValue(true)
    callbacks.onDockWindow.mockResolvedValue(true)
    drawImageMock = vi.fn()
    clearRectMock = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: drawImageMock,
      clearRect: clearRectMock
    } as unknown as CanvasRenderingContext2D)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function deliverFrame(
    handler: ((frame: BrowserLiveFrame) => void) | null,
    tabId = 'tab-1',
    sessionId = 'sess-1',
    viewport = { width: 1280, height: 800 },
    viewportVersion = 1
  ) {
    const close = vi.fn()
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: viewport.width, height: viewport.height, close } as unknown as ImageBitmap)
    )
    await act(async () => {
      handler?.({
        sessionId,
        tabId,
        at: Date.now(),
        viewport,
        viewportVersion,
        jpeg: new Uint8Array([1, 2, 3])
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    return close
  }

  it('disables the handoff banner pop-out button while an action is pending', () => {
    const state = makeState({ mode: 'handoff' })
    const { rerender } = render(
      <BrowserLivePane sessionId="sess-1" state={state} busyAction="popOutWindow" {...callbacks} />
    )
    const bannerPopOut = screen.getByRole('button', { name: 'browserLive.openLargerWindow' })
    expect(bannerPopOut).toBeDisabled()
    fireEvent.click(bannerPopOut)
    expect(callbacks.onPopOutWindow).not.toHaveBeenCalled()

    rerender(<BrowserLivePane sessionId="sess-1" state={state} busyAction={null} {...callbacks} />)
    expect(bannerPopOut).toBeEnabled()
    fireEvent.click(bannerPopOut)
    expect(callbacks.onPopOutWindow).toHaveBeenCalledTimes(1)
  })

  it('allows two-axis scrolling during automation while blocking clicks and modified gestures', async () => {
    let frameHandler: ((frame: BrowserLiveFrame) => void) | null = null
    render(
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState()}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={(fn) => {
          frameHandler = fn
        }}
      />
    )
    const canvas = screen.getByLabelText('browserLive.viewportAria')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 250,
      right: 400,
      bottom: 250,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })

    fireEvent.wheel(canvas, { clientX: 100, clientY: 50, deltaY: 60 })
    expect(callbacks.onSendInput).not.toHaveBeenCalled()
    await deliverFrame(frameHandler, 'tab-1')

    // Automating mode must NOT forward stray clicks
    fireEvent.mouseDown(canvas, { clientX: 100, clientY: 50, button: 0 })
    fireEvent.wheel(canvas, { clientX: 100, clientY: 50, deltaY: 60, ctrlKey: true })
    expect(callbacks.onSendInput).not.toHaveBeenCalled()
    fireEvent.wheel(canvas, { clientX: 100, clientY: 50, deltaX: 25, deltaY: 60 })
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mouseWheel', viewportVersion: 1, deltaX: -25, deltaY: -60 })
    )
    fireEvent.wheel(canvas, { clientX: 100, clientY: 50, deltaY: 60, shiftKey: true })
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mouseWheel', viewportVersion: 1, deltaX: -60, deltaY: 0, modifiers: undefined })
    )

    // Take control button works
    fireEvent.click(screen.getByRole('button', { name: 'browserLive.takeControl' }))
    expect(callbacks.onTakeControl).toHaveBeenCalledTimes(1)

    // Tab switching works
    fireEvent.click(screen.getByRole('tab', { name: 'Docs' }))
    expect(callbacks.onSwitchTab).toHaveBeenCalledWith('tab-2')

    // Steps footer expands
    fireEvent.click(screen.getByRole('button', { name: /browserLive\.stepsCount/ }))
    expect(screen.getByRole('log', { name: 'browserLive.stepsTitle' })).toBeInTheDocument()
  })

  it('offers an independent close button even for the last tab', () => {
    const state = makeState()
    state.tabs = state.tabs.slice(0, 1)
    render(<BrowserLivePane sessionId="sess-1" state={state} busyAction={null} {...callbacks} />)
    expect(screen.getByRole('tab', { name: 'NAS Admin' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'browserLive.closeTab' }))
    expect(callbacks.onCloseTab).toHaveBeenCalledExactlyOnceWith('tab-1')
    expect(callbacks.onSwitchTab).not.toHaveBeenCalled()
    expect(callbacks.onClose).not.toHaveBeenCalled()
  })

  it('finds the scroll region under the cursor and drags its two axes without sending webpage input', async () => {
    let frameHandler: ((frame: BrowserLiveFrame) => void) | null = null
    const registerFrameHandler = (handler: typeof frameHandler) => {
      frameHandler = handler
    }
    const page = {
      id: 'page',
      x: { offset: 0, range: 600, clientSize: 400 },
      y: { offset: 0, range: 800, clientSize: 200 }
    }
    const table = { ...page, id: 'table', bounds: { left: 0.1, top: 0.2, right: 0.8, bottom: 0.9 } }
    const pageScroll = vi.fn(async ({ point, targetId }: BrowserLiveScrollRequest) =>
      point || targetId === table.id ? [page, table] : [page]
    )
    render(
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState()}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={registerFrameHandler}
        onPageScroll={pageScroll}
      />
    )
    expect(screen.queryByRole('scrollbar')).toBeNull()
    await deliverFrame(frameHandler)
    expect(await screen.findAllByRole('scrollbar')).toHaveLength(2)
    const canvas = screen.getByLabelText('browserLive.viewportAria')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 100, height: 100 } as DOMRect)
    fireEvent(canvas, new MouseEvent('pointermove', { clientX: 50, clientY: 40, bubbles: true }))
    await waitFor(() => expect(screen.getAllByRole('scrollbar')).toHaveLength(4))
    const horizontal = screen.getAllByRole('scrollbar', { name: 'browserLive.scrollHorizontal' })[1]
    const vertical = screen.getAllByRole('scrollbar', { name: 'browserLive.scrollVertical' })[1]

    for (const [thumb, axis] of [
      [horizontal, 'x'],
      [vertical, 'y']
    ] as const) {
      vi.spyOn(thumb.parentElement!, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 100 } as DOMRect)
      vi.spyOn(thumb, 'getBoundingClientRect').mockReturnValue({ width: 20, height: 20 } as DOMRect)
      thumb.setPointerCapture = vi.fn()
      const pointer = (type: string, travel: number, buttons: number) => {
        const event = new MouseEvent(type, {
          bubbles: true,
          clientX: axis === 'x' ? travel : 0,
          clientY: axis === 'y' ? travel : 0,
          buttons
        })
        Object.defineProperty(event, 'pointerId', { value: 1 })
        fireEvent(thumb, event)
      }
      pageScroll.mockClear()
      pointer('pointerdown', 0, 1)
      pointer('pointerup', 0, 0)
      expect(pageScroll).not.toHaveBeenCalled()
      pointer('pointerdown', 0, 1)
      pointer('pointermove', 40, 1)
      pointer('pointerup', 40, 0)
      await waitFor(() =>
        expect(pageScroll).toHaveBeenCalledWith({
          tabId: 'tab-1',
          viewportVersion: 1,
          point: { nx: 0.5, ny: 0.4 },
          targetId: 'table',
          position: { axis, fraction: 0.5 }
        })
      )
    }
    fireEvent.mouseDown(canvas, { button: 0 })
    fireEvent.keyDown(canvas, { key: 'Enter' })
    expect(callbacks.onSendInput).not.toHaveBeenCalled()
  })

  it('invalidates in-flight decode across tab switch AND pop-out/re-dock and blocks input before first frame', async () => {
    let frameHandler: ((frame: BrowserLiveFrame) => void) | null = null
    let resolveBitmap!: (bitmap: ImageBitmap) => void
    const closeBitmap = vi.fn()
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(
        () =>
          new Promise<ImageBitmap>((resolve) => {
            resolveBitmap = resolve
          })
      )
    )

    const { rerender } = render(
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState({ mode: 'handoff', activeTabId: 'tab-1' })}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={(fn) => {
          frameHandler = fn
        }}
      />
    )

    // Input MUST be blocked before first frame is drawn
    const canvasBefore = screen.getByLabelText('browserLive.viewportAria')
    vi.spyOn(canvasBefore, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 250,
      right: 400,
      bottom: 250,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })
    fireEvent.mouseDown(canvasBefore, { clientX: 100, clientY: 50, button: 0 })
    expect(callbacks.onSendInput).not.toHaveBeenCalled()

    // Start decoding a frame, then pop out window before decode resolves
    act(() => {
      frameHandler?.({
        sessionId: 'sess-1',
        tabId: 'tab-1',
        at: 100,
        viewport: { width: 1280, height: 800 },
        viewportVersion: 1,
        jpeg: new Uint8Array([1, 2, 3])
      })
    })

    rerender(
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState({ mode: 'popped-out', activeTabId: 'tab-1' })}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={(fn) => {
          frameHandler = fn
        }}
      />
    )

    // Decode finishes while popped out -> must NOT draw or mark hasFrame
    await act(async () => {
      resolveBitmap({ width: 1280, height: 800, close: closeBitmap } as unknown as ImageBitmap)
      await Promise.resolve()
    })
    expect(drawImageMock).not.toHaveBeenCalled()
    expect(closeBitmap).toHaveBeenCalledTimes(1)

    // Re-dock -> connectingStream overlay must still be visible until a fresh frame arrives
    rerender(
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState({ mode: 'handoff', activeTabId: 'tab-1' })}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={(fn) => {
          frameHandler = fn
        }}
      />
    )
    expect(screen.getByText('browserLive.connectingStream')).toBeInTheDocument()
  })

  it('forwards tabId-bound input, Enter char sequence, drag blur/buttons cancel, wheel scaling, IME text, and keyboard entry/exit', async () => {
    let frameHandler: ((frame: BrowserLiveFrame) => void) | null = null
    const handoffState = makeState({
      mode: 'handoff',
      handoff: { tabId: 'tab-1', reason: 'login_required', since: 100 }
    })
    render(
      <BrowserLivePane
        sessionId="sess-1"
        state={handoffState}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={(fn) => {
          frameHandler = fn
        }}
      />
    )

    // Deliver first frame so canAcceptInput becomes true
    await deliverFrame(frameHandler, 'tab-1')

    const canvas = screen.getByLabelText('browserLive.viewportAria')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      top: 20,
      width: 400,
      height: 250,
      right: 410,
      bottom: 270,
      x: 10,
      y: 20,
      toJSON: () => ({})
    })

    // Drag with buttons=1 moves, then buttons=0 ends drag cleanly instead of sending stuck drag move
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => {
      now += 50
      return now
    })
    fireEvent.mouseDown(canvas, { clientX: 210, clientY: 145, button: 0, detail: 1 })
    expect(callbacks.onSendInput).toHaveBeenCalledWith({
      tabId: 'tab-1',
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1,
      type: 'mouseDown',
      nx: 0.5,
      ny: 0.5,
      button: 'left',
      clickCount: 1,
      modifiers: undefined
    })

    fireEvent.mouseMove(window, { clientX: 310, clientY: 145, buttons: 1 })
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1,
      type: 'mouseMove',
      nx: 0.75,
      ny: 0.5,
      button: 'left',
      modifiers: undefined
    })

    // Return with buttons=0 (released outside window) -> sends mouseUp and clears drag
    fireEvent.mouseMove(window, { clientX: 350, clientY: 145, buttons: 0 })
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1,
      type: 'mouseUp',
      nx: 0.85,
      ny: 0.5,
      button: 'left',
      clickCount: 1,
      modifiers: undefined
    })

    // Drag cancelled on window blur
    fireEvent.mouseDown(canvas, { clientX: 210, clientY: 145, button: 0, detail: 1 })
    fireEvent.blur(window)
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1,
      type: 'mouseUp',
      nx: 0.5,
      ny: 0.5,
      button: 'left',
      clickCount: 1,
      modifiers: undefined
    })

    // Wheel line mode (deltaMode=1 -> *40px) and page mode (deltaMode=2 -> *800px)
    fireEvent.wheel(canvas, { clientX: 210, clientY: 145, deltaX: 0, deltaY: 3, deltaMode: 1 })
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1,
      type: 'mouseWheel',
      nx: 0.5,
      ny: 0.5,
      deltaX: -0,
      deltaY: -120,
      modifiers: undefined
    })
    fireEvent.wheel(canvas, { clientX: 210, clientY: 145, deltaX: 0, deltaY: 1, deltaMode: 2 })
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith({
      tabId: 'tab-1',
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1,
      type: 'mouseWheel',
      nx: 0.5,
      ny: 0.5,
      deltaX: -0,
      deltaY: -800,
      modifiers: undefined
    })

    // Pure keyboard entry: canvas is focusable -> Enter focuses hidden IME textarea
    const ime = screen.getByLabelText('browserLive.imeInputAria') as HTMLTextAreaElement
    expect(canvas).toHaveAttribute('tabindex', '0')
    canvas.focus()
    fireEvent.keyDown(canvas, { key: 'Enter' })
    expect(document.activeElement).toBe(ime)

    // Chinese IME composition sends tabId-bound insertText
    fireEvent.compositionStart(ime)
    fireEvent.compositionEnd(ime, { data: '飞牛登录' })
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith({ tabId: 'tab-1', type: 'insertText', text: '飞牛登录' })

    // Enter sends keyDown -> char -> keyUp
    callbacks.onSendInput.mockClear()
    fireEvent.keyDown(ime, { key: 'Enter' })
    expect(callbacks.onSendInput.mock.calls.map(([arg]) => arg)).toEqual([
      { tabId: 'tab-1', type: 'keyDown', keyCode: 'Return', modifiers: undefined },
      { tabId: 'tab-1', type: 'char', keyCode: 'Return', modifiers: undefined },
      { tabId: 'tab-1', type: 'keyUp', keyCode: 'Return', modifiers: undefined }
    ])

    // Shift+Escape returns focus cleanly to the visible Continue button
    callbacks.onSendInput.mockClear()
    fireEvent.keyDown(ime, { key: 'Escape', shiftKey: true })
    const continueBtn = screen.getByRole('button', { name: 'browserLive.continue' })
    expect(document.activeElement).toBe(continueBtn)
    expect(callbacks.onSendInput).not.toHaveBeenCalled()

    // Continue handoff button works
    fireEvent.click(continueBtn)
    await waitFor(() => expect(callbacks.onContinueHandoff).toHaveBeenCalledTimes(1))
  })

  it('reports clamped initial viewport, debounces and deduplicates ResizeObserver updates, pauses while popped out, cleans up on session switch, and allows dragging past 720px', async () => {
    vi.useFakeTimers()
    try {
      let observerCallback: ResizeObserverCallback | null = null
      const disconnectMock = vi.fn()
      class FakeResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          observerCallback = cb
        }
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = disconnectMock
      }
      vi.stubGlobal('ResizeObserver', FakeResizeObserver)

      let slotWidth = 280.4
      let slotHeight = 200.6
      const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement
      ) {
        if (this.classList.contains('zen-browser-live-viewport-slot')) {
          return {
            left: 0,
            top: 0,
            width: slotWidth,
            height: slotHeight,
            right: slotWidth,
            bottom: slotHeight,
            x: 0,
            y: 0,
            toJSON: () => ({})
          }
        }
        if (this.classList.contains('zen-browser-live-pane')) {
          return {
            left: 900,
            top: 0,
            width: 520,
            height: 800,
            right: 1420,
            bottom: 800,
            x: 900,
            y: 0,
            toJSON: () => ({})
          }
        }
        return {
          left: 0,
          top: 0,
          width: 1440,
          height: 900,
          right: 1440,
          bottom: 900,
          x: 0,
          y: 0,
          toJSON: () => ({})
        }
      })

      const { rerender, container } = render(
        <BrowserLivePane sessionId="sess-1" state={makeState()} busyAction={null} {...callbacks} />
      )

      // Initial mount reports immediately, clamped to backend Zod bounds (320x240 minimum)
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(1)
      expect(callbacks.onSetViewport).toHaveBeenLastCalledWith({ width: 320, height: 240 })

      // Duplicate size does not re-send
      act(() => {
        observerCallback?.([{ contentRect: { width: 310, height: 220 } } as ResizeObserverEntry], {} as ResizeObserver)
        vi.advanceTimersByTime(200)
      })
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(1)

      // Rapid resize events debounce into the latest size
      act(() => {
        observerCallback?.(
          [{ contentRect: { width: 640.2, height: 700.4 } } as ResizeObserverEntry],
          {} as ResizeObserver
        )
        vi.advanceTimersByTime(80)
        observerCallback?.(
          [{ contentRect: { width: 880.6, height: 760.2 } } as ResizeObserverEntry],
          {} as ResizeObserver
        )
        vi.advanceTimersByTime(139)
      })
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(1)

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(2)
      expect(callbacks.onSetViewport).toHaveBeenLastCalledWith({ width: 881, height: 760 })

      // Pending debounced update is cancelled cleanly when popping out
      act(() => {
        observerCallback?.([{ contentRect: { width: 950, height: 760 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      rerender(
        <BrowserLivePane
          sessionId="sess-1"
          state={makeState({ mode: 'popped-out' })}
          busyAction={null}
          {...callbacks}
        />
      )
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(2)
      expect(disconnectMock).toHaveBeenCalled()

      // Re-docking reports current slot size immediately
      slotWidth = 960
      slotHeight = 780
      rerender(
        <BrowserLivePane sessionId="sess-1" state={makeState({ mode: 'handoff' })} busyAction={null} {...callbacks} />
      )
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(3)
      expect(callbacks.onSetViewport).toHaveBeenLastCalledWith({ width: 960, height: 780 })

      // Dragging resizer allows expanding past old 720px limit (up to parent 1440 - 340 = 1100px),
      // discards stale queued ResizeObserver value on mouseup, and measures live layout after rAF
      const resizer = screen.getByRole('separator', { name: 'browserLive.resize' })
      fireEvent.mouseDown(resizer, { clientX: 900 })
      fireEvent.mouseMove(window, { clientX: 460, buttons: 1 }) // +440px -> 520 + 440 = 960px
      const pane = container.querySelector('.zen-browser-live-pane') as HTMLElement
      expect(pane.style.width).toBe('960px')
      // Queue a stale observer size (580px) before mouseup, while actual DOM slot is 624px
      act(() => {
        observerCallback?.([{ contentRect: { width: 580, height: 780 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      slotWidth = 624
      slotHeight = 780
      fireEvent.mouseUp(window)
      act(() => {
        vi.advanceTimersByTime(20)
      })
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(4)
      expect(callbacks.onSetViewport).toHaveBeenLastCalledWith({ width: 624, height: 780 })

      // Resizer drag terminates on window blur AND on mousemove with buttons=0
      fireEvent.mouseDown(resizer, { clientX: 900 })
      fireEvent.blur(window)
      fireEvent.mouseMove(window, { clientX: 600, buttons: 1 })
      expect(pane.style.width).toBe('960px')

      fireEvent.mouseDown(resizer, { clientX: 900 })
      fireEvent.mouseMove(window, { clientX: 600, buttons: 0 })
      expect(pane.style.width).toBe('960px')

      // Switching session cancels any pending debounce from old session and syncs for new session
      act(() => {
        observerCallback?.([{ contentRect: { width: 1050, height: 780 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      slotWidth = 700
      slotHeight = 740
      rerender(
        <BrowserLivePane
          sessionId="sess-2"
          state={makeState({ sessionId: 'sess-2' })}
          busyAction={null}
          {...callbacks}
        />
      )
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(5)
      expect(callbacks.onSetViewport).toHaveBeenLastCalledWith({ width: 700, height: 740 })
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(callbacks.onSetViewport).toHaveBeenCalledTimes(5)

      rectSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('pauses pointer clicks until a frame matching the new viewport arrives, clamps narrow containers to preserve 340px chat, and restores ultrawide stored widths up to 2580px', async () => {
    let frameHandler: ((frame: BrowserLiveFrame) => void) | null = null
    window.localStorage.setItem('zen-browser-live-pane-width', '2400')
    const { rerender, container } = render(
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState({ mode: 'handoff', viewport: { width: 500, height: 700 } })}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={(fn) => {
          frameHandler = fn
        }}
      />
    )
    // Ultrawide stored width (2400 <= 2580) restores cleanly
    const pane = container.querySelector('.zen-browser-live-pane') as HTMLElement
    expect(pane.style.width).toBe('2400px')

    // Deliver a 500x700 frame -> clicks succeed with viewport 500x700
    await deliverFrame(frameHandler, 'tab-1', 'sess-1', { width: 500, height: 700 })
    const canvas = screen.getByLabelText('browserLive.viewportAria')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 700,
      right: 500,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })
    fireEvent.mouseDown(canvas, { clientX: 250, clientY: 350, button: 0 })
    expect(callbacks.onSendInput).toHaveBeenCalledTimes(1)
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mouseDown', viewport: { width: 500, height: 700 }, nx: 0.5, ny: 0.5 })
    )

    // Backend viewport updates to 900x700 while old 500x700 frame is still shown -> pointer clicks MUST pause!
    callbacks.onSendInput.mockClear()
    rerender(
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState({ mode: 'handoff', viewport: { width: 900, height: 700 }, viewportVersion: 2 })}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={(fn) => {
          frameHandler = fn
        }}
      />
    )
    fireEvent.mouseDown(canvas, { clientX: 250, clientY: 350, button: 0 })
    expect(callbacks.onSendInput).not.toHaveBeenCalled()

    // Once a 900x700 frame renders -> clicks resume with viewport 900x700
    await deliverFrame(frameHandler, 'tab-1', 'sess-1', { width: 900, height: 700 }, 2)
    fireEvent.mouseDown(canvas, { clientX: 250, clientY: 350, button: 0 })
    expect(callbacks.onSendInput).toHaveBeenCalledTimes(1)
    expect(callbacks.onSendInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mouseDown', viewport: { width: 900, height: 700 } })
    )

    // Narrow 600px container preserves 340px for chat by clamping drag width to 260px
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('zen-browser-live-pane')) {
        return { left: 340, top: 0, width: 260, height: 700, right: 600, bottom: 700, x: 340, y: 0, toJSON: () => ({}) }
      }
      return { left: 0, top: 0, width: 600, height: 700, right: 600, bottom: 700, x: 0, y: 0, toJSON: () => ({}) }
    })
    const resizer = screen.getByRole('separator', { name: 'browserLive.resize' })
    fireEvent.mouseDown(resizer, { clientX: 340 })
    fireEvent.mouseMove(window, { clientX: 200, buttons: 1 })
    expect(pane.style.width).toBe('260px')
    fireEvent.mouseUp(window)
    rectSpy.mockRestore()
    window.localStorage.removeItem('zen-browser-live-pane-width')
  })

  it('keeps A→B→A pointer input blocked until the current frame and drops the interrupted local drag', async () => {
    let frameHandler: ((frame: BrowserLiveFrame) => void) | null = null
    const registerFrameHandler = (handler: typeof frameHandler) => {
      frameHandler = handler
    }
    const viewport = { width: 500, height: 700 }
    const pane = (viewportVersion: number, size = viewport) => (
      <BrowserLivePane
        sessionId="sess-1"
        state={makeState({ mode: 'manual', viewport: size, viewportVersion })}
        busyAction={null}
        {...callbacks}
        registerFrameHandler={registerFrameHandler}
      />
    )
    const { rerender } = render(pane(1))
    const canvas = screen.getByLabelText('browserLive.viewportAria')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 500,
      bottom: 700,
      x: 0,
      y: 0,
      ...viewport,
      toJSON: () => ({})
    })
    await deliverFrame(frameHandler, 'tab-1', 'sess-1', viewport, 1)
    fireEvent.mouseDown(canvas, { clientX: 250, clientY: 350, button: 0 })
    expect(callbacks.onSendInput).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'mouseDown', viewportVersion: 1 })
    )
    callbacks.onSendInput.mockClear()
    clearRectMock.mockClear()

    rerender(pane(2, { width: 900, height: 700 }))
    rerender(pane(3))
    await deliverFrame(frameHandler, 'tab-1', 'sess-1', viewport, 1)
    fireEvent.mouseDown(canvas, { clientX: 250, clientY: 350, button: 0 })
    expect(canvas).toHaveAttribute('data-interactive', 'false')
    expect(drawImageMock).toHaveBeenCalledOnce()
    expect(clearRectMock).not.toHaveBeenCalled()
    expect(callbacks.onSendInput).not.toHaveBeenCalled()

    await deliverFrame(frameHandler, 'tab-1', 'sess-1', viewport, 3)
    expect(canvas).toHaveAttribute('data-interactive', 'true')
    fireEvent.mouseUp(canvas, { clientX: 250, clientY: 350, button: 0 })
    expect(callbacks.onSendInput).not.toHaveBeenCalled()
    fireEvent.mouseDown(canvas, { clientX: 250, clientY: 350, button: 0 })
    expect(callbacks.onSendInput).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'mouseDown', viewportVersion: 3 })
    )
  })
})
