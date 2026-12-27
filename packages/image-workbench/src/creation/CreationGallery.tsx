import type { ImageCanvasBridge, ImageCanvasTask } from '@shared/config/imageCanvas'
import { type PointerEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PromptEditorModal } from '../PromptEditorModal'
import { readPreview } from './AssetThumbnail'

const STAGE_MIN_ZOOM = 1
const STAGE_MAX_ZOOM = 4

function clampZoom(value: number) {
  return Math.min(STAGE_MAX_ZOOM, Math.max(STAGE_MIN_ZOOM, value))
}

type Props = {
  bridge: ImageCanvasBridge
  tasks: ImageCanvasTask[]
  selectedTaskId: string
  onSelect: (id: string) => void
  taskStatus: (task: ImageCanvasTask) => string
  onRecover: (taskId: string, assetId?: string) => void
  onPreview: (data: string) => void
  onUseReference: (data: string) => void
  onReuseParams?: (task: ImageCanvasTask) => void
  hasReferences?: boolean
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
  onReuseParams,
  hasReferences = false,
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
  const stageViewport = useRef<HTMLDivElement>(null)
  const [stageZoom, setStageZoom] = useState(1)
  const [stagePan, setStagePan] = useState({ x: 0, y: 0 })
  const [stagePanning, setStagePanning] = useState(false)
  const [stageSmooth, setStageSmooth] = useState(false)
  const stageDrag = useRef<{ id: number; startX: number; startY: number; panX: number; panY: number; moved: boolean } | undefined>(undefined)
  const suppressNextClick = useRef(false)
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
  useEffect(() => {
    setStageZoom(1)
    setStagePan({ x: 0, y: 0 })
    setStagePanning(false)
    setStageSmooth(false)
    stageDrag.current = undefined
  }, [pageKey])
  const zoomStage = (nextZoom: number, focal?: { x: number; y: number }, animate = false) => {
    const clamped = clampZoom(nextZoom)
    setStageSmooth(animate)
    setStageZoom((prevZoom) => {
      if (Math.abs(clamped - prevZoom) < 0.0001) return prevZoom
      if (clamped <= 1.001) {
        setStagePan({ x: 0, y: 0 })
      } else if (focal && stageViewport.current) {
        const rect = stageViewport.current.getBoundingClientRect()
        const cx = focal.x - rect.left - rect.width / 2
        const cy = focal.y - rect.top - rect.height / 2
        const ratio = clamped / prevZoom
        setStagePan((prev) => ({
          x: cx - (cx - prev.x) * ratio,
          y: cy - (cy - prev.y) * ratio
        }))
      } else {
        const ratio = clamped / prevZoom
        setStagePan((prev) => ({ x: prev.x * ratio, y: prev.y * ratio }))
      }
      return clamped
    })
  }
  const resetStageView = () => {
    setStageSmooth(true)
    setStageZoom(1)
    setStagePan({ x: 0, y: 0 })
  }
  const showSingleStage = !grid && Boolean(data)
  useEffect(() => {
    const el = stageViewport.current
    if (!showSingleStage || !el) return
    const onWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if ((event.target as Element | null)?.closest('.creation-zoom-hud')) return
      const factor = Math.exp(-event.deltaY * 0.0016)
      setStageSmooth(false)
      setStageZoom((prevZoom) => {
        const clamped = clampZoom(prevZoom * factor)
        if (Math.abs(clamped - prevZoom) < 0.0001) return prevZoom
        if (clamped <= 1.001) {
          setStagePan({ x: 0, y: 0 })
        } else {
          const rect = el.getBoundingClientRect()
          const cx = event.clientX - rect.left - rect.width / 2
          const cy = event.clientY - rect.top - rect.height / 2
          const ratio = clamped / prevZoom
          setStagePan((prev) => ({
            x: cx - (cx - prev.x) * ratio,
            y: cy - (cy - prev.y) * ratio
          }))
        }
        return clamped
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [showSingleStage])
  const handleStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    if ((event.target as Element).closest('.creation-zoom-hud')) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    stageDrag.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panX: stagePan.x,
      panY: stagePan.y,
      moved: false
    }
    setStageSmooth(false)
  }
  const handleStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = stageDrag.current
    if (!drag || drag.id !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) >= 5) {
      drag.moved = true
      setStagePanning(true)
    }
    if (drag.moved) {
      setStagePan({ x: drag.panX + dx, y: drag.panY + dy })
    }
  }
  const handleStagePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const drag = stageDrag.current
    if (!drag || drag.id !== event.pointerId) return
    if (drag.moved) {
      suppressNextClick.current = true
    }
    stageDrag.current = undefined
    setStagePanning(false)
  }
  const stageMoved = stageZoom > 1.01 || Math.abs(stagePan.x) > 2 || Math.abs(stagePan.y) > 2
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
                <span
                  className={`thumbnail-placeholder${item.task.status === 'running' ? ' running' : ''}`}
                  aria-hidden="true">
                  {item.task.status === 'running' ? '✦' : '▧'}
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
                    <img
                      className="creation-image-emerge"
                      src={image}
                      alt={item.task.displayPrompt || item.task.prompt}
                    />
                  ) : item.task.status === 'running' ? (
                    <div className="gemini-gen-mini" aria-live="polite">
                      <span className="aurora-orb aurora-orb-1" aria-hidden="true" />
                      <span className="aurora-orb aurora-orb-2" aria-hidden="true" />
                      <span className="aurora-sheen" aria-hidden="true" />
                      <div className="gemini-gen-mini-badge">
                        <svg className="gemini-star-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                          <path
                            fill="currentColor"
                            d="M12 1.5c.8 5.4 5.1 9.7 10.5 10.5-5.4.8-9.7 5.1-10.5 10.5-.8-5.4-5.1-9.7-10.5-10.5C6.9 11.2 11.2 6.9 12 1.5Z"
                          />
                        </svg>
                        <span>{taskStatus(item.task)}</span>
                      </div>
                    </div>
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
          <div
            ref={stageViewport}
            className={`creation-stage-viewport${stagePanning ? ' panning' : ''}${stageMoved ? ' transformed' : ''}`}
            data-testid="creation-stage-viewport"
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
            onPointerCancel={handleStagePointerUp}
            onLostPointerCapture={handleStagePointerUp}>
            <button
              type="button"
              className="image-button"
              onClick={() => {
                if (suppressNextClick.current) {
                  suppressNextClick.current = false
                  return
                }
                withOriginal(onPreview)
              }}
              aria-label={t('preview')}>
              <img
                className={`creation-image-emerge${stageSmooth ? ' smooth' : ''}`}
                src={data}
                draggable={false}
                style={{ transform: `translate3d(${stagePan.x}px, ${stagePan.y}px, 0) scale(${stageZoom})` }}
                alt={page.task.importedLocal ? t('localRoot') : page.task.displayPrompt || page.task.prompt}
                onError={() => {
                  if (assetId) setFailedImages((current) => new Set([...current, assetId]))
                }}
              />
            </button>
            <div className="creation-zoom-hud" role="group" aria-label={t('dragToPanHint')}>
              <button
                type="button"
                aria-label={t('zoomOut')}
                disabled={stageZoom <= STAGE_MIN_ZOOM + 0.01}
                onClick={() => zoomStage(stageZoom / 1.25, undefined, true)}>
                −
              </button>
              <span className="creation-zoom-value">{Math.round(stageZoom * 100)}%</span>
              <button
                type="button"
                aria-label={t('zoomIn')}
                disabled={stageZoom >= STAGE_MAX_ZOOM - 0.01}
                onClick={() => zoomStage(stageZoom * 1.25, undefined, true)}>
                ＋
              </button>
              {stageMoved && (
                <button type="button" onClick={resetStageView}>
                  {t('fitWindow')}
                </button>
              )}
              <button
                type="button"
                aria-label={t('maximizeWindow')}
                title={t('preview')}
                onClick={() => withOriginal(onPreview)}>
                ⤢
              </button>
            </div>
          </div>
        ) : page.task.status === 'running' ? (
          <div className="gemini-gen-stage" data-testid="gemini-gen-stage">
            <div className="aurora-field" aria-hidden="true">
              <span className="aurora-orb aurora-orb-1" />
              <span className="aurora-orb aurora-orb-2" />
              <span className="aurora-orb aurora-orb-3" />
              <span className="aurora-sheen" />
              <span className="aurora-spark aurora-spark-1">✦</span>
              <span className="aurora-spark aurora-spark-2">✧</span>
              <span className="aurora-spark aurora-spark-3">✦</span>
            </div>
            <div className="empty-preview gemini-gen-content">
              <div className="gemini-gen-emblem" aria-hidden="true">
                <svg className="gemini-star-icon" viewBox="0 0 24 24" width="28" height="28">
                  <path
                    fill="currentColor"
                    d="M12 1.5c.8 5.4 5.1 9.7 10.5 10.5-5.4.8-9.7 5.1-10.5 10.5-.8-5.4-5.1-9.7-10.5-10.5C6.9 11.2 11.2 6.9 12 1.5Z"
                  />
                </svg>
              </div>
              <h2>{page.assetId ? t(assetFailed ? 'imageUnavailable' : 'loading') : taskStatus(page.task)}</h2>
              <small className="muted">{t('generatingSceneHint')}</small>
              <div className="gemini-gen-bar" aria-hidden="true">
                <span />
              </div>
              {page.task.prompt.trim() && (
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
              )}
            </div>
          </div>
        ) : (
          <div className="empty-preview">
            <div className="art-icon">▧</div>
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
        <button
          type="button"
          disabled={!data}
          onClick={() => {
            withOriginal(onUseReference)
          }}>
          {hasReferences ? `+ ${t('appendReference')}` : `↳ ${t('continueFromImage')}`}
        </button>
        {onReuseParams && (page.task.prompt.trim() || page.task.referenceAssets?.length) && (
          <button
            type="button"
            title={
              page.task.referenceAssets?.length
                ? t('reusePromptAndRefsTitle', { count: page.task.referenceAssets.length })
                : t('reusePromptOnlyTitle')
            }
            onClick={() => onReuseParams(page.task)}>
            ↻{' '}
            {page.task.referenceAssets?.length
              ? t('reusePromptAndRefs', { count: page.task.referenceAssets.length })
              : t('reusePromptOnly')}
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
