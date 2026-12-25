import {
  type DetectedImageElement,
  type ImageCanvasBridge,
  type ImageCanvasCatalog,
  type ImageCanvasLocalRoot,
  type ImageCanvasTask,
  type ImageCanvasVisionCatalog
} from '@shared/config/imageCanvas'
import { defaultImageCapabilities } from '@shared/config/imageCapabilities'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ImageViewerModal } from '../ImageViewerModal'
import { useWorkbenchFlush } from '../useDraftHistory'
import { readWorkbench, writeWorkbench } from '../workbenchDatabase'
import { BatchPicker } from './BatchPicker'
import { type EditDraft, EditExecutionRail } from './EditExecutionRail'
import { InteractiveCanvas } from './InteractiveCanvas'
import { CURATED_STYLE_PRESETS } from './stylePresetsCatalog'
import { VersionTimeline } from './VersionTimeline'

type Props = {
  bridge: ImageCanvasBridge
  initial: ImageCanvasLocalRoot
  catalog: ImageCanvasCatalog
  active: boolean
  preferred: { providerId: string; modelId: string }
  onBack: (current: ImageCanvasTask | undefined, tree: ImageCanvasTask[]) => void
}
const blank: EditDraft = { annotations: [], prompt: '', modelKey: '' }

// Three live slots only: active, root and optional split parent. Drop stale
// data URLs immediately on navigation. No global cache or blob URL registry.
function useAsset(bridge: ImageCanvasBridge, id: string | undefined, error: (e: unknown) => void) {
  const [value, set] = useState<{ id: string; src: string }>()
  useEffect(() => {
    let live = true
    set(undefined)
    if (id)
      void bridge
        .asset(id)
        .then((src) => {
          if (live) set({ id, src })
        })
        .catch((e) => {
          if (live) error(e)
        })
    return () => {
      live = false
    }
  }, [bridge, id, error])
  return value && value.id === id ? value.src : undefined
}

