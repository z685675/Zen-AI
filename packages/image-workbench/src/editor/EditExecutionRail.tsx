import type {
  CanvasEditAnnotation,
  DetectedImageElement,
  ImageCanvasEditSubmitInput,
  ImageCanvasModel
} from '@shared/config/imageCanvas'
import { resolveOperationRoute } from '@shared/config/imageEditPrompts'
import { useTranslation } from 'react-i18next'

export type EditDraft = {
  pending?: { taskId: string; batchId: string; extraIds?: string[] }
  extraKeys?: string[]
  protectOutside?: boolean
  resolution?: ImageCanvasEditSubmitInput['resolution']
  annotations: CanvasEditAnnotation[]
  prompt: string
  modelKey: string
  restyle?: ImageCanvasEditSubmitInput['restyle']
  resize?: ImageCanvasEditSubmitInput['resize']
  detectedElements?: DetectedImageElement[]
}
export type Choice = { key: string; label: string; providerId: string; model: ImageCanvasModel }
type Props = {
  draft: EditDraft
  change: (d: EditDraft) => void
  choices: Choice[]
  choice?: Choice
  sourceSize: { width: number; height: number }
  submitted: boolean
  busy: boolean
  disabled: boolean
  select: (id?: number) => void
  hover: (id?: number) => void
  highlight?: number
  apply: () => void
  hasVisionModel: boolean
  analyzing: boolean
  detectedCount: number
  onAnalyze: (forceRefresh?: boolean) => void
  onCancelAnalyze: () => void
  onClearElements: () => void
  onPreviewImage?: (src: string, alt: string) => void
}
export function EditExecutionRail({
  draft,
  change,
  choices,
  choice,
  sourceSize,
  submitted,
  busy,
  disabled,
  select,
  hover,
  highlight,
  apply,
  hasVisionModel,
  analyzing,
  detectedCount,
  onAnalyze,
  onCancelAnalyze,
  onClearElements,
  onPreviewImage
}: Props) {
  const { t } = useTranslation()
  const { annotations, prompt, restyle, resize } = draft
  const caps = choice?.model.capabilities
  const hasRestyle = Boolean(restyle && (restyle.prompt?.trim() || restyle.referenceDataUrl))
  const hasResize = Boolean(resize)
  const routeInput = { annotations, restyle: hasRestyle ? restyle : undefined, resize, sourceSize }
  const route =
    caps && (hasResize || hasRestyle || annotations.length) ? resolveOperationRoute(routeInput, caps) : undefined
  const extras = draft.extraKeys ?? []
  const total = extras.length + 1
  const incompatible = extras.some((key) => {
    const other = choices.find((c) => c.key === key)?.model.capabilities
    return !other || !resolveOperationRoute(routeInput, other).supported
  })
  const protectDisabled = disabled || hasResize || (hasRestyle && restyle?.scope === 'whole')
  const protectChecked = protectDisabled ? false : (draft.protectOutside ?? true)
  const ready = hasResize
    ? true
    : hasRestyle
      ? restyle!.scope === 'whole'
        ? annotations.length === 0
        : annotations.length > 0
      : annotations.length > 0 &&
        annotations.every(
          (a) => a.operation === 'erase' || a.prompt?.trim() || a.referenceDataUrl || prompt.trim()
        )
  return (
    <aside className="composer execution-rail">
      <div className="rail-scroll">
        <header>
          <strong>
            {hasResize
              ? t('resize')
              : hasRestyle
                ? t('restyle')
                : `${t('changes')} · ${annotations.length}/8`}
          </strong>
          <button
            type="button"
            className="subtle"
            disabled={disabled || (!annotations.length && !hasRestyle && !hasResize)}
            onClick={() => {
              select()
              change({ ...draft, annotations: [], restyle: undefined, resize: undefined })
            }}>
            {t('clearPins')}
          </button>
        </header>
        {hasResize && resize && (
          <div className="active-mode-card">
            <div>
              <strong>
                📐{' '}
                {'targetRatio' in resize
                  ? `${t('resize')} · ${resize.targetRatio}`
                  : `${t('resizeAdvanced')} (+${resize.expansion.top}/+${resize.expansion.right}/+${resize.expansion.bottom}/+${resize.expansion.left})`}
              </strong>
              <button
                type="button"
                className="subtle"
                disabled={disabled}
                onClick={() => change({ ...draft, resize: undefined })}>
                ×
              </button>
            </div>
            <small className="muted">{t('resizeExclusiveNotice')}</small>
          </div>
        )}
        {!hasResize && hasRestyle && restyle && (
          <div className="active-mode-card">
            <div>
              <strong>
                🎨 {restyle.scope === 'selection' ? t('restyleSelection') : t('restyleWhole')}
              </strong>
              <button
                type="button"
                className="subtle"
                disabled={disabled}
                onClick={() => change({ ...draft, restyle: undefined })}>
                ×
              </button>
            </div>
            {restyle.prompt && <small className="muted active-mode-snippet">{restyle.prompt}</small>}
            {restyle.referenceDataUrl && (
              <div className="active-mode-ref">
                {onPreviewImage ? (
                  <button
                    type="button"
                    className="ref-thumb-preview"
                    aria-label={`${t('preview')} · ${t('restyleTransfer')}`}
                    title={t('preview')}
                    onClick={() => onPreviewImage(restyle.referenceDataUrl!, t('restyleTransfer'))}>
                    <img alt={t('restyleTransfer')} src={restyle.referenceDataUrl} />
                  </button>
                ) : (
                  <img alt="" src={restyle.referenceDataUrl} />
                )}
                <small className="muted">{t('restyleTransfer')}</small>
              </div>
            )}
            {restyle.scope === 'whole' && annotations.length > 0 && (
              <small className="error">{t('restyleWholeConflict', { count: annotations.length })}</small>
            )}
            {restyle.scope === 'selection' && annotations.length === 0 && (
              <small className="muted">{t('restyleSelectionHint')}</small>
            )}
          </div>
        )}
        <div className="vision-rail-bar">
          {analyzing ? (
            <>
              <button type="button" onClick={onCancelAnalyze}>
                {t('cancelAnalyze')}
              </button>
              <small className="muted">{t('cancelAnalyzeHint')}</small>
            </>
          ) : (
            <>
              <div className="vision-rail-actions">
                <button
                  type="button"
                  disabled={disabled || !hasVisionModel}
                  onClick={() => onAnalyze(detectedCount > 0)}>
                  {detectedCount > 0 ? t('reanalyzeElements') : t('analyzeElements')}
                </button>
                {detectedCount > 0 && (
                  <button type="button" className="subtle" disabled={disabled} onClick={onClearElements}>
                    ✕ {t('clearElements')}
                  </button>
                )}
              </div>
              {!hasVisionModel && <small className="muted">{t('noVisionModelHint')}</small>}
              {hasVisionModel && detectedCount > 0 && (
                <small className="muted">{t('elementsCount', { count: detectedCount })}</small>
              )}
            </>
          )}
        </div>
        {!annotations.length && !hasRestyle && !hasResize && (
          <div className="draw-hint">
            <b>⌁</b>
            <strong>{t('drawFirst')}</strong>
            <p>{t('drawHelp')}</p>
          </div>
        )}
        {!hasResize &&
          annotations.map((a) => (
            <button
              type="button"
              className="pin-row"
              key={a.number}
              aria-pressed={highlight === a.number}
              disabled={disabled}
              onMouseEnter={() => hover(a.number)}
              onMouseLeave={() => hover()}
              onClick={() => select(a.number)}>
              <b style={{ background: a.color }}>{a.number}</b>
              <span>
                {hasRestyle && restyle?.scope === 'selection'
                  ? a.label
                    ? `${t('restyleSelection')} · ${a.label}`
                    : t('restyleSelection')
                  : a.operation === 'erase'
                    ? a.label
                      ? `${t('erase')} · ${a.label}`
                      : t('erase')
                    : a.label
                      ? a.prompt
                        ? `${a.label} · ${a.prompt}`
                        : a.label
                      : a.prompt || t('pinHint')}
              </span>
              {a.referenceDataUrl && <img alt="" src={a.referenceDataUrl} />}
              <span aria-hidden="true">›</span>
            </button>
          ))}
        <label className="field">
          {t('extra')}
          <textarea
            rows={2}
            disabled={disabled}
            maxLength={16000}
            placeholder={t('extraHint')}
            value={prompt}
            onChange={(e) => change({ ...draft, prompt: e.target.value })}
          />
        </label>
        <div className="protect-settings">
          <label className="check-field">
            <input
              type="checkbox"
              checked={protectChecked}
              disabled={protectDisabled}
              onChange={(e) => change({ ...draft, protectOutside: e.target.checked })}
            />
            {t('protectOutside')}
          </label>
          <small className="muted">
            {hasResize
              ? t('resizeExclusiveNotice')
              : hasRestyle && restyle?.scope === 'whole'
                ? t('restyleWholeProtectDisabled')
                : t('protectNote')}
          </small>
        </div>
        <div className="execution-model">
          <label className="resolution-line">
            {t('editResolution')}
            <select
              disabled={disabled}
              value={draft.resolution ?? 'follow'}
              onChange={(e) => change({ ...draft, resolution: e.target.value as EditDraft['resolution'] })}>
              <option value="follow">{t('followSource')}</option>
              {['1K', '2K', '4K'].map((key) => (
                <option key={key}>{key}</option>
              ))}
            </select>
          </label>
          <label className="field">
            {t('editModel')}
            <select
              disabled={disabled || !choices.length}
              value={choice?.key || ''}
              onChange={(e) =>
                change({ ...draft, modelKey: e.target.value, extraKeys: extras.filter((k) => k !== e.target.value) })
              }>
              {!choice && (
                <option value="" disabled>
                  {t('editModel')}
                </option>
              )}
              {choices.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <div>
            <span className="muted">{t('strategy')}</span>
            <span className="mode-badge">{route ? t(route.strategy) : t('autoMatch')}</span>
          </div>
          {!choices.length && <p className="error">{t('noEditModel')}</p>}
          {route && !route.supported && (
            <p className="error">{t('editLimit', { required: route.required, max: caps?.maxReferences })}</p>
          )}
        </div>
        {(choices.length > 1 || extras.length > 0) && (
          <section className="extra-models">
            <strong>{t('parallelEdit')}</strong>
            {choices
              .filter((c) => c !== choice)
              .map((c) => {
                const checked = extras.includes(c.key)
                const other =
                  c.model.capabilities && (hasResize || hasRestyle || annotations.length)
                    ? resolveOperationRoute(routeInput, c.model.capabilities)
                    : undefined
                const blocked = other && !other.supported
                return (
                  <label key={c.key} className="check-field">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled || (!checked && (total >= 4 || blocked))}
                      onChange={() =>
                        change({
                          ...draft,
                          extraKeys: checked ? extras.filter((key) => key !== c.key) : [...extras, c.key]
                        })
                      }
                    />
                    <span title={c.label}>{c.label}</span>
                    <small className={blocked ? 'error' : 'mode-badge'}>
                      {blocked ? t('incompatibleModel') : other ? t(other.strategy) : t('autoMatch')}
                    </small>
                  </label>
                )
              })}
            {extras.some((k) => !choices.some((c) => c.key === k)) && (
              <button type="button" disabled={disabled} onClick={() => change({ ...draft, extraKeys: [] })}>
                {t('errors.model_unavailable')} ×
              </button>
            )}
          </section>
        )}
      </div>
      <footer className="rail-footer">
        <small className="muted" aria-live="polite">
          {submitted ? t('editSubmitted') : t('editBilling', { total })}
        </small>
        <button
          type="button"
          className="primary generate"
          disabled={disabled || submitted || incompatible || !ready || !route?.supported}
          onClick={apply}>
          {busy ? t('running') : '✧ ' + (total === 1 ? t('applyEdit') : t('editMany', { total }) + ' ↑')}
        </button>
      </footer>
    </aside>
  )
}
