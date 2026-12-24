import { useEffect, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import type { PromptEnhancementController } from './usePromptEnhancement'
import type { WorkbenchVoiceController } from './useWorkbenchVoiceInput'
import { WorkbenchVoiceButton, WorkbenchVoiceStatusBars } from './WorkbenchVoiceControls'

export function PromptEditorModal({
  title,
  value,
  placeholder,
  maxLength = 32000,
  readOnly = false,
  enhancing = false,
  enhancement,
  voice,
  onChange,
  onCopy,
  onSubmit,
  onClose
}: {
  title?: string
  value: string
  placeholder?: string
  maxLength?: number
  readOnly?: boolean
  enhancing?: boolean
  enhancement?: PromptEnhancementController
  voice?: WorkbenchVoiceController
  onChange?: (value: string) => void
  onCopy?: () => void
  onSubmit?: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const titleId = useId()
  const isEnhancing = Boolean(enhancing || enhancement?.enhancing)
  const isVoiceActive = Boolean(!readOnly && voice?.isActive)
  const showEnhanceControls = !readOnly && Boolean(enhancement)
  const showVoiceControls = !readOnly && Boolean(voice)
  const displayedValue = showVoiceControls && voice ? voice.displayValue(value) : value

  useEffect(() => {
    const dialog = dialogRef.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    if (dialog && typeof dialog.showModal === 'function' && !dialog.open) {
      dialog.showModal()
    }
    const input = textareaRef.current
    if (input) {
      input.focus()
      if (!readOnly) {
        const end = input.value.length
        input.setSelectionRange(end, end)
      }
    }
    return () => {
      if (dialog && typeof dialog.close === 'function' && dialog.open) {
        dialog.close()
      }
      previous?.focus()
    }
  }, [readOnly])

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="modal prompt-editor-modal"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose()
      }}>
      <header className="prompt-editor-header">
        <strong id={titleId}>{title || t(readOnly ? 'fullPromptTitle' : 'promptEditorTitle')}</strong>
        <div className="prompt-header-actions">
          {showVoiceControls && voice && (
            <WorkbenchVoiceButton
              voice={voice}
              disabled={isEnhancing}
              getTextarea={() => textareaRef.current}
            />
          )}
          {showEnhanceControls && enhancement && (
            <>
              {enhancement.canUndo && !isEnhancing && !isVoiceActive && (
                <button type="button" className="prompt-undo-btn" onClick={enhancement.undo}>
                  {t('promptEnhance.undoButton')}
                </button>
              )}
              {isEnhancing ? (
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
                  disabled={!enhancement.canEnhance || isVoiceActive}
                  title={enhancement.unavailableHint || undefined}
                  onClick={enhancement.trigger}>
                  {enhancement.buttonLabel}
                </button>
              )}
            </>
          )}
          <button type="button" className="modal-close-btn" aria-label={t('close')} onClick={onClose}>
            ×
          </button>
        </div>
      </header>
      {showEnhanceControls && enhancement && (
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
      {showVoiceControls && voice && <WorkbenchVoiceStatusBars voice={voice} />}
      <div className="prompt-editor-body">
        <textarea
          ref={textareaRef}
          className={`prompt-editor-textarea${enhancement?.justEnhanced ? ' prompt-just-enhanced' : ''}`}
          aria-label={title || t('prompt')}
          value={displayedValue}
          readOnly={readOnly || isEnhancing || isVoiceActive}
          maxLength={readOnly ? undefined : maxLength}
          placeholder={readOnly ? undefined : placeholder}
          onChange={readOnly || isEnhancing || isVoiceActive ? undefined : (event) => onChange?.(event.target.value)}
          onKeyDown={(event) => {
            if (isVoiceActive && event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              voice?.cancel()
              return
            }
            if (
              !readOnly &&
              !isEnhancing &&
              !isVoiceActive &&
              (event.ctrlKey || event.metaKey) &&
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              !event.repeat
            ) {
              event.preventDefault()
              onClose()
              onSubmit?.()
            }
          }}
        />
      </div>
      <footer className="prompt-editor-footer">
        <small className="muted prompt-editor-meta">
          {t('promptCharCount', { count: displayedValue.length })}
          {!readOnly && onSubmit ? ` · ${t('promptEditorShortcut')}` : ''}
        </small>
        <div className="actions">
          {readOnly && (
            <button
              type="button"
              onClick={() => {
                if (onCopy) onCopy()
                else void navigator.clipboard?.writeText(value)
              }}>
              {t('copyPrompt')}
            </button>
          )}
          <button type="button" className="primary" onClick={onClose}>
            {t(readOnly ? 'close' : 'done')}
          </button>
        </div>
      </footer>
    </dialog>
  )
}
