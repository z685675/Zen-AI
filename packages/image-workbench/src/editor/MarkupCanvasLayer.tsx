import type { CanvasAnnotationGeometry, CanvasEditAnnotation, CanvasPoint } from '@shared/config/imageCanvas'
import { editPalette } from '@shared/config/imageEditPrompts'
import { useTranslation } from 'react-i18next'

import { clamp, type Size } from './canvasTransform'

export function anchor(g: CanvasAnnotationGeometry) {
  return g.type === 'box' ? { x: g.x, y: g.y } : g.points[0]
}
function Shape({
  geometry: g,
  width: w,
  height: h,
  color,
  isPreview = false
}: { geometry: CanvasAnnotationGeometry; color: string; isPreview?: boolean } & Size) {
  const points = (ps: CanvasPoint[]) => ps.map((p) => p.x * w + ',' + p.y * h).join(' ')
  if (g.type === 'box') return <rect x={g.x * w} y={g.y * h} width={g.width * w} height={g.height * h} />
  if (g.type === 'polygon') {
    if (isPreview) {
      return (
        <>
          {g.points.length > 1 && (
            <polyline
              points={points(g.points)}
              fill="none"
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          {g.points[0] && (
            <circle
              cx={g.points[0].x * w}
              cy={g.points[0].y * h}
              r={4}
              fill="#ffffff"
              fillOpacity={0.95}
              stroke={color}
              strokeWidth={2}
            />
          )}
        </>
      )
    }
    return <polygon points={points(g.points)} strokeLinecap="round" strokeLinejoin="round" />
  }
  const r = g.radius * Math.min(w, h)
  return g.points.length > 1 ? (
    <polyline
      points={points(g.points)}
      fill="none"
      strokeWidth={r * 2}
      strokeOpacity=".5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ) : (
    <circle r={r} cx={g.points[0].x * w} cy={g.points[0].y * h} fill={color} fillOpacity=".5" />
  )
}
export function MarkupCanvasLayer({
  annotations,
  preview,
  width,
  height,
  highlight,
  select,
  hover
}: {
  annotations: CanvasEditAnnotation[]
  preview?: CanvasAnnotationGeometry
  highlight?: number
  select: (id: number) => void
  hover: (id?: number) => void
} & Size) {
  const { t } = useTranslation()
  const nextSlot = editPalette.findIndex((_, i) => !annotations.some((a) => a.number === i + 1))
  const previewColor = editPalette[nextSlot >= 0 ? nextSlot : 0]
  return (
    <>
      <svg className="markup-layer" aria-hidden="true" viewBox={'0 0 ' + width + ' ' + height}>
        {annotations.map((a) => (
          <g
            key={a.number}
            className={highlight === a.number ? 'pin-highlight' : ''}
            fill={a.color}
            fillOpacity={highlight === a.number ? 0.32 : 0.14}
            stroke={a.color}
            strokeWidth={highlight === a.number ? 4 : 2}>
            <Shape geometry={a.geometry} width={width} height={height} color={a.color} />
          </g>
        ))}
        {preview && (
          <g fill={previewColor} fillOpacity=".2" stroke={previewColor} strokeWidth={2}>
            <Shape geometry={preview} width={width} height={height} color={previewColor} isPreview />
          </g>
        )}
      </svg>
      {annotations.map((a) => {
        const p = anchor(a.geometry)
        return (
          <button
            type="button"
            className={`pin-badge${highlight === a.number ? ' pin-badge-active' : ''}`}
            key={a.number}
            aria-label={t('region', { number: a.number })}
            style={{
              background: a.color,
              left: clamp(p.x * width, 12, width - 12),
              top: clamp(p.y * height, 12, height - 12)
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseEnter={() => hover(a.number)}
            onMouseLeave={() => hover()}
            onClick={() => select(a.number)}>
            {a.number}
          </button>
        )
      })}
    </>
  )
}
