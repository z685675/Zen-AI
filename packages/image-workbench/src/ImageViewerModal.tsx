import { type PointerEvent, useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

type Point = { x: number; y: number }
type Size = { width: number; height: number }

const MIN_ZOOM = 0.25
const MAX_ZOOM = 6

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

type Props = {
  src: string
  alt: string
  title?: string
  onClose: () => void
}

export function ImageViewerModal({ src, alt, title, onClose }: Props) {
  const { t } = useTranslation()
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const backdropDown = useRef(false)

  const [maximized, setMaximized] = useState(false)
  const [windowPos, setWindowPos] = useState<Point>({ x: 0, y: 0 })
  const [draggingWindow, setDraggingWindow] = useState(false)
  const windowDrag = useRef<{ id: number; start: Point; origin: Point } | undefined>(undefined)

  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const [smooth, setSmooth] = useState(false)
  const [natural, setNatural] = useState<Size>({ width: 0, height: 0 })
  const [stageSize, setStageSize] = useState<Size>({ width: 1, height: 1 })
  const imageDrag = useRef<{ id: number; start: Point; origin: Point } | undefined>(undefined)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal()
    } else {
      dialog.setAttribute('open', '')
    }
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close()
      else dialog.removeAttribute('open')
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width && rect.height) setStageSize({ width: rect.width, height: rect.height })
    }
    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined
    observer?.observe(el)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [maximized])

  useEffect(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setNatural({ width: 0, height: 0 })
  }, [src])

  const zoomAt = useCallback(
    (nextZoom: number, focal?: Point, animate = false) => {
      const clamped = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM)
      setSmooth(animate)
      setZoom((prevZoom) => {
        if (Math.abs(clamped - prevZoom) < 0.0001) return prevZoom
        if (focal && stageRef.current) {
          const rect = stageRef.current.getBoundingClientRect()
          const cx = focal.x - rect.left - rect.width / 2
          const cy = focal.y - rect.top - rect.height / 2
          const ratio = clamped / prevZoom
          setPan((prevPan) => ({
            x: cx - (cx - prevPan.x) * ratio,
            y: cy - (cy - prevPan.y) * ratio
          }))
        } else {
          const ratio = clamped / prevZoom
          setPan((prevPan) => ({ x: prevPan.x * ratio, y: prevPan.y * ratio }))
        }
        return clamped
      })
    },
    []
  )

  const resetView = useCallback(() => {
    setSmooth(true)
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }, [])

  const setActualSize = useCallback(() => {
    if (!natural.width || !natural.height || !stageSize.width || !stageSize.height) {
      resetView()
      return
    }
    const fitScale = Math.min(stageSize.width / natural.width, stageSize.height / natural.height, 1)
    const target = fitScale > 0 ? clamp(1 / fitScale, MIN_ZOOM, MAX_ZOOM) : 1
    setSmooth(true)
    setZoom(target)
    setPan({ x: 0, y: 0 })
  }, [natural, stageSize, resetView])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      const target = event.target as HTMLElement | null
      if (target?.matches?.('input,textarea,select')) return
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomAt(zoom * 1.25, undefined, true)
      } else if (event.key === '-') {
        event.preventDefault()
        zoomAt(zoom / 1.25, undefined, true)
      } else if (event.key === '0') {
        event.preventDefault()
        resetView()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [zoom, zoomAt, resetView])

  const handleHeaderPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || maximized) return
    if ((event.target as Element).closest('button')) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    windowDrag.current = {
      id: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      origin: windowPos
    }
    setDraggingWindow(true)
  }

  const handleHeaderPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = windowDrag.current
    if (!drag || drag.id !== event.pointerId) return
    const dialog = dialogRef.current
    const maxX = Math.max(80, (window.innerWidth - (dialog?.offsetWidth || 400)) / 2 + 220)
    const maxY = Math.max(60, (window.innerHeight - (dialog?.offsetHeight || 300)) / 2 + 120)
    setWindowPos({
      x: clamp(drag.origin.x + (event.clientX - drag.start.x), -maxX, maxX),
      y: clamp(drag.origin.y + (event.clientY - drag.start.y), -maxY, maxY)
    })
  }

  const handleHeaderPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (!windowDrag.current || windowDrag.current.id !== event.pointerId) return
    windowDrag.current = undefined
    setDraggingWindow(false)
  }

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const factor = Math.exp(-event.deltaY * 0.0016)
      setSmooth(false)
      setZoom((prevZoom) => {
        const clamped = clamp(prevZoom * factor, MIN_ZOOM, MAX_ZOOM)
        if (Math.abs(clamped - prevZoom) < 0.0001) return prevZoom
        const rect = el.getBoundingClientRect()
        const cx = event.clientX - rect.left - rect.width / 2
        const cy = event.clientY - rect.top - rect.height / 2
        const ratio = clamped / prevZoom
        setPan((prevPan) => ({
          x: cx - (cx - prevPan.x) * ratio,
          y: cy - (cy - prevPan.y) * ratio
        }))
        return clamped
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const handleStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    imageDrag.current = {
      id: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      origin: pan
    }
    setSmooth(false)
    setPanning(true)
  }

  const handleStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = imageDrag.current
    if (!drag || drag.id !== event.pointerId) return
    setPan({
      x: drag.origin.x + (event.clientX - drag.start.x),
      y: drag.origin.y + (event.clientY - drag.start.y)
    })
  }

  const handleStagePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!imageDrag.current || imageDrag.current.id !== event.pointerId) return
    imageDrag.current = undefined
    setPanning(false)
  }

  const toggleDoubleClickZoom = (event: React.MouseEvent<HTMLDivElement>) => {
    if (Math.abs(zoom - 1) > 0.05 || Math.abs(pan.x) > 4 || Math.abs(pan.y) > 4) {
      resetView()
    } else {
      zoomAt(2, { x: event.clientX, y: event.clientY }, true)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className={`modal image-viewer-modal${maximized ? ' maximized' : ''}${draggingWindow ? ' dragging-window' : ''}`}
      aria-labelledby={titleId}
      style={maximized ? undefined : { transform: `translate3d(${windowPos.x}px, ${windowPos.y}px, 0)` }}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onPointerDown={(event) => {
        backdropDown.current = event.target === event.currentTarget
      }}
      onClick={(event) => {
        if (backdropDown.current && event.target === event.currentTarget) onClose()
        backdropDown.current = false
      }}>
      <header
        className="image-viewer-header"
        data-testid="image-viewer-header"
        title={maximized ? undefined : t('dragToMove')}
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
        onPointerCancel={handleHeaderPointerUp}
        onLostPointerCapture={handleHeaderPointerUp}
        onDoubleClick={(event) => {
          if (!(event.target as Element).closest('button')) setMaximized((v) => !v)
        }}>
        <div className="image-viewer-title">
          <span className="image-viewer-grip" aria-hidden="true">
            ⋮⋮
          </span>
          <strong id={titleId}>{title || t('preview')}</strong>
          {natural.width > 0 && (
            <small className="muted">
              {natural.width} × {natural.height}
            </small>
          )}
        </div>
        <div className="image-viewer-controls" role="toolbar" aria-label={t('preview')}>
          <button type="button" aria-label={t('zoomOut')} onClick={() => zoomAt(zoom / 1.25, undefined, true)}>
            −
          </button>
          <span className="image-viewer-zoom-readout" aria-live="polite">
            {Math.round(zoom * 100)}%
          </span>
          <button type="button" aria-label={t('zoomIn')} onClick={() => zoomAt(zoom * 1.25, undefined, true)}>
            ＋
          </button>
          <button type="button" onClick={resetView}>
            {t('fitWindow')}
          </button>
          {natural.width > 0 && (
            <button type="button" onClick={setActualSize}>
              1:1
            </button>
          )}
          <button
            type="button"
            aria-label={maximized ? t('restoreWindow') : t('maximizeWindow')}
            title={maximized ? t('restoreWindow') : t('maximizeWindow')}
            onClick={() => setMaximized((v) => !v)}>
            {maximized ? '⤡' : '⤢'}
          </button>
          <button type="button" className="modal-close-btn" aria-label={t('close')} onClick={onClose}>
            ×
          </button>
        </div>
      </header>
      <div
        ref={stageRef}
        className={`image-viewer-stage${panning ? ' panning' : ''}`}
        data-testid="image-viewer-stage"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        onLostPointerCapture={handleStagePointerUp}
        onDoubleClick={toggleDoubleClickZoom}>
        <img
          className={`image-viewer-img${smooth ? ' smooth' : ''}`}
          src={src}
          alt={alt}
          draggable={false}
          style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }}
          onLoad={(event) => {
            const img = event.currentTarget
            setNatural({ width: img.naturalWidth || 0, height: img.naturalHeight || 0 })
          }}
        />
      </div>
      <footer className="image-viewer-footer">
        <small className="muted">{t('dragToMove')}</small>
      </footer>
    </dialog>
  )
}
