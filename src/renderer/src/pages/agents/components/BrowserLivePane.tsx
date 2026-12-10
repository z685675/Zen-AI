import './browserLivePane.css'

import type {
  BrowserLiveFrame,
  BrowserLiveInput,
  BrowserLiveModifier,
  BrowserLiveNavigation,
  BrowserLivePageScroll,
  BrowserLiveScrollRequest,
  BrowserLiveState,
  BrowserLiveStep,
  BrowserLiveViewport
} from '@shared/browserLive'
import { Tooltip } from 'antd'
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  Globe,
  Hand,
  Lock,
  PanelRightClose,
  RotateCw,
  ShieldAlert,
  X
} from 'lucide-react'
import {
  type CompositionEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import BrowserLiveScrollbars from './BrowserLiveScrollbars'

const WIDTH_STORAGE_KEY = 'zen-browser-live-pane-width'
const DEFAULT_PANE_WIDTH = 520
const MIN_PANE_WIDTH = 320
const MIN_NARROW_PANE_WIDTH = 220
const MIN_CHAT_WIDTH = 340
const MAX_PANE_WIDTH = 2580
const MIN_VIEWPORT_WIDTH = 320
const MAX_VIEWPORT_WIDTH = 2560
const MIN_VIEWPORT_HEIGHT = 240
const MAX_VIEWPORT_HEIGHT = 1600
const VIEWPORT_RESIZE_DEBOUNCE_MS = 140
const MOUSE_MOVE_THROTTLE_MS = 32
const WHEEL_LINE_PIXELS = 40
const CLICK_RIPPLE_MAX_AGE_MS = 2000

type ClickRipple = {
  id: string
  nx: number
  ny: number
}

type BrowserLivePaneProps = {
  sessionId: string
  state: BrowserLiveState
  busyAction: string | null
  registerFrameHandler: (handler: ((frame: BrowserLiveFrame) => void) | null) => void
  onSetViewport?: (viewport: BrowserLiveViewport) => Promise<boolean>
  onPageScroll: (request: BrowserLiveScrollRequest) => Promise<BrowserLivePageScroll | null>
  onSendInput: (input: BrowserLiveInput) => Promise<boolean>
  onSwitchTab: (tabId: string) => Promise<boolean>
  onCloseTab: (tabId: string) => Promise<boolean>
  onNavigate: (action: BrowserLiveNavigation) => Promise<boolean>
  onTakeControl: () => Promise<boolean>
  onContinueHandoff: () => Promise<boolean>
  onPopOutWindow: () => Promise<boolean>
  onDockWindow: () => Promise<boolean>
  onClose: () => void
}

function readStoredWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(WIDTH_STORAGE_KEY))
    if (Number.isFinite(raw) && raw >= MIN_NARROW_PANE_WIDTH && raw <= MAX_PANE_WIDTH) return Math.round(raw)
  } catch {
    // Ignore storage access failures.
  }
  return DEFAULT_PANE_WIDTH
}

function normalizeViewport(width: number, height: number): BrowserLiveViewport | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  return {
    width: Math.max(MIN_VIEWPORT_WIDTH, Math.min(MAX_VIEWPORT_WIDTH, Math.round(width))),
    height: Math.max(MIN_VIEWPORT_HEIGHT, Math.min(MAX_VIEWPORT_HEIGHT, Math.round(height)))
  }
}

function extractModifiers(event: {
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
}): BrowserLiveModifier[] | undefined {
  const mods: BrowserLiveModifier[] = []
  if (event.shiftKey) mods.push('shift')
  if (event.ctrlKey) mods.push('control')
  if (event.altKey) mods.push('alt')
  if (event.metaKey) mods.push('meta')
  return mods.length ? mods : undefined
}

function mapMouseButton(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return 'left'
}

function mouseButtonBit(button: 'left' | 'middle' | 'right'): number {
  if (button === 'right') return 2
  if (button === 'middle') return 4
  return 1
}

const SPECIAL_KEY_MAP: Record<string, string> = {
  Enter: 'Return',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Escape: 'Escape',
  Delete: 'Delete',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown'
}

function resolveElectronKeyCode(event: KeyboardEvent<HTMLTextAreaElement>): string | null {
  if (SPECIAL_KEY_MAP[event.key]) return SPECIAL_KEY_MAP[event.key]
  if ((event.ctrlKey || event.metaKey || event.altKey) && event.key.length === 1) {
    return event.key.toUpperCase()
  }
  return null
}

