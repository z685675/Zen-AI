import type { ImageCanvasBridge, ImageCanvasTask } from '@shared/config/imageCanvas'
import { useTranslation } from 'react-i18next'

import { AssetThumbnail } from '../creation/AssetThumbnail'

export function BatchPicker({
  siblings,
  assetId,
  open,
  bridge,
  picking,
  setPicking,
  disabled
}: {
  siblings: ImageCanvasTask[]
  assetId: string
  open: (id: string) => void
  bridge: ImageCanvasBridge
  picking: boolean
  setPicking: (v: boolean) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  if (!siblings.length) return null
  const name = (v: ImageCanvasTask) => v.modelName || v.modelId
  const available = (v: ImageCanvasTask) => v.status === 'completed' && !!v.assets[0]
  return (
    <>
      <div className="batch-switch">
        {siblings.map((v) => (
          <button
            key={v.id}
            type="button"
            disabled={disabled || !available(v)}
            title={v.providerName || v.providerId}
            aria-pressed={v.assets[0] === assetId}
            onClick={() => open(v.assets[0])}>
            {name(v)}
            {!available(v) && ' · ' + t(v.status)}
          </button>
        ))}
        {siblings.length > 1 && (
          <button type="button" disabled={disabled} onClick={() => setPicking(!picking)}>
            ⊞ {t('pickGrid')}
          </button>
        )}
      </div>
      {picking && (
        <section className="batch-grid" aria-label={t('pickGrid')}>
          <header>
            <strong>{t('pickGrid')}</strong>
            <button type="button" onClick={() => setPicking(false)}>
              ← {t('returnEdit')}
            </button>
          </header>
          <div>
            {siblings.map((v) => (
              <article key={v.id}>
                <strong>
                  {v.providerName || v.providerId} · {name(v)}
                </strong>
                {available(v) ? (
                  <>
                    <AssetThumbnail bridge={bridge} id={v.assets[0]} edge={1024} />
                    <small>{v.protectOutsideState ? t(v.protectOutsideState) : v.outputSizes?.[0]}</small>
                    <button type="button" className="primary" onClick={() => open(v.assets[0])}>
                      {t('pickVersion')}
                    </button>
                  </>
                ) : (
                  <p>
                    {t(v.status)} {v.error && t('errors.' + v.error, { defaultValue: t('errors.generic') })}
                  </p>
                )}
              </article>
            ))}
          </div>
        </section>
      )}
    </>
  )
}
