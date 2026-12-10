import type {
  BrowserLivePageScroll,
  BrowserLivePoint,
  BrowserLiveScrollAxis,
  BrowserLiveScrollRequest,
  BrowserLiveScrollValue
} from '@shared/browserLive'
import { type PointerEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

type ScrollMove = { targetId: string; position: NonNullable<BrowserLiveScrollRequest['position']> }

interface Props {
  canvasId: string
  tabId: string
  viewportVersion: number
  onPageScroll: (request: BrowserLiveScrollRequest) => Promise<BrowserLivePageScroll | null>
}

export default function BrowserLiveScrollbars({ canvasId, tabId, viewportVersion, onPageScroll }: Props) {
  const { t } = useTranslation()
  const [scroll, setScroll] = useState<BrowserLivePageScroll | null>(null)
  const moveRef = useRef<((move: ScrollMove) => void) | null>(null)
  const dragTarget = useRef<string | null>(null)

  useEffect(() => {
    const canvas = document.getElementById(canvasId)
    const frame = canvas?.parentElement
    let active = true
    let busy = false
    let pending: ScrollMove | undefined
    let point: BrowserLivePoint | undefined
    let hoverTimer: ReturnType<typeof setTimeout> | undefined

    const refresh = async () => {
      if (!active || busy) return
      busy = true
      do {
        const request = pending
        pending = undefined
        const targetId = request?.targetId ?? dragTarget.current ?? undefined
        const next = await onPageScroll({ tabId, viewportVersion, point, targetId, position: request?.position }).catch(
          () => null
        )
        if (active) {
          if (dragTarget.current && !next?.some(({ id }) => id === dragTarget.current)) dragTarget.current = null
          setScroll(next)
        }
      } while (active && pending)
      busy = false
    }

    const scheduleHover = () => {
      if (hoverTimer) return
      hoverTimer = setTimeout(() => {
        hoverTimer = undefined
        void refresh()
      }, 65)
    }
    const hover = (event: globalThis.PointerEvent) => {
      if (!canvas || dragTarget.current) return
      const rect = canvas.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      point = {
        nx: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
        ny: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
      }
      scheduleHover()
    }
    const leave = () => {
      point = undefined
      scheduleHover()
    }

    moveRef.current = (request) => {
      pending = request
      void refresh()
    }
    canvas?.addEventListener('pointermove', hover)
    frame?.addEventListener('pointerleave', leave)
    void refresh()
    const timer = setInterval(() => void refresh(), 250)
    return () => {
      active = false
      clearInterval(timer)
      clearTimeout(hoverTimer)
      canvas?.removeEventListener('pointermove', hover)
      frame?.removeEventListener('pointerleave', leave)
      moveRef.current = null
      dragTarget.current = null
    }
  }, [canvasId, tabId, viewportVersion, onPageScroll])

  return scroll?.map((region) => {
    const { id, bounds } = region
    return (
      <div
        key={id}
        className="zen-browser-live-scroll-region"
        data-scope={bounds ? 'nested' : 'page'}
        style={
          bounds && {
            top: `${bounds.top * 100}%`,
            left: `${bounds.left * 100}%`,
            right: `${(1 - bounds.right) * 100}%`,
            bottom: `${(1 - bounds.bottom) * 100}%`
          }
        }>
        {(['x', 'y'] as const).map((axis) => {
          const value = region[axis]
          return (
            value && (
              <Scrollbar
                key={axis}
                axis={axis}
                value={value}
                canvasId={canvasId}
                label={t(axis === 'x' ? 'browserLive.scrollHorizontal' : 'browserLive.scrollVertical')}
                targetId={id}
                dragTarget={dragTarget}
                move={moveRef}
              />
            )
          )
        })}
      </div>
    )
  })
}

function Scrollbar({
  axis,
  value: { offset, range, clientSize },
  canvasId,
  label,
  targetId,
  dragTarget,
  move
}: {
  axis: BrowserLiveScrollAxis
  value: BrowserLiveScrollValue
  canvasId: string
  label: string
  targetId: string
  dragTarget: React.RefObject<string | null>
  move: React.RefObject<((move: ScrollMove) => void) | null>
}) {
  const track = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; start: number; fraction: number; travel: number; last: number } | null>(null)
  const horizontal = axis === 'x'
  const fraction = offset / range
  const length = `min(100%, max(20px, ${(100 * clientSize) / (clientSize + range)}%))`
  const inset = `calc((100% - ${length}) * ${fraction})`
  const coordinate = (event: PointerEvent<HTMLDivElement>) => (horizontal ? event.clientX : event.clientY)

  const moveThumb = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.id !== event.pointerId || dragTarget.current !== targetId) return
    const next = Math.min(1, Math.max(0, current.fraction + (coordinate(event) - current.start) / current.travel))
    if (next === current.last) return
    current.last = next
    move.current?.({ targetId, position: { axis, fraction: next } })
  }

  const finish = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    if (dragTarget.current === targetId) dragTarget.current = null
  }

  return (
    <div className="zen-browser-live-scroll-track" data-axis={axis} ref={track}>
      <div
        role="scrollbar"
        aria-label={label}
        aria-controls={canvasId}
        aria-orientation={horizontal ? 'horizontal' : 'vertical'}
        aria-valuenow={Math.round(offset)}
        aria-valuemax={range}
        className="zen-browser-live-scroll-thumb"
        style={horizontal ? { width: length, left: inset } : { height: length, top: inset }}
        onPointerDown={(event) => {
          if (event.button !== 0 || dragTarget.current || !track.current) return
          const trackRect = track.current.getBoundingClientRect()
          const thumbRect = event.currentTarget.getBoundingClientRect()
          const travel = horizontal ? trackRect.width - thumbRect.width : trackRect.height - thumbRect.height
          if (travel <= 0) return
          event.preventDefault()
          dragTarget.current = targetId
          drag.current = { id: event.pointerId, start: coordinate(event), fraction, travel, last: fraction }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (event.buttons & 1) moveThumb(event)
        }}
        onPointerUp={(event) => {
          moveThumb(event)
          finish(event)
        }}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
      />
    </div>
  )
}
