import type { ImageCanvasCatalog } from '@shared/config/imageCanvas'
import type { ChangeEvent, Dispatch, RefObject, SetStateAction } from 'react'
import { useTranslation } from 'react-i18next'

import type { WorkbenchDraft } from '../draft'
import { dimensionKey, orderedImageDimensions } from '../imageDimensions'
import { FieldSelect } from './FieldSelect'
import { RatioResolutionPicker } from './RatioResolutionPicker'

type Props = {
  draft: WorkbenchDraft
  setDraft: Dispatch<SetStateAction<WorkbenchDraft>>
  catalog: ImageCanvasCatalog
  readingImages: boolean
  fileInput: RefObject<HTMLInputElement | null>
  promptInput: RefObject<HTMLTextAreaElement | null>
  onFiles: (event: ChangeEvent<HTMLInputElement>) => void
  setPreview: (preview: { src: string; alt: string }) => void
  setPromptEditorOpen: (value: boolean) => void
  setConfiguration: (value: boolean) => void
  hydrated: boolean
  valid: boolean
  incompatible: boolean
  submitting: boolean
  loadingCatalog: boolean
  generate: () => Promise<void>
  requestCount: number
}
export function CreationComposer({
  draft,
  setDraft,
  catalog,
  readingImages,
  fileInput,
  promptInput,
  onFiles,
  setPreview,
  setPromptEditorOpen,
  setConfiguration,
  hydrated,
  valid,
  incompatible,
  submitting,
  loadingCatalog,
  generate,
  requestCount
}: Props) {
  const { t } = useTranslation()
  const provider = catalog.find((item) => item.id === draft.providerId)
  const model = provider?.models.find((item) => item.id === draft.modelId)
  const capabilities = model?.capabilities
  const maxReferences = capabilities?.maxReferences ?? 0
  const dimension = capabilities?.dimensions.find((item) => dimensionKey(item) === draft.dimension)
  const dimensions = orderedImageDimensions(capabilities?.dimensions || [], draft.dimension)

  const targetCount = 1 + (draft.comparisons?.length || 0)
  return (
    <section className="composer">
      <div className="mode-line">
        <span className="mode-badge">{t(draft.references.length ? 'imageMode' : 'textMode')}</span>
      </div>
      <div className="reference-header">
        <strong>{t('references')}</strong>
        <small className="muted">
          {draft.references.length} / {capabilities?.maxReferences ?? 0}
        </small>
      </div>
      {readingImages && (
        <small role="status" className="muted">
          {t('readingImages')}
        </small>
      )}
      <div className="reference-grid">
        {draft.references.map((reference, index) => (
          <div className="reference" key={`${index}-${reference.slice(-24)}`}>
            <button
              type="button"
              className="reference-preview"
              aria-label={`${t('preview')} · ${t('references')} ${index + 1}`}
              title={t('preview')}
              onClick={() => setPreview({ src: reference, alt: `${t('references')} ${index + 1}` })}>
              <img src={reference} alt={`${t('references')} ${index + 1}`} />
            </button>
            <button
              type="button"
              className="reference-remove"
              aria-label={t('removeImage', { index: index + 1 })}
              onClick={() =>
                setDraft((current) => ({
                  ...current,
                  references: current.references.filter((_, i) => i !== index),
                  mask: undefined,
                  expansion: undefined
                }))
              }>
              ×
            </button>
            <span>{index + 1}</span>
          </div>
        ))}
        <button
          type="button"
          className="upload"
          disabled={draft.references.length >= maxReferences}
          onClick={() => fileInput.current?.click()}>
          <span>＋</span>
          {t('addImages')}
        </button>
      </div>
      <small className="muted upload-hint">{t('uploadHint')}</small>
      {(draft.mask || draft.expansion) && (
        <div className="actions">
          <small>{t(draft.mask ? 'maskApplied' : 'expansionApplied')}</small>
          <button
            type="button"
            onClick={() => setDraft((value) => ({ ...value, mask: undefined, expansion: undefined }))}>
            {t('clearMask')}
          </button>
        </div>
      )}
      <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={onFiles} />
      <div className="field prompt-field">
        <div className="prompt-header">
          <label htmlFor="image-prompt">{t('prompt')}</label>
          <button
            type="button"
            className={`prompt-expand-btn${draft.prompt.length > 90 || draft.prompt.includes('\n') ? ' emphasized' : ''}`}
            title={t('expandPrompt')}
            disabled={!hydrated}
            onClick={() => setPromptEditorOpen(true)}>
            <span aria-hidden="true">⤢</span>
            <span>{t('expandPrompt')}</span>
          </button>
        </div>
        <textarea
          id="image-prompt"
          ref={promptInput}
          value={draft.prompt}
          disabled={!hydrated}
          maxLength={32000}
          placeholder={t('promptPlaceholder')}
          onChange={(event) => setDraft((current) => ({ ...current, prompt: event.target.value }))}
          onKeyDown={(event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              !event.repeat
            ) {
              event.preventDefault()
              void generate()
            }
          }}
        />
      </div>
      {capabilities && (
        <RatioResolutionPicker
          dimensions={dimensions}
          selected={dimension}
          change={(value) => setDraft((current) => ({ ...current, dimension: value }))}
        />
      )}
      {capabilities && (
        <small className="muted">
          {t(capabilities.source)} ·{' '}
          {t('referenceLimit', { min: capabilities.minReferences, max: capabilities.maxReferences })}
        </small>
      )}
      <section id="image-advanced" className="advanced" aria-label={t('more')}>
        <h2>{t('more')}</h2>
        {capabilities?.supportsMask && draft.references.length === 1 && (
          <section className="editing-settings" aria-label={t('advancedEditing')}>
            <h3>{t('advancedEditing')}</h3>
            <p className="muted">{t('expansionHint')}</p>
            <div className="settings-grid">
              {(['top', 'right', 'bottom', 'left'] as const).map((edge) => (
                <label className="field" key={edge}>
                  <span>{t('edge.' + edge)}</span>
                  <input
                    type="number"
                    min={0}
                    max={2048}
                    step={16}
                    value={draft.expansion?.[edge] || 0}
                    onChange={(event) => {
                      const expansion = {
                        top: 0,
                        right: 0,
                        bottom: 0,
                        left: 0,
                        ...draft.expansion,
                        [edge]: Number(event.target.value)
                      }
                      setDraft((value) => ({
                        ...value,
                        mask: undefined,
                        expansion: Object.values(expansion).some((value) => value > 0) ? expansion : undefined
                      }))
                    }}
                  />
                </label>
              ))}
            </div>
          </section>
        )}
        <div className="settings-grid">
          {(!!capabilities?.qualities.length || draft.quality !== 'auto') && (
            <FieldSelect
              label={t('quality')}
              value={draft.quality}
              options={[...new Set(['auto', ...(capabilities?.qualities || [])])].map((value) => ({
                value,
                label: t(value, { defaultValue: value })
              }))}
              onChange={(value) => setDraft((current) => ({ ...current, quality: value }))}
            />
          )}
          {(!!capabilities?.backgrounds.length || draft.background !== 'auto') && (
            <FieldSelect
              label={t('background')}
              value={draft.background}
              options={[...new Set(['auto', ...(capabilities?.backgrounds || [])])].map((value) => ({
                value,
                label: t(value, { defaultValue: value })
              }))}
              onChange={(value) => setDraft((current) => ({ ...current, background: value }))}
            />
          )}
          {((capabilities?.maxImages || 0) > 1 || draft.count > (capabilities?.maxImages || 1)) && (
            <FieldSelect
              label={t('count')}
              value={String(draft.count)}
              options={Array.from({ length: capabilities?.maxImages || 1 }, (_, i) => ({
                value: String(i + 1),
                label: String(i + 1)
              }))}
              onChange={(value) => setDraft((current) => ({ ...current, count: Number(value) }))}
            />
          )}
        </div>
        {model && capabilities?.source !== 'server' && (
          <button type="button" onClick={() => setConfiguration(true)}>
            {t('configure')}
          </button>
        )}
        <section className="model-comparison" aria-label={t('comparison')}>
          <h3>{t('comparison')}</h3>
          <p className="muted">{t('comparisonHint')}</p>
          <div className="comparison-models">
            {catalog
              .flatMap((provider) => provider.models.map((model) => ({ provider, model })))
              .filter((value) => value.provider.id !== draft.providerId || value.model.id !== draft.modelId)
              .map((value) => {
                const checked = (draft.comparisons || []).some(
                  (target) => target.providerId === value.provider.id && target.modelId === value.model.id
                )
                return (
                  <label className="check-field" key={JSON.stringify([value.provider.id, value.model.id])}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && (draft.comparisons?.length || 0) >= 3}
                      onChange={() =>
                        setDraft((current) => ({
                          ...current,
                          comparisons: checked
                            ? current.comparisons?.filter(
                                (target) => target.providerId !== value.provider.id || target.modelId !== value.model.id
                              )
                            : [
                                ...(current.comparisons || []),
                                { providerId: value.provider.id, modelId: value.model.id }
                              ]
                        }))
                      }
                    />
                    {value.provider.name} · {value.model.name}
                  </label>
                )
              })}
          </div>
        </section>
      </section>
      {!catalog.length && !loadingCatalog && (
        <div className="callout">
          <strong>{t('noProviders')}</strong>
          <p>{t('noProvidersHint')}</p>
        </div>
      )}
      {provider?.error && (
        <p className="error">{t('errors.' + provider.error, { defaultValue: t('errors.catalog_unavailable') })}</p>
      )}
      {provider && !model && <p className="error">{t('noModel')}</p>}
      {model && capabilities && !dimension && <p className="error">{t('chooseDimension')}</p>}
      {incompatible && <p className="error">{t('unsupported')}</p>}
      {requestCount > 1 && <p className="callout">{t('batchBilling', { count: requestCount })}</p>}
      <button
        type="button"
        className="primary generate"
        aria-keyshortcuts="Control+Enter Meta+Enter"
        disabled={!valid}
        onClick={() => void generate()}>
        {submitting
          ? t('submitting')
          : `${targetCount > 1 ? t('generateComparison', { count: targetCount }) : t('generate')} ↑`}
      </button>
    </section>
  )
}
