import type { CanvasEditAnnotation, DetectedImageElement } from '@shared/config/imageCanvas'
import { editPalette } from '@shared/config/imageEditPrompts'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { blobToDataUrl, extractClipboardImages } from '../browserImages'
import { findElementAnnotation } from './ElementOverlay'
import {
  type ElementVisualMeta,
  extractElementVisuals,
  extractRecolorHex,
  getElementSuggestions,
  RECOLOR_PALETTE,
  upsertRecolorPrompt,
  upsertTextReplacePrompt
} from './elementVisuals'

type Props = {
  src: string
  elements: DetectedImageElement[]
  annotations: CanvasEditAnnotation[]
  activeElementId?: string
  hoveredElementId?: string
  disabled: boolean
  analyzing: boolean
  canApply: boolean
  onSelectElementId: (id?: string) => void
  onHoverElementId: (id?: string) => void
  onChangeAnnotations: (next: CanvasEditAnnotation[]) => void
  onClearElements: () => void
  onReanalyze: () => void
  onApplyNow: () => void
  onClose: () => void
  onError: (issue: unknown) => void
  onUpload: (pending: boolean) => void
  onPreviewImage?: (src: string, alt: string) => void
}

export function ElementDrawer({
  src,
  elements,
  annotations,
  activeElementId,
  hoveredElementId,
  disabled,
  analyzing,
  canApply,
  onSelectElementId,
  onHoverElementId,
  onChangeAnnotations,
  onClearElements,
  onReanalyze,
  onApplyNow,
  onClose,
  onError,
  onUpload,
  onPreviewImage
}: Props) {
  const { t, i18n } = useTranslation()
  const isEn = /^en(-|$)/i.test(i18n.language)
  const [visuals, setVisuals] = useState<Record<string, ElementVisualMeta>>({})
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [textDraft, setTextDraft] = useState('')
  const pickerRef = useRef<HTMLInputElement>(null)
  const colorInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let live = true
    if (!elements.length) {
      setVisuals({})
      return
    }
    void extractElementVisuals(src, elements).then((meta) => {
      if (live) setVisuals(meta)
    })
    return () => {
      live = false
    }
  }, [src, elements])

  const activeElement = elements.find((el) => el.id === activeElementId)
  const activeAnnotation = activeElement ? findElementAnnotation(annotations, activeElement) : undefined
  const activeVisual = activeElement ? visuals[activeElement.id] : undefined

  useEffect(() => {
    setPaletteOpen(false)
    setTextDraft(activeElement?.text || '')
  }, [activeElement?.id, activeElement?.text])

  const upsertElementAnnotation = (
    element: DetectedImageElement,
    updater: (current?: CanvasEditAnnotation) => CanvasEditAnnotation | undefined
  ) => {
    const existing = findElementAnnotation(annotations, element)
    if (existing) {
      const next = updater(existing)
      if (!next) {
        onChangeAnnotations(annotations.filter((a) => a !== existing))
      } else {
        onChangeAnnotations(annotations.map((a) => (a === existing ? next : a)))
      }
      return
    }
    if (annotations.length >= 8) {
      onError(new Error('annotation_limit'))
      return
    }
    const number = editPalette.findIndex((_, i) => !annotations.some((a) => a.number === i + 1)) + 1
    if (!number) return
    const base: CanvasEditAnnotation = {
      number,
      geometry: { type: 'box', ...element.box },
      color: editPalette[number - 1],
      operation: 'markup',
      label: element.label
    }
    const created = updater(base)
    if (created) {
      onChangeAnnotations([...annotations, created])
    }
  }

  const updatePrompt = (element: DetectedImageElement, nextPrompt: string) => {
    const trimmed = nextPrompt.slice(0, 2000)
    upsertElementAnnotation(element, (cur) => {
      if (!cur) return undefined
      if (!trimmed.trim() && !cur.referenceDataUrl && cur.operation !== 'erase') {
        return undefined
      }
      return { ...cur, operation: 'markup', label: element.label, prompt: trimmed }
    })
  }

  const toggleErase = (element: DetectedImageElement) => {
    const existing = findElementAnnotation(annotations, element)
    if (existing?.operation === 'erase') {
      onChangeAnnotations(annotations.filter((a) => a !== existing))
      return
    }
    upsertElementAnnotation(element, (cur) =>
      cur ? { ...cur, operation: 'erase', label: element.label, prompt: undefined, referenceDataUrl: undefined } : undefined
    )
  }

  const handleRecolor = (element: DetectedImageElement, hex: string | undefined) => {
    const nextPrompt = upsertRecolorPrompt(activeAnnotation?.prompt || '', hex, isEn)
    updatePrompt(element, nextPrompt)
  }

  const handleSuggestion = (element: DetectedImageElement, chip: string) => {
    const current = activeAnnotation?.prompt?.trim() || ''
    if (current.includes(chip)) return
    const next = current ? `${current}${isEn ? '; ' : '，'}${chip}` : chip
    updatePrompt(element, next)
  }

  const handleAttachRef = async (element: DetectedImageElement, file?: File) => {
    if (!file) return
    onUpload(true)
    try {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024) {
        throw new Error('invalid_image')
      }
      const referenceDataUrl = await blobToDataUrl(file)
      upsertElementAnnotation(element, (cur) =>
        cur ? { ...cur, operation: 'markup', label: element.label, referenceDataUrl } : undefined
      )
    } catch (e) {
      onError(e)
    } finally {
      onUpload(false)
    }
  }

  const recolorHex = extractRecolorHex(activeAnnotation?.prompt)
  const isErase = activeAnnotation?.operation === 'erase'
  const showTextEditor = Boolean(activeElement && (activeElement.category === 'text' || activeElement.text))
  const activeReady = Boolean(
    activeAnnotation &&
      (activeAnnotation.operation === 'erase' ||
        activeAnnotation.prompt?.trim() ||
        activeAnnotation.referenceDataUrl)
  )

  return (
    <aside
      className="element-drawer"
      role="region"
      aria-label={activeElement ? activeElement.label : t('selectElementsTitle')}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}>
      {!activeElement ? (
        <>
          <header className="element-drawer-header">
            <div className="element-drawer-heading">
              <strong>{t('selectElementsTitle')}</strong>
              <span className="badge">{elements.length}</span>
            </div>
            <div className="element-drawer-actions">
              <button
                type="button"
                className="subtle"
                disabled={disabled || analyzing}
                title={t('reanalyzeElements')}
                aria-label={t('reanalyzeElements')}
                onClick={onReanalyze}>
                ↻
              </button>
              <button
                type="button"
                className="subtle"
                disabled={disabled}
                title={t('clearElements')}
                aria-label={t('clearElements')}
                onClick={onClearElements}>
                ✕
              </button>
              <button
                type="button"
                className="subtle"
                title={t('close')}
                aria-label={t('close')}
                onClick={onClose}>
                ‹
              </button>
            </div>
          </header>
          <div className="element-card-list">
            {elements.map((el) => {
              const linked = findElementAnnotation(annotations, el)
              const meta = visuals[el.id]
              const subtitle = el.text || el.description || t(`elementCategories.${el.category}`, { defaultValue: el.category })
              const isHovered = hoveredElementId === el.id
              return (
                <button
                  key={el.id}
                  type="button"
                  className={`element-card${isHovered ? ' hovered' : ''}${linked ? ' linked' : ''}`}
                  data-element-card={el.id}
                  disabled={disabled}
                  onMouseEnter={() => onHoverElementId(el.id)}
                  onMouseLeave={() => {
                    if (hoveredElementId === el.id) onHoverElementId(undefined)
                  }}
                  onClick={() => onSelectElementId(el.id)}>
                  <div className="element-card-thumb">
                    {meta?.thumbnail ? (
                      <img src={meta.thumbnail} alt="" />
                    ) : (
                      <span className="element-card-thumb-fallback" aria-hidden="true">
                        {el.category === 'text' ? 'T' : '✦'}
                      </span>
                    )}
                    {linked && (
                      <span className="element-card-pin" style={{ background: linked.color }}>
                        {linked.number}
                      </span>
                    )}
                  </div>
                  <div className="element-card-body">
                    <div className="element-card-title-row">
                      <strong>{el.label}</strong>
                      {el.text && <span className="element-text-tag">T</span>}
                      {linked?.operation === 'erase' && <span className="element-erase-tag">{t('erase')}</span>}
                    </div>
                    <small className="element-card-desc" title={subtitle}>
                      {subtitle}
                    </small>
                    {meta && meta.colors.length > 0 && (
                      <div className="element-color-dots" aria-hidden="true">
                        {meta.colors.map((hex) => (
                          <span key={hex} style={{ backgroundColor: hex }} />
                        ))}
                      </div>
                    )}
                  </div>
                  <span className="element-card-chevron" aria-hidden="true">
                    ›
                  </span>
                </button>
              )
            })}
          </div>
        </>
      ) : (
        <div className="element-detail">
          <header className="element-detail-header">
            <button
              type="button"
              className="element-icon-btn"
              aria-label={t('backToElements')}
              title={t('backToElements')}
              onClick={() => onSelectElementId(undefined)}>
              ←
            </button>
            <strong title={activeElement.label}>{activeElement.label}</strong>
            <button
              type="button"
              className={`element-icon-btn element-trash-btn${isErase ? ' active' : ''}`}
              aria-pressed={isErase}
              aria-label={t('removeElementAction')}
              title={t('removeElementAction')}
              disabled={disabled}
              onClick={() => toggleErase(activeElement)}>
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M6 6l1 14a1 1 0 001 1h8a1 1 0 001-1l1-14M10 11v6M14 11v6" />
              </svg>
            </button>
          </header>

          <div className="element-detail-scroll">
            {(activeVisual?.thumbnail || activeElement.description || activeElement.text) && (
              <div className="element-detail-summary">
                {activeVisual?.thumbnail && <img src={activeVisual.thumbnail} alt="" />}
                <div>
                  <span className="element-category-pill">
                    {t(`elementCategories.${activeElement.category}`, { defaultValue: activeElement.category })}
                  </span>
                  {activeElement.description && <p className="muted">{activeElement.description}</p>}
                  {activeElement.text && (
                    <small className="element-detected-text">“{activeElement.text}”</small>
                  )}
                </div>
              </div>
            )}

            {isErase ? (
              <div className="element-erase-banner">
                <strong>{t('elementMarkedErase')}</strong>
                <small className="muted">{t('elementMarkedEraseHint')}</small>
                <div className="element-erase-banner-actions">
                  <button type="button" onClick={() => toggleErase(activeElement)}>
                    {t('cancel')}
                  </button>
                  <button type="button" onClick={() => onSelectElementId(undefined)}>
                    {t('saveElementDraft')}
                  </button>
                  <button
                    type="button"
                    className="primary"
                    title={t('applyElementNowTitle')}
                    disabled={disabled || !canApply}
                    onClick={onApplyNow}>
                    ✧{' '}
                    {annotations.length > 1
                      ? t('applyElementNowMany', { count: annotations.length })
                      : t('applyElementNow')}{' '}
                    ↑
                  </button>
                </div>
              </div>
            ) : (
              <>
                <section className="element-detail-section">
                  <div className="element-section-head">
                    <span>{t('recolorElement')}</span>
                    {recolorHex && (
                      <button
                        type="button"
                        className="subtle"
                        disabled={disabled}
                        onClick={() => handleRecolor(activeElement, undefined)}>
                        {t('clearRecolor')}
                      </button>
                    )}
                  </div>
                  <div className="recolor-row">
                    {(activeVisual?.colors.length ? activeVisual.colors : ['#ffffff']).map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        className={`recolor-swatch${recolorHex === hex.toLowerCase() ? ' selected' : ''}`}
                        style={{ backgroundColor: hex }}
                        aria-label={`${t('recolorElement')} ${hex}`}
                        title={hex}
                        disabled={disabled}
                        onClick={() => handleRecolor(activeElement, recolorHex === hex.toLowerCase() ? undefined : hex)}
                      />
                    ))}
                    <button
                      type="button"
                      className={`recolor-wheel-btn${paletteOpen ? ' open' : ''}`}
                      aria-expanded={paletteOpen}
                      aria-label={t('chooseRecolorPalette')}
                      title={t('chooseRecolorPalette')}
                      disabled={disabled}
                      onClick={() => setPaletteOpen((v) => !v)}
                    />
                    {recolorHex && (
                      <span className="recolor-active-tag">
                        <i style={{ backgroundColor: recolorHex }} />
                        {recolorHex.toUpperCase()}
                      </span>
                    )}
                  </div>
                  {paletteOpen && (
                    <div className="recolor-palette-popover" role="group" aria-label={t('recolorElement')}>
                      {RECOLOR_PALETTE.map((swatch) => (
                        <button
                          key={swatch.hex}
                          type="button"
                          className={`recolor-chip${recolorHex === swatch.hex.toLowerCase() ? ' selected' : ''}`}
                          style={{ backgroundColor: swatch.hex }}
                          title={isEn ? swatch.nameEn : swatch.nameZh}
                          aria-label={isEn ? swatch.nameEn : swatch.nameZh}
                          onClick={() => {
                            handleRecolor(activeElement, swatch.hex)
                            setPaletteOpen(false)
                          }}
                        />
                      ))}
                      <label className="recolor-custom-picker" title={t('customColor')}>
                        <input
                          ref={colorInputRef}
                          type="color"
                          aria-label={t('customColor')}
                          value={recolorHex || '#38bdf8'}
                          onChange={(e) => handleRecolor(activeElement, e.target.value)}
                        />
                        <span>+</span>
                      </label>
                    </div>
                  )}
                </section>

                {showTextEditor && (
                  <section className="element-detail-section">
                    <label className="element-text-replace">
                      <span>{t('editElementText')}</span>
                      <input
                        type="text"
                        disabled={disabled}
                        maxLength={200}
                        placeholder={activeElement.text || t('editElementTextPlaceholder')}
                        value={textDraft}
                        onChange={(e) => {
                          const val = e.target.value
                          setTextDraft(val)
                          const nextPrompt = upsertTextReplacePrompt(
                            activeAnnotation?.prompt || '',
                            activeElement.text,
                            val,
                            isEn
                          )
                          updatePrompt(activeElement, nextPrompt)
                        }}
                      />
                    </label>
                  </section>
                )}

                <section className="element-detail-section">
                  <span className="element-section-label">{t('quickSuggestions')}</span>
                  <div className="element-suggestion-chips">
                    {getElementSuggestions(activeElement, isEn).map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        className="element-suggestion-chip"
                        disabled={disabled}
                        onClick={() => handleSuggestion(activeElement, chip)}>
                        {chip}
                      </button>
                    ))}
                  </div>
                </section>

                <section className="element-detail-section">
                  <span className="element-section-label">{t('enterElementEdit')}</span>
                  <div className="element-composer-card">
                    <textarea
                      rows={2}
                      disabled={disabled}
                      maxLength={2000}
                      aria-label={t('enterElementEdit')}
                      placeholder={
                        activeElement.description || activeElement.text
                          ? `${activeElement.description || activeElement.text} · ${t('pinHint')}`
                          : t('pinHint')
                      }
                      value={activeAnnotation?.prompt || ''}
                      onChange={(e) => updatePrompt(activeElement, e.target.value)}
                      onPaste={(e) => {
                        const pasted = extractClipboardImages(e.clipboardData)
                        if (pasted.length) {
                          e.preventDefault()
                          void handleAttachRef(activeElement, pasted[0])
                        }
                      }}
                      onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          onSelectElementId(undefined)
                        }
                      }}
                    />
                    <input
                      hidden
                      ref={pickerRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={(e) => {
                        void handleAttachRef(activeElement, e.target.files?.[0])
                        e.target.value = ''
                      }}
                    />
                    <div className="element-composer-bar">
                      <div className="element-composer-left">
                        <button
                          type="button"
                          className="element-circle-btn"
                          aria-label={t('attachRef')}
                          title={t('attachRef')}
                          disabled={disabled}
                          onClick={() => pickerRef.current?.click()}>
                          ＋
                        </button>
                        {activeAnnotation?.referenceDataUrl && (
                          <div className="element-composer-ref">
                            <button
                              type="button"
                              className="ref-thumb-preview"
                              aria-label={`${t('preview')} · ${activeElement.label}`}
                              title={t('preview')}
                              onClick={() =>
                                onPreviewImage?.(activeAnnotation.referenceDataUrl!, activeElement.label)
                              }>
                              <img src={activeAnnotation.referenceDataUrl} alt="" />
                            </button>
                            <button
                              type="button"
                              className="subtle"
                              aria-label={t('removeRef')}
                              onClick={() =>
                                upsertElementAnnotation(activeElement, (cur) => {
                                  if (!cur) return undefined
                                  if (!cur.prompt?.trim()) return undefined
                                  return { ...cur, referenceDataUrl: undefined }
                                })
                              }>
                              ×
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="element-composer-actions">
                        <button
                          type="button"
                          className="element-save-btn"
                          title={t('saveElementDraftTitle')}
                          disabled={disabled || !activeReady}
                          onClick={() => onSelectElementId(undefined)}>
                          {t('saveElementDraft')}
                        </button>
                        <button
                          type="button"
                          className="primary element-submit-pill"
                          title={t('applyElementNowTitle')}
                          disabled={disabled || !canApply || !activeReady}
                          onClick={onApplyNow}>
                          {annotations.length > 1
                            ? t('applyElementNowMany', { count: annotations.length })
                            : t('applyElementNow')}{' '}
                          ↑
                        </button>
                      </div>
                    </div>
                  </div>
                  <small className="muted element-autosave-note">{t('elementAutoSavedHint')}</small>
                </section>
              </>
            )}
          </div>
        </div>
      )}
    </aside>
  )
}
