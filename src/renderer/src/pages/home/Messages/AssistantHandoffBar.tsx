import type { useChatAssistantHandoff } from '@renderer/hooks/useChatAssistantHandoff'
import { Button } from 'antd'
import { ArrowRight, Sparkles, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

export default function AssistantHandoffBar({
  busy,
  transfer,
  dismiss
}: Pick<ReturnType<typeof useChatAssistantHandoff>, 'busy' | 'transfer' | 'dismiss'>) {
  const { t } = useTranslation()
  return (
    <Bar role="region" aria-label={t('assistantHandoff.suggestion')}>
      <Lead>
        <IconBadge aria-hidden="true">
          <Sparkles size={14} />
        </IconBadge>
        <Text>{t('assistantHandoff.suggestion')}</Text>
      </Lead>
      <Actions>
        <PrimaryBtn size="small" type="primary" loading={busy} disabled={busy} onClick={() => void transfer('execute')}>
          <span>{t('assistantHandoff.execute')}</span>
          {!busy && <ArrowRight size={13} />}
        </PrimaryBtn>
        <SecondaryBtn size="small" type="text" disabled={busy} onClick={() => void transfer('edit')}>
          {t('assistantHandoff.edit')}
        </SecondaryBtn>
        <DismissBtn
          size="small"
          type="text"
          disabled={busy}
          aria-label={t('assistantHandoff.dismiss')}
          title={t('assistantHandoff.dismiss')}
          icon={<X size={14} />}
          onClick={dismiss}
        />
      </Actions>
    </Bar>
  )
}

const Bar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-block: 10px 6px;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--color-primary) 22%, var(--color-border));
  border-radius: 10px;
  background: color-mix(in srgb, var(--color-primary) 5%, var(--color-background-soft));
  transition:
    border-color 0.2s ease,
    background-color 0.2s ease;

  &:hover {
    border-color: color-mix(in srgb, var(--color-primary) 36%, var(--color-border));
  }
`

const Lead = styled.div`
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1 1 220px;
`

const IconBadge = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  color: var(--color-primary);
  background: color-mix(in srgb, var(--color-primary) 13%, transparent);
`

const Text = styled.span`
  color: var(--color-text-1);
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
`

const Actions = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-left: auto;
`

const PrimaryBtn = styled(Button)`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 7px;
  font-weight: 500;
  padding-inline: 10px;
`

const SecondaryBtn = styled(Button)`
  border-radius: 7px;
  color: var(--color-text-2);

  &:hover:not(:disabled) {
    color: var(--color-text-1) !important;
    background: var(--color-background-mute) !important;
  }
`

const DismissBtn = styled(Button)`
  border-radius: 7px;
  color: var(--color-text-3);

  &:hover:not(:disabled) {
    color: var(--color-text-1) !important;
    background: var(--color-background-mute) !important;
  }
`
