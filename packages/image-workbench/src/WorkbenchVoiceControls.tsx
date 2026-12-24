import { useTranslation } from 'react-i18next'

import type { WorkbenchVoiceController } from './useWorkbenchVoiceInput'

function formatSeconds(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function WorkbenchVoiceButton({
  voice,
  disabled = false,
  getTextarea
}: {
  voice: WorkbenchVoiceController
  disabled?: boolean
  getTextarea?: () => HTMLTextAreaElement | null
}) {
  const { t } = useTranslation()
  if (!voice.available && !voice.isActive) return null

  const { status, elapsedSec, isPolishing } = voice

  if (isPolishing) {
    return (
      <span
        className="voice-pill voice-pill-busy"
        role="group"
        aria-live="polite"
        aria-label={t('voice.polishing')}>
        <span className="voice-spinner" aria-hidden="true" />
        <span>{t('voice.polishing')}</span>
        <button
          type="button"
          className="voice-pill-icon"
          aria-label={t('voice.undoPolish')}
          title={t('voice.undoPolish')}
          onClick={voice.cancel}>
          ×
        </button>
      </span>
    )
  }

  if (status === 'starting' || status === 'finalizing' || status === 'httpTranscribing') {
    const label =
      status === 'starting'
        ? t('voice.starting')
        : status === 'finalizing'
          ? t('voice.finalizing')
          : t('voice.transcribing')
    return (
      <span className="voice-pill voice-pill-busy" role="group" aria-live="polite" aria-label={label}>
        <span className="voice-spinner" aria-hidden="true" />
        <span>{label}</span>
        <button
          type="button"
          className="voice-pill-icon"
          aria-label={t('voice.cancel')}
          title={t('voice.cancelTooltip')}
          onClick={voice.cancel}>
          ×
        </button>
      </span>
    )
  }

  if (status === 'capturing' || status === 'streaming' || status === 'fallbackRecording') {
    const isStreaming = status === 'streaming'
    const label = isStreaming
      ? t('voice.streaming')
      : status === 'fallbackRecording'
        ? t('voice.fallbackRecording')
        : t('voice.listening')
    return (
      <span
        className={`voice-pill voice-pill-recording${isStreaming ? ' streaming' : ''}`}
        role="group"
        aria-label={label}>
        <span className="voice-dot" aria-hidden="true" />
        <span className="voice-mode-label">{label}</span>
        <span className="voice-timer">{formatSeconds(elapsedSec)}</span>
        <button
          type="button"
          className="voice-pill-icon"
          aria-label={t('voice.cancel')}
          title={t('voice.cancelTooltip')}
          onClick={voice.cancel}>
          ×
        </button>
        <button
          type="button"
          className="voice-pill-stop"
          aria-label={t('voice.stop')}
          title={t('voice.stopTooltip')}
          onClick={voice.stop}>
          ■
        </button>
      </span>
    )
  }

  return (
    <button
      type="button"
      className="prompt-voice-btn"
      disabled={disabled || status === 'cancelling'}
      aria-label={t('voice.start')}
      title={t('voice.startTooltip')}
      onClick={() => voice.start(getTextarea?.() ?? null)}>
      <svg
        className="prompt-voice-icon"
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true">
        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
        <line x1="12" x2="12" y1="19" y2="22" />
      </svg>
      <span>{t('voice.button')}</span>
    </button>
  )
}

export function WorkbenchVoiceStatusBars({ voice }: { voice: WorkbenchVoiceController }) {
  const { t } = useTranslation()
  return (
    <>
      {!voice.isActive && voice.preservedPartialText && (
        <div className="prompt-enhance-bar voice-recovery-bar" role="status">
          <span>
            {t('voice.incompleteWithPartial')}: “{voice.preservedPartialText}”
          </span>
          <div className="prompt-enhance-bar-actions">
            <button type="button" className="primary" onClick={voice.acceptPreservedPartial}>
              {t('voice.keepPartial')}
            </button>
            <button type="button" onClick={voice.dismissPreservedPartial}>
              {t('voice.dismissPartial')}
            </button>
          </div>
        </div>
      )}
      {!voice.isActive && !voice.preservedPartialText && voice.lastPolishUndo && (
        <div className="prompt-enhance-bar voice-recovery-bar" role="status">
          <span>{t('voice.polishedHint')}</span>
          <div className="prompt-enhance-bar-actions">
            <button type="button" onClick={voice.undoLastPolish}>
              ↶ {t('voice.undoPolish')}
            </button>
            <button type="button" aria-label={t('close')} onClick={voice.clearPolishUndo}>
              ×
            </button>
          </div>
        </div>
      )}
      {!voice.isActive && voice.error && !voice.preservedPartialText && (
        <div className="prompt-enhance-bar error" role="alert">
          <span>{voice.error}</span>
          <div className="prompt-enhance-bar-actions">
            <button type="button" onClick={voice.clearError}>
              {t('close')}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
