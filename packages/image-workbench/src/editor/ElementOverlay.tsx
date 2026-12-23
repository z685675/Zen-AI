import type { CanvasEditAnnotation, DetectedImageElement } from '@shared/config/imageCanvas'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { clamp, type Size } from './canvasTransform'

type Props = {
  elements: DetectedImageElement[]
  annotations: CanvasEditAnnotation[]
  interactive: boolean
  analyzing: boolean
  onSelectElement: (element: DetectedImageElement) => void
} & Size

export function findElementAnnotation(
  annotations: CanvasEditAnnotation[],
  element: DetectedImageElement
): CanvasEditAnnotation | undefined {
  return annotations.find(
    (a) =>
      a.geometry.type === 'box' &&
      Math.abs(a.geometry.x - element.box.x) < 1e-4 &&
      Math.abs(a.geometry.y - element.box.y) < 1e-4 &&
      Math.abs(a.geometry.width - element.box.width) < 1e-4 &&
      Math.abs(a.geometry.height - element.box.height) < 1e-4
  )
}

export function ElementOverlay({
  elements,
  annotations,
  width,
  height,
  interactive,
  analyzing,
  onSelectElement
}: Props) {
  const { t } = useTranslation()
  const maskId = useId()
  const [hoveredId, setHoveredId] = useState<string>()
  const hoveredElement = elements.find((el) => el.id === hoveredId)

  if (!analyzing && !elements.length) return null

  return (
    <>
      {analyzing && <div className="element-scan-overlay" aria-hidden="true" />}
      {elements.length > 0 && (
        <svg
          className={`element-overlay-svg${interactive ? ' interactive' : ''}`}
          viewBox={`0 0 ${width} ${height}`}
          aria-label={t('detectedElements')}>
          {hoveredElement && (
            <defs>
              <mask id={maskId}>
                <rect x={0} y={0} width={width} height={height} fill="white" />
                <rect
                  x={hoveredElement.box.x * width}
                  y={hoveredElement.box.y * height}
                  width={hoveredElement.box.width * width}
                  height={hoveredElement.box.height * height}
                  rx={4}
                  fill="black"
                />
              </mask>
            </defs>
          )}
          {hoveredElement && (
            <rect
              className="element-spotlight-scrim"
              x={0}
              y={0}
              width={width}
              height={height}
              mask={`url(#${maskId})`}
              pointerEvents="none"
            />
          )}
          {elements.map((el, index) => {
            const linked = findElementAnnotation(annotations, el)
            const isHovered = el.id === hoveredId
            const x = el.box.x * width
            const y = el.box.y * height
            const w = el.box.width * width
            const h = el.box.height * height
            return (
              <rect
                key={el.id}
                data-element-id={el.id}
                role={interactive ? 'button' : undefined}
                tabIndex={interactive ? 0 : undefined}
                aria-label={`${el.label} · ${t(`elementCategories.${el.category}`, { defaultValue: el.category })}`}
                className={`element-box${isHovered ? ' hovered' : ''}${linked ? ' selected' : ''}`}
                style={{ animationDelay: `${Math.min(index, 16) * 40}ms` }}
                x={x}
                y={y}
                width={w}
                height={h}
                rx={4}
                stroke={linked ? linked.color : undefined}
                onMouseEnter={() => {
                  if (interactive) setHoveredId(el.id)
                }}
                onMouseLeave={() => {
                  if (hoveredId === el.id) setHoveredId(undefined)
                }}
                onPointerDown={(e) => {
                  if (interactive) e.stopPropagation()
                }}
                onClick={(e) => {
                  if (!interactive) return
                  e.stopPropagation()
                  onSelectElement(el)
                }}
                onKeyDown={(e) => {
                  if (!interactive) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    e.stopPropagation()
                    onSelectElement(el)
                  }
                }}
              />
            )
          })}
        </svg>
      )}
      {interactive && hoveredElement && (
        <div
          className="element-tooltip"
          role="status"
          style={{
            left: clamp(hoveredElement.box.x * width, 6, Math.max(6, width - 160)),
            top: clamp(hoveredElement.box.y * height - 28, 6, Math.max(6, height - 30))
          }}>
          {hoveredElement.label} ·{' '}
          {t(`elementCategories.${hoveredElement.category}`, { defaultValue: hoveredElement.category })}
        </div>
      )}
    </>
  )
}
