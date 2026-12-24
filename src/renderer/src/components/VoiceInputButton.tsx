import type { VoiceRecorderStatus } from '@renderer/hooks/useVoiceRecorder'
import { Tooltip } from 'antd'
import { Loader2, Mic, Square, X } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import styled, { keyframes } from 'styled-components'

interface VoiceInputButtonProps {
  status: VoiceRecorderStatus
  isPolishing?: boolean
  elapsedSec: number
  levels: number[]
  disabled?: boolean
  onStart: () => void
  onStop: () => void
  onCancel: () => void
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

const VoiceInputButton: FC<VoiceInputButtonProps> = ({
  status,
  isPolishing = false,
  elapsedSec,
  levels,
  disabled = false,
  onStart,
  onStop,
  onCancel
}) => {
  const { t } = useTranslation()

  // Polishing spoken transcript (fast ~400-600ms cleanup; clicking cancel keeps raw text)
  if (isPolishing) {
    return (
      <StatusPill role="group" aria-live="polite" aria-label={t('chat.input.voice.polishing')}>
        <SpinnerIcon size={13} />
        <span>{t('chat.input.voice.polishing')}</span>
        <Tooltip placement="top" title={t('chat.input.voice.undo_polish')} mouseLeaveDelay={0} arrow>
          <PillActionButton type="button" aria-label={t('chat.input.voice.cancel')} onClick={onCancel}>
            <X size={13} />
          </PillActionButton>
        </Tooltip>
      </StatusPill>
    )
  }

  // 1. Starting microphone (before first audio sample)
  if (status === 'starting') {
    return (
      <StatusPill role="group" aria-live="polite" aria-label={t('chat.input.voice.starting')}>
        <SpinnerIcon size={13} />
        <span>{t('chat.input.voice.starting')}</span>
        <Tooltip placement="top" title={t('chat.input.voice.cancel_tooltip')} mouseLeaveDelay={0} arrow>
          <PillActionButton type="button" aria-label={t('chat.input.voice.cancel')} onClick={onCancel}>
            <X size={13} />
          </PillActionButton>
        </Tooltip>
      </StatusPill>
    )
  }

  // 5. Finalizing stream or HTTP transcribing (with cancel button)
  if (status === 'finalizing' || status === 'httpTranscribing') {
    const label =
      status === 'finalizing' ? t('chat.input.voice.finalizing') : t('chat.input.voice.transcribing')
    return (
      <StatusPill role="group" aria-live="polite" aria-label={label}>
        <SpinnerIcon size={13} />
        <span>{label}</span>
        <Tooltip placement="top" title={t('chat.input.voice.cancel_tooltip')} mouseLeaveDelay={0} arrow>
          <PillActionButton type="button" aria-label={t('chat.input.voice.cancel')} onClick={onCancel}>
            <X size={13} />
          </PillActionButton>
        </Tooltip>
      </StatusPill>
    )
  }

  // 2/3/4. Active capture states: capturing (listening), streaming (live ASR), fallbackRecording (batch after stop)
  if (status === 'capturing' || status === 'streaming' || status === 'fallbackRecording') {
    const isStreaming = status === 'streaming'
    const modeLabel =
      status === 'streaming'
        ? t('chat.input.voice.streaming')
        : status === 'fallbackRecording'
          ? t('chat.input.voice.fallback_recording')
          : t('chat.input.voice.listening')

    return (
      <RecordingPill $streaming={isStreaming} role="group" aria-label={modeLabel}>
        <PulseDot $streaming={isStreaming} />
        <Waveform aria-hidden="true">
          {levels.map((level, index) => (
            <WaveBar key={index} $streaming={isStreaming} style={{ transform: `scaleY(${level})` }} />
          ))}
        </Waveform>
        <ModeLabel>{modeLabel}</ModeLabel>
        <TimerText>{formatDuration(elapsedSec)}</TimerText>
        <Tooltip placement="top" title={t('chat.input.voice.cancel_tooltip')} mouseLeaveDelay={0} arrow>
          <PillActionButton type="button" aria-label={t('chat.input.voice.cancel')} onClick={onCancel}>
            <X size={13} />
          </PillActionButton>
        </Tooltip>
        <Tooltip placement="top" title={t('chat.input.voice.stop_tooltip')} mouseLeaveDelay={0} arrow>
          <PillStopButton type="button" aria-label={t('chat.input.voice.stop')} onClick={onStop}>
            <Square size={10} fill="currentColor" />
          </PillStopButton>
        </Tooltip>
      </RecordingPill>
    )
  }

  return (
    <Tooltip placement="top" title={t('chat.input.voice.start_tooltip')} mouseLeaveDelay={0} arrow>
      <ToolbarButton
        onClick={onStart}
        disabled={disabled || status === 'cancelling'}
        type="button"
        aria-label={t('chat.input.voice.start')}>
        <Mic size={17} />
      </ToolbarButton>
    </Tooltip>
  )
}

const spin = keyframes`
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
`

const SpinnerIcon = styled(Loader2)`
  animation: ${spin} 1s linear infinite;
  flex-shrink: 0;
`

const pulse = keyframes`
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.85);
  }
`

const ToolbarButton = styled.button`
  min-width: 30px;
  width: 30px;
  height: 30px;
  font-size: 16px;
  border-radius: 50%;
  border: none;
  background: transparent;
  cursor: pointer;
  transition: all 0.2s ease;
  color: var(--color-icon);
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
  padding: 0;
  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  &:hover:not(:disabled) {
    background-color: var(--color-background-soft);
    color: var(--color-text-1);
  }
`

const RecordingPill = styled.div<{ $streaming?: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 5px 0 9px;
  border-radius: 999px;
  border: 1px solid
    ${({ $streaming }) =>
      $streaming
        ? 'color-mix(in srgb, #10b981 40%, transparent)'
        : 'color-mix(in srgb, #ef4444 35%, transparent)'};
  background: ${({ $streaming }) =>
    $streaming
      ? 'color-mix(in srgb, #10b981 10%, var(--color-background))'
      : 'color-mix(in srgb, #ef4444 10%, var(--color-background))'};
  color: var(--color-text-1);
`

const StatusPill = styled.div`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 5px 0 10px;
  border-radius: 999px;
  border: 1px solid var(--color-border);
  background: var(--color-background-soft);
  color: var(--color-text-2);
  font-size: 12px;
  white-space: nowrap;
`

const ModeLabel = styled.span`
  font-size: 11px;
  color: var(--color-text-2);
  white-space: nowrap;
`

const PulseDot = styled.span<{ $streaming?: boolean }>`
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: ${({ $streaming }) => ($streaming ? '#10b981' : '#ef4444')};
  animation: ${pulse} 1.2s ease-in-out infinite;
  flex-shrink: 0;
`

const Waveform = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 14px;
`

const WaveBar = styled.span<{ $streaming?: boolean }>`
  width: 2.5px;
  height: 14px;
  border-radius: 2px;
  background: ${({ $streaming }) => ($streaming ? '#10b981' : '#ef4444')};
  transform-origin: center;
  transition: transform 80ms linear;
`

const TimerText = styled.span`
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-1);
  min-width: 28px;
  text-align: center;
`

const PillActionButton = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: none;
  background: transparent;
  color: var(--color-text-2);
  cursor: pointer;
  padding: 0;
  transition:
    background-color 120ms ease,
    color 120ms ease;
  &:hover {
    background: color-mix(in srgb, var(--color-text-1) 10%, transparent);
    color: var(--color-text-1);
  }
`

const PillStopButton = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: none;
  background: #ef4444;
  color: #ffffff;
  cursor: pointer;
  padding: 0;
  transition: filter 120ms ease;
  &:hover {
    filter: brightness(1.08);
  }
`

export default VoiceInputButton
