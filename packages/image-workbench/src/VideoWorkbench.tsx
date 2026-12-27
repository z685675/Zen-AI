import './videoWorkbench.css'

import type { ImageCanvasVisionCatalog } from '@shared/config/imageCanvas'
import {
  type VideoBridge,
  type VideoCatalog,
  type VideoRatio,
  videoRatios,
  videoResolutions,
  videoSizePattern,
  type VideoTask
} from '@shared/config/videoGeneration'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { blobToDataUrl } from './browserImages'
import { downloadSize } from './DownloadProgress'
import { emptyVideoDraft, type VideoDraft } from './draft'
import { DraftHistoryItem } from './DraftHistoryItem'
import { ImageViewerModal } from './ImageViewerModal'
import { PromptEditorModal } from './PromptEditorModal'
import { useDraftHistory, useWorkbenchFlush } from './useDraftHistory'
import { usePromptEnhancement } from './usePromptEnhancement'
import { type PromptOperation, useWorkbenchVoiceInput } from './useWorkbenchVoiceInput'
import { resolveSelection, VideoOptions } from './VideoOptions'
import { WorkbenchVoiceButton, WorkbenchVoiceStatusBars } from './WorkbenchVoiceControls'

declare global {
  interface Window {
    videoWorkbench?: VideoBridge
  }
}

const activeStatuses = ['submitting', 'queued', 'running', 'downloading']
const durationPresets = [4, 6, 8, 10, 12]
const videoErrorCodes = [
  'invalid_image',
  'invalid_request',
  'video_capability_changed',
  'video_key_invalid',
  'video_upgrade_required',
  'model_unavailable',
  'model_price_not_configured',
  'provider_key_missing',
  'provider_configuration_changed',
  'provider_unavailable',
  'too_many_tasks',
  'video_parameters_unsupported',
  'submit_uncertain',
  'video_result_pending',
  'video_generation_failed'
]

function statusLabel(task: VideoTask) {
  return task.status === 'uncertain' && task.readyToDownload ? 'video.downloadPending' : `video.status.${task.status}`
}

const hasVideoDraft = ({ prompt, firstFrame }: VideoDraft) => !!prompt.trim() || !!firstFrame

function validEnhanceAspectRatio(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  if (lower === 'auto' || lower === 'source') return lower
  const colon = /^(\d{1,2}):(\d{1,2})$/.exec(trimmed)
  if (colon) {
    const w = Number(colon[1])
    const h = Number(colon[2])
    if (w >= 1 && w <= 99 && h >= 1 && h <= 99 && Math.max(w, h) <= Math.min(w, h) * 8) {
      return `${w}:${h}`
    }
    return undefined
  }
  const times = /^(\d{2,4})x(\d{2,4})$/i.exec(trimmed)
  if (times) {
    const w = Number(times[1])
    const h = Number(times[2])
    if (w >= 64 && w <= 8192 && h >= 64 && h <= 8192) {
      return `${w}x${h}`
    }
  }
  return undefined
}

