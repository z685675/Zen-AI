import type {
  CanvasAnnotationGeometry,
  CanvasEditAnnotation,
  CanvasPoint,
  DetectedImageElement,
  ImageCanvasEditSubmitInput
} from '@shared/config/imageCanvas'
import { computeRatioExpansion, editPalette } from '@shared/config/imageEditPrompts'
import { type CSSProperties, type PointerEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { canvasTransform, clamp, fit, shortcutAllowed, type Size } from './canvasTransform'
import { ElementDrawer } from './ElementDrawer'
import { ElementOverlay, findElementAnnotation } from './ElementOverlay'
import { anchor, MarkupCanvasLayer } from './MarkupCanvasLayer'
import { PinPopover } from './PinPopover'
import { ResizeFlyout } from './ResizeFlyout'
import { RestyleFlyout } from './RestyleFlyout'
import { type Mode, type Tool, ToolDock } from './ToolDock'

type Gesture = { id: number; start: CanvasPoint; pan: CanvasPoint; points: CanvasPoint[]; mode: Mode; tool: Tool }
function geometry({ points, mode }: Gesture, radius: number): CanvasAnnotationGeometry {
  if (mode === 'stroke') return { type: 'stroke', points: [...points], radius: radius / 1000 }
  if (mode === 'polygon') return { type: 'polygon', points: [...points] }
  const a = points[0],
    b = points.at(-1)!
  return {
    type: 'box',
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y)
  }
}
type Props = {
  footer: ReactNode
  src: string
  before?: string
  peek: boolean
  split: boolean
  active: boolean
  annotations: CanvasEditAnnotation[]
  change: (a: CanvasEditAnnotation[]) => void
  selected?: number
  select: (id?: number) => void
  hovered?: number
  hover: (id?: number) => void
  error: (issue: unknown) => void
  upload: (pending: boolean) => void
  disabled: boolean
  elements: DetectedImageElement[]
  analyzing: boolean
  hasVisionModel: boolean
  onAnalyze: (forceRefresh?: boolean) => void
  onCancelAnalyze: () => void
  onClearElements: () => void
  onPreviewImage?: (src: string, alt: string) => void
  onApplyNow?: () => void
  canApply?: boolean
  restyle: ImageCanvasEditSubmitInput['restyle']
  onRestyleChange: (next: ImageCanvasEditSubmitInput['restyle']) => void
  resize: ImageCanvasEditSubmitInput['resize']
  onResizeChange: (next: ImageCanvasEditSubmitInput['resize']) => void
  onClearAnnotations: () => void
  running: boolean
  runningKind?: 'restyle' | 'resize' | 'edit'
  runningSwatch?: string
  revealKey: number
  onSourceSize?: (size: Size) => void
}
export function InteractiveCanvas({
  footer,
  src,
  before,
  peek,
  split,
  active,
  annotations,
  change,
  selected,
  select,
  hovered,
  hover,
  error,
  upload,
  disabled,
  elements,
  analyzing,
  hasVisionModel,
  onAnalyze,
  onCancelAnalyze,
  onClearElements,
  onPreviewImage,
  onApplyNow,
  canApply = true,
  restyle,
  onRestyleChange,
  resize,
  onResizeChange,
  onClearAnnotations,
  running,
  runningKind = 'edit',
  runningSwatch,
  revealKey,
  onSourceSize
}: Props) {
  const { t } = useTranslation()
  const viewport = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>({ width: 1, height: 1 })
  const [loaded, setLoaded] = useState(false)
  const [view, setView] = useState<Size>({ width: 1, height: 1 })
  const [camera, setCamera] = useState(fit)
  const [tool, setTool] = useState<Tool>('pan')
  const [mode, setMode] = useState<Mode>('polygon')
  const [radius, setRadius] = useState(25)
  const [divider, setDivider] = useState(50)
  const [space, setSpace] = useState(false)
  const [smoothCamera, setSmoothCamera] = useState(false)
  const [revealing, setRevealing] = useState(revealKey > 0)
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [activeElementId, setActiveElementId] = useState<string>()
  const [hoveredElementId, setHoveredElementId] = useState<string>()
  const gesture = useRef<Gesture | undefined>(undefined)
  const frame = useRef(0)
  const [preview, setPreview] = useState<CanvasAnnotationGeometry>()
  const chosen = annotations.find((a) => a.number === selected)
  const comparing = peek || split
  const showElementOverlay = analyzing || tool === 'select' || tool === 'erase'
  const showElementDrawer = !comparing && !disabled && tool === 'select' && elements.length > 0 && drawerOpen
  const drawerReserve = showElementDrawer && view.width >= 520 ? Math.min(352, Math.round(view.width * 0.48)) : 0
  const stageView = drawerReserve > 0 ? { width: Math.max(160, view.width - drawerReserve), height: view.height } : view
  const rawTransform = canvasTransform(size, stageView, camera)
  const transform =
    drawerReserve > 0
      ? {
          ...rawTransform,
          left: rawTransform.left + drawerReserve,
          toUnit: (p: CanvasPoint) => rawTransform.toUnit({ x: p.x - drawerReserve, y: p.y }),
          toView: (p: CanvasPoint) => {
            const v = rawTransform.toView(p)
            return { x: v.x + drawerReserve, y: v.y }
          },
          zoomAt: (p: CanvasPoint, next: number) => rawTransform.zoomAt({ x: p.x - drawerReserve, y: p.y }, next)
        }
      : rawTransform
  const runningLabel =
    runningKind === 'restyle'
      ? t('restylingStatus')
      : runningKind === 'resize'
        ? t('resizingStatus')
        : t('refiningStatus')
  useEffect(() => {
    if (elements.length > 0) {
      setDrawerOpen(true)
      setActiveElementId((prev) => (prev && elements.some((el) => el.id === prev) ? prev : undefined))
    } else {
      setActiveElementId(undefined)
      setHoveredElementId(undefined)
    }
  }, [elements])
  useEffect(() => {
    if (tool !== 'select') {
      setActiveElementId(undefined)
      setHoveredElementId(undefined)
    } else if (elements.length > 0) {
      setDrawerOpen(true)
    }
  }, [tool, elements.length])
  useEffect(() => {
    if (revealKey <= 0) return
    setRevealing(true)
    const id = setTimeout(() => setRevealing(false), 500)
    return () => clearTimeout(id)
  }, [revealKey])
  useEffect(() => {
    const el = viewport.current!
    function measure() {
      const { width, height } = el.getBoundingClientRect()
      if (width && height) setView({ width, height })
    }
    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined
    observer?.observe(el)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      cancelAnimationFrame(frame.current)
    }
  }, [])
  useEffect(() => {
    if (!active || disabled) return
    const key = (event: KeyboardEvent) => {
      if (!shortcutAllowed(event) || event.repeat) return
      const k = event.key.toLowerCase()
      if (k === ' ') {
        event.preventDefault()
        setSpace(true)
      }
      if (k === 'v' || k === 's' || k === 'b' || k === 'e' || k === 'r' || k === 'c') {
        select()
        setTool(
          k === 'v'
            ? 'pan'
            : k === 's'
              ? 'select'
              : k === 'b'
                ? 'markup'
                : k === 'e'
                  ? 'erase'
                  : k === 'r'
                    ? 'restyle'
                    : 'resize'
        )
      }
      if (k === 'escape') {
        select()
        if (activeElementId) {
          setActiveElementId(undefined)
        } else {
          setTool((prev) => (prev === 'restyle' || prev === 'resize' ? 'pan' : prev))
        }
      }
    }
    const up = (event: KeyboardEvent) => {
      if (event.key === ' ') setSpace(false)
    }
    const blur = () => setSpace(false)
    window.addEventListener('keydown', key)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [active, disabled, select])
  const local = (e: { clientX: number; clientY: number }) => {
    const box = viewport.current!.getBoundingClientRect()
    return { x: e.clientX - box.left, y: e.clientY - box.top }
  }
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (!loaded || gesture.current || e.button !== 0 || disabled) return
    const start = local(e),
      p = transform.toUnit(start)
    const current = space || comparing || tool === 'restyle' || tool === 'resize' ? 'pan' : tool
    select()
    if (current === 'select') return
    setSmoothCamera(false)
    if (current !== 'pan') {
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return
      if (annotations.length >= 8) {
        error(new Error('annotation_limit'))
        return
      }
    }
    e.currentTarget.setPointerCapture?.(e.pointerId)
    gesture.current = { id: e.pointerId, start, pan: camera.pan, points: [p], mode, tool: current }
  }
  const selectElement = (el: DetectedImageElement) => {
    if (disabled) return
    if (tool === 'select') {
      setDrawerOpen(true)
      setActiveElementId(el.id)
      select(undefined)
      const existing = findElementAnnotation(annotations, el)
      if (!existing) {
        if (annotations.length >= 8) {
          error(new Error('annotation_limit'))
          return
        }
        const number = editPalette.findIndex((_, i) => !annotations.some((a) => a.number === i + 1)) + 1
        if (!number) return
        change([
          ...annotations,
          {
            number,
            geometry: { type: 'box', ...el.box },
            color: editPalette[number - 1],
            operation: 'markup',
            label: el.label
          }
        ])
      }
      return
    }
    const existing = findElementAnnotation(annotations, el)
    if (existing) {
      select(existing.number)
      return
    }
    if (annotations.length >= 8) {
      error(new Error('annotation_limit'))
      return
    }
    const number = editPalette.findIndex((_, i) => !annotations.some((a) => a.number === i + 1)) + 1
    if (!number) return
    const operation = tool === 'erase' ? 'erase' : 'markup'
    change([
      ...annotations,
      {
        number,
        geometry: { type: 'box', ...el.box },
        color: editPalette[number - 1],
        operation,
        label: el.label
      }
    ])
    select(operation === 'markup' ? number : undefined)
  }
  const sample = (g: Gesture, e: PointerEvent<HTMLDivElement>, force = false) => {
    const pos = local(e)
    if (g.tool === 'pan') {
      setCamera((c) => ({ ...c, pan: { x: g.pan.x + pos.x - g.start.x, y: g.pan.y + pos.y - g.start.y } }))
    } else {
      const p = transform.toUnit(pos),
        last = g.points.at(-1)!
      const point = { x: clamp(p.x), y: clamp(p.y) }
      if (point.x === last.x && point.y === last.y) return
      if (g.mode === 'box') g.points[1] = point
      else {
        if (
          !force &&
          Math.hypot((point.x - last.x) * transform.width, (point.y - last.y) * transform.height) < 3
        ) {
          return
        }
        const limit = g.mode === 'polygon' ? 256 : 4096
        if (g.points.length >= limit) {
          g.points = g.points.filter((_, i, all) => i === 0 || i === all.length - 1 || i % 2 === 0)
        }
        g.points.push(point)
      }
    }
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current
    if (!g || g.id !== e.pointerId) return
    if (g.tool !== 'pan') sample(g, e)
    else {
      cancelAnimationFrame(frame.current)
      frame.current = 0
    }
    if (!frame.current)
      frame.current = requestAnimationFrame(() => {
        frame.current = 0
        if (g.tool === 'pan') sample(g, e)
        else setPreview(geometry(g, radius))
      })
  }
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current
    if (!g || g.id !== e.pointerId) return
    gesture.current = undefined
    cancelAnimationFrame(frame.current)
    frame.current = 0
    setPreview(undefined)
    if (e.type === 'pointercancel' || disabled) return
    if (e.type === 'pointerup') sample(g, e, true)
    if (g.tool === 'pan') return
    const shape = geometry(g, radius)
    if (shape.type === 'box' && (!shape.width || !shape.height)) return
    if (
      shape.type === 'polygon' &&
      (shape.points.length < 3 ||
        Math.abs(
          shape.points.reduce((area, p, i, all) => {
            const next = all[(i + 1) % all.length]
            return area + p.x * next.y - p.y * next.x
          }, 0)
        ) <= Number.EPSILON)
    )
      return
    const number = editPalette.findIndex((_, i) => !annotations.some((a) => a.number === i + 1)) + 1
    if (!number || (g.tool !== 'markup' && g.tool !== 'erase')) return
    change([...annotations, { number, geometry: shape, color: editPalette[number - 1], operation: g.tool }])
    select(g.tool === 'markup' ? number : undefined)
  }
  const center = { x: view.width / 2, y: view.height / 2 }
  const resizePreview = (() => {
    if (!resize || !loaded || size.width <= 1 || size.height <= 1) return undefined
    const exp =
      'expansion' in resize
        ? {
            ...resize.expansion,
            targetWidth: size.width + resize.expansion.left + resize.expansion.right,
            targetHeight: size.height + resize.expansion.top + resize.expansion.bottom
          }
        : computeRatioExpansion(size.width, size.height, resize.targetRatio)
    const scaleX = transform.width / size.width
    const scaleY = transform.height / size.height
    const left = exp.left * scaleX
    const right = exp.right * scaleX
    const top = exp.top * scaleY
    const bottom = exp.bottom * scaleY
    const label =
      'targetRatio' in resize
        ? `${resize.targetRatio} · ${exp.targetWidth}×${exp.targetHeight}`
        : `+${exp.top}/+${exp.right}/+${exp.bottom}/+${exp.left} · ${exp.targetWidth}×${exp.targetHeight}`
    return { left, right, top, bottom, label }
  })()
  const wheelZoomRef = useRef<(e: globalThis.WheelEvent) => void>(() => {})
  wheelZoomRef.current = (e) => {
    if ((e.target as Element | null)?.closest('.pin-popover,.canvas-subbar,.canvas-flyout,.element-drawer')) return
    e.preventDefault()
    e.stopPropagation()
    if (!gesture.current) {
      setSmoothCamera(false)
      setCamera(transform.zoomAt(local(e), camera.zoom * Math.exp(-e.deltaY * 0.0015)))
    }
  }
  useEffect(() => {
    const el = viewport.current
    if (!el) return
    const onWheel = (e: globalThis.WheelEvent) => wheelZoomRef.current(e)
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])
  return (
    <>
      <div className="canvas-viewport" ref={viewport}>
        <div
          className={`gesture-area${showElementDrawer ? ' drawer-stage-squeezed' : ''}`}
          aria-label={t('canvas')}
          style={{
            cursor:
              space || tool === 'pan' || tool === 'restyle' || tool === 'resize' || comparing
                ? 'grab'
                : tool === 'select'
                  ? 'default'
                  : 'crosshair'
          }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          onLostPointerCapture={end}>
          <div
            className={`canvas-image${smoothCamera || showElementDrawer ? ' smooth-camera' : ''}${revealing ? ' canvas-reveal' : ''}${showElementDrawer ? ' canvas-3d-tilt' : ''}`}
            style={{ left: transform.left, top: transform.top, width: transform.width, height: transform.height }}>
            {resizePreview && !comparing && (
              <div
                className="resize-preview-frame"
                data-testid="resize-preview-frame"
                aria-label={t('resizePreview')}
                style={{
                  left: -resizePreview.left,
                  top: -resizePreview.top,
                  width: transform.width + resizePreview.left + resizePreview.right,
                  height: transform.height + resizePreview.top + resizePreview.bottom
                }}>
                <span className="resize-preview-badge">{resizePreview.label}</span>
              </div>
            )}
            <img
              alt={t('currentVersion')}
              draggable={false}
              src={src}
              onLoad={(e) => {
                const img = e.currentTarget
                const nextSize = { width: img.naturalWidth || 1, height: img.naturalHeight || 1 }
                setSize(nextSize)
                onSourceSize?.(nextSize)
                setLoaded(true)
              }}
              onError={() => error(new Error('asset_unavailable'))}
            />
            {revealing && <div className="canvas-reveal-beam" aria-hidden="true" />}
            {running && !comparing && (
              <div
                className={`canvas-generating-mist mode-${runningKind}`}
                data-running-mode={runningKind}
                style={
                  runningSwatch ? ({ '--restyle-swatch': runningSwatch } as CSSProperties) : undefined
                }
                role="status"
                aria-live="polite">
                <div className="aurora-field" aria-hidden="true">
                  <span className="aurora-orb aurora-orb-1" />
                  <span className="aurora-orb aurora-orb-2" />
                  <span className="aurora-orb aurora-orb-3" />
                  {runningSwatch && <span className="aurora-swatch-wash" />}
                  <span className="aurora-sheen" />
                  <span className="aurora-spark aurora-spark-1">✦</span>
                  <span className="aurora-spark aurora-spark-2">✧</span>
                  <span className="aurora-spark aurora-spark-3">✦</span>
                </div>
                <span className="canvas-generating-pill">
                  <svg className="gemini-star-icon" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M12 1.5c.8 5.4 5.1 9.7 10.5 10.5-5.4.8-9.7 5.1-10.5 10.5-.8-5.4-5.1-9.7-10.5-10.5C6.9 11.2 11.2 6.9 12 1.5Z"
                    />
                  </svg>
                  <span>{runningLabel}</span>
                </span>
              </div>
            )}
            {before && comparing && (
              <img
                alt={t('before')}
                draggable={false}
                className="before-image"
                src={before}
                style={{ clipPath: peek ? 'none' : 'inset(0 ' + (100 - divider) + '% 0 0)' }}
              />
            )}
            {!comparing && (
              <>
                {showElementOverlay && (
                  <ElementOverlay
                    {...transform}
                    elements={elements}
                    annotations={annotations}
                    interactive={!disabled && (tool === 'select' || tool === 'erase')}
                    analyzing={analyzing}
                    externalHoveredId={hoveredElementId}
                    activeElementId={showElementDrawer ? activeElementId : undefined}
                    onHoverChange={setHoveredElementId}
                    onSelectElement={selectElement}
                  />
                )}
                <MarkupCanvasLayer
                  {...transform}
                  annotations={annotations}
                  preview={preview}
                  select={select}
                  hover={hover}
                  highlight={hovered ?? selected}
                />
              </>
            )}
          </div>
        </div>
        {split && !peek && before && (
          <div className="split-line" style={{ left: transform.left + (divider * transform.width) / 100 }}>
            <button
              type="button"
              aria-label={t('divider')}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
                  setDivider((d) => clamp(d + (e.key === 'ArrowLeft' ? -2 : 2), 0, 100))
              }}
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId))
                  setDivider(clamp(transform.toUnit(local(e)).x) * 100)
              }}>
              ⇄
            </button>
          </div>
        )}
        {comparing ? (
          <div className="compare-tags">
            <span>{t('before')}</span>
            {!peek && <span>{t('after')}</span>}
          </div>
        ) : (
          !disabled && (
            <>
              <ToolDock
                tool={tool}
                choose={(v) => {
                  select()
                  if (v === 'select' && elements.length > 0) setDrawerOpen(true)
                  setTool(v)
                }}
                mode={mode}
                change={(m) => {
                  select()
                  setMode(m)
                }}
                radius={radius}
                setRadius={setRadius}
                canUndo={!!annotations.length}
                undo={() => {
                  select()
                  change(annotations.slice(0, -1))
                }}
                hasVisionModel={hasVisionModel}
                analyzing={analyzing}
                detectedCount={elements.length}
                onAnalyze={onAnalyze}
                onCancelAnalyze={onCancelAnalyze}
                onClearElements={() => {
                  setActiveElementId(undefined)
                  setHoveredElementId(undefined)
                  onClearElements()
                }}
              />
              {showElementDrawer && (
                <ElementDrawer
                  src={src}
                  elements={elements}
                  annotations={annotations}
                  activeElementId={activeElementId}
                  hoveredElementId={hoveredElementId}
                  disabled={disabled}
                  analyzing={analyzing}
                  canApply={canApply}
                  onSelectElementId={(id) => {
                    setActiveElementId(id)
                    select(undefined)
                  }}
                  onHoverElementId={setHoveredElementId}
                  onChangeAnnotations={change}
                  onClearElements={() => {
                    setActiveElementId(undefined)
                    setHoveredElementId(undefined)
                    onClearElements()
                  }}
                  onReanalyze={() => onAnalyze(true)}
                  onApplyNow={() => onApplyNow?.()}
                  onClose={() => {
                    setActiveElementId(undefined)
                    setDrawerOpen(false)
                  }}
                  onError={error}
                  onUpload={upload}
                  onPreviewImage={onPreviewImage}
                />
              )}
              {tool === 'restyle' && (
                <RestyleFlyout
                  restyle={restyle}
                  onChange={onRestyleChange}
                  annotationCount={annotations.length}
                  onStartSelection={() => setTool('markup')}
                  onClearAnnotations={onClearAnnotations}
                  disabled={disabled}
                  error={error}
                  upload={upload}
                  onClose={() => setTool('pan')}
                  onPreviewImage={onPreviewImage}
                />
              )}
              {tool === 'resize' && (
                <ResizeFlyout
                  resize={resize}
                  onChange={onResizeChange}
                  sourceSize={size}
                  annotationCount={annotations.length}
                  disabled={disabled}
                  onClose={() => setTool('pan')}
                />
              )}
              {chosen && (
                <PinPopover
                  key={chosen.number}
                  pin={chosen}
                  point={transform.toView(anchor(chosen.geometry))}
                  view={view}
                  error={error}
                  upload={upload}
                  onPreviewImage={onPreviewImage}
                  update={(next) => change(annotations.map((a) => (a === chosen ? next : a)))}
                  remove={() => {
                    select()
                    change(annotations.filter((a) => a !== chosen))
                  }}
                  close={() => select()}
                />
              )}
            </>
          )
        )}
      </div>
      <div className="zoom-controls">
        <button
          type="button"
          aria-label={t('zoomOut')}
          onClick={() => {
            setSmoothCamera(true)
            setCamera(transform.zoomAt(center, camera.zoom - 0.15))
          }}>
          −
        </button>
        <span>{Math.round(camera.zoom * 100)}%</span>
        <button
          type="button"
          aria-label={t('zoomIn')}
          onClick={() => {
            setSmoothCamera(true)
            setCamera(transform.zoomAt(center, camera.zoom + 0.15))
          }}>
          ＋
        </button>
        <button
          type="button"
          onClick={() => {
            setSmoothCamera(true)
            setCamera(fit)
          }}>
          {t('fitCanvas')}
        </button>
        <small className="muted">
          {size.width} × {size.height}
        </small>
        {footer}
      </div>
    </>
  )
}
