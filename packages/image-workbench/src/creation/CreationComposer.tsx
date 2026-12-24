import type { ImageCanvasCatalog } from '@shared/config/imageCanvas'
import { type ChangeEvent, type Dispatch, type RefObject, type SetStateAction, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { WorkbenchDraft } from '../draft'
import { dimensionKey, orderedImageDimensions } from '../imageDimensions'
import type { PromptEnhancementController } from '../usePromptEnhancement'
import type { WorkbenchVoiceController } from '../useWorkbenchVoiceInput'
import { WorkbenchVoiceButton, WorkbenchVoiceStatusBars } from '../WorkbenchVoiceControls'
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
  continuingFromCurrent?: boolean
  lastSubmittedRefCount?: number
  onRestoreLastSubmitted?: () => void
  onClearReferences?: () => void
  onReferencesModified?: () => void
  enhancement?: PromptEnhancementController
  voice?: WorkbenchVoiceController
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
  requestCount,
  continuingFromCurrent = false,
  lastSubmittedRefCount,
  onRestoreLastSubmitted,
  onClearReferences,
  onReferencesModified,
  enhancement,
  voice
}: Props) {
  const { t } = useTranslation()
  const [comparisonOpen, setComparisonOpen] = useState(false)
  const provider = catalog.find((item) => item.id === draft.providerId)
  const model = provider?.models.find((item) => item.id === draft.modelId)
  const capabilities = model?.capabilities
  const maxReferences = capabilities?.maxReferences ?? 0
  const dimension = capabilities?.dimensions.find((item) => dimensionKey(item) === draft.dimension)
  const dimensions = orderedImageDimensions(capabilities?.dimensions || [], draft.dimension)

  const targetCount = 1 + (draft.comparisons?.length || 0)
  const refCount = draft.references.length
  const isContinue = continuingFromCurrent && refCount > 0
  const modeLabel = isContinue
    ? t('continueMode')
    : refCount > 0
      ? t('imageMode', { count: refCount })
      : t('textMode')
  const submitLabel = submitting
    ? t('submitting')
    : targetCount > 1
      ? `${
          isContinue
            ? t('generateComparisonContinue', { count: targetCount })
            : refCount > 0
              ? t('generateComparisonWithRefs', { count: targetCount, refs: refCount })
              : t('generateComparison', { count: targetCount })
        } ↑`
      : `${
          isContinue
            ? t('generateContinue')
            : refCount > 0
              ? t('generateWithRefs', { count: refCount })
              : t('generate')
        } ↑`
  const showRestoreLast =
    lastSubmittedRefCount !== undefined &&
    Boolean(onRestoreLastSubmitted) &&
    !draft.prompt.trim() &&
    refCount === 0
  return (
    <section className="composer">
      <div className="mode-line">
        <span className={`mode-badge${isContinue ? ' mode-continue' : ''}`}>{modeLabel}</span>
        <small className="muted paste-hint-badge">{t('pasteImageBadge')}</small>
      </div>
      {showRestoreLast && (
        <div className="restore-last-banner" role="status">
          <span className="muted">{t('clearedForNextHint')}</span>
          <button type="button" className="restore-last-btn" onClick={onRestoreLastSubmitted}>
            ↻{' '}
            {lastSubmittedRefCount > 0
              ? t('restoreLastSubmissionWithRefs', { count: lastSubmittedRefCount })
              : t('restoreLastSubmission')}
          </button>
        </div>
      )}
      <div className="reference-header">
        <strong>{t('references')}</strong>
        <div className="reference-header-right">
          {refCount > 0 && onClearReferences && (
            <button type="button" className="subtle clear-refs-btn" onClick={onClearReferences}>
              {t('clearReferences')}
            </button>
          )}
          <small className="muted">
            {refCount} / {capabilities?.maxReferences ?? 0}
          </small>
        </div>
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
              onClick={() => {
                onReferencesModified?.()
                setDraft((current) => ({
                  ...current,
                  references: current.references.filter((_, i) => i !== index),
                  mask: undefined,
                  expansion: undefined
                }))
              }}>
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
          <div className="prompt-header-actions">
            {voice && (
              <WorkbenchVoiceButton
                voice={voice}
                disabled={!hydrated || submitting || readingImages || Boolean(enhancement?.enhancing)}
                getTextarea={() => promptInput.current}
              />
            )}
            {enhancement && (
              <>
                {enhancement.canUndo && !enhancement.enhancing && !voice?.isActive && (
                  <button type="button" className="prompt-undo-btn" onClick={enhancement.undo}>
                    {t('promptEnhance.undoButton')}
                  </button>
                )}
                {enhancement.enhancing ? (
                  <button
                    type="button"
                    className="prompt-enhance-btn enhancing"
                    title={enhancement.cancelTooltip}
                    onClick={enhancement.cancel}>
                    {t('promptEnhance.cancelButton')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="prompt-enhance-btn"
                    disabled={!enhancement.canEnhance || Boolean(voice?.isActive)}
                    title={enhancement.unavailableHint || undefined}
                    onClick={enhancement.trigger}>
                    {enhancement.buttonLabel}
                  </button>
                )}
              </>
            )}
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
        </div>
        {enhancement && (
          <>
            {enhancement.overflowRefCount > 0 && (
              <small className="prompt-enhance-hint">
                {t('promptEnhance.overflowRefsHint', { count: enhancement.overflowRefCount })}
              </small>
            )}
            {enhancement.outOfRangeRefHint && (
              <small className="prompt-enhance-hint">{t('promptEnhance.outOfRangeRefHint')}</small>
            )}
            {enhancement.unavailableHint && !enhancement.error && (
              <div className="prompt-enhance-bar" role="status">
                <span>{enhancement.unavailableHint}</span>
                {enhancement.canRecheck && (
                  <div className="prompt-enhance-bar-actions">
                    <button type="button" onClick={enhancement.recheck}>
                      {t('promptEnhance.recheckButton')}
                    </button>
                  </div>
                )}
              </div>
            )}
            {enhancement.pendingThirdPartyConfirm && (
              <div className="prompt-enhance-bar" role="status">
                <span>
                  {t('promptEnhance.thirdPartyConfirm', {
                    provider: enhancement.pendingThirdPartyConfirm.providerName,
                    model: enhancement.pendingThirdPartyConfirm.modelId
                  })}
                </span>
                <div className="prompt-enhance-bar-actions">
                  <button type="button" className="primary" onClick={enhancement.confirmThirdParty}>
                    {t('promptEnhance.thirdPartyConfirmAction')}
                  </button>
                  <button type="button" onClick={enhancement.dismissThirdParty}>
                    {t('promptEnhance.thirdPartyCancelAction')}
                  </button>
                </div>
              </div>
            )}
            {enhancement.error && (
              <div className="prompt-enhance-bar error" role="alert">
                <span>{enhancement.error}</span>
                {enhancement.canRecheck && (
                  <div className="prompt-enhance-bar-actions">
                    <button type="button" onClick={enhancement.recheck}>
                      {t('promptEnhance.recheckButton')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
        {voice && <WorkbenchVoiceStatusBars voice={voice} />}
        <textarea
          id="image-prompt"
          ref={promptInput}
          className={enhancement?.justEnhanced ? 'prompt-just-enhanced' : undefined}
          value={voice ? voice.displayValue(draft.prompt) : draft.prompt}
          disabled={!hydrated}
          readOnly={Boolean(enhancement?.enhancing || voice?.isActive)}
          maxLength={32000}
          placeholder={t('promptPlaceholder')}
          onChange={(event) => {
            if (enhancement?.enhancing || voice?.isActive) return
            enhancement?.onManualPromptEdit()
            setDraft((current) => ({ ...current, prompt: event.target.value }))
          }}
          onKeyDown={(event) => {
            if (voice?.isActive && event.key === 'Escape') {
              event.preventDefault()
              voice.cancel()
              return
            }
            if (
              !enhancement?.enhancing &&
              !voice?.isActive &&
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
          allDimensions={capabilities.dimensions}
          selected={dimension}
          change={(value) => setDraft((current) => ({ ...current, dimension: value }))}
        />
      )}
      {((capabilities?.maxImages || 0) > 1 ||
        draft.count > (capabilities?.maxImages || 1) ||
        !!capabilities?.qualities.length ||
        draft.quality !== 'auto' ||
        !!capabilities?.backgrounds.length ||
        draft.background !== 'auto') && (
        <div className="composer-inline-options">
          {((capabilities?.maxImages || 0) > 1 || draft.count > (capabilities?.maxImages || 1)) && (
            <div className="inline-count-row">
              <span>{t('count')}</span>
              <div className="count-pills" role="group" aria-label={t('count')}>
                {Array.from({ length: Math.max(capabilities?.maxImages || 1, draft.count) }, (_, i) => i + 1).map(
                  (num) => (
                    <button
                      key={num}
                      type="button"
                      aria-pressed={draft.count === num}
                      onClick={() => setDraft((current) => ({ ...current, count: num }))}>
                      {num}
                    </button>
                  )
                )}
              </div>
            </div>
          )}
          {(!!capabilities?.qualities.length ||
            draft.quality !== 'auto' ||
            !!capabilities?.backgrounds.length ||
            draft.background !== 'auto') && (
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
            </div>
          )}
        </div>
      )}
      {catalog.flatMap((p) => p.models).length > 1 && (
        <section className="comparison-collapsible" aria-label={t('comparison')}>
          <button
            type="button"
            className="comparison-toggle-btn"
            aria-expanded={comparisonOpen || (draft.comparisons?.length || 0) > 0}
            onClick={() => setComparisonOpen((open) => !open)}>
            <span>
              ⊞ {t('comparison')}
              {(draft.comparisons?.length || 0) > 0 && (
                <em className="badge">{draft.comparisons!.length}</em>
              )}
            </span>
            <span aria-hidden="true">{comparisonOpen || (draft.comparisons?.length || 0) > 0 ? '▾' : '▸'}</span>
          </button>
          {(comparisonOpen || (draft.comparisons?.length || 0) > 0) && (
            <div className="comparison-panel">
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
                                    (target) =>
                                      target.providerId !== value.provider.id || target.modelId !== value.model.id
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
            </div>
          )}
        </section>
      )}
      {model && capabilities?.source !== 'server' && (
        <button type="button" className="subtle configure-link-btn" onClick={() => setConfiguration(true)}>
          ⚙ {t('configure')}
        </button>
      )}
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
        disabled={!valid || Boolean(enhancement?.enhancing)}
        onClick={() => void generate()}>
        {submitLabel}
      </button>
    </section>
  )
}
