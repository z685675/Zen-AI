import type { CanvasEditAnnotation, DetectedImageElement } from '@shared/config/imageCanvas'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { clamp, type Size } from './canvasTransform'

type Props = {
  elements: DetectedImageElement[]
  annotations: CanvasEditAnnotation[]
  interactive: boolean
  analyzing: boolean
  externalHoveredId?: string
  activeElementId?: string
  onHoverChange?: (id?: string) => void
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
  externalHoveredId,
  activeElementId,
  onHoverChange,
  onSelectElement
}: Props) {
  const { t } = useTranslation()
  const maskId = useId()
  const [internalHoveredId, setInternalHoveredId] = useState<string>()
  const effectiveHoverId = externalHoveredId ?? internalHoveredId
  const spotlightElement = elements.find((el) => el.id === (effectiveHoverId ?? activeElementId))
  const hoveredElement = elements.find((el) => el.id === effectiveHoverId)

  if (!analyzing && !elements.length) return null

  const updateHover = (id?: string) => {
    setInternalHoveredId(id)
    onHoverChange?.(id)
  }

  return (
    <>
      {analyzing && <div className="element-scan-overlay" aria-hidden="true" />}
      {elements.length > 0 && (
        <svg
          className={`element-overlay-svg${interactive ? ' interactive' : ''}`}
          viewBox={`0 0 ${width} ${height}`}
          aria-label={t('detectedElements')}>
          {spotlightElement && (
            <defs>
              <mask id={maskId}>
                <rect x={0} y={0} width={width} height={height} fill="white" />
                <rect
                  x={spotlightElement.box.x * width}
                  y={spotlightElement.box.y * height}
                  width={spotlightElement.box.width * width}
                  height={spotlightElement.box.height * height}
                  rx={6}
                  fill="black"
                />
              </mask>
            </defs>
          )}
          {spotlightElement && (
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
            const isHovered = el.id === effectiveHoverId
            const isActive = el.id === activeElementId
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
                className={`element-box${isHovered ? ' hovered' : ''}${isActive ? ' active' : ''}${linked ? ' selected' : ''}`}
                style={{ animationDelay: `${Math.min(index, 16) * 40}ms` }}
                x={x}
                y={y}
                width={w}
                height={h}
                rx={6}
                stroke={isHovered || isActive ? undefined : linked ? linked.color : undefined}
                onMouseEnter={() => {
                  if (interactive) updateHover(el.id)
                }}
                onMouseLeave={() => {
                  if (internalHoveredId === el.id || externalHoveredId === el.id) updateHover(undefined)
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
