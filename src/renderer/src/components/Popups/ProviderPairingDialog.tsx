import { TopView } from '@renderer/components/TopView'
import {
  configurePairedProvider,
  initializePairedAssistant,
  syncPairedModels
} from '@renderer/services/ProviderImportService'
import store from '@renderer/store'
import type { Provider } from '@renderer/types'
import { extractPairingCode, formatPairingCode, type PairingProvider } from '@shared/providerPairing'
import { Button, Input, Modal } from 'antd'
import { AlertCircle, CheckCircle2, ClipboardPaste, KeyRound, Loader2 } from 'lucide-react'
import { type ClipboardEvent, Fragment, type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const popup = 'ProviderPairing'
const SEGMENT_LENGTHS = [3, 4, 4, 4] as const
const EMPTY_SEGMENTS: [string, string, string, string] = ['', '', '', '']
type Segments = [string, string, string, string]
type Selected = (provider: Provider) => void
type Stage = 'input' | 'redeeming' | 'replace' | 'conflict' | 'sync' | 'retry' | 'assistant' | 'retryAgent' | 'done'

function splitPairingSegments(formatted: string): Segments {
  const parts = formatted.split('-')
  return [parts[0] || '', parts[1] || '', parts[2] || '', parts[3] || '']
}

export function PairingDialog({ selected, close }: { selected?: Selected; close: () => void }) {
  const { t } = useTranslation()
  const [segments, setSegments] = useState<Segments>(EMPTY_SEGMENTS)
  const [stage, setStage] = useState<Stage>('input')
  const [error, setError] = useState('')
  const [count, setCount] = useState(0)
  const payload = useRef<PairingProvider | null>(null)
  const pending = useRef(false)
  const inputRefs = useRef<Array<HTMLInputElement | null>>([null, null, null, null])
  const busy = ['redeeming', 'sync', 'assistant'].includes(stage)
  const combinedInput = segments.every((part) => !part) ? '' : segments.join('-')

  function focusSegment(index: number, atEnd = false) {
    const target = inputRefs.current[index]
    if (!target) return
    target.focus()
    const pos = atEnd ? target.value.length : 0
    try {
      target.setSelectionRange(pos, pos)
    } catch {
      // Ignore selection range errors on detached inputs
    }
  }

  useEffect(() => {
    void window.api.providerPairing.refresh().catch(() => {})
    const frame = requestAnimationFrame(() => focusSegment(0, false))
    return () => cancelAnimationFrame(frame)
  }, [])
  function dismiss() {
    if (pending.current) return
    payload.current = null
    setSegments(EMPTY_SEGMENTS)
    close()
  }
  function applyText(raw: string, startIndex = 0) {
    const extracted = extractPairingCode(raw)
    if (extracted) {
      setSegments(splitPairingSegments(extracted))
      setError('')
      requestAnimationFrame(() => focusSegment(3, true))
      return true
    }
    const formatted = formatPairingCode(raw)
    if (formatted) {
      setSegments(splitPairingSegments(formatted))
      setError('')
      requestAnimationFrame(() => focusSegment(3, true))
      return true
    }
    const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (!cleaned) {
      setSegments((prev) => {
        const next: Segments = [...prev] as Segments
        next[startIndex] = ''
        return next
      })
      setError('')
      return false
    }
    // Distribute continuous characters across segments starting from startIndex
    const next: Segments = [...segments] as Segments
    let cursor = cleaned
    let idx = startIndex
    while (idx < SEGMENT_LENGTHS.length && cursor.length > 0) {
      const cap = SEGMENT_LENGTHS[idx]
      next[idx] = cursor.slice(0, cap)
      cursor = cursor.slice(cap)
      if (next[idx].length === cap && idx < SEGMENT_LENGTHS.length - 1) {
        idx++
      } else {
        break
      }
    }
    setSegments(next)
    setError('')
    const focusIdx = Math.min(idx, SEGMENT_LENGTHS.length - 1)
    requestAnimationFrame(() => focusSegment(focusIdx, true))
    return true
  }
  function handleSegmentChange(index: number, value: string) {
    const trimmed = value.trim()
    if (trimmed.length > SEGMENT_LENGTHS[index] || /[\s-]/.test(trimmed)) {
      applyText(value, index)
      return
    }
    const clean = value
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, SEGMENT_LENGTHS[index])
    setSegments((prev) => {
      const next: Segments = [...prev] as Segments
      next[index] = clean
      return next
    })
    setError('')
    if (clean.length === SEGMENT_LENGTHS[index] && index < SEGMENT_LENGTHS.length - 1) {
      focusSegment(index + 1, false)
    }
  }
  function handleSegmentPaste(index: number, event: ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData('text')
    if (!text) return
    event.preventDefault()
    applyText(text.slice(0, 512), index)
  }
  function handleSegmentKeyDown(index: number, event: KeyboardEvent<HTMLInputElement>) {
    const target = event.currentTarget
    if (event.key === 'Enter') {
      event.preventDefault()
      void submit()
      return
    }
    if (event.key === '-' || event.key === ' ') {
      event.preventDefault()
      if (index < SEGMENT_LENGTHS.length - 1 && segments[index].length > 0) {
        focusSegment(index + 1, false)
      }
      return
    }
    if (event.key === 'Backspace' && target.selectionStart === 0 && target.selectionEnd === 0 && index > 0) {
      event.preventDefault()
      setSegments((prev) => {
        const next: Segments = [...prev] as Segments
        next[index - 1] = next[index - 1].slice(0, -1)
        return next
      })
      requestAnimationFrame(() => focusSegment(index - 1, true))
      return
    }
    if (event.key === 'ArrowLeft' && target.selectionStart === 0 && target.selectionEnd === 0 && index > 0) {
      event.preventDefault()
      focusSegment(index - 1, true)
      return
    }
    if (
      event.key === 'ArrowRight' &&
      target.selectionStart === target.value.length &&
      target.selectionEnd === target.value.length &&
      index < SEGMENT_LENGTHS.length - 1
    ) {
      event.preventDefault()
      focusSegment(index + 1, false)
    }
  }
  async function submit() {
    if (pending.current) return
    pending.current = true
    try {
      if (stage === 'input') {
        const code = extractPairingCode(combinedInput)
        if (!code) {
          setError(t('pairing.invalid'))
          return
        }
        setStage('redeeming')
        const reply = await window.api.providerPairing.redeem(code)
        setSegments(EMPTY_SEGMENTS)
        if (!reply.ok) {
          setStage('input')
          setError(t('pairing.' + reply.error))
          return
        }
        payload.current = reply.provider
      }
      const data = payload.current
      if (!data) return
      if (stage === 'input' || stage === 'replace') {
        const result = configurePairedProvider(data, stage === 'replace')
        if (result !== 'saved') {
          setStage(result)
          return
        }
      }
      if (stage !== 'retryAgent') {
        setStage('sync')
        const n = await syncPairedModels(data).catch(() => 0)
        if (!n) {
          setStage('retry')
          return
        }
        setCount(n)
      }
      setStage('assistant')
      try {
        await initializePairedAssistant()
      } catch {
        setStage('retryAgent')
        return
      }
      setStage('done')
    } catch {
      setSegments(EMPTY_SEGMENTS)
      setError(t('pairing.uncertain'))
      setStage('input')
    } finally {
      pending.current = false
    }
  }
  const done = stage === 'done'
  return (
    <Modal
      open
      width={460}
      title={null}
      centered
      footer={null}
      maskClosable={false}
      closable={!busy}
      keyboard={!busy}
      onCancel={dismiss}
      styles={{ content: { borderRadius: 18, backdropFilter: 'blur(18px)', padding: '24px 26px' } }}>
      <div className="flex flex-col gap-4 text-(--color-text)">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-(--color-primary)/10 text-(--color-primary)">
            <KeyRound size={22} strokeWidth={1.8} />
          </div>
          <h3 className="m-0 font-semibold text-(--color-text) text-base">{t('pairing.import')}</h3>
          <p className="m-0 text-(--color-text-secondary) text-xs leading-5">{t('pairing.subtitle')}</p>
        </div>
        {(stage === 'input' || stage === 'redeeming') && (
          <div className="flex flex-col gap-2">
            <div role="group" aria-label={t('pairing.import')} className="flex items-center justify-center gap-1.5">
              {SEGMENT_LENGTHS.map((len, index) => (
                <Fragment key={index}>
                  <Input
                    ref={(instance) => {
                      inputRefs.current[index] = instance?.input ?? null
                    }}
                    autoFocus={index === 0}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    value={segments[index]}
                    placeholder={'_'.repeat(len)}
                    onChange={(e) => handleSegmentChange(index, e.target.value)}
                    onPaste={(e) => handleSegmentPaste(index, e)}
                    onKeyDown={(e) => handleSegmentKeyDown(index, e)}
                    aria-label={`${t('pairing.import')} ${index + 1}/${SEGMENT_LENGTHS.length}`}
                    size="large"
                    style={{
                      width: `calc(${len}ch + ${len * 4 + 30}px)`,
                      flexShrink: 0,
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                      fontSize: 15,
                      textAlign: 'left',
                      letterSpacing: 4,
                      paddingLeft: 14,
                      paddingRight: 10,
                      borderRadius: 10
                    }}
                  />
                  {index < SEGMENT_LENGTHS.length - 1 && (
                    <span
                      aria-hidden="true"
                      className="shrink-0 select-none font-mono font-semibold text-(--color-text-secondary) text-sm">
                      -
                    </span>
                  )}
                </Fragment>
              ))}
            </div>
            <div className="flex justify-center">
              <Button
                type="text"
                size="small"
                icon={<ClipboardPaste size={14} />}
                disabled={busy}
                onClick={async () => {
                  try {
                    applyText((await navigator.clipboard.readText()).slice(0, 512), 0)
                  } catch {
                    setError(t('pairing.pasteError'))
                  }
                }}>
                {t('pairing.paste')}
              </Button>
            </div>
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl bg-red-500/10 px-3.5 py-2.5 text-red-600 text-xs leading-5 dark:text-red-400">
            <AlertCircle size={15} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {stage === 'replace' && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl bg-amber-500/10 px-3.5 py-2.5 text-amber-700 text-xs leading-5 dark:text-amber-300">
            <AlertCircle size={15} className="mt-0.5 shrink-0" />
            <span>{t('pairing.replaceHint')}</span>
          </div>
        )}
        {stage === 'conflict' && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl bg-red-500/10 px-3.5 py-2.5 text-red-600 text-xs leading-5 dark:text-red-400">
            <AlertCircle size={15} className="mt-0.5 shrink-0" />
            <span>{t('pairing.conflict')}</span>
          </div>
        )}
        {['sync', 'retry', 'assistant', 'retryAgent', 'done'].includes(stage) && (
          <div role="status" className="space-y-2.5 rounded-xl bg-black/5 p-4 text-sm dark:bg-white/5">
            <div className="flex items-center gap-2">
              <CheckCircle2 size={16} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>{t('pairing.redeemed')}</span>
            </div>
            <div className="flex items-center gap-2">
              <CheckCircle2 size={16} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>{t('pairing.saved')}</span>
            </div>
            <div className="flex items-center gap-2">
              {count ? (
                <CheckCircle2 size={16} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : stage === 'retry' ? (
                <AlertCircle size={16} className="shrink-0 text-amber-600 dark:text-amber-400" />
              ) : (
                <Loader2 size={16} className="shrink-0 animate-spin text-(--color-primary)" />
              )}
              <span>
                {count
                  ? t('pairing.synced', { count })
                  : stage === 'retry'
                    ? t('pairing.syncError')
                    : t('pairing.syncing')}
              </span>
            </div>
            {stage === 'retryAgent' && (
              <div className="flex items-center gap-2 text-amber-700 text-xs dark:text-amber-300">
                <AlertCircle size={15} className="shrink-0" />
                <span>{t('pairing.assistantError')}</span>
              </div>
            )}
          </div>
        )}
        {done ? (
          <Button
            type="primary"
            size="large"
            block
            onClick={() => {
              const provider = store.getState().llm.providers.find((p) => p.id === payload.current?.id)
              if (provider && selected) selected(provider)
              dismiss()
              if (!selected && !window.location.hash.includes('/new-assistant')) window.navigate('/')
            }}>
            {selected ? t('pairing.finish') : t('pairing.chat')}
          </Button>
        ) : (
          stage !== 'conflict' && (
            <Button
              type="primary"
              size="large"
              block
              key={stage}
              loading={busy}
              disabled={busy || (stage === 'input' && !combinedInput.trim())}
              onClick={() => void submit()}>
              {stage === 'replace'
                ? t('pairing.replace')
                : stage === 'retry'
                  ? t('pairing.retry')
                  : stage === 'retryAgent'
                    ? t('pairing.retryAgent')
                    : t('pairing.submit')}
            </Button>
          )
        )}
      </div>
    </Modal>
  )
}
export function showPairing(selected?: Selected) {
  TopView.show(<PairingDialog selected={selected} close={() => TopView.hide(popup)} />, popup)
}
