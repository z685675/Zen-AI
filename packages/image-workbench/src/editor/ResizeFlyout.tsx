import type { ImageCanvasEditSubmitInput } from '@shared/config/imageCanvas'
import { computeRatioExpansion } from '@shared/config/imageEditPrompts'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

type ResizeValue = ImageCanvasEditSubmitInput['resize']

type Props = {
  resize: ResizeValue
  onChange: (next: ResizeValue) => void
  sourceSize: { width: number; height: number }
  annotationCount: number
  disabled: boolean
  onClose: () => void
}

const PRESET_RATIOS = [
  { ratio: '1:1', w: 18, h: 18 },
  { ratio: '3:2', w: 22, h: 15 },
  { ratio: '2:3', w: 15, h: 22 },
  { ratio: '4:3', w: 21, h: 16 },
  { ratio: '3:4', w: 16, h: 21 },
  { ratio: '16:9', w: 24, h: 14 },
  { ratio: '9:16', w: 14, h: 24 },
  { ratio: '21:9', w: 26, h: 11 }
] as const

const SIDES = ['top', 'right', 'bottom', 'left'] as const

export function ResizeFlyout({ resize, onChange, sourceSize, annotationCount, disabled, onClose }: Props) {
  const { t } = useTranslation()
  const activeRatio = resize && 'targetRatio' in resize ? resize.targetRatio : undefined
  const activeExpansion = resize && 'expansion' in resize ? resize.expansion : undefined
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(activeExpansion))

  const updateSide = (side: (typeof SIDES)[number], raw: string) => {
    const num = Math.max(0, Math.min(2048, Math.round(Number(raw) || 0)))
    const next = {
      top: activeExpansion?.top ?? 0,
      right: activeExpansion?.right ?? 0,
      bottom: activeExpansion?.bottom ?? 0,
      left: activeExpansion?.left ?? 0,
      [side]: num
    }
    if (next.top === 0 && next.right === 0 && next.bottom === 0 && next.left === 0) {
      onChange(undefined)
      return
    }
    onChange({ expansion: next })
  }

  return (
    <section
      className="canvas-flyout resize-flyout"
      role="region"
      aria-label={t('resize')}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}>
      <header className="flyout-header">
        <strong>📐 {t('resize')}</strong>
        <div className="flyout-header-actions">
          {resize && (
            <button type="button" className="subtle" disabled={disabled} onClick={() => onChange(undefined)}>
              {t('clearResize')}
            </button>
          )}
          <button type="button" className="subtle" aria-label={t('close')} onClick={onClose}>
            ×
          </button>
        </div>
      </header>

      {annotationCount > 0 && (
        <div className="flyout-notice">
          <span>{t('resizeExclusiveNotice')}</span>
        </div>
      )}

      <div className="resize-ratio-grid" role="group" aria-label={t('resizeRatios')}>
        {PRESET_RATIOS.map(({ ratio, w, h }) => {
          const pressed = activeRatio === ratio
          const est =
            sourceSize.width > 1 && sourceSize.height > 1
              ? computeRatioExpansion(sourceSize.width, sourceSize.height, ratio)
              : undefined
          return (
            <button
              key={ratio}
              type="button"
              className="resize-ratio-card"
              aria-pressed={pressed}
              disabled={disabled}
              onClick={() => onChange(pressed ? undefined : { targetRatio: ratio })}>
              <span className="resize-ratio-icon" style={{ width: w, height: h }} aria-hidden="true" />
              <strong>{ratio}</strong>
              {est && (
                <small className="muted">
                  {est.targetWidth}×{est.targetHeight}
                </small>
              )}
            </button>
          )
        })}
      </div>

      <details
        className="resize-advanced"
        open={advancedOpen || Boolean(activeExpansion)}
        onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>{t('resizeAdvanced')}</summary>
        <p className="muted">{t('resizeAdvancedHint')}</p>
        <div className="resize-sides-grid">
          {SIDES.map((side) => (
            <label key={side} className="resize-side-field">
              <span>{t(`edge.${side}`)}</span>
              <input
                type="number"
                min={0}
                max={2048}
                step={64}
                disabled={disabled}
                aria-label={t(`edge.${side}`)}
                value={activeExpansion?.[side] ?? 0}
                onChange={(e) => updateSide(side, e.target.value)}
              />
            </label>
          ))}
        </div>
      </details>
    </section>
  )
}
