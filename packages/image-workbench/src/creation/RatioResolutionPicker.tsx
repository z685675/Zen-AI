import type { ImageCanvasDimension } from '@shared/config/imageCanvas'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { dimensionKey, imageDimensionLabel } from '../imageDimensions'

const TIER_ORDER = ['auto', '1K', '2K', '4K'] as const
const PRIMARY_RATIO_ORDER = ['auto', '1:1', '16:9', '9:16', '4:3', '3:4'] as const

function tier(d: ImageCanvasDimension): string {
  if (d.resolution) return d.resolution
  const edge = Math.max(...d.size.split('x').map(Number))
  return !edge ? 'auto' : edge <= 1536 ? '1K' : edge <= 2560 ? '2K' : '4K'
}

export function RatioResolutionPicker({
  dimensions,
  allDimensions,
  selected,
  change
}: {
  dimensions: ImageCanvasDimension[]
  allDimensions?: ImageCanvasDimension[]
  selected?: ImageCanvasDimension
  change: (key: string) => void
}) {
  const { t } = useTranslation()
  const [showMoreRatios, setShowMoreRatios] = useState(false)
  const pool = allDimensions && allDimensions.length ? allDimensions : dimensions

  const allRatios = [...new Set(dimensions.map((d) => d.ratio))]
  const primaryRatios: string[] = PRIMARY_RATIO_ORDER.filter((r) => allRatios.includes(r))
  if (primaryRatios.length < 4) {
    for (const r of allRatios) {
      if (!primaryRatios.includes(r)) primaryRatios.push(r)
      if (primaryRatios.length >= 5) break
    }
  }
  const extraRatios = allRatios.filter((r) => !primaryRatios.includes(r))
  const selectedIsExtra = Boolean(selected && extraRatios.includes(selected.ratio))

  const rawTiers = [...new Set(dimensions.map(tier))]
  const levels = [
    ...TIER_ORDER.filter((lvl) => rawTiers.includes(lvl)),
    ...rawTiers.filter((lvl) => !(TIER_ORDER as readonly string[]).includes(lvl))
  ]

  const pickRatio = (ratio: string) => {
    const list = dimensions.filter((d) => d.ratio === ratio)
    const next = list.find((d) => selected && tier(d) === tier(selected)) ?? list[0]
    if (next) change(dimensionKey(next))
  }

  const pickTier = (level: string) => {
    const sameRatio = selected ? pool.find((d) => d.ratio === selected.ratio && tier(d) === level) : undefined
    const autoFallback = level === 'auto' ? pool.find((d) => d.ratio === 'auto' || tier(d) === 'auto') : undefined
    const squareFallback = dimensions.find((d) => d.ratio === '1:1' && tier(d) === level)
    const anyFallback = dimensions.find((d) => tier(d) === level) ?? pool.find((d) => tier(d) === level)
    const next = sameRatio ?? autoFallback ?? squareFallback ?? anyFallback
    if (next) change(dimensionKey(next))
  }

  const activeTier = selected ? tier(selected) : undefined
  const summaryText = selected ? imageDimensionLabel(selected, t) : t('chooseDimension')

  return (
    <section className="ratio-picker compact-spec-picker" aria-label={t('imageSpec')}>
      {levels.length > 0 && (
        <div className="spec-block">
          <div className="spec-row-header">
            <span>{t('resolutionTier')}</span>
            <small className="muted spec-summary" title={summaryText}>
              {summaryText}
            </small>
          </div>
          <div className="res-row" role="group" aria-label={t('resolutionTier')}>
            {levels.map((level) => {
              const target =
                (selected ? dimensions.find((d) => d.ratio === selected.ratio && tier(d) === level) : undefined) ??
                dimensions.find((d) => d.ratio === '1:1' && tier(d) === level) ??
                dimensions.find((d) => tier(d) === level)
              return (
                <button
                  type="button"
                  key={level}
                  aria-pressed={activeTier === level}
                  title={target ? imageDimensionLabel(target, t) : undefined}
                  onClick={() => pickTier(level)}>
                  {level === 'auto' ? t('auto') : level}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {allRatios.length > 1 && (
        <div className="spec-block">
          <div className="spec-row-header">
            <span>{t('aspectRatioLabel')}</span>
          </div>
          <div className="ratio-pill-row" role="group" aria-label={t('resizeRatios')}>
            {primaryRatios.map((ratio) => {
              const list = dimensions.filter((d) => d.ratio === ratio)
              const next = list.find((d) => selected && tier(d) === tier(selected)) ?? list[0]
              return (
                <button
                  type="button"
                  key={ratio}
                  aria-pressed={selected?.ratio === ratio}
                  title={next ? imageDimensionLabel(next, t) : undefined}
                  onClick={() => {
                    pickRatio(ratio)
                    setShowMoreRatios(false)
                  }}>
                  {ratio === 'auto' ? t('auto') : ratio}
                </button>
              )
            })}
            {extraRatios.length > 0 && (
              <button
                type="button"
                className="ratio-more-toggle"
                aria-expanded={showMoreRatios}
                aria-pressed={selectedIsExtra}
                onClick={() => setShowMoreRatios((v) => !v)}>
                {selectedIsExtra ? `${selected!.ratio} ▾` : `${t('moreRatios')} ▾`}
              </button>
            )}
          </div>
          {showMoreRatios && extraRatios.length > 0 && (
            <div className="ratio-pill-row ratio-pill-extra" role="group" aria-label={t('moreRatios')}>
              {extraRatios.map((ratio) => {
                const list = dimensions.filter((d) => d.ratio === ratio)
                const next = list.find((d) => selected && tier(d) === tier(selected)) ?? list[0]
                return (
                  <button
                    type="button"
                    key={ratio}
                    aria-pressed={selected?.ratio === ratio}
                    title={next ? imageDimensionLabel(next, t) : undefined}
                    onClick={() => {
                      pickRatio(ratio)
                      setShowMoreRatios(false)
                    }}>
                    {ratio}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