function formatClock(timestamp: number): string {
  try {
    const date = new Date(timestamp)
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function formatDisplayUrl(rawUrl: string): string {
  if (!rawUrl) return ''
  try {
    const parsed = new URL(rawUrl)
    const compactPath = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.host}${compactPath}${parsed.search}`
  } catch {
    return rawUrl
  }
}

const MODE_I18N_KEY: Record<BrowserLiveState['mode'], string> = {
  idle: 'browserLive.mode.idle',
  automating: 'browserLive.mode.automating',
  handoff: 'browserLive.mode.handoff',
  manual: 'browserLive.mode.manual',
  'popped-out': 'browserLive.mode.popped-out'
}

const HANDOFF_REASON_I18N_KEY: Record<string, string> = {
  authorization: 'browserLive.handoffReason.authorization',
  captcha: 'browserLive.handoffReason.captcha',
  confirmation: 'browserLive.handoffReason.confirmation',
  login_required: 'browserLive.handoffReason.login_required',
  two_factor: 'browserLive.handoffReason.two_factor',
  verification: 'browserLive.handoffReason.verification'
}

const TOOL_I18N_KEY: Record<string, string> = {
  click: 'browserLive.tools.click',
  execute: 'browserLive.tools.execute',
  fetch: 'browserLive.tools.fetch',
  open: 'browserLive.tools.open',
  screenshot: 'browserLive.tools.screenshot',
  switch_tab: 'browserLive.tools.switch_tab',
  wait_for_user: 'browserLive.tools.wait_for_user'
}

const PHASE_I18N_KEY: Record<BrowserLiveStep['phase'], string> = {
  started: 'browserLive.phase.started',
  completed: 'browserLive.phase.completed',
  failed: 'browserLive.phase.failed',
  awaiting_user: 'browserLive.phase.awaiting_user',
  click: 'browserLive.phase.click'
}

function formatStepLabel(step: BrowserLiveStep, t: (key: string, options?: Record<string, unknown>) => string): string {
  const toolKey = TOOL_I18N_KEY[step.tool]
  const toolLabel = toolKey ? t(toolKey) : step.tool
  const phaseKey = PHASE_I18N_KEY[step.phase]
  return `${toolLabel} · ${phaseKey ? t(phaseKey) : step.phase}`
}

export default function BrowserLivePane({
  sessionId,
  state,
  busyAction,
  registerFrameHandler,
  onSetViewport,
  onPageScroll,
  onSendInput,
  onSwitchTab,
  onCloseTab,
  onNavigate,
  onTakeControl,
  onContinueHandoff,
  onPopOutWindow,
  onDockWindow,
  onClose
}: BrowserLivePaneProps) {
  const { t } = useTranslation()
  const canvasId = useId()
  const [width, setWidth] = useState<number>(readStoredWidth)
  const [dragging, setDragging] = useState(false)
  const [stepsOpen, setStepsOpen] = useState(false)
  const [renderedTabId, setRenderedTabId] = useState<string | null>(null)
  const [renderedViewport, setRenderedViewport] = useState<(BrowserLiveViewport & { version: number }) | null>(null)
  const [slotSize, setSlotSize] = useState<BrowserLiveViewport | null>(null)
  const [ripples, setRipples] = useState<ClickRipple[]>([])

  const paneRef = useRef<HTMLElement>(null)
  const viewportSlotRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imeInputRef = useRef<HTMLTextAreaElement>(null)
  const continueBtnRef = useRef<HTMLButtonElement>(null)
  const composingRef = useRef(false)
  const lastMoveAtRef = useRef(0)
  const seenStepIdsRef = useRef(new Set<string>())
  const decodingRef = useRef(false)
  const pendingFrameRef = useRef<BrowserLiveFrame | null>(null)
  const renderEpochRef = useRef(0)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const activeDragButtonRef = useRef<'left' | 'middle' | 'right' | null>(null)
  const viewportFlushRef = useRef<(() => void) | null>(null)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId

  const activeTab = useMemo(
    () => state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null,
    [state.tabs, state.activeTabId]
  )
  const activeTabId = activeTab?.id ?? null
  const activeTabIdRef = useRef<string | null>(activeTabId)
  activeTabIdRef.current = activeTabId
  const viewportVersionRef = useRef(state.viewportVersion)
  viewportVersionRef.current = state.viewportVersion
  const showCanvas = state.mode !== 'idle' && state.mode !== 'popped-out'

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.()
    }
  }, [])

  const interactive = state.mode === 'handoff' || state.mode === 'manual'
  const hasFrame = activeTabId !== null && renderedTabId === activeTabId && showCanvas
  const canAcceptInput = interactive && hasFrame
  const viewportMatches =
    renderedViewport !== null &&
    renderedViewport.version === state.viewportVersion &&
    renderedViewport.width === state.viewport.width &&
    renderedViewport.height === state.viewport.height
  const canAcceptPointerInput = canAcceptInput && viewportMatches
  const automating = state.mode === 'automating'
  const canScroll = hasFrame && viewportMatches && (interactive || automating)

  const frameShellStyle = useMemo<CSSProperties>(() => {
    const targetW = renderedViewport?.width || state.viewport.width || 1280
    const targetH = renderedViewport?.height || state.viewport.height || 800
    if (slotSize && slotSize.width > 0 && slotSize.height > 0) {
      const scale = Math.min(slotSize.width / targetW, slotSize.height / targetH)
      return {
        width: `${Math.max(1, Math.floor(targetW * scale))}px`,
        height: `${Math.max(1, Math.floor(targetH * scale))}px`
      }
    }
    return { width: '100%', aspectRatio: `${targetW} / ${targetH}` }
  }, [renderedViewport, slotSize, state.viewport.height, state.viewport.width])

  useLayoutEffect(() => () => dragCleanupRef.current?.(), [canAcceptPointerInput, state.viewportVersion])

  // Observe available stage space and sync docked viewport size to the main process.
  useEffect(() => {
    if (!showCanvas) {
      setSlotSize(null)
      viewportFlushRef.current = null
      return
    }
    const slot = viewportSlotRef.current
    if (!slot) return

    let active = true
    let timer: ReturnType<typeof setTimeout> | null = null
    let flushRafId: number | null = null
    let pendingViewport: BrowserLiveViewport | null = null
    let lastSent: BrowserLiveViewport | null = null

    const cancelPending = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (flushRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(flushRafId)
        flushRafId = null
      }
      pendingViewport = null
    }

    const commitViewport = (next: BrowserLiveViewport) => {
      if (!active || !onSetViewport) return
      if (lastSent && lastSent.width === next.width && lastSent.height === next.height) return
      lastSent = next
      void Promise.resolve(onSetViewport(next))
        .then((ok) => {
          if (ok === false && lastSent === next) lastSent = null
        })
        .catch(() => {
          if (lastSent === next) lastSent = null
        })
    }

    const scheduleMeasure = (rawWidth: number, rawHeight: number, immediate: boolean) => {
      if (!active || rawWidth <= 0 || rawHeight <= 0) return
      const roundedSlot = { width: Math.round(rawWidth), height: Math.round(rawHeight) }
      setSlotSize((prev) =>
        prev && prev.width === roundedSlot.width && prev.height === roundedSlot.height ? prev : roundedSlot
      )
      const normalized = normalizeViewport(rawWidth, rawHeight)
      if (!normalized || !onSetViewport) return
      if (lastSent && lastSent.width === normalized.width && lastSent.height === normalized.height) {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        pendingViewport = null
        return
      }
      if (immediate || !lastSent) {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        pendingViewport = null
        commitViewport(normalized)
        return
      }
      pendingViewport = normalized
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        const target = pendingViewport
        pendingViewport = null
        if (target) commitViewport(target)
      }, VIEWPORT_RESIZE_DEBOUNCE_MS)
    }

    const measureNow = (immediate: boolean) => {
      const rect = slot.getBoundingClientRect()
      scheduleMeasure(rect.width, rect.height, immediate)
    }

    viewportFlushRef.current = () => {
      // Discard any stale queued ResizeObserver value and re-measure live layout.
      cancelPending()
      if (typeof requestAnimationFrame === 'function') {
        flushRafId = requestAnimationFrame(() => {
          flushRafId = null
          if (active) measureNow(true)
        })
      } else {
        measureNow(true)
      }
    }

    measureNow(true)

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1]
        if (!entry) return
        scheduleMeasure(entry.contentRect.width, entry.contentRect.height, false)
      })
      observer.observe(slot)
    }

    return () => {
      active = false
      viewportFlushRef.current = null
      cancelPending()
      observer?.disconnect()
    }
  }, [sessionId, showCanvas, onSetViewport])

  // Invalidate any in-flight decode & clear canvas whenever session, tab, or canvas mount changes.
  useEffect(() => {
    renderEpochRef.current += 1
    if (seenStepIdsRef.current.size > 0) seenStepIdsRef.current.clear()
    pendingFrameRef.current = null
    dragCleanupRef.current?.()
    setRipples([])
    setRenderedTabId(null)
    setRenderedViewport(null)
    const canvas = canvasRef.current
    if (canvas) {
      const ctx = canvas.getContext('2d')
      ctx?.clearRect(0, 0, canvas.width, canvas.height)
    }
  }, [sessionId, activeTabId, showCanvas])

  // Register imperative latest-frame-wins Canvas decoder (zero React re-renders per frame).
  useEffect(() => {
    let active = true

    const matchesTarget = (frame: BrowserLiveFrame) =>
      active &&
      frame.sessionId === sessionIdRef.current &&
      activeTabIdRef.current !== null &&
      frame.tabId === activeTabIdRef.current &&
      frame.viewportVersion >= viewportVersionRef.current

    const drawFrame = async (frame: BrowserLiveFrame) => {
      const epoch = renderEpochRef.current
      const canvas = canvasRef.current
      if (!canvas || !canvas.isConnected || !matchesTarget(frame)) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      const isCurrentCanvas = () =>
        epoch === renderEpochRef.current && canvasRef.current === canvas && canvas.isConnected && matchesTarget(frame)

      const rememberFrame = () => {
        const version = frame.viewportVersion
        setRenderedViewport((previous) => (previous?.version === version ? previous : { ...frame.viewport, version }))
        setRenderedTabId(frame.tabId)
      }

      const blob = new Blob([new Uint8Array(frame.jpeg)], { type: 'image/jpeg' })
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob)
        try {
          if (!isCurrentCanvas()) return
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width
            canvas.height = bitmap.height
          }
          ctx.drawImage(bitmap, 0, 0)
          rememberFrame()
        } finally {
          bitmap.close()
        }
        return
      }

      const objectUrl = URL.createObjectURL(blob)
      try {
        await new Promise<void>((resolve, reject) => {
          const img = new Image()
          img.onload = () => {
            if (isCurrentCanvas()) {
              if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
                canvas.width = img.naturalWidth
                canvas.height = img.naturalHeight
              }
              ctx.drawImage(img, 0, 0)
              rememberFrame()
            }
            resolve()
          }
          img.onerror = () => reject(new Error('Failed to decode live browser frame'))
          img.src = objectUrl
        })
      } finally {
        URL.revokeObjectURL(objectUrl)
      }
    }

    const drain = async () => {
      if (decodingRef.current) return
      decodingRef.current = true
      try {
        while (active && pendingFrameRef.current) {
          const next = pendingFrameRef.current
          pendingFrameRef.current = null
          try {
            await drawFrame(next)
          } catch {
            // Skip malformed or aborted frame cleanly.
          }
        }
      } finally {
        decodingRef.current = false
      }
    }

    const handleFrame = (frame: BrowserLiveFrame) => {
      if (!matchesTarget(frame)) return
      pendingFrameRef.current = frame
      void drain()
    }

    registerFrameHandler(handleFrame)
    return () => {
      active = false
      pendingFrameRef.current = null
      registerFrameHandler(null)
    }
  }, [registerFrameHandler])

  // Trigger transient click ripples whenever a recent click step arrives for the active tab.
  useEffect(() => {
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const now = Date.now()
    for (const step of state.steps) {
      if (seenStepIdsRef.current.has(step.id)) continue
      seenStepIdsRef.current.add(step.id)
      const sameTab = !step.tabId || !activeTabId || step.tabId === activeTabId
      const isRecent = now - step.at <= CLICK_RIPPLE_MAX_AGE_MS
      if (step.phase === 'click' && step.point && sameTab && isRecent) {
        const ripple: ClickRipple = { id: step.id, nx: step.point.nx, ny: step.point.ny }
        setRipples((prev) => [...prev.slice(-4), ripple])
        const timer = setTimeout(() => {
          setRipples((prev) => prev.filter((item) => item.id !== ripple.id))
        }, 760)
        timers.push(timer)
      }
    }
    return () => {
      for (const timer of timers) clearTimeout(timer)
    }
  }, [state.steps, activeTabId])

  // Drag-to-resize left edge.
  const handleResizeStart = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      const startX = event.clientX
      const startWidth = paneRef.current?.getBoundingClientRect().width || width
      setDragging(true)

      const cleanup = () => {
        setDragging(false)
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', finishResize)
        window.removeEventListener('blur', finishResize)
        resizeCleanupRef.current = null
      }

      const finishResize = () => {
        cleanup()
        setWidth((current) => {
          try {
            window.localStorage.setItem(WIDTH_STORAGE_KEY, String(current))
          } catch {
            // Ignore storage failures.
          }
          return current
        })
        viewportFlushRef.current?.()
      }

      const onMove = (moveEvent: globalThis.MouseEvent) => {
        if (typeof moveEvent.buttons === 'number' && (moveEvent.buttons & 1) === 0) {
          finishResize()
          return
        }
        const containerWidth = paneRef.current?.parentElement?.getBoundingClientRect().width || window.innerWidth
        const maxAllowed = Math.min(
          MAX_PANE_WIDTH,
          Math.max(MIN_NARROW_PANE_WIDTH, Math.floor(containerWidth - MIN_CHAT_WIDTH))
        )
        const minAllowed = Math.min(MIN_PANE_WIDTH, maxAllowed)
        const nextWidth = Math.max(
          minAllowed,
          Math.min(maxAllowed, Math.round(startWidth + (startX - moveEvent.clientX)))
        )
        setWidth(nextWidth)
      }

      resizeCleanupRef.current?.()
      resizeCleanupRef.current = cleanup
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', finishResize)
      window.addEventListener('blur', finishResize)
    },
    [width]
  )

  const resolvePointFromClient = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return {
      nx: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      ny: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
    }
  }, [])

  const handleCanvasMouseDown = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      if (!canAcceptPointerInput || !activeTabId || !renderedViewport || activeDragButtonRef.current !== null) return
      event.preventDefault()
      imeInputRef.current?.focus({ preventScroll: true })
      const point = resolvePointFromClient(event.clientX, event.clientY)
      if (!point) return
      const tabId = activeTabId
      const { version: viewportVersion, ...viewport } = renderedViewport
      const button = mapMouseButton(event.button)
      const buttonBit = mouseButtonBit(button)
      const clickCount = Math.min(3, Math.max(1, event.detail || 1))
      let lastPoint = point
      activeDragButtonRef.current = button

      void onSendInput({
        tabId,
        viewport,
        viewportVersion,
        type: 'mouseDown',
        ...point,
        button,
        clickCount,
        modifiers: extractModifiers(event)
      })

      const cleanup = () => {
        activeDragButtonRef.current = null
        window.removeEventListener('mousemove', handleWindowMove)
        window.removeEventListener('mouseup', handleWindowUp)
        window.removeEventListener('blur', handleWindowBlur)
        dragCleanupRef.current = null
      }

      const releaseDrag = (releasePoint: { nx: number; ny: number }, detail = 1, modifiers?: BrowserLiveModifier[]) => {
        cleanup()
        void onSendInput({
          tabId,
          viewport,
          viewportVersion,
          type: 'mouseUp',
          ...releasePoint,
          button,
          clickCount: Math.min(3, Math.max(1, detail)),
          modifiers
        })
      }

      const handleWindowMove = (moveEvent: globalThis.MouseEvent) => {
        const nextPoint = resolvePointFromClient(moveEvent.clientX, moveEvent.clientY) ?? lastPoint
        lastPoint = nextPoint
        if (typeof moveEvent.buttons === 'number' && (moveEvent.buttons & buttonBit) === 0) {
          releaseDrag(nextPoint, 1, extractModifiers(moveEvent))
          return
        }
        const now = performance.now()
        if (now - lastMoveAtRef.current < MOUSE_MOVE_THROTTLE_MS) return
        lastMoveAtRef.current = now
        void onSendInput({
          tabId,
          viewport,
          viewportVersion,
          type: 'mouseMove',
          ...nextPoint,
          button,
          modifiers: extractModifiers(moveEvent)
        })
      }

      const handleWindowUp = (upEvent: globalThis.MouseEvent) => {
        if (mapMouseButton(upEvent.button) !== button) return
        const upPoint = resolvePointFromClient(upEvent.clientX, upEvent.clientY) ?? lastPoint
        releaseDrag(upPoint, upEvent.detail || 1, extractModifiers(upEvent))
      }

      const handleWindowBlur = () => {
        releaseDrag(lastPoint)
      }

      dragCleanupRef.current = cleanup
      window.addEventListener('mousemove', handleWindowMove)
      window.addEventListener('mouseup', handleWindowUp)
      window.addEventListener('blur', handleWindowBlur)
    },
    [activeTabId, canAcceptPointerInput, onSendInput, renderedViewport, resolvePointFromClient]
  )

  const handleCanvasMouseMove = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      if (!canAcceptPointerInput || !activeTabId || !renderedViewport || activeDragButtonRef.current !== null) return
      const now = performance.now()
      if (now - lastMoveAtRef.current < MOUSE_MOVE_THROTTLE_MS) return
      lastMoveAtRef.current = now
      const point = resolvePointFromClient(event.clientX, event.clientY)
      if (!point) return
      const { version: viewportVersion, ...viewport } = renderedViewport
      void onSendInput({
        tabId: activeTabId,
        viewport,
        viewportVersion,
        type: 'mouseMove',
        ...point,
        modifiers: extractModifiers(event)
      })
    },
    [activeTabId, canAcceptPointerInput, onSendInput, renderedViewport, resolvePointFromClient]
  )

  const handleCanvasWheel = useCallback(
    (event: React.WheelEvent<HTMLCanvasElement>) => {
      if (!canScroll || !activeTabId || !renderedViewport) return
      if (automating && (event.ctrlKey || event.altKey || event.metaKey)) return
      const point = resolvePointFromClient(event.clientX, event.clientY)
      if (!point) return
      const { version: viewportVersion, ...viewport } = renderedViewport
      const scaleX = event.deltaMode === 1 ? WHEEL_LINE_PIXELS : event.deltaMode === 2 ? viewport.width : 1
      const scaleY = event.deltaMode === 1 ? WHEEL_LINE_PIXELS : event.deltaMode === 2 ? viewport.height : 1
      const clampDelta = (delta: number, scale: number) => Math.max(-8192, Math.min(8192, Math.round(-delta * scale)))
      const horizontal = event.shiftKey && event.deltaX === 0
      void onSendInput({
        tabId: activeTabId,
        viewport,
        viewportVersion,
        type: 'mouseWheel',
        ...point,
        deltaX: clampDelta(horizontal ? event.deltaY : event.deltaX, scaleX),
        deltaY: horizontal ? 0 : clampDelta(event.deltaY, scaleY),
        modifiers: automating ? undefined : extractModifiers(event)
      })
    },
    [activeTabId, automating, canScroll, onSendInput, renderedViewport, resolvePointFromClient]
  )

  const handleCanvasKeyDown = useCallback(
    (event: KeyboardEvent<HTMLCanvasElement>) => {
      if (!canAcceptInput) return
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        imeInputRef.current?.focus({ preventScroll: true })
      }
    },
    [canAcceptInput]
  )

  const handleImeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (!canAcceptInput || !activeTabId) return
      if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault()
        if (continueBtnRef.current) continueBtnRef.current.focus({ preventScroll: true })
        else if (canvasRef.current) canvasRef.current.focus({ preventScroll: true })
        else event.currentTarget.blur()
        return
      }
      const keyCode = resolveElectronKeyCode(event)
      if (!keyCode) return
      event.preventDefault()
      const modifiers = extractModifiers(event)
      void onSendInput({ tabId: activeTabId, type: 'keyDown', keyCode, modifiers })
      if (keyCode === 'Return' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        void onSendInput({ tabId: activeTabId, type: 'char', keyCode, modifiers })
      }
      void onSendInput({ tabId: activeTabId, type: 'keyUp', keyCode, modifiers })
    },
    [activeTabId, canAcceptInput, onSendInput]
  )

  const handleImeCompositionStart = useCallback(() => {
    composingRef.current = true
  }, [])

  const handleImeCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false
      if (!canAcceptInput || !activeTabId) return
      const text = event.data || event.currentTarget.value
      event.currentTarget.value = ''
      if (text) {
        void onSendInput({ tabId: activeTabId, type: 'insertText', text })
      }
    },
    [activeTabId, canAcceptInput, onSendInput]
  )

  const handleImeInput = useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      if (!canAcceptInput || !activeTabId || composingRef.current) return
      const text = event.currentTarget.value
      event.currentTarget.value = ''
      if (text) {
        void onSendInput({ tabId: activeTabId, type: 'insertText', text })
      }
    },
    [activeTabId, canAcceptInput, onSendInput]
  )

  const latestStep = state.steps[state.steps.length - 1]
  const modeLabel = t(MODE_I18N_KEY[state.mode])
  const handoffReasonKey = state.handoff
    ? (HANDOFF_REASON_I18N_KEY[state.handoff.reason] ?? 'browserLive.handoffReason.default')
    : null
  const handoffReasonLabel = handoffReasonKey ? t(handoffReasonKey) : ''

  return (
    <aside
      ref={paneRef}
      className="zen-browser-live-pane"
      style={{ width }}
      aria-label={t('browserLive.title')}
      data-mode={state.mode}>
      <div
        className="zen-browser-live-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('browserLive.resize')}
        data-dragging={dragging}
        onMouseDown={handleResizeStart}
      />

      <div className="zen-browser-live-header">
        <div className="zen-browser-live-status-pill" data-mode={state.mode}>
          <span
            className="zen-browser-live-dot"
            data-pulse={state.mode === 'automating' || state.mode === 'handoff'}
            aria-hidden="true"
          />
          <span className="truncate">{modeLabel}</span>
        </div>

        <div className="zen-browser-live-header-actions">
          {state.mode === 'automating' && (
            <button
              type="button"
              className="zen-browser-live-action-btn"
              disabled={busyAction !== null}
              onClick={() => void onTakeControl()}>
              <Hand size={12} />
              <span>{t('browserLive.takeControl')}</span>
            </button>
          )}

          {interactive && (
            <button
              ref={continueBtnRef}
              type="button"
              className="zen-browser-live-action-btn"
              data-variant="primary"
              disabled={busyAction !== null}
              onClick={() => void onContinueHandoff()}>
              <Check size={12} />
              <span>{t('browserLive.continue')}</span>
            </button>
          )}

          {state.mode === 'popped-out' ? (
            <Tooltip title={t('browserLive.dockWindow')} placement="bottom">
              <button
                type="button"
                className="zen-browser-live-icon-btn"
                aria-label={t('browserLive.dockWindow')}
                disabled={busyAction !== null}
                onClick={() => void onDockWindow()}>
                <PanelRightClose size={14} />
              </button>
            </Tooltip>
          ) : (
            state.mode !== 'idle' && (
              <Tooltip title={t('browserLive.popOutWindow')} placement="bottom">
                <button
                  type="button"
                  className="zen-browser-live-icon-btn"
                  aria-label={t('browserLive.popOutWindow')}
                  disabled={busyAction !== null}
                  onClick={() => void onPopOutWindow()}>
                  <ExternalLink size={14} />
                </button>
              </Tooltip>
            )
          )}

          <Tooltip title={t('browserLive.closePane')} placement="bottom">
            <button
              type="button"
              className="zen-browser-live-icon-btn"
              aria-label={t('browserLive.closePane')}
              onClick={onClose}>
              <X size={14} />
            </button>
          </Tooltip>
        </div>
      </div>

      {state.tabs.length > 0 && (
        <div className="zen-browser-live-tabs" role="tablist" aria-label={t('browserLive.tabs')}>
          {state.tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id
            const title = tab.title || formatDisplayUrl(tab.url) || t('browserLive.untitledTab')
            const closeLabel = t('browserLive.closeTab', { title })
            return (
              <div key={tab.id} role="presentation" className="zen-browser-live-tab" data-active={isActive}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="zen-browser-live-tab-select"
                  disabled={busyAction !== null}
                  title={title}
                  onClick={() => void onSwitchTab(tab.id)}>
                  {tab.privateMode ? <Lock size={11} /> : <Globe size={11} />}
                  <span className="truncate">{title}</span>
                </button>
                <button
                  type="button"
                  className="zen-browser-live-icon-btn zen-browser-live-tab-close"
                  aria-label={closeLabel}
                  title={closeLabel}
                  disabled={busyAction !== null}
                  onClick={() => void onCloseTab(tab.id)}>
                  <X size={12} />
                </button>
              </div>
            )
          })}
        </div>
      )}

      {activeTab && (
        <div className="zen-browser-live-addressbar">
          <button
            type="button"
            className="zen-browser-live-icon-btn"
            aria-label={t('browserLive.back')}
            disabled={!interactive || !activeTab.canGoBack || busyAction !== null}
            onClick={() => void onNavigate('back')}>
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            className="zen-browser-live-icon-btn"
            aria-label={t('browserLive.forward')}
            disabled={!interactive || !activeTab.canGoForward || busyAction !== null}
            onClick={() => void onNavigate('forward')}>
            <ChevronRight size={14} />
          </button>
          <button
            type="button"
            className="zen-browser-live-icon-btn"
            aria-label={t('browserLive.reload')}
            disabled={!interactive || busyAction !== null}
            onClick={() => void onNavigate('reload')}>
            <RotateCw size={12.5} />
          </button>
          <Tooltip title={activeTab.url} placement="bottom">
            <div className="zen-browser-live-url">
              {activeTab.privateMode ? <Lock size={11} /> : <Globe size={11} />}
              <span className="zen-browser-live-url-text">
                {formatDisplayUrl(activeTab.url) || t('browserLive.loadingPage')}
              </span>
            </div>
          </Tooltip>
        </div>
      )}

      {state.mode === 'handoff' && (
        <div className="zen-browser-live-handoff-banner" role="status">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlert size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="truncate">{handoffReasonLabel}</span>
          </div>
          <button
            type="button"
            className="zen-browser-live-action-btn shrink-0"
            disabled={busyAction !== null}
            onClick={() => void onPopOutWindow()}>
            {t('browserLive.openLargerWindow')}
          </button>
        </div>
      )}

      <div className="zen-browser-live-stage">
        {state.mode === 'popped-out' ? (
          <div className="zen-browser-live-placeholder">
            <ExternalLink size={24} />
            <div>{t('browserLive.poppedOutHint')}</div>
            <button
              type="button"
              className="zen-browser-live-action-btn"
              data-variant="primary"
              disabled={busyAction !== null}
              onClick={() => void onDockWindow()}>
              <PanelRightClose size={13} />
              <span>{t('browserLive.dockWindow')}</span>
            </button>
          </div>
        ) : state.mode === 'idle' ? (
          <div className="zen-browser-live-placeholder">
            <Globe size={24} />
            <div>{t('browserLive.idleHint')}</div>
          </div>
        ) : (
          <>
            <div ref={viewportSlotRef} className="zen-browser-live-viewport-slot">
              <div
                className="zen-browser-live-frame-shell"
                style={frameShellStyle}
                data-interactive={canAcceptPointerInput}>
                <canvas
                  ref={canvasRef}
                  id={canvasId}
                  className="zen-browser-live-canvas"
                  data-interactive={canAcceptPointerInput}
                  tabIndex={canAcceptInput ? 0 : -1}
                  aria-label={t('browserLive.viewportAria')}
                  title={automating ? t('browserLive.scrollHint') : undefined}
                  onMouseDown={handleCanvasMouseDown}
                  onMouseMove={handleCanvasMouseMove}
                  onWheel={handleCanvasWheel}
                  onKeyDown={handleCanvasKeyDown}
                  onContextMenu={(event) => {
                    if (canAcceptPointerInput) event.preventDefault()
                  }}
                />
                {automating && canScroll && activeTabId && (
                  <BrowserLiveScrollbars
                    key={`${sessionId}:${activeTabId}:${state.viewportVersion}`}
                    canvasId={canvasId}
                    tabId={activeTabId}
                    viewportVersion={state.viewportVersion}
                    onPageScroll={onPageScroll}
                  />
                )}
                {!hasFrame && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/5 text-(--zen-text-2) text-xs">
                    {t('browserLive.connectingStream')}
                  </div>
                )}
                {ripples.map((ripple) => (
                  <span
                    key={ripple.id}
                    className="zen-browser-live-ripple"
                    style={{ left: `${ripple.nx * 100}%`, top: `${ripple.ny * 100}%` }}
                    aria-hidden="true"
                  />
                ))}
                <textarea
                  ref={imeInputRef}
                  className="zen-browser-live-ime-input"
                  aria-label={t('browserLive.imeInputAria')}
                  tabIndex={-1}
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onKeyDown={handleImeKeyDown}
                  onCompositionStart={handleImeCompositionStart}
                  onCompositionEnd={handleImeCompositionEnd}
                  onInput={handleImeInput}
                />
              </div>
            </div>
            <div className="zen-browser-live-interact-hint">
              {interactive
                ? t('browserLive.interactiveHint')
                : t('browserLive.observingHint', {
                    width: state.viewport.width,
                    height: state.viewport.height
                  })}
            </div>
          </>
        )}
      </div>

      {state.steps.length > 0 && (
        <div className="zen-browser-live-footer">
          <button
            type="button"
            className="zen-browser-live-footer-toggle"
            aria-expanded={stepsOpen}
            onClick={() => setStepsOpen((open) => !open)}>
            <span className="truncate">
              {latestStep ? formatStepLabel(latestStep, t) : t('browserLive.stepsTitle')}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-(--zen-text-3)">
              <span>{t('browserLive.stepsCount', { count: state.steps.length })}</span>
              {stepsOpen ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            </span>
          </button>
          {stepsOpen && (
            <div className="zen-browser-live-steps" role="log" aria-label={t('browserLive.stepsTitle')}>
              {[...state.steps].reverse().map((step) => (
                <div key={step.id} className="zen-browser-live-step-row" data-phase={step.phase}>
                  <span className="truncate">{formatStepLabel(step, t)}</span>
                  <span className="shrink-0 font-mono text-[10px] opacity-70">{formatClock(step.at)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  )
}
