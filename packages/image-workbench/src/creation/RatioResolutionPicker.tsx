import type { ImageCanvasDimension } from '@shared/config/imageCanvas'
import { useTranslation } from 'react-i18next'

import { dimensionKey, imageDimensionLabel } from '../imageDimensions'
import { FieldSelect } from './FieldSelect'

function tier(d: ImageCanvasDimension) {
  if (d.resolution) return d.resolution
  const edge = Math.max(...d.size.split('x').map(Number))
  return !edge ? 'auto' : edge <= 1536 ? '1K' : edge <= 2560 ? '2K' : '4K'
}
export function RatioResolutionPicker({
  dimensions,
  selected,
  change
}: {
  dimensions: ImageCanvasDimension[]
  selected?: ImageCanvasDimension
  change: (key: string) => void
}) {
  const { t } = useTranslation()
  const ratios = [...new Set(dimensions.map((d) => d.ratio))]
  const options = dimensions.filter((d) => d.ratio === selected?.ratio)
  const levels = [...new Set(options.map(tier))]
  return (
    <section className="ratio-picker">
      <FieldSelect
        label={t('imageSize')}
        value={selected ? dimensionKey(selected) : ''}
        options={[
          ...(!selected ? [{ value: '', label: t('chooseDimension') }] : []),
          ...dimensions.map((item) => ({ value: dimensionKey(item), label: imageDimensionLabel(item, t) }))
        ]}
        onChange={change}
      />
      <div className="ratio-grid">
        {ratios.map((ratio) => {
          const [w, h] = ratio.split(':').map(Number)
          const list = dimensions.filter((d) => d.ratio === ratio)
          const next = list.find((d) => selected && tier(d) === tier(selected)) ?? list[0]
          return (
            <button
              type="button"
              key={ratio}
              aria-pressed={selected?.ratio === ratio}
              title={imageDimensionLabel(next, t)}
              onClick={() => change(dimensionKey(next))}>
              {w && h ? (
                <span style={{ width: (20 * w) / Math.max(w, h), height: (20 * h) / Math.max(w, h) }} />
              ) : (
                <b>✧</b>
              )}
              {ratio === 'auto' ? t('auto') : ratio}
            </button>
          )
        })}
      </div>
      {!!levels.length && (
        <div className="res-row">
          {levels.map((level) => (
            <button
              key={level}
              type="button"
              aria-pressed={!!selected && tier(selected) === level}
              onClick={() => change(dimensionKey(options.find((d) => tier(d) === level)!))}>
              {level === 'auto' ? t('auto') : level}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