export function EditWorkspace({ bridge, initial, catalog, active, preferred, onBack }: Props) {
  const { t } = useTranslation()
  const [tree, setTree] = useState<ImageCanvasTask[]>([])
  const [assetId, setAsset] = useState(initial.assetId)
  const [draft, setDraft] = useState<EditDraft>(blank)
  const [hydrated, setHydrated] = useState(false)
  const [selected, select] = useState<number>()
  const [hovered, hover] = useState<number>()
  const [split, setSplit] = useState(false),
    [peek, setPeek] = useState(false),
    [parent, setParent] = useState(true)
  const [busy, setBusy] = useState(false),
    [uploading, upload] = useState(false)
  const [picking, setPicking] = useState(false)
  const [message, setMessage] = useState('')
  const [visionCatalog, setVisionCatalog] = useState<ImageCanvasVisionCatalog>([])
  const [detectedElements, setDetectedElements] = useState<DetectedImageElement[]>([])
  const [analyzing, setAnalyzing] = useState(false)
  const [sourceSize, setSourceSize] = useState<{ width: number; height: number }>({ width: 1, height: 1 })
  const [revealKey, setRevealKey] = useState(0)
  const [preview, setPreview] = useState<{ src: string; alt: string }>()
  const openPreview = useCallback(
    (imgSrc: string, alt: string) => {
      if (bridge.openImageViewer) {
        void bridge
          .openImageViewer({ src: imgSrc, title: alt || t('preview') })
          .then((opened) => {
            if (!opened) setPreview({ src: imgSrc, alt })
          })
          .catch(() => setPreview({ src: imgSrc, alt }))
        return
      }
      setPreview({ src: imgSrc, alt })
    },
    [bridge, t]
  )
  const draftRef = useRef(draft)
  draftRef.current = draft
  const activeAssetRef = useRef(assetId)
  const activeAnalysisIdRef = useRef<string | undefined>(undefined)
  const lock = useRef(false)
  const retry = useRef<EditDraft['pending']>(undefined)
  const queued = useRef<{ assetId: string; draft: EditDraft } | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const error = useCallback(
    (issue: unknown) => {
      const code = issue instanceof Error ? issue.message.match(/([a-z][a-z0-9_]+)$/)?.[1] : undefined
      if (code?.startsWith('vision_http_')) {
        setMessage(t('errors.vision_http', { status: code.slice('vision_http_'.length) }))
        return
      }
      setMessage(t('errors.' + code, { defaultValue: t('errors.generic') }))
    },
    [t]
  )
  useEffect(() => {
    activeAssetRef.current = assetId
  }, [assetId])
  useEffect(() => {
    if (!bridge.visionCatalog) return
    let cancelled = false
    void bridge
      .visionCatalog()
      .then((items) => {
        if (!cancelled) setVisionCatalog(items)
      })
      .catch(() => {
        if (!cancelled) setVisionCatalog([])
      })
    return () => {
      cancelled = true
    }
  }, [bridge])
  const hasVisionService = useMemo(
    () => visionCatalog.some((p) => p.managed || p.visionModels.length > 0),
    [visionCatalog]
  )
  const cancelAnalyze = useCallback(() => {
    const requestId = activeAnalysisIdRef.current
    activeAnalysisIdRef.current = undefined
    setAnalyzing(false)
    if (requestId) {
      void bridge.cancelAnalyzeElements?.(requestId).catch(() => undefined)
      setMessage(t('cancelAnalyzeNotice'))
    }
  }, [bridge, t])
  const persistElements = useCallback(
    (targetAssetId: string, nextElements: DetectedImageElement[]) => {
      const base = queued.current?.assetId === targetAssetId ? queued.current.draft : draftRef.current
      const nextDraft: EditDraft = {
        ...base,
        detectedElements: nextElements.length ? nextElements : undefined
      }
      draftRef.current = nextDraft
      setDraft(nextDraft)
      setDetectedElements(nextElements)
      queued.current = undefined
      clearTimeout(timer.current)
      void writeWorkbench('editDrafts', (store) => store.put(nextDraft, targetAssetId)).catch(error)
    },
    [error]
  )
  const clearElements = useCallback(() => {
    if (activeAnalysisIdRef.current) {
      const requestId = activeAnalysisIdRef.current
      activeAnalysisIdRef.current = undefined
      setAnalyzing(false)
      void bridge.cancelAnalyzeElements?.(requestId).catch(() => undefined)
    }
    persistElements(activeAssetRef.current, [])
  }, [bridge, persistElements])
  const runAnalyze = useCallback(
    async (forceRefresh = false) => {
      if (!hasVisionService || !bridge.analyzeElements || analyzing) return
      const targetAssetId = activeAssetRef.current
      const requestId = crypto.randomUUID()
      activeAnalysisIdRef.current = requestId
      setAnalyzing(true)
      setMessage('')
      try {
        const result = await bridge.analyzeElements({
          assetId: targetAssetId,
          forceRefresh,
          requestId
        })
        if (!live.current || activeAssetRef.current !== targetAssetId || activeAnalysisIdRef.current !== requestId) {
          return
        }
        persistElements(targetAssetId, result.elements)
      } catch (e) {
        if (!live.current || activeAssetRef.current !== targetAssetId || activeAnalysisIdRef.current !== requestId) {
          return
        }
        const code = e instanceof Error ? e.message.match(/([a-z][a-z0-9_]+)$/)?.[1] : undefined
        if (code !== 'vision_request_cancelled') error(e)
      } finally {
        if (live.current && activeAnalysisIdRef.current === requestId) {
          activeAnalysisIdRef.current = undefined
          setAnalyzing(false)
        }
      }
    },
    [hasVisionService, bridge, analyzing, error, persistElements]
  )
  const rootId = initial.rootTaskId
  const current = tree.find((v) => v.assets.includes(assetId))
  const version = tree.findIndex((task) => task.id === current?.id) + 1
  const root = tree.find((v) => v.id === rootId)
  let ancestor = current
  while (ancestor?.parentTaskId && ancestor.parentTaskId !== rootId)
    ancestor = tree.find((v) => v.id === ancestor?.parentTaskId)
  const original = ancestor?.parentAssetId ?? (current === root ? assetId : root?.assets[0])
  const src = useAsset(bridge, assetId, error)
  const originalSrc = useAsset(bridge, original !== assetId ? original : undefined, error)
  const parentSrc = useAsset(
    bridge,
    split && parent && current?.parentAssetId !== original ? current?.parentAssetId : undefined,
    error
  )
  const choices = useMemo(
    () =>
      catalog
        .flatMap((p) =>
          p.models.map((model) => ({
            key: JSON.stringify([p.id, model.id]),
            label: p.name + ' · ' + model.name,
            providerId: p.id,
            model: { ...model, capabilities: model.capabilities ?? defaultImageCapabilities(model) }
          }))
        )
        .filter((c) => c.model.capabilities.maxReferences > 0),
    [catalog]
  )
  const choice = draft.modelKey
    ? choices.find((c) => c.key === draft.modelKey)
    : (choices.find((c) => c.providerId === current?.providerId && c.model.id === current.modelId) ??
      choices.find((c) => c.providerId === preferred.providerId && c.model.id === preferred.modelId) ??
      choices[0])

  // Serialize edits through the v2 database and coalesce typing with large local references.
  const flush = useCallback(async () => {
    clearTimeout(timer.current)
    const pending = queued.current
    queued.current = undefined
    if (pending) await writeWorkbench('editDrafts', (store) => store.put(pending.draft, pending.assetId))
  }, [])
  useWorkbenchFlush(flush)
  useEffect(
    () => () => {
      void flush().catch(error)
    },
    [error, flush]
  )
  useEffect(() => {
    if (!active) void flush().catch(error)
  }, [active, flush, error])
  const open = (id: string) => {
    setPicking(false)
    setSplit(false)
    setPeek(false)
    if (id === assetId) return
    if (activeAnalysisIdRef.current) {
      const staleId = activeAnalysisIdRef.current
      activeAnalysisIdRef.current = undefined
      setAnalyzing(false)
      void bridge.cancelAnalyzeElements?.(staleId).catch(() => undefined)
    }
    setDetectedElements([])
    activeAssetRef.current = id
    void flush().catch(error)
    setHydrated(false)
    setAsset(id)
    setDraft(blank)
    select(undefined)
    hover(undefined)
    setMessage('')
    retry.current = undefined
  }
  useEffect(() => {
    let cancelled = false
    void bridge.versionTree!(rootId)
      .then((v) => {
        if (!cancelled) setTree(v)
      })
      .catch(error)
    return () => {
      cancelled = true
    }
  }, [bridge, rootId, error])
  useEffect(() => {
    let cancelled = false
    void readWorkbench('editDrafts', (store) => {
      const req = store.get(assetId)
      return () => req.result as EditDraft | undefined
    })
      .then((value) => {
        if (!cancelled && value && Array.isArray(value.annotations)) {
          retry.current = value.pending
          draftRef.current = value
          setDraft(value)
          setDetectedElements(Array.isArray(value.detectedElements) ? value.detectedElements : [])
        }
      })
      .catch(error)
      .finally(() => {
        if (!cancelled) setHydrated(true)
      })
    return () => {
      cancelled = true
    }
  }, [assetId, error])
  const change = (next: EditDraft) => {
    retry.current = undefined
    const edited: EditDraft = {
      ...next,
      pending: undefined,
      detectedElements: next.detectedElements ?? draftRef.current.detectedElements
    }
    draftRef.current = edited
    setDraft(edited)
    queued.current = { assetId, draft: edited }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => void flush().catch(error), 250)
  }
  const apply = async () => {
    if (lock.current || !choice || !bridge.submitEdit) return
    lock.current = true
    setBusy(true)
    select(undefined)
    setMessage('')
    const extra = draft.extraKeys ?? []
    const ids = (retry.current ??= {
      taskId: crypto.randomUUID(),
      batchId: crypto.randomUUID(),
      extraIds: extra.map(() => crypto.randomUUID())
    })
    try {
      // Persist IDs before IPC. After a lost response or reload, retry the same intent only.
      queued.current = { assetId, draft: { ...draft, modelKey: choice.key, pending: ids } }
      await flush()
      if (!live.current) return
      const hasResize = Boolean(draft.resize)
      const hasRestyle = Boolean(draft.restyle && (draft.restyle.prompt?.trim() || draft.restyle.referenceDataUrl))
      const submitAnnotations = hasResize
        ? []
        : hasRestyle
          ? draft.restyle!.scope === 'whole'
            ? []
            : draft.annotations.map((a) => ({
                number: a.number,
                geometry: a.geometry,
                color: a.color,
                operation: 'selection' as const,
                ...(a.label ? { label: a.label } : {})
              }))
          : draft.annotations
      const submitProtectOutside = hasResize
        ? false
        : hasRestyle && draft.restyle!.scope === 'whole'
          ? false
          : (draft.protectOutside ?? true)
      const results = await bridge.submitEdit({
        sourceAssetId: assetId,
        batchId: ids.batchId,
        targets: [choice.key, ...extra].map((key, i) => {
          const c = choices.find((c) => c.key === key)
          const taskId = i === 0 ? ids.taskId : ids.extraIds?.[i - 1]
          if (!taskId || !c) throw new Error('model_unavailable')
          return { taskId, providerId: c.providerId, modelId: c.model.id }
        }),
        annotations: submitAnnotations,
        prompt: draft.prompt,
        resolution: draft.resolution ?? 'follow',
        protectOutside: submitProtectOutside,
        ...(hasResize ? { resize: draft.resize } : hasRestyle ? { restyle: draft.restyle } : {})
      })
      if (!live.current) return
      setDraft({ ...draft, modelKey: choice.key, pending: ids })
      setTree((previous) => [...previous.filter((v) => !results.some((t) => t.id === v.id)), ...results])
      const updated = await bridge.versionTree!(rootId)
      if (!live.current) return
      setTree(updated)
      // Only a synchronous single-result response can navigate. Polling never changes the active canvas.
      if (results.length === 1 && results[0].status === 'completed' && results[0].assets[0]) {
        const preserved = draftRef.current.detectedElements
        if (preserved && preserved.length > 0) {
          const retained: EditDraft = { ...blank, modelKey: choice.key, detectedElements: preserved }
          void writeWorkbench('editDrafts', (store) => store.put(retained, assetId)).catch(error)
        } else {
          void writeWorkbench('editDrafts', (store) => store.delete(assetId)).catch(error)
        }
        setRevealKey((k) => k + 1)
        open(results[0].assets[0])
      }
    } catch (e) {
      error(e)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const exportAsset = async (action: 'save' | 'copy') => {
    try {
      if (await bridge.exportAsset(assetId, action)) setMessage(t(action === 'copy' ? 'copied' : 'saved'))
    } catch (e) {
      error(e)
    }
  }
  const submitted = !!draft.pending && tree.some((v) => v.batchId === draft.pending?.batchId && v.status !== 'failed')
  useEffect(() => {
    if (draft.pending && !submitted && tree.some((v) => v.batchId === draft.pending?.batchId && v.status === 'failed'))
      retry.current = undefined
  }, [tree, draft.pending, submitted])
  const children = tree.filter((v) => v.parentAssetId === assetId)
  const batch = children.at(-1)?.batchId ?? current?.batchId
  const siblings = batch ? tree.filter((v) => v.batchId === batch && v.parentAssetId) : []
  const disabled = picking || busy || uploading || !hydrated || !current || !src
  const pendingVersions = tree.some((t) => t.status === 'running')
  const runningKind: 'restyle' | 'resize' | 'edit' = draft.resize
    ? 'resize'
    : draft.restyle && (draft.restyle.prompt?.trim() || draft.restyle.referenceDataUrl)
      ? 'restyle'
      : 'edit'
  const runningSwatch = useMemo(() => {
    if (runningKind !== 'restyle' || !draft.restyle?.prompt) return undefined
    const prompt = draft.restyle.prompt.trim()
    return CURATED_STYLE_PRESETS.find((preset) => preset.prompt === prompt)?.swatch
  }, [runningKind, draft.restyle?.prompt])
  useEffect(() => {
    if (!pendingVersions || busy) return
    let cancelled = false
    const timer = setTimeout(() => {
      void bridge.versionTree!(rootId)
        .then((nodes) => {
          if (!cancelled) setTree(nodes)
        })
        .catch((issue) => {
          if (!cancelled) {
            error(issue)
            setTree((nodes) => [...nodes])
          }
        })
    }, 1200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [tree, pendingVersions, busy, rootId, bridge, error])
  return (
    <div className="workbench edit-workspace">
      <header className="topbar">
        <div className="topbar-left">
          <button type="button" onClick={() => onBack(current, tree)}>
            ← {t('backCreate')}
          </button>
          {current && (
            <span className="mode-badge">
              v{version} · {current.importedLocal ? t('localRoot') : current.modelName || current.modelId} ·{' '}
              {current.outputSizes?.[current.assets.indexOf(assetId)]}
            </span>
          )}
        </div>
        <div className="actions">
          {current?.protectOutsideState && !picking && (
            <small className="mode-badge" role="status">
              {t(current.protectOutsideState)}
            </small>
          )}
          {!picking && current?.parentAssetId && (
            <>
              <button
                type="button"
                disabled={!originalSrc}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture?.(e.pointerId)
                  setPeek(true)
                }}
                onPointerUp={() => setPeek(false)}
                onPointerCancel={() => setPeek(false)}
                onLostPointerCapture={() => setPeek(false)}
                onBlur={() => setPeek(false)}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') setPeek(true)
                }}
                onKeyUp={() => setPeek(false)}>
                ◉ {t('holdOriginal')}
              </button>
              <button
                type="button"
                aria-pressed={split}
                onClick={() => {
                  setSplit(!split)
                  select(undefined)
                }}>
                ◫ {t('splitCompare')}
              </button>
              {split && current.parentAssetId !== original && (
                <select
                  aria-label={t('compareTo')}
                  value={parent ? 'parent' : 'root'}
                  onChange={(e) => setParent(e.target.value === 'parent')}>
                  <option value="parent">{t('parentVersion')}</option>
                  <option value="root">{t('original')}</option>
                </select>
              )}
            </>
          )}
          <button type="button" onClick={() => void exportAsset('copy')}>
            {t('copy')}
          </button>
          <button type="button" onClick={() => void exportAsset('save')}>
            {t('save')}
          </button>
        </div>
      </header>
      <div className="studio-layout">
        <section className="canvas-shell">
          {src ? (
            <InteractiveCanvas
              key={assetId}
              src={src}
              before={!peek && parent && current?.parentAssetId !== original ? parentSrc : originalSrc}
              {...{ peek, split, active, selected, select, hovered, hover, error, upload, disabled }}
              footer={
                <BatchPicker
                  {...{ siblings, assetId, open, bridge, picking, setPicking }}
                  disabled={busy || uploading}
                />
              }
              annotations={draft.annotations}
              change={(annotations) => change({ ...draft, annotations })}
              elements={detectedElements}
              analyzing={analyzing}
              hasVisionModel={Boolean(hasVisionService && bridge.analyzeElements)}
              onAnalyze={(forceRefresh) => void runAnalyze(forceRefresh)}
              onCancelAnalyze={cancelAnalyze}
              onClearElements={clearElements}
              onPreviewImage={openPreview}
              onApplyNow={() => void apply()}
              canApply={Boolean(choice && !submitted)}
              restyle={draft.restyle}
              onRestyleChange={(restyle) => change({ ...draft, restyle, resize: restyle ? undefined : draft.resize })}
              resize={draft.resize}
              onResizeChange={(resize) => change({ ...draft, resize, restyle: resize ? undefined : draft.restyle })}
              onClearAnnotations={() => {
                select(undefined)
                change({ ...draft, annotations: [] })
              }}
              running={busy || (submitted && pendingVersions)}
              runningKind={runningKind}
              runningSwatch={runningSwatch}
              revealKey={revealKey}
              onSourceSize={setSourceSize}
            />
          ) : (
            <div className="canvas-viewport">{t('loading')}</div>
          )}
          <VersionTimeline {...{ bridge, assetId, open, tree }} disabled={busy || uploading} />
        </section>
        <EditExecutionRail
          {...{ draft, change, choices, choice, sourceSize, busy, disabled, hover, submitted }}
          highlight={hovered ?? selected}
          select={(id) => {
            setSplit(false)
            select(id)
          }}
          apply={() => void apply()}
          hasVisionModel={Boolean(hasVisionService && bridge.analyzeElements)}
          analyzing={analyzing}
          detectedCount={detectedElements.length}
          onAnalyze={(forceRefresh) => void runAnalyze(forceRefresh)}
          onCancelAnalyze={cancelAnalyze}
          onClearElements={clearElements}
          onPreviewImage={openPreview}
        />
      </div>
      {preview && (
        <ImageViewerModal
          src={preview.src}
          alt={preview.alt}
          title={preview.alt || t('preview')}
          onClose={() => setPreview(undefined)}
        />
      )}
      {message && (
        <div className="toast" role="alert">
          {message}
          <button type="button" onClick={() => setMessage('')}>
            ×
          </button>
        </div>
      )}
    </div>
  )
}
