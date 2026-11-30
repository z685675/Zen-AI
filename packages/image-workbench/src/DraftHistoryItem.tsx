import { useTranslation } from 'react-i18next'

import type { DraftRecord } from './draft'

export function DraftHistoryItem({
  record,
  selected,
  onClick
}: {
  record: DraftRecord<{ prompt: string }>
  selected: boolean
  onClick: () => void
}) {
  const { t, i18n } = useTranslation()
  return (
    <button
      type="button"
      className={`history-item${selected ? ' selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onClick}>
      <span className="status-dot" aria-hidden="true" />
      <div>
        <strong>{record.value.prompt.trim() || t('draftWithImages')}</strong>
        <small>{t('draft')}</small>
        <small>{new Date(record.updatedAt).toLocaleString(i18n.language)}</small>
      </div>
    </button>
  )
}