export function VideoWorkbench({
  active,
  incomingFrame,
  onFrameReceived
}: {
  active: boolean
  incomingFrame?: { data: string }
  onFrameReceived?: () => void
}) {
  const { t, i18n } = useTranslation()
  const bridge = window.videoWorkbench
  const [catalog, setCatalog] = useState<VideoCatalog>([])
  const [visionCatalog, setVisionCatalog] = useState<ImageCanvasVisionCatalog>([])
  const [visionCatalogLoaded, setVisionCatalogLoaded] = useState(false)
  const [draftSessionCounter, setDraftSessionCounter] = useState(0)
  const [revision, setRevision] = useState(0)
  const [loadingCatalog, setLoadingCatalog] = useState(true)
  const pendingDrafts = useRef(new Map<string, VideoDraft>())
  const [history, setHistory] = useState<VideoTask[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [selected, setSelected] = useState('')
  const [promptEditorOpen, setPromptEditorOpen] = useState(false)
  const [imagePreview, setImagePreview] = useState<{ src: string; alt: string }>()
  const openImagePreview = useCallback(
    (target: { src: string; alt: string }) => {
      if (window.imageCanvas?.openImageViewer) {
        void window.imageCanvas
          .openImageViewer({ src: target.src, title: target.alt || t('preview') })
          .then((opened) => {
            if (!opened) setImagePreview(target)
          })
          .catch(() => setImagePreview(target))
        return
      }
      setImagePreview(target)
    },
    [t]
  )
  const [viewingPrompt, setViewingPrompt] = useState<VideoTask | null>(null)
  const [promptCopied, setPromptCopied] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<{ id: string; url?: string; failed?: boolean }>()
  const [busy, setBusy] = useState(false)
  const [reading, setReading] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const action = useRef(false)
  const uploadVersion = useRef(0)
  const upload = useRef<Promise<void>>(undefined)
  const submitting = useRef(false)
  const opLockRef = useRef<PromptOperation>('idle')
  const videoPromptInput = useRef<HTMLTextAreaElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const player = useRef<HTMLVideoElement>(null)
  const historyButton = useRef<HTMLButtonElement>(null)

  const showError = useCallback(
    (issue: unknown) => {
      const message = issue instanceof Error ? issue.message : String(issue)
      const localError = ['draft_storage_failed', 'prompt_unavailable'].find((code) => message.endsWith(code))
      if (localError) {
        setError(t('errors.' + localError))
        return
      }
      if (
        message.endsWith('video_capability_changed') ||
        message.endsWith('video_key_invalid') ||
        message.endsWith('model_unavailable')
      )
        setRevision((value) => value + 1)
      const http = message.match(/video_http_(\d{3})/)
      const code = videoErrorCodes.find((item) => message.endsWith(item))
      setError(
        http
          ? t(http[1] === '415' ? 'video.unsupportedFormat' : 'video.http', { status: http[1] })
          : t(code ? `video.errors.${code}` : 'video.unavailable')
      )
    },
    [t]
  )

  const {
    value: draft,
    setValue: setDraft,
    records: drafts,
    activeId: activeDraft,
    hydrated,
    select: selectDraft,
    submitted: submitDraft,
    flush: flushDraft
  } = useDraftHistory('video', emptyVideoDraft, hasVideoDraft, showError)
  const { modelKey, prompt, firstFrame, ratio, resolution, width, height, seconds } = draft
  const setPrompt = (text: string) => setDraft((current) => ({ ...current, prompt: text }))
  const setFirstFrame = (data: string) => setDraft((current) => ({ ...current, firstFrame: data }))
  const recent = [
    ...drafts.map((draft) => ({ time: draft.updatedAt, draft })),
    ...history.map((task) => ({ time: Date.parse(task.createdAt), task }))
  ].sort((a, b) => b.time - a.time)

  useEffect(() => {
    if (!hydrated || !incomingFrame) return
    uploadVersion.current++
    setReading(false)
    setDraft((current) => ({
      ...current,
      firstFrame: incomingFrame.data,
      selection: current.selection?.mode === 'text_to_video' ? undefined : current.selection
    }))
    onFrameReceived?.()
  }, [hydrated, incomingFrame, onFrameReceived, setDraft])
  useWorkbenchFlush(async () => {
    voice.cancel()
    enhancement.cancel()
    await upload.current
    await flushDraft()
  })
  useEffect(() => {
    if (!active) void flushDraft()
  }, [active, flushDraft])

  const options = useMemo(
    () =>
      catalog.flatMap((provider) =>
        provider.models.map((model) => ({
          model,
          provider,
          key: JSON.stringify([provider.id, model.id])
        }))
      ),
    [catalog]
  )
  const model = modelKey ? options.find((option) => option.key === modelKey) : options[0]
  const video = model?.model.video
  const selection = video?.available ? resolveSelection(video, draft) : undefined
  const blocked =
    model?.model.blocked ??
    (!model &&
    catalog.some((item) => item.invalidKey && (!modelKey || modelKey.startsWith(`[${JSON.stringify(item.id)},`)))
      ? 'video_key_invalid'
      : video && !selection
        ? video.reason === 'upgrade_required'
          ? 'video_upgrade_required'
          : 'model_unavailable'
        : undefined)
  const needsFrame = selection?.mode === 'image_to_video'
  const task = history.find((item) => item.id === selected)
  const taskError = task?.error
  const httpStatus = taskError?.match(/^video_http_(\d{3})$/)?.[1]
  const receivedBytes = task?.download?.receivedBytes ?? 0
  const totalBytes = task?.download?.totalBytes
  const completedId = task?.status === 'completed' ? task.id : undefined
  const currentPreview = preview?.id === completedId ? preview : undefined
  const clip = currentPreview?.url
  const loadingClip = !!completedId && !currentPreview
  const previewFailed = currentPreview?.failed
  const showPreviewWarning = previewFailed || task?.status === 'failed' || task?.status === 'uncertain'
  const canDownload =
    !!task?.recoverable &&
    (task.status === 'uncertain' || (task.status === 'failed' && task.error === 'video_http_400') || previewFailed)
  const duration = seconds ? Number(seconds) : undefined
  const size = !video && (width || height) ? `${width}x${height}` : undefined
  const rawEnhanceDuration = selection?.duration ?? duration
  const enhanceDuration =
    typeof rawEnhanceDuration === 'number' &&
    Number.isInteger(rawEnhanceDuration) &&
    rawEnhanceDuration >= 1 &&
    rawEnhanceDuration <= 30
      ? rawEnhanceDuration
      : undefined
  const activeVideoSpec = selection && video?.available ? video.modes[selection.mode] : undefined
  const enhanceAspectRatio =
    activeVideoSpec?.inputs?.first_frame?.ratio_mode === 'source'
      ? 'source'
      : validEnhanceAspectRatio(selection?.ratio ?? size)
  const canSendFirstFrameForEnhance =
    Boolean(firstFrame) &&
    (selection?.mode === 'image_to_video' ||
      (!video && !blocked && !loadingCatalog && catalog.length > 0 && draft.selection?.mode !== 'text_to_video'))
  const enhanceImages = useMemo(
    () => (canSendFirstFrameForEnhance ? [firstFrame] : []),
    [canSendFirstFrameForEnhance, firstFrame]
  )
  const enhanceContextFingerprint = useMemo(
    () =>
      JSON.stringify([
        'video',
        model?.key ?? '',
        selection?.mode ?? '',
        enhanceAspectRatio ?? '',
        enhanceDuration ?? '',
        enhanceImages[0] ? `${enhanceImages[0].length}:${enhanceImages[0].slice(-24)}` : ''
      ]),
    [model?.key, selection?.mode, enhanceAspectRatio, enhanceDuration, enhanceImages]
  )
  const applyEnhancedPrompt = useCallback(
    (nextPrompt: string) => {
      setDraft((current) => ({ ...current, prompt: nextPrompt }))
    },
    [setDraft]
  )
  const enhancement = usePromptEnhancement({
    media: 'video',
    active,
    hydrated,
    prompt,
    images: enhanceImages,
    aspectRatio: enhanceAspectRatio,
    durationSeconds: enhanceDuration,
    draftSessionKey: `${activeDraft ?? ''}:${draftSessionCounter}`,
    contextFingerprint: enhanceContextFingerprint,
    visionCatalog,
    visionCatalogLoaded,
    opLockRef,
    onApplyPrompt: applyEnhancedPrompt
  })
  const commitVoicePrompt = useCallback(
    (nextPrompt: string) => {
      enhancement.invalidate({ clearUndo: true })
      setDraft((current) => ({ ...current, prompt: nextPrompt }))
    },
    [enhancement, setDraft]
  )
  const voice = useWorkbenchVoiceInput({
    contextId: `video:${activeDraft ?? ''}:${draftSessionCounter}`,
    prompt,
    active,
    hydrated,
    opLockRef,
    onCommit: commitVoicePrompt
  })
  const validParameters =
    !loadingCatalog &&
    !blocked &&
    (video
      ? !!selection && (!needsFrame || !!firstFrame)
      : (duration === undefined || (Number.isSafeInteger(duration) && duration > 0)) &&
        (size === undefined || videoSizePattern.test(size)))

  const selectSize = (nextRatio: VideoRatio, shortSide?: number) => {
    let width = ''
    let height = ''
    if (nextRatio !== 'adaptive' && shortSide !== undefined) {
      const [horizontal, vertical] = nextRatio.split(':').map(Number)
      const unit = shortSide / Math.min(horizontal, vertical)
      width = String(Math.round((horizontal * unit) / 2) * 2)
      height = String(Math.round((vertical * unit) / 2) * 2)
    }
    setDraft((current) => ({ ...current, ratio: nextRatio, resolution: shortSide, width, height }))
  }

  useEffect(() => {
    if (!active) player.current?.pause()
  }, [active])

  useEffect(() => {
    if (!active) return
    const imageBridge = window.imageCanvas
    if (!imageBridge?.visionCatalog) return
    let cancelled = false
    void imageBridge
      .visionCatalog()
      .then((items) => {
        if (!cancelled) {
          setVisionCatalog(items)
          setVisionCatalogLoaded(true)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [active, revision])

  useEffect(() => {
    if (!bridge || !active) return
    let cancelled = false
    setLoadingCatalog(true)
    void bridge
      .catalog()
      .then((items) => {
        if (!cancelled) {
          setCatalog(items)
          setLoadingCatalog(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCatalog([])
          showError('catalog_unavailable')
        }
      })
    return () => {
      cancelled = true
    }
  }, [active, bridge, showError, modelKey, revision])

  // Submission is asynchronous. Keep the IndexedDB record until a remote task exists.
  useEffect(() => {
    for (const [id, snapshot] of pendingDrafts.current) {
      const result = history.find((item) => item.id === id)
      if (!result || result.status === 'submitting') continue
      pendingDrafts.current.delete(id)
      if (result.error === 'video_capability_changed' || result.error === 'video_key_invalid')
        setRevision((value) => value + 1)
      if (result.status !== 'failed' && result.status !== 'uncertain') submitDraft(snapshot)
    }
  }, [history, submitDraft])

  useEffect(() => {
    if (!active || !bridge) return
    let cancelled = false
    const readHistory = () =>
      void bridge
        .history()
        .then((items) => {
          if (!cancelled && !action.current) setHistory(items)
        })
        .catch((issue) => {
          if (!cancelled) showError(issue)
        })
    readHistory()
    const timer = setInterval(readHistory, 1800)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [active, bridge, showError])

  useEffect(() => {
    setPreview(undefined)
    if (!bridge || !completedId) return
    let cancelled = false
    let url = ''
    void bridge
      .preview(completedId)
      .then((bytes) => {
        if (cancelled) return
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'video/mp4' }))
        setPreview({ id: completedId, url })
      })
      .catch(() => {
        if (!cancelled) setPreview({ id: completedId, failed: true })
      })
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [bridge, completedId])

  const readFrame = async (file: File) => {
    const version = ++uploadVersion.current
    setError('')
    setReading(true)
    try {
      if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 20 * 1024 * 1024) throw new Error('invalid_image')
      const data = await blobToDataUrl(file)
      if (version === uploadVersion.current) setFirstFrame(data)
    } catch (issue) {
      if (version === uploadVersion.current) showError(issue)
    } finally {
      if (version === uploadVersion.current) setReading(false)
    }
  }
  const setFrame = (file: File) => {
    if (hydrated) upload.current = readFrame(file)
  }
  const reset = () => {
    if (!hydrated || submitting.current || reading) return
    enhancement.invalidate()
    setDraftSessionCounter((n) => n + 1)
    selectDraft({ ...draft, prompt: '', firstFrame: '' })
    setSelected('')
    setConfirmDelete(false)
    setError('')
  }
  const openDraft = (item: (typeof drafts)[number]) => {
    if (reading || submitting.current) return
    enhancement.invalidate()
    setDraftSessionCounter((n) => n + 1)
    selectDraft(item.value, item.id)
    setSelected('')
    setConfirmDelete(false)
    setError('')
  }
  const closeHistory = () => {
    setHistoryOpen(false)
    historyButton.current?.focus()
  }
  const perform = async (operation: (api: VideoBridge) => Promise<void>) => {
    if (!bridge || action.current) return
    action.current = true
    setBusy(true)
    setError('')
    try {
      await operation(bridge)
      setHistory(await bridge.history())
    } catch (issue) {
      showError(issue)
    } finally {
      action.current = false
      setBusy(false)
    }
  }

  const copyPrompt = async (id: string) => {
    if (!bridge) return
    setError('')
    setPromptCopied(false)
    try {
      await bridge.copyPrompt(id)
      setPromptCopied(true)
    } catch (issue) {
      showError(issue)
    }
  }

  return (
    <div className="workbench">
      <header className="topbar topbar-centered">
        <div className="topbar-left">
          <h1>{t('video.title')}</h1>
        </div>
        <div className="topbar-selectors">
            <label className="topbar-select topbar-select-model" htmlFor="video-model">
              <span>{t('model')}</span>
              <select
                id="video-model"
                aria-label={t('model')}
                value={model?.key || ''}
                disabled={!hydrated || !options.length}
                onChange={(event) => {
                  const key = event.target.value
                  enhancement.invalidate()
                  setError('')
                  setLoadingCatalog(true)
                  setDraft((current) => ({
                    ...emptyVideoDraft,
                    modelKey: key,
                    prompt: current.prompt,
                    firstFrame: current.firstFrame
                  }))
                }}>
                {!options.length && <option value="">{t('video.noModel')}</option>}
                {!!options.length && !model && <option value="">{t('video.chooseModel')}</option>}
                {options.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.model.name} · {option.provider.name}
                  </option>
                ))}
              </select>
            </label>
        </div>
        <div className="actions">
          <button type="button" className="primary" disabled={!hydrated || busy || reading} onClick={reset}>
            + {t('video.new')}
          </button>
          <button
            ref={historyButton}
            type="button"
            aria-controls="video-history"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((open) => !open)}>
            <span aria-hidden="true">◷</span> {t('video.history')}{' '}
            {recent.length > 0 && <span className="badge">{recent.length}</span>}
          </button>
        </div>
      </header>
      <div className={`studio-layout video-layout${historyOpen ? ' with-history' : ''}`}>
        {historyOpen && (
          <aside
            id="video-history"
            className="history"
            aria-label={t('video.history')}
            onKeyDown={(event) => {
              if (event.key === 'Escape') closeHistory()
            }}>
            <header>
              <strong>{t('video.history')}</strong>
              <button type="button" onClick={closeHistory} aria-label={t('close')}>
                ×
              </button>
            </header>
            <div className="history-list">
              {!recent.length && <p className="muted">{t('video.noHistory')}</p>}
              {recent.map((entry) => {
                if ('draft' in entry)
                  return (
                    <DraftHistoryItem
                      key={entry.draft.id}
                      record={entry.draft}
                      selected={entry.draft.id === activeDraft && !selected}
                      onClick={() => openDraft(entry.draft)}
                    />
                  )
                const item = entry.task
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`history-item${item.id === selected ? ' selected' : ''}`}
                    aria-current={item.id === selected ? 'true' : undefined}
                    onClick={() => {
                      setSelected(item.id)
                      setConfirmDelete(false)
                      setError('')
                    }}>
                    <span className={`status-dot ${item.status}`} />
                    <div>
                      <strong>{item.prompt}</strong>
                      <small>
                        {t(statusLabel(item))}
                        {item.seconds !== undefined && ` · ${t('video.secondsShort', { count: item.seconds })}`}
                      </small>
                      <small>{new Date(item.createdAt).toLocaleString(i18n.language)}</small>
                    </div>
                  </button>
                )
              })}
            </div>
          </aside>
        )}
        <main className="video-output" aria-label={t('video.result')}>
          <h2>{t('video.result')}</h2>
          <div className="video-player" aria-live="polite">
            {clip ? (
              <video
                ref={player}
                key={clip}
                controls
                playsInline
                preload="metadata"
                src={clip}
                onError={() => {
                  if (completedId) setPreview({ id: completedId, failed: true })
                }}
                aria-label={t('video.result')}
              />
            ) : (
              <div className="video-empty">
                <span className="video-camera" aria-hidden="true" />
                <strong>
                  {t(
                    previewFailed
                      ? 'video.previewUnavailable'
                      : loadingClip
                        ? 'loading'
                        : task
                          ? statusLabel(task)
                          : 'video.noResult'
                  )}
                </strong>
                {showPreviewWarning && (
                  <p className="preview-warning">
                    {t(
                      canDownload
                        ? 'video.previewDownloadHint'
                        : task?.status === 'uncertain'
                          ? 'previewUnconfirmedHint'
                          : 'previewRegenerateHint'
                    )}
                  </p>
                )}
                {task?.status === 'downloading' && (
                  <div className="image-download video-download">
                    <progress
                      aria-label={t('video.downloadProgress')}
                      max={totalBytes}
                      value={totalBytes ? Math.min(receivedBytes, totalBytes) : undefined}
                    />
                    <div>
                      <span>
                        {downloadSize(receivedBytes)}
                        {totalBytes ? ` / ${downloadSize(totalBytes)}` : ` · ${t('downloadUnknownSize')}`}
                      </span>
                      {totalBytes ? (
                        <span>{Math.min(100, Math.floor((receivedBytes / totalBytes) * 100))}%</span>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
          {task && (
            <div className="gallery-actions" role="group" aria-label={t('video.actions')}>
              <button type="button" disabled={!task.prompt.trim()} onClick={() => void copyPrompt(task.id)}>
                {t('copyPrompt')}
              </button>
              {!activeStatuses.includes(task.status) &&
                (confirmDelete ? (
                  <>
                    <button
                      type="button"
                      className="gallery-delete"
                      disabled={busy}
                      onClick={() =>
                        void perform(async (api) => {
                          await api.remove(task.id)
                          setSelected((current) => (current === task.id ? '' : current))
                          setConfirmDelete(false)
                        })
                      }>
                      {t('video.confirmDelete')}
                    </button>
                    <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>
                      {t('video.cancel')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="gallery-delete"
                    disabled={busy}
                    onClick={() => setConfirmDelete(true)}>
                    {t('removeTask')}
                  </button>
                ))}
            </div>
          )}
          {task && (
            <div className="video-details">
              <div className="video-prompt-preview">
                <p className="video-prompt-text" title={task.prompt}>
                  {task.prompt}
                </p>
                {(task.prompt.trim().length > 100 || task.prompt.includes('\n')) && (
                  <button type="button" className="preview-prompt-more" onClick={() => setViewingPrompt(task)}>
                    {t('viewFullPrompt')}
                  </button>
                )}
              </div>
              <p className="muted">
                {[
                  task.modelId,
                  task.size || task.resolution,
                  task.seconds === undefined ? '' : t('video.secondsShort', { count: task.seconds })
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              {taskError && (
                <p role="status">
                  {httpStatus
                    ? t(
                        task.readyToDownload
                          ? 'video.downloadHttp'
                          : httpStatus === '415'
                            ? 'video.unsupportedFormat'
                            : 'video.http',
                        { status: httpStatus }
                      )
                    : t(
                        task.readyToDownload && taskError === 'video_result_pending'
                          ? 'video.downloadFailed'
                          : videoErrorCodes.includes(taskError)
                            ? `video.errors.${taskError}`
                            : 'video.unavailable'
                      )}
                </p>
              )}
              <div className="actions">
                {task.status === 'completed' && !previewFailed && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(async (api) => {
                        await api.save(task.id)
                      })
                    }>
                    {t('video.save')}
                  </button>
                )}
                {canDownload && (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void perform((api) => api.recover(task.id))}>
                    {t('video.download')}
                  </button>
                )}
              </div>
            </div>
          )}
          {error && (
            <p className="video-error" role="alert">
              {error}
            </p>
          )}
        </main>
        <form
          className="composer video-form"
          onPaste={(event) => {
            const { files, items } = event.clipboardData
            const image =
              Array.from(files ?? []).find((file) => file.type.startsWith('image/')) ??
              Array.from(items ?? [])
                .find((item) => item.kind === 'file' && item.type.startsWith('image/'))
                ?.getAsFile()
            if (!image) return
            event.preventDefault()
            if (hydrated && !reading && (!video || needsFrame)) setFrame(image)
          }}
          onSubmit={(event) => {
            event.preventDefault()
            if (
              !hydrated ||
              !model ||
              !prompt.trim() ||
              !validParameters ||
              reading ||
              action.current ||
              enhancement.enhancing ||
              voice.isActive ||
              opLockRef.current !== 'idle'
            )
              return
            opLockRef.current = 'submit'
            enhancement.invalidate()
            submitting.current = true
            void perform(async (api) => {
              const task = await api.submit({
                id: crypto.randomUUID(),
                modelId: model.model.id,
                providerId: model.provider.id,
                prompt: prompt.trim(),
                sourceId: model.provider.sourceId,
                ...(selection && video?.available
                  ? { ...selection, spec_id: video.spec_id, ...(needsFrame ? { firstFrame } : {}) }
                  : { size, seconds: duration, ...(firstFrame ? { firstFrame } : {}) })
              })
              if (task.status === 'submitting') pendingDrafts.current.set(task.id, draft)
              else if (task.error === 'video_capability_changed') setRevision((value) => value + 1)
              else if (task.status !== 'failed' && task.status !== 'uncertain') submitDraft(draft)
              setSelected(task.id)
              setConfirmDelete(false)
            }).finally(() => {
              if (opLockRef.current === 'submit') opLockRef.current = 'idle'
              submitting.current = false
            })
          }}>
          <h2>{t('video.settings')}</h2>
          {blocked && (
            <p className="video-error" role="alert">
              {t('video.errors.' + blocked)}
            </p>
          )}
          {selection && video?.available && (
            <VideoOptions
              video={video}
              value={selection}
              onChange={(next) => {
                setDraft((current) => ({
                  ...current,
                  selection: resolveSelection(video, { ...current, selection: next })
                }))
              }}
            />
          )}
          {(!video || needsFrame) && !blocked && (
            <>
              <div className="video-heading">
                <strong>{t(needsFrame ? 'video.requiredFrame' : 'video.firstFrame')}</strong>
                <button type="button" disabled={!hydrated} onClick={() => input.current?.click()}>
                  {t('video.upload')}
                </button>
              </div>
              <input
                ref={input}
                type="file"
                hidden
                accept="image/png,image/jpeg,image/webp"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) setFrame(file)
                }}
              />
              <div
                className="video-drop"
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault()
                  const file = event.dataTransfer.files[0]
                  if (file) setFrame(file)
                }}>
                {firstFrame ? (
                  <>
                    <button
                      type="button"
                      className="video-frame-preview"
                      aria-label={t('preview')}
                      title={t('preview')}
                      onClick={() =>
                        openImagePreview({
                          src: firstFrame,
                          alt: t(needsFrame ? 'video.requiredFrame' : 'video.firstFrame')
                        })
                      }>
                      <img src={firstFrame} alt={t(needsFrame ? 'video.requiredFrame' : 'video.firstFrame')} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        ++uploadVersion.current
                        setReading(false)
                        setFirstFrame('')
                      }}>
                      {t('video.clearFrame')}
                    </button>
                  </>
                ) : (
                  <span>{t(reading ? 'readingImages' : 'video.drop')}</span>
                )}
              </div>
            </>
          )}
          <div className="prompt-header">
            <label htmlFor="video-prompt">{t('prompt')}</label>
            <div className="prompt-header-actions">
              <WorkbenchVoiceButton
                voice={voice}
                disabled={!hydrated || busy || reading || enhancement.enhancing}
                getTextarea={() => videoPromptInput.current}
              />
              {enhancement.canUndo && !enhancement.enhancing && !voice.isActive && (
                <button type="button" className="prompt-undo-btn" onClick={enhancement.undo}>
                  {t('promptEnhance.undoButton')}
                </button>
              )}
              {enhancement.enhancing ? (
                <button
                  type="button"
                  className="prompt-enhance-btn enhancing"
                  title={enhancement.cancelTooltip}
                  onClick={enhancement.cancel}>
                  {t('promptEnhance.cancelButton')}
                </button>
              ) : (
                <button
                  type="button"
                  className="prompt-enhance-btn"
                  disabled={!enhancement.canEnhance || voice.isActive}
                  title={enhancement.unavailableHint || undefined}
                  onClick={enhancement.trigger}>
                  {enhancement.buttonLabel}
                </button>
              )}
              <button
                type="button"
                className={`prompt-expand-btn${prompt.length > 90 || prompt.includes('\n') ? ' emphasized' : ''}`}
                title={t('expandPrompt')}
                disabled={!hydrated}
                onClick={() => setPromptEditorOpen(true)}>
                <span aria-hidden="true">⤢</span>
                <span>{t('expandPrompt')}</span>
              </button>
            </div>
          </div>
          {enhancement.unavailableHint && !enhancement.error && (
            <div className="prompt-enhance-bar" role="status">
              <span>{enhancement.unavailableHint}</span>
              {enhancement.canRecheck && (
                <div className="prompt-enhance-bar-actions">
                  <button type="button" onClick={enhancement.recheck}>
                    {t('promptEnhance.recheckButton')}
                  </button>
                </div>
              )}
            </div>
          )}
          {enhancement.pendingThirdPartyConfirm && (
            <div className="prompt-enhance-bar" role="status">
              <span>
                {t('promptEnhance.thirdPartyConfirm', {
                  provider: enhancement.pendingThirdPartyConfirm.providerName,
                  model: enhancement.pendingThirdPartyConfirm.modelId
                })}
              </span>
              <div className="prompt-enhance-bar-actions">
                <button type="button" className="primary" onClick={enhancement.confirmThirdParty}>
                  {t('promptEnhance.thirdPartyConfirmAction')}
                </button>
                <button type="button" onClick={enhancement.dismissThirdParty}>
                  {t('promptEnhance.thirdPartyCancelAction')}
                </button>
              </div>
            </div>
          )}
          {enhancement.error && (
            <div className="prompt-enhance-bar error" role="alert">
              <span>{enhancement.error}</span>
              {enhancement.canRecheck && (
                <div className="prompt-enhance-bar-actions">
                  <button type="button" onClick={enhancement.recheck}>
                    {t('promptEnhance.recheckButton')}
                  </button>
                </div>
              )}
            </div>
          )}
          <WorkbenchVoiceStatusBars voice={voice} />
          <textarea
            id="video-prompt"
            ref={videoPromptInput}
            rows={4}
            maxLength={5000}
            className={enhancement.justEnhanced ? 'prompt-just-enhanced' : undefined}
            value={voice.displayValue(prompt)}
            disabled={!hydrated}
            readOnly={enhancement.enhancing || voice.isActive}
            onChange={(event) => {
              if (enhancement.enhancing || voice.isActive) return
              enhancement.onManualPromptEdit()
              setPrompt(event.target.value)
            }}
            onKeyDown={(event) => {
              if (voice.isActive && event.key === 'Escape') {
                event.preventDefault()
                voice.cancel()
              }
            }}
            placeholder={t('video.promptPlaceholder')}
          />
          {!video && !blocked && (
            <>
              <fieldset className="video-options">
                <legend>{t('video.resolution')}</legend>
                <div className="video-segments video-resolutions">
                  {videoResolutions.map((item) => (
                    <button
                      key={item}
                      type="button"
                      aria-pressed={item === resolution}
                      onClick={() => selectSize(ratio === 'adaptive' ? '16:9' : ratio, item)}>
                      {item}p
                    </button>
                  ))}
                </div>
              </fieldset>
              <fieldset className="video-options">
                <legend>{t('video.size')}</legend>
                <div className="video-segments video-ratios">
                  {videoRatios.map((item) => (
                    <button
                      key={item}
                      type="button"
                      aria-pressed={item === ratio && (item !== 'adaptive' || !size)}
                      onClick={() => selectSize(item, item === 'adaptive' ? undefined : resolution || 720)}>
                      {item !== 'adaptive' && (
                        <span
                          className="video-ratio-icon"
                          style={{
                            aspectRatio: item.replace(':', '/'),
                            width: item === '9:16' || item === '3:4' ? 12 : 20
                          }}
                        />
                      )}
                      <span>{t(['video.ratio', item.replace(':', '-')].join('.'))}</span>
                      {item !== 'adaptive' && <small>{item}</small>}
                    </button>
                  ))}
                </div>
                <div className="video-dimensions">
                  <input
                    aria-label={t('video.width')}
                    type="text"
                    inputMode="numeric"
                    maxLength={5}
                    placeholder={t('video.width')}
                    value={width}
                    onChange={(event) => {
                      const width = event.target.value
                      setDraft((current) => ({ ...current, width, ratio: 'adaptive', resolution: undefined }))
                    }}
                  />
                  <span aria-hidden="true">×</span>
                  <input
                    aria-label={t('video.height')}
                    type="text"
                    inputMode="numeric"
                    maxLength={5}
                    placeholder={t('video.height')}
                    value={height}
                    onChange={(event) => {
                      const height = event.target.value
                      setDraft((current) => ({ ...current, height, ratio: 'adaptive', resolution: undefined }))
                    }}
                  />
                </div>
              </fieldset>
              <fieldset className="video-options">
                <legend>{t('video.seconds')}</legend>
                <div className="video-segments">
                  {durationPresets.map((value) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={value === duration}
                      onClick={() => setDraft((current) => ({ ...current, seconds: String(value) }))}>
                      {t('video.secondsShort', { count: value })}
                    </button>
                  ))}
                  <label className="video-custom-seconds">
                    <span className="muted">{t('video.custom')}</span>
                    <input
                      type="number"
                      aria-label={t('video.customSeconds')}
                      min={1}
                      placeholder={t('video.defaultSeconds')}
                      value={seconds}
                      onChange={(event) => {
                        const seconds = event.target.value
                        setDraft((current) => ({ ...current, seconds }))
                      }}
                    />
                  </label>
                </div>
              </fieldset>
            </>
          )}
          <button
            className="primary video-submit"
            type="submit"
            disabled={
              !hydrated ||
              busy ||
              reading ||
              enhancement.enhancing ||
              voice.isActive ||
              !bridge ||
              !model ||
              !prompt.trim() ||
              !validParameters
            }>
            {t('video.generate')}
          </button>
        </form>
      </div>
      {promptEditorOpen && (
        <PromptEditorModal
          value={prompt}
          maxLength={5000}
          placeholder={t('video.promptPlaceholder')}
          enhancing={enhancement.enhancing}
          enhancement={enhancement}
          voice={voice}
          onChange={(value) => {
            enhancement.onManualPromptEdit()
            setPrompt(value)
          }}
          onClose={() => setPromptEditorOpen(false)}
        />
      )}
      {promptCopied && (
        <div role="status" className="toast">
          <span>{t('promptCopied')}</span>
          <button type="button" aria-label={t('close')} onClick={() => setPromptCopied(false)}>
            ×
          </button>
        </div>
      )}
      {viewingPrompt !== null && (
        <PromptEditorModal
          readOnly
          value={viewingPrompt.prompt}
          onCopy={() => void copyPrompt(viewingPrompt.id)}
          onClose={() => setViewingPrompt(null)}
        />
      )}
      {imagePreview && (
        <ImageViewerModal src={imagePreview.src} alt={imagePreview.alt} onClose={() => setImagePreview(undefined)} />
      )}
    </div>
  )
}
