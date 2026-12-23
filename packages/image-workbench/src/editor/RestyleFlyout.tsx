import type { ImageCanvasEditSubmitInput } from '@shared/config/imageCanvas'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { blobToDataUrl, extractClipboardImages } from '../browserImages'
import { CURATED_STYLE_PRESETS, type StylePresetGroup } from './stylePresetsCatalog'
import { listStylePresets, removeStylePreset, saveStylePreset, type StylePreset } from './stylePresetsStore'

type RestyleValue = ImageCanvasEditSubmitInput['restyle']

type Props = {
  restyle: RestyleValue
  onChange: (next: RestyleValue) => void
  annotationCount: number
  onStartSelection: () => void
  onClearAnnotations: () => void
  disabled: boolean
  error: (issue: unknown) => void
  upload: (pending: boolean) => void
  onClose: () => void
  onPreviewImage?: (src: string, alt: string) => void
}

const GROUPS: readonly StylePresetGroup[] = ['lighting', 'design', 'illustration', 'utility']

export function RestyleFlyout({
  restyle,
  onChange,
  annotationCount,
  onStartSelection,
  onClearAnnotations,
  disabled,
  error,
  upload,
  onClose,
  onPreviewImage
}: Props) {
  const { t, i18n } = useTranslation()
  const isEn = /^en(-|$)/i.test(i18n.language)
  const [tab, setTab] = useState<'curated' | 'reference' | 'mine'>('curated')
  const [group, setGroup] = useState<StylePresetGroup | 'all'>('all')
  const [myPresets, setMyPresets] = useState<StylePreset[]>([])
  const [presetName, setPresetName] = useState('')
  const [saving, setSaving] = useState(false)
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  const scope = restyle?.scope ?? 'whole'
  const currentPrompt = restyle?.prompt ?? ''
  const referenceDataUrl = restyle?.referenceDataUrl

  useEffect(() => {
    let live = true
    void listStylePresets()
      .then((items) => {
        if (live) setMyPresets(items)
      })
      .catch(() => {
        if (live) setMyPresets([])
      })
    return () => {
      live = false
    }
  }, [])

  const update = (patch: Partial<NonNullable<RestyleValue>>) => {
    const next: NonNullable<RestyleValue> = {
      scope: patch.scope ?? scope,
      prompt: 'prompt' in patch ? patch.prompt : currentPrompt || undefined,
      referenceDataUrl: 'referenceDataUrl' in patch ? patch.referenceDataUrl : referenceDataUrl
    }
    if (!next.prompt?.trim() && !next.referenceDataUrl) {
      onChange(undefined)
      return
    }
    onChange(next)
  }

  const handleScopeChange = (nextScope: 'whole' | 'selection') => {
    if (restyle) {
      onChange({ ...restyle, scope: nextScope })
    } else {
      onChange({ scope: nextScope, prompt: currentPrompt || undefined, referenceDataUrl })
    }
  }

  const attachReference = async (file?: File) => {
    if (!file) return
    upload(true)
    try {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024) {
        throw new Error('invalid_image')
      }
      const dataUrl = await blobToDataUrl(file)
      update({ referenceDataUrl: dataUrl })
    } catch (e) {
      error(e)
    } finally {
      upload(false)
    }
  }

  const handleSavePreset = async () => {
    const name = presetName.trim()
    const prompt = currentPrompt.trim()
    if (!name || !prompt || saving) return
    setSaving(true)
    try {
      const saved = await saveStylePreset({ name, prompt })
      setMyPresets((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)])
      setPresetName('')
    } catch (e) {
      error(e)
    } finally {
      setSaving(false)
    }
  }

  const handleRemovePreset = async (id: string) => {
    try {
      await removeStylePreset(id)
      setMyPresets((prev) => prev.filter((p) => p.id !== id))
    } catch (e) {
      error(e)
    }
  }

  const visibleCurated =
    group === 'all' ? CURATED_STYLE_PRESETS : CURATED_STYLE_PRESETS.filter((p) => p.group === group)

  return (
    <section
      className="canvas-flyout restyle-flyout"
      role="region"
      aria-label={t('restyle')}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onPaste={(e) => {
        const pasted = extractClipboardImages(e.clipboardData)
        if (pasted.length) {
          e.preventDefault()
          void attachReference(pasted[0])
        }
      }}>
      <header className="flyout-header">
        <strong>🎨 {t('restyle')}</strong>
        <div className="flyout-header-actions">
          {restyle && (
            <button type="button" className="subtle" disabled={disabled} onClick={() => onChange(undefined)}>
              {t('clearStyle')}
            </button>
          )}
          <button type="button" className="subtle" aria-label={t('close')} onClick={onClose}>
            ×
          </button>
        </div>
      </header>

      <div className="flyout-scope" role="group" aria-label={t('restyleScope')}>
        <button
          type="button"
          aria-pressed={scope === 'whole'}
          disabled={disabled}
          onClick={() => handleScopeChange('whole')}>
          {t('restyleWhole')}
        </button>
        <button
          type="button"
          aria-pressed={scope === 'selection'}
          disabled={disabled}
          onClick={() => handleScopeChange('selection')}>
          {t('restyleSelection')}
        </button>
      </div>

      {scope === 'whole' && annotationCount > 0 && (
        <div className="flyout-notice">
          <span>{t('restyleWholeConflict', { count: annotationCount })}</span>
          <button type="button" disabled={disabled} onClick={onClearAnnotations}>
            {t('clearPins')}
          </button>
        </div>
      )}

      {scope === 'selection' && annotationCount === 0 && (
        <div className="flyout-notice">
          <span>{t('restyleSelectionHint')}</span>
          <button type="button" disabled={disabled} onClick={onStartSelection}>
            {t('markSelection')}
          </button>
        </div>
      )}

      <div className="flyout-tabs" role="tablist" aria-label={t('restyleLayers')}>
        {(
          [
            ['curated', t('restyleCurated')],
            ['reference', t('restyleTransfer')],
            ['mine', `${t('restyleMyStyles')}${myPresets.length ? ` (${myPresets.length})` : ''}`]
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-pressed={tab === id}
            onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'curated' && (
        <div className="flyout-body">
          <div className="style-group-pills">
            <button type="button" aria-pressed={group === 'all'} onClick={() => setGroup('all')}>
              {t('styleGroups.all')}
            </button>
            {GROUPS.map((g) => (
              <button key={g} type="button" aria-pressed={group === g} onClick={() => setGroup(g)}>
                {t(`styleGroups.${g}`)}
              </button>
            ))}
          </div>
          <div className="style-preset-grid">
            {visibleCurated.map((preset) => {
              const active = currentPrompt.trim() === preset.prompt
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="style-preset-card"
                  aria-pressed={active}
                  disabled={disabled}
                  onClick={() => update({ prompt: active ? undefined : preset.prompt })}>
                  <span className="style-swatch" style={{ background: preset.swatch }} aria-hidden="true" />
                  <span className="style-card-name">{isEn ? preset.nameEn : preset.nameZh}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {tab === 'reference' && (
        <div className="flyout-body">
          <p className="muted">{t('restyleTransferHint')}</p>
          <input
            hidden
            ref={picker}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              void attachReference(e.target.files?.[0])
              e.target.value = ''
            }}
          />
          {referenceDataUrl ? (
            <div className="style-ref-preview">
              {onPreviewImage ? (
                <button
                  type="button"
                  className="ref-thumb-preview"
                  aria-label={`${t('preview')} · ${t('restyleTransfer')}`}
                  title={t('preview')}
                  onClick={() => onPreviewImage(referenceDataUrl, t('restyleTransfer'))}>
                  <img src={referenceDataUrl} alt={t('restyleTransfer')} />
                </button>
              ) : (
                <img src={referenceDataUrl} alt={t('restyleTransfer')} />
              )}
              <div className="style-ref-actions">
                <button type="button" disabled={disabled} onClick={() => picker.current?.click()}>
                  {t('replaceStyleRef')}
                </button>
                <button
                  type="button"
                  className="subtle"
                  disabled={disabled}
                  onClick={() => update({ referenceDataUrl: undefined })}>
                  {t('removeRef')}
                </button>
              </div>
            </div>
          ) : (
            <div
              className={`style-ref-dropzone${dragging ? ' dragging' : ''}`}
              onDragOver={(e) => {
                e.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragging(false)
                void attachReference(e.dataTransfer.files?.[0])
              }}>
              <button type="button" disabled={disabled} onClick={() => picker.current?.click()}>
                ＋ {t('uploadStyleRef')}
              </button>
              <small className="muted">{t('uploadHint')}</small>
            </div>
          )}
        </div>
      )}

      {tab === 'mine' && (
        <div className="flyout-body">
          <div className="my-style-save-row">
            <input
              type="text"
              aria-label={t('stylePresetName')}
              placeholder={t('stylePresetNamePlaceholder')}
              maxLength={120}
              value={presetName}
              disabled={disabled || saving}
              onChange={(e) => setPresetName(e.target.value)}
            />
            <button
              type="button"
              className="primary"
              disabled={disabled || saving || !presetName.trim() || !currentPrompt.trim()}
              onClick={() => void handleSavePreset()}>
              {t('saveMyStyle')}
            </button>
          </div>
          {!myPresets.length ? (
            <p className="muted">{t('myStylesEmpty')}</p>
          ) : (
            <div className="my-style-list">
              {myPresets.map((preset) => {
                const active = currentPrompt.trim() === preset.prompt
                return (
                  <div key={preset.id} className={`my-style-item${active ? ' active' : ''}`}>
                    <button
                      type="button"
                      className="my-style-apply"
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => update({ prompt: preset.prompt })}>
                      <strong>{preset.name}</strong>
                      <small className="muted">{preset.prompt}</small>
                    </button>
                    <button
                      type="button"
                      className="subtle"
                      aria-label={t('deleteMyStyle', { name: preset.name })}
                      disabled={disabled}
                      onClick={() => void handleRemovePreset(preset.id)}>
                      ×
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      <label className="flyout-prompt-field">
        <span>{t('stylePromptLabel')}</span>
        <textarea
          rows={2}
          maxLength={4000}
          disabled={disabled}
          placeholder={t('stylePromptPlaceholder')}
          value={currentPrompt}
          onChange={(e) => update({ prompt: e.target.value || undefined })}
        />
      </label>
    </section>
  )
}
