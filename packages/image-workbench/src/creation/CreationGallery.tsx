import type { ImageCanvasBridge, ImageCanvasTask } from '@shared/config/imageCanvas'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PromptEditorModal } from '../PromptEditorModal'
import { readPreview } from './AssetThumbnail'

type Props = {
  bridge: ImageCanvasBridge
  tasks: ImageCanvasTask[]
  selectedTaskId: string
  onSelect: (id: string) => void
  taskStatus: (task: ImageCanvasTask) => string
  onRecover: (taskId: string, assetId?: string) => void
  onPreview: (data: string) => void
  onUseReference: (data: string) => void
  onUseVideo?: (data: string) => void
  onNotice: (message: string) => void
  onError: (error: unknown) => void
  onEdit?: (task: ImageCanvasTask, id: string) => void
  onRemoveRecord?: () => Promise<void>
}

export function CreationGallery({
  bridge,
  tasks,
  selectedTaskId,
  onSelect,
  taskStatus,
  onRecover,
  onPreview,
  onUseReference,
  onUseVideo,
  onNotice,
  onError,
  onEdit,
  onRemoveRecord
}: Props) {
  const { t } = useTranslation()
  const [selectedAssetId, setSelectedAssetId] = useState<string>()
  const [images, setImages] = useState<Record<string, string>>({})
  const [failedImages, setFailedImages] = useState<Set<string>>(new Set())
  const [viewingPrompt, setViewingPrompt] = useState<ImageCanvasTask | null>(null)
  const selectedThumbnail = useRef<HTMLButtonElement>(null)
  // Pending and failed requests keep a slot so that completion never changes
  // which request is selected or makes a failed image disappear from a batch.
  const pages = tasks.flatMap<{ task: ImageCanvasTask; assetId: string | undefined }>((task) =>
    task.assets.length ? task.assets.map((assetId) => ({ task, assetId })) : [{ task, assetId: undefined }]
  )
  let index = pages.findIndex((page) => page.task.id === selectedTaskId && page.assetId === selectedAssetId)
  if (index < 0)
    index = Math.max(
      0,
      pages.findIndex((page) => page.task.id === selectedTaskId)
    )
  const [gridMode, setGrid] = useState(!!bridge.assetPreview)
  const grid = gridMode && pages.length > 1
  const page = pages[index]
  const assetId = page?.assetId
  const assetFailed = !!assetId && failedImages.has(assetId)
  const data = assetId && !assetFailed ? images[assetId] : undefined
  const canDownload =
    page?.task.recoverable && page.task.status !== 'running' && (page.task.status !== 'completed' || assetFailed)
  const assetReads = tasks.flatMap((task) => task.assets.map((id) => `${id}:${task.status}`)).join(',')
  useEffect(() => {
    let cancelled = false
    const ids = assetReads ? assetReads.split(',').map((asset) => asset.split(':')[0]) : []
    setFailedImages(new Set())
    setImages((current) => Object.fromEntries(ids.filter((id) => current[id]).map((id) => [id, current[id]])))
    // An unreadable image must not hide the other successfully saved results.
    for (const id of ids) {
      void readPreview(bridge, id, 1024)
        .then((value) => {
          if (cancelled) return
          setImages((current) => ({ ...current, [id]: value }))
          setFailedImages((current) =>
            current.has(id) ? new Set([...current].filter((item) => item !== id)) : current
          )
        })
        .catch((error) => {
          if (!cancelled) {
            setFailedImages((current) => new Set([...current, id]))
            onError(error)
          }
        })
    }
    return () => {
      cancelled = true
    }
  }, [assetReads, bridge, onError])
  const pageKey = page ? `${page.task.id}:${page.assetId ?? ''}` : ''
  useEffect(() => {
    selectedThumbnail.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [pageKey])
  const select = (next: number) => {
    const value = pages[next]
    if (!value) return
    setSelectedAssetId(value.assetId)
    onSelect(value.task.id)
  }
  const withOriginal = (action: (data: string) => void) => {
    if (!assetId || !data) return
    if (!bridge.assetPreview) action(data)
    else void bridge.asset(assetId).then(action).catch(onError)
  }
  const exportImage = async (action: 'save' | 'copy') => {
    if (!page?.assetId || !data) return
    try {
      const exported = await bridge.exportAsset(page.assetId, action)
      if (exported) onNotice(t(action === 'save' ? 'saved' : 'copied'))
    } catch (error) {
      onError(error)
    }
  }
  const copyPrompt = async (task: ImageCanvasTask) => {
    try {
      await bridge.copyPrompt(task.id)
      onNotice(t('promptCopied'))
    } catch (error) {
      onError(error)
    }
  }
  if (!page) return null
  const showPreviewWarning = !data && page.task.status !== 'running' && (assetFailed || !page.assetId)
  return (
    <section
      className="result-gallery"
      aria-label={t('batchResults')}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || (event.target as HTMLElement).matches('input,textarea,select')) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          select(index + (event.key === 'ArrowLeft' ? -1 : 1))
        }
      }}>
      {pages.length > 1 && !grid && (
        <div className="gallery-thumbnails" role="group" aria-label={t('thumbnails')}>
          {pages.map((item, position) => (
            <button
              key={`${item.task.id}:${item.assetId ?? ''}`}
              type="button"
              ref={position === index ? selectedThumbnail : undefined}
              className="gallery-thumbnail"
              aria-current={position === index ? 'true' : undefined}
              aria-label={t('selectResult', {
                index: position + 1,
                model: item.task.modelName || item.task.modelId,
                status: taskStatus(item.task)
              })}
              title={`${item.task.providerName || item.task.providerId} · ${item.task.modelName || item.task.modelId} · ${taskStatus(item.task)}`}
              onClick={() => select(position)}>
              {item.assetId && !failedImages.has(item.assetId) && images[item.assetId] ? (
                <img src={images[item.assetId]} alt="" />
              ) : (
                <span className="thumbnail-placeholder" aria-hidden="true">
                  {item.task.status === 'running' ? '◌' : '▧'}
                </span>
              )}
              <span className="thumbnail-label">
                <span className={`status-dot ${item.task.status}`} />
                {position + 1} · {item.task.modelName || item.task.modelId}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="gallery-toolbar">
        <div className="gallery-source">
          <strong>
            {page.task.importedLocal
              ? t('localRoot')
              : page.task.importedLegacy
                ? t('legacyImage')
                : `${page.task.providerName || page.task.providerId} · ${page.task.modelName || page.task.modelId}`}
          </strong>
          <small className="muted">{taskStatus(page.task)}</small>
        </div>
        {pages.length > 1 && (
          <div className="gallery-switch">
            <button type="button" aria-pressed={grid} onClick={() => setGrid(true)}>
              ⊞ {t('grid')}
            </button>
            <button type="button" aria-pressed={!grid} onClick={() => setGrid(false)}>
              ▭ {t('single')}
            </button>
          </div>
        )}
        <div className="gallery-navigation" aria-label={t('imageNavigation')} role="group">
          <button
            type="button"
            aria-label={t('previousImage')}
            disabled={index === 0}
            onClick={() => select(index - 1)}>
            ‹
          </button>
          <span className="gallery-counter" aria-live="polite">
            {index + 1} / {pages.length}
          </span>
          <button
            type="button"
            aria-label={t('nextImage')}
            disabled={index === pages.length - 1}
            onClick={() => select(index + 1)}>
            ›
          </button>
        </div>
      </div>
      <div className={'gallery-stage' + (grid ? ' gallery-grid' : '')} aria-live="polite">
        {grid ? (
          pages.map((item, i) => {
            const id = item.assetId
            const image = id && images[id]
            return (
              <article key={id || item.task.id} className={index === i ? 'selected' : ''}>
                <button
                  type="button"
                  className="gallery-thumbnail"
                  aria-current={index === i}
                  aria-label={t('selectResult', {
                    index: i + 1,
                    model: item.task.modelName || item.task.modelId,
                    status: taskStatus(item.task)
                  })}
                  onClick={() => select(i)}>
                  {image ? (
                    <img src={image} alt={item.task.displayPrompt || item.task.prompt} />
                  ) : (
                    <span>{id && failedImages.has(id) ? t('imageUnavailable') : taskStatus(item.task)}</span>
                  )}
                </button>
                <div>
                  <strong>{item.task.modelName || item.task.modelId}</strong>
                  {image && id && (
                    <button
                      type="button"
                      aria-label={t('preview')}
                      onClick={() => {
                        select(i)
                        void bridge.asset(id).then(onPreview).catch(onError)
                      }}>
                      ⤢
                    </button>
                  )}
                  {id && item.task.status === 'completed' && onEdit && (
                    <button className="primary" type="button" onClick={() => onEdit(item.task, id)}>
                      ✧ {t('enterEdit')}
                    </button>
                  )}
                </div>
              </article>
            )
          })
        ) : data ? (
          <button
            type="button"
            className="image-button"
            onClick={() => withOriginal(onPreview)}
            aria-label={t('preview')}>
            <img
              src={data}
              alt={page.task.importedLocal ? t('localRoot') : page.task.displayPrompt || page.task.prompt}
              onError={() => {
                if (assetId) setFailedImages((current) => new Set([...current, assetId]))
              }}
            />
          </button>
        ) : (
          <div className="empty-preview">
            <div className={page.task.status === 'running' ? 'art-icon spinning' : 'art-icon'}>
              {page.task.status === 'running' ? '◌' : '▧'}
            </div>
            <h2>{page.assetId ? t(assetFailed ? 'imageUnavailable' : 'loading') : taskStatus(page.task)}</h2>
            {showPreviewWarning ? (
              <p className="preview-warning">
                {t(
                  canDownload
                    ? 'imagePreviewDownloadHint'
                    : page.task.status === 'uncertain'
                      ? 'previewUnconfirmedHint'
                      : 'previewRegenerateHint'
                )}
              </p>
            ) : (
              page.task.prompt.trim() && (
                <div className="preview-prompt-card">
                  <p className="preview-prompt-text" title={page.task.prompt}>
                    {page.task.prompt}
                  </p>
                  {(page.task.prompt.trim().length > 84 || page.task.prompt.includes('\n')) && (
                    <button type="button" className="preview-prompt-more" onClick={() => setViewingPrompt(page.task)}>
                      {t('viewFullPrompt')}
                    </button>
                  )}
                </div>
              )
            )}
          </div>
        )}
      </div>
      <div className="gallery-actions" role="group" aria-label={t('imageActions')}>
        {!grid && assetId && onEdit && page.task.status === 'completed' && (
          <button type="button" className="primary" onClick={() => onEdit(page.task, assetId)}>
            ✧ {t('enterEdit')}
          </button>
        )}
        {canDownload && (
          <button
            type="button"
            className="primary"
            onClick={() => onRecover(page.task.id, assetFailed ? page.assetId : undefined)}>
            {t('recover')}
          </button>
        )}
        <button type="button" disabled={!data} onClick={() => void exportImage('save')}>
          {t('save')}
        </button>
        <button type="button" disabled={!data} onClick={() => void exportImage('copy')}>
          {t('copy')}
        </button>
        <button type="button" disabled={!page.task.prompt.trim()} onClick={() => void copyPrompt(page.task)}>
          {t('copyPrompt')}
        </button>
        {onUseVideo && (
          <button type="button" disabled={!data} onClick={() => withOriginal(onUseVideo)}>
            {t('video.useAsFirstFrame')}
          </button>
        )}
        <button
          type="button"
          disabled={!data}
          onClick={() => {
            withOriginal(onUseReference)
          }}>
          {t('useReference')}
        </button>
        {onRemoveRecord && (
          <button type="button" className="gallery-delete" onClick={() => void onRemoveRecord()}>
            {t('removeTask')}
          </button>
        )}
      </div>
      {data && page.task.prompt.trim() && (
        <div className="gallery-prompt">
          <span>{page.task.displayPrompt || page.task.prompt}</span>
          <button type="button" onClick={() => setViewingPrompt(page.task)}>
            ⤢ {t('viewFullPrompt')}
          </button>
        </div>
      )}
      {viewingPrompt !== null && (
        <PromptEditorModal
          readOnly
          value={viewingPrompt.prompt}
          onCopy={() => void copyPrompt(viewingPrompt)}
          onClose={() => setViewingPrompt(null)}
        />
      )}
    </section>
  )
}
