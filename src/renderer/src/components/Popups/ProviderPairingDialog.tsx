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
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const popup = 'ProviderPairing'
type Selected = (provider: Provider) => void
type Stage = 'input' | 'redeeming' | 'replace' | 'conflict' | 'sync' | 'retry' | 'assistant' | 'retryAgent' | 'done'
export function PairingDialog({ selected, close }: { selected?: Selected; close: () => void }) {
  const { t } = useTranslation()
  const [input, setInput] = useState('')
  const [stage, setStage] = useState<Stage>('input')
  const [error, setError] = useState('')
  const [count, setCount] = useState(0)
  const payload = useRef<PairingProvider | null>(null)
  const pending = useRef(false)
  const busy = ['redeeming', 'sync', 'assistant'].includes(stage)
  useEffect(() => {
    void window.api.providerPairing.refresh().catch(() => {})
  }, [])
  function dismiss() {
    if (pending.current) return
    payload.current = null
    setInput('')
    close()
  }
  function change(value: string) {
    const extracted = extractPairingCode(value)
    if (extracted) {
      setInput(extracted)
    } else {
      const compact = value.replace(/[\s-]/g, '')
      setInput(/^zen/i.test(compact) && compact.length < 15 ? value : formatPairingCode(value) || value)
    }
    setError('')
  }
  async function submit() {
    if (pending.current) return
    pending.current = true
    try {
      if (stage === 'input') {
        const code = extractPairingCode(input)
        if (!code) {
          setError(t('pairing.invalid'))
          return
        }
        setStage('redeeming')
        const reply = await window.api.providerPairing.redeem(code)
        setInput('')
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
      setInput('')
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
      width={440}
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
            <Input
              autoFocus
              autoComplete="off"
              spellCheck={false}
              maxLength={256}
              disabled={busy}
              value={input}
              onChange={(e) => change(e.target.value)}
              onPressEnter={() => void submit()}
              placeholder="ZEN-____-____-____"
              aria-label={t('pairing.import')}
              size="large"
              style={{ fontFamily: 'monospace', textAlign: 'center', letterSpacing: 1.2, borderRadius: 12 }}
            />
            <div className="flex justify-center">
              <Button
                type="text"
                size="small"
                icon={<ClipboardPaste size={14} />}
                disabled={busy}
                onClick={async () => {
                  try {
                    change((await navigator.clipboard.readText()).slice(0, 512))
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
              disabled={busy || (stage === 'input' && !input.trim())}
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
