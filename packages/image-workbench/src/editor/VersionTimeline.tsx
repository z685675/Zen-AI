import type { ImageCanvasBridge, ImageCanvasTask } from '@shared/config/imageCanvas'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { AssetThumbnail } from '../creation/AssetThumbnail'

export function VersionTimeline({
  bridge,
  tree,
  assetId,
  open,
  disabled
}: {
  bridge: ImageCanvasBridge
  tree: ImageCanvasTask[]
  assetId: string
  open: (id: string) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const index = new Map(tree.map((v, i) => [v.id, i]))
  const batches = new Map<string, number>()
  for (const v of tree) if (v.batchId) batches.set(v.batchId, (batches.get(v.batchId) ?? 0) + 1)
  const active = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    active.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [assetId, tree.length])
  return (
    <nav className="version-strip" aria-label={t('versions')}>
      {tree.map((task, i) => {
        const parent = task.parentTaskId ? (index.get(task.parentTaskId) ?? -1) : -1
        const branch = task.batchId && task.parentAssetId && (batches.get(task.batchId) ?? 0) > 1
        const model = task.modelName || task.modelId
        const label = 'v' + (i + 1)
        return task.assets.length ? (
          task.assets.map((id, j) => (
            <button
              type="button"
              key={id}
              ref={assetId === id ? active : undefined}
              disabled={disabled}
              aria-current={assetId === id}
              title={task.displayPrompt || task.prompt || t('localRoot')}
              onClick={() => open(id)}>
              <AssetThumbnail bridge={bridge} id={id} />
              <span>
                {label}
                {task.assets.length > 1 ? '.' + (j + 1) : ''}
                <small>
                  {parent >= 0 ? '↳ v' + (parent + 1) : t('original')}
                  {branch && ' · ' + t('branch', { n: (task.batchIndex ?? 0) + 1 }) + ' · ' + model}
                </small>
              </span>
            </button>
          ))
        ) : (
          <span className="muted" key={task.id}>
            {label} · {model} · {t(task.status)}
            {task.error && ' · ' + t('errors.' + task.error, { defaultValue: t('errors.generic') })}
          </span>
        )
      })}
    </nav>
  )
}
