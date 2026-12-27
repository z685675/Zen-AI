import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

type Point = { x: number; y: number }
type Size = { width: number; height: number }

const MIN_ZOOM = 0.25
const MAX_ZOOM = 6

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export function StandaloneImageViewer() {
  const { t } = useTranslation()
  const stageRef = useRef<HTMLDivElement>(null)
  const imageDrag = useRef<{ id: number; start: Point; origin: Point } | undefined>(undefined)

  const [src, setSrc] = useState('')
  const [title, setTitle] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const [smooth, setSmooth] = useState(false)
  const [natural, setNatural] = useState<Size>({ width: 0, height: 0 })
  const [stageSize, setStageSize] = useState<Size>({ width: 1, height: 1 })

  const applyPayload = useCallback(
    (payload: { src: string; title: string; alwaysOnTop?: boolean } | null | undefined) => {
      if (!payload?.src) return false
      setSrc(payload.src)
      setTitle(payload.title)
      setPinned(Boolean(payload.alwaysOnTop))
      setLoadFailed(false)
      document.title = payload.title || t('preview')
      return true
    },
    [t]
  )

  const requestPayload = useCallback(async () => {
    const getter = window.imageCanvas?.viewerGetPayload
    if (!getter) return false
    try {
      return applyPayload(await getter())
    } catch {
      return false
    }
  }, [applyPayload])

  useEffect(() => {
    let active = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let received = false

    const unsubscribe = window.imageCanvas?.onViewerPayload?.((payload) => {
      if (!active) return
      if (applyPayload(payload)) received = true
    })

    const load = async () => {
      if (await requestPayload()) {
        received = true
        return
      }
      if (!active || received) return
      retryTimer = setTimeout(() => {
        void (async () => {
          if (!active || received) return
          if (await requestPayload()) {
            received = true
            return
          }
          if (active && !received) setLoadFailed(true)
        })()
      }, 250)
    }

    void load()
    return () => {
      active = false
      if (retryTimer) clearTimeout(retryTimer)
      unsubscribe?.()
    }
  }, [applyPayload, requestPayload])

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
  }, [])

  const zoomAt = useCallback((nextZoom: number, focal?: Point, animate = false) => {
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
  }, [])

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

  const closeWindow = useCallback(() => {
    const closeIpc = window.imageCanvas?.viewerClose
    if (!closeIpc) {
      window.close()
      return
    }
    void closeIpc().catch(() => {
      window.close()
    })
  }, [])

  const togglePin = useCallback(() => {
    const next = !pinned
    void window.imageCanvas
      ?.viewerSetAlwaysOnTop?.(next)
      .then((actual) => setPinned(Boolean(actual)))
      .catch(() => {})
  }, [pinned])

  const toggleMaximize = useCallback(() => {
    void window.imageCanvas
      ?.viewerToggleMaximize?.()
      .then((actual) => setMaximized(Boolean(actual)))
      .catch(() => {})
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closeWindow()
      } else if (event.key === '+' || event.key === '=') {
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
  }, [zoom, zoomAt, resetView, closeWindow])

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
    <div className="standalone-image-viewer">
      <header
        className="image-viewer-header standalone-viewer-header"
        data-testid="standalone-viewer-header"
        title={t('dragToAnyMonitor')}
        onDoubleClick={(event) => {
          if (!(event.target as Element).closest('button')) toggleMaximize()
        }}>
        <div className="image-viewer-title">
          <span className="image-viewer-grip" aria-hidden="true">
            ⋮⋮
          </span>
          <strong>{title || t('preview')}</strong>
          {natural.width > 0 && (
            <small className="muted">
              {natural.width} × {natural.height}
            </small>
          )}
        </div>
        <div className="image-viewer-controls" role="toolbar" aria-label={t('preview')}>
          <button
            type="button"
            className={`viewer-pin-btn${pinned ? ' active' : ''}`}
            aria-pressed={pinned}
            aria-label={pinned ? t('unpinWindow') : t('pinWindow')}
            title={pinned ? t('unpinWindow') : t('pinWindow')}
            onClick={togglePin}>
            <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none">
              <path
                d="M5.5 2.5h5l-.6 3.7 1.8 1.8v1.2H8.6V14l-.6.6-.6-.6V9.2H4.3V8l1.8-1.8-.6-3.7Z"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinejoin="round"
                fill={pinned ? 'currentColor' : 'none'}
              />
            </svg>
            <span>{pinned ? t('pinnedShort') : t('pinShort')}</span>
          </button>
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
            onClick={toggleMaximize}>
            {maximized ? '⤡' : '⤢'}
          </button>
          <button type="button" className="modal-close-btn" aria-label={t('close')} onClick={closeWindow}>
            ×
          </button>
        </div>
      </header>
      <div
        ref={stageRef}
        className={`image-viewer-stage${panning ? ' panning' : ''}`}
        data-testid="standalone-viewer-stage"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        onLostPointerCapture={handleStagePointerUp}
        onDoubleClick={toggleDoubleClickZoom}>
        {src ? (
          <img
            className={`image-viewer-img${smooth ? ' smooth' : ''}`}
            src={src}
            alt={title || t('preview')}
            draggable={false}
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }}
            onLoad={(event) => {
              const img = event.currentTarget
              setNatural({ width: img.naturalWidth || 0, height: img.naturalHeight || 0 })
            }}
            onError={() => {
              setSrc('')
              setLoadFailed(true)
            }}
          />
        ) : loadFailed ? (
          <div className="image-viewer-error">
            <span className="muted">{t('errors.invalid_image')}</span>
            <button
              type="button"
              onClick={() => {
                setLoadFailed(false)
                void requestPayload().then((ok) => {
                  if (!ok) setLoadFailed(true)
                })
              }}>
              {t('refresh')}
            </button>
          </div>
        ) : (
          <span className="muted">{t('loading')}</span>
        )}
      </div>
      <footer className="image-viewer-footer">
        <small className="muted">{t('dragToAnyMonitor')}</small>
      </footer>
    </div>
  )
}
