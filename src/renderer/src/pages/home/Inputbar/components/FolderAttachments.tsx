import { Folder, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export default function FolderAttachments({
  paths,
  busy,
  onMention,
  onRemove
}: {
  paths: string[]
  busy: boolean
  onMention: (name: string) => void
  onRemove: (path: string) => void
}) {
  const { t } = useTranslation()
  if (!paths.length) return null
  return (
    <ul className="flex flex-wrap gap-1.5 px-2.5 py-1.5">
      {paths.map((path) => {
        const name = path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path
        return (
          <li
            key={path}
            className="flex max-w-full items-center gap-1.5 rounded-lg border border-(--color-border) bg-(--color-background-soft) px-2.5 py-1 text-(--color-text-1) text-xs transition-colors hover:border-(--color-primary)/50">
            <button
              type="button"
              className="flex min-w-0 cursor-pointer items-center gap-1.5"
              title={path + '\n' + t('new_assistant.folders.mention')}
              aria-label={t('new_assistant.folders.mention_named', { name })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (event.altKey || event.detail === 0) onMention(name)
              }}>
              <Folder size={13} aria-hidden className="shrink-0 text-(--color-primary)" />
              <span className="truncate font-medium">{name}</span>
            </button>
            <button
              type="button"
              className="cursor-pointer rounded p-0.5 text-(--color-text-3) transition-colors hover:bg-(--color-hover) hover:text-(--color-text-1) disabled:cursor-not-allowed disabled:opacity-40"
              disabled={busy}
              aria-label={t('new_assistant.folders.remove', { name })}
              onClick={() => onRemove(path)}>
              <X size={12} aria-hidden />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
