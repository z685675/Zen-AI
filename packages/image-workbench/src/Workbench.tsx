import './editor/editor.css'

import type {
  ImageCanvasBridge,
  ImageCanvasCatalog,
  ImageCanvasModel,
  ImageCanvasModelConfiguration,
  ImageCanvasTask,
  ImageCanvasVisionCatalog
} from '@shared/config/imageCanvas'
import { imageCanvasProtocols, MAX_IMAGE_REFERENCES } from '@shared/config/imageCanvas'
import { defaultImageCapabilities, validateImageCapabilities } from '@shared/config/imageCapabilities'
import { groupImageCanvasTasks } from '@shared/config/imageRecords'
import { type ChangeEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { blobToDataUrl, extractClipboardImages } from './browserImages'
import { AssetThumbnail } from './creation/AssetThumbnail'
import { CreationComposer } from './creation/CreationComposer'
import { CreationGallery } from './creation/CreationGallery'
import { FieldSelect } from './creation/FieldSelect'
import { DownloadProgress } from './DownloadProgress'
import { emptyDraft, readDraft, type WorkbenchDraft } from './draft'
import { DraftHistoryItem } from './DraftHistoryItem'
import { EditWorkspace } from './editor/EditWorkspace'
import { defaultImageDimension, dimensionKey, orderedImageDimensions } from './imageDimensions'
import { ImageViewerModal } from './ImageViewerModal'
import { PromptEditorModal } from './PromptEditorModal'
import { TaskDiagnostics } from './TaskDiagnostics'
import { useDraftHistory, useWorkbenchFlush } from './useDraftHistory'
import { usePromptEnhancement } from './usePromptEnhancement'
import { type PromptOperation, useWorkbenchVoiceInput } from './useWorkbenchVoiceInput'
import { writeWorkbench } from './workbenchDatabase'

declare global {
  interface Window {
    imageCanvas?: ImageCanvasBridge
  }
}

function Configuration({
  model,
  onSave,
  onClose,
  error
}: {
  model: ImageCanvasModel
  onSave: (settings: ImageCanvasModelConfiguration | null) => Promise<void>
  onClose: () => void
  error: (error: unknown) => void
}) {
  const { t } = useTranslation()
  const capabilities = model.capabilities!
  const [settings, setSettings] = useState<ImageCanvasModelConfiguration>({
    protocol: model.protocol,
    sizes: [...new Set(capabilities.dimensions.map((d) => d.size).filter((s) => !s.includes(':')))],
    ratios: [...new Set(capabilities.dimensions.map((d) => d.ratio).filter((s) => s !== 'auto'))],
    resolutions: [...new Set(capabilities.dimensions.flatMap((d) => (d.resolution ? [d.resolution] : [])))],
    qualities: capabilities.qualities,
    backgrounds: capabilities.backgrounds,
    minReferences: capabilities.minReferences,
    maxReferences: capabilities.maxReferences,
    maxImages: capabilities.maxImages,
    supportsMask: capabilities.supportsMask,
    ...model.configuration
  })
  const [busy, setBusy] = useState(false)
  const [fields, setFields] = useState({
    sizes: settings.sizes.join(', '),
    ratios: settings.ratios.join(', '),
    resolutions: settings.resolutions.join(', '),
    qualities: settings.qualities.join(', '),
    backgrounds: settings.backgrounds.join(', ')
  })
  const save = async (reset: boolean) => {
    setBusy(true)
    try {
      const split = (value: string) =>
        value
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      await onSave(
        reset
          ? null
          : {
              ...settings,
              sizes: split(fields.sizes),
              ratios: split(fields.ratios),
              resolutions: split(fields.resolutions) as ImageCanvasModelConfiguration['resolutions'],
              qualities: ['openai', 'openai-json'].includes(settings.protocol) ? split(fields.qualities) : [],
              backgrounds: ['openai', 'openai-json'].includes(settings.protocol) ? split(fields.backgrounds) : []
            }
      )
      onClose()
    } catch (issue) {
      error(issue)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={t('configure')} onClose={onClose}>
      <p className="muted">{t('configurationHint')}</p>
      <FieldSelect
        label={t('protocol')}
        value={settings.protocol}
        options={imageCanvasProtocols.map((value) => ({ value, label: value }))}
        onChange={(value) => {
          const protocol = value as ImageCanvasModelConfiguration['protocol']
          const next = defaultImageCapabilities({ ...model, protocol })
          setSettings({
            protocol,
            sizes: [...new Set(next.dimensions.map((item) => item.size).filter((size) => !size.includes(':')))],
            ratios: [...new Set(next.dimensions.map((item) => item.ratio))].filter((item) => item !== 'auto'),
            resolutions: [...new Set(next.dimensions.flatMap((item) => (item.resolution ? [item.resolution] : [])))],
            qualities: next.qualities,
            backgrounds: next.backgrounds,
            minReferences: next.minReferences,
            maxReferences: next.maxReferences,
            maxImages: next.maxImages,
            supportsMask: next.supportsMask
          })
          setFields({
            sizes: [...new Set(next.dimensions.map((item) => item.size).filter((size) => !size.includes(':')))].join(
              ', '
            ),
            ratios: [...new Set(next.dimensions.map((item) => item.ratio))]
              .filter((item) => item !== 'auto')
              .join(', '),
            resolutions: '1K, 2K, 4K',
            qualities: next.qualities.join(', '),
            backgrounds: next.backgrounds.join(', ')
          })
        }}
      />
      <p className="muted">{t('protocolHint')}</p>
      {settings.protocol === 'openai-json' && (
        <FieldSelect
          label={t('imageField')}
          value={settings.imageField || 'images'}
          options={['images', 'image'].map((value) => ({ value, label: value }))}
          onChange={(value) => setSettings((current) => ({ ...current, imageField: value as 'image' | 'images' }))}
        />
      )}
      {settings.protocol === 'comfyui' && (
        <label className="field">
          <span>{t('workflow')}</span>
          <textarea
            rows={6}
            value={settings.workflow || ''}
            maxLength={200000}
            placeholder={t('workflowHint', { interpolation: { prefix: '[[', suffix: ']]' } })}
            onChange={(event) => setSettings((value) => ({ ...value, workflow: event.target.value }))}
          />
        </label>
      )}
      {['openai', 'openai-json', 'comfyui', 'dashscope'].includes(settings.protocol) && (
        <label className="check-field">
          <input
            type="checkbox"
            checked={!!settings.supportsMask}
            onChange={(event) => setSettings((value) => ({ ...value, supportsMask: event.target.checked }))}
          />
          {t('supportsMask')}
        </label>
      )}
      {(['sizes', 'ratios', 'resolutions', 'qualities', 'backgrounds'] as const)
        .filter((key) =>
          settings.protocol === 'gemini'
            ? ['ratios', 'resolutions'].includes(key)
            : !['ratios', 'resolutions'].includes(key)
        )
        .map((key) => (
          <label className="field" key={key}>
            <span>{t(key)}</span>
            <input
              value={fields[key]}
              onChange={(event) => setFields((value) => ({ ...value, [key]: event.target.value }))}
            />
          </label>
        ))}
      <div className="settings-grid">
        {(['minReferences', 'maxReferences', 'maxImages'] as const).map((key) => (
          <label className="field" key={key}>
            <span>{t(key)}</span>
            <input
              type="number"
              min={key === 'maxImages' ? 1 : 0}
              max={
                key === 'maxImages'
                  ? ['openai', 'openai-json'].includes(settings.protocol)
                    ? 4
                    : 1
                  : MAX_IMAGE_REFERENCES
              }
              value={settings[key]}
              onChange={(event) => setSettings((value) => ({ ...value, [key]: Number(event.target.value) }))}
            />
          </label>
        ))}
      </div>
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => void save(true)}>
          {t('reset')}
        </button>
        <button type="button" disabled={busy} className="primary" onClick={() => void save(false)}>
          {t('apply')}
        </button>
      </div>
    </Modal>
  )
}

function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const element = dialog.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    element?.showModal()
    return () => {
      element?.close()
      previous?.focus()
    }
  }, [])
  return (
    <dialog ref={dialog} aria-labelledby={titleId} onCancel={onClose} className="modal">
      <header>
        <strong id={titleId}>{title}</strong>
        <button type="button" aria-label={t('close')} onClick={onClose}>
          ×
        </button>
      </header>
      {children}
    </dialog>
  )
}

const hasImageDraft = ({ prompt, references }: WorkbenchDraft) => !!prompt.trim() || references.length > 0

export default function Workbench({
  onUseVideo,
  active = true
}: {
  onUseVideo?: (data: string) => void
  active?: boolean
} = {}) {
  const { t, i18n } = useTranslation()
  const bridge = window.imageCanvas
  const [catalog, setCatalog] = useState<ImageCanvasCatalog>([])
  const [visionCatalog, setVisionCatalog] = useState<ImageCanvasVisionCatalog>([])
  const [visionCatalogLoaded, setVisionCatalogLoaded] = useState(false)
  const [draftSessionCounter, setDraftSessionCounter] = useState(0)
  const [tasks, setTasks] = useState<ImageCanvasTask[]>([])
  // Undefined selects the latest task on entry; an empty string keeps a new draft blank.
  const [selectedId, setSelectedId] = useState<string>()
  const [message, setMessage] = useState('')
  const [notice, setNotice] = useState('')
  const [editor, setEditor] = useState<{ rootTaskId: string; assetId: string }>()
  const localFile = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [history, setHistory] = useState(false)
  const [configuration, setConfiguration] = useState(false)
  const [preview, setPreview] = useState<{ src: string; alt: string }>()
  const openPreview = useCallback(
    (target: { src: string; alt: string }) => {
      if (bridge?.openImageViewer) {
        void bridge
          .openImageViewer({ src: target.src, title: target.alt || t('preview') })
          .then((opened) => {
            if (!opened) setPreview(target)
          })
          .catch(() => setPreview(target))
        return
      }
      setPreview(target)
    },
    [bridge, t]
  )
  const [promptEditorOpen, setPromptEditorOpen] = useState(false)
  const [nextCursor, setNextCursor] = useState<string>()
  const [historyTotal, setHistoryTotal] = useState(0)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const olderLoaded = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const opLockRef = useRef<PromptOperation>('idle')
  const [continuingFromCurrent, setContinuingFromCurrent] = useState(false)
  const [lastSubmitted, setLastSubmitted] = useState<{ prompt: string; references: string[] }>()
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const initialAutoReset = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const promptInput = useRef<HTMLTextAreaElement>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const uploads = useRef(Promise.resolve())
  const pendingUploads = useRef(0)
  const [readingImages, setReadingImages] = useState(false)
  const task = tasks.find((item) => item.id === selectedId)
  const records = useMemo(() => groupImageCanvasTasks(tasks), [tasks])
  const record = records.find((item) => item.tasks.some((value) => value.id === selectedId))

  const showError = useCallback(
    (issue: unknown) => {
      const raw = issue instanceof Error ? issue.message : String(issue)
      const http = /(?:upstream|studio)_http_(\d{3})/.exec(raw)
      if (http) {
        setMessage(t('errors.http', { status: http[1] }))
        return
      }
      const code = raw.match(/(?:Error:\s*)?([a-z][a-z0-9_]+)$/)?.[1] || 'generic'
      setMessage(t('errors.' + code, { defaultValue: t('errors.generic') }))
    },
    [t]
  )

  const {
    value: draft,
    valueRef: draftRef,
    setValue: setDraft,
    records: drafts,
    activeId: activeDraft,
    hydrated,
    select: selectDraft,
    submitted: submitDraft,
    flush: flushDraft
  } = useDraftHistory('image', emptyDraft, hasImageDraft, showError, readDraft)
  const provider = catalog.find((item) => item.id === draft.providerId)
  const model = provider?.models.find((item) => item.id === draft.modelId)
  const capabilities = model?.capabilities
  const maxReferences = capabilities?.maxReferences ?? 0
  const dimension = capabilities?.dimensions.find((item) => dimensionKey(item) === draft.dimension)

  const defaultDimensionFor = useCallback(
    (targetModel?: ImageCanvasModel) => {
      const dim = defaultImageDimension(targetModel?.capabilities?.dimensions || [])
      return dim ? dimensionKey(dim) : ''
    },
    []
  )

  const refresh = useCallback(async () => {
    if (!bridge) return
    setLoadingCatalog(true)
    try {
      const [list, visionList] = await Promise.all([
        bridge.catalog(),
        bridge.visionCatalog ? bridge.visionCatalog().catch(() => null) : Promise.resolve(null)
      ])
      setCatalog(list)
      if (visionList !== null) {
        setVisionCatalog(visionList)
        setVisionCatalogLoaded(true)
      }
      setDraft((current) => {
        if (!current.providerId) {
          const first = list.find((item) => item.models.length)
          const firstModel = first?.models[0]
          return first && firstModel
            ? {
                ...current,
                providerId: first.id,
                modelId: firstModel.id,
                dimension: defaultDimensionFor(firstModel)
              }
            : current
        }
        // First load on a blank idle workspace resets resolution & aspect ratio back to Auto.
        if (!initialAutoReset.current) {
          initialAutoReset.current = true
          if (!hasImageDraft(current)) {
            const matchedProvider = list.find((item) => item.id === current.providerId)
            const matchedModel = matchedProvider?.models.find((item) => item.id === current.modelId)
            const autoKey = defaultDimensionFor(matchedModel)
            if (autoKey && current.dimension !== autoKey) {
              return { ...current, dimension: autoKey }
            }
          }
        }
        return current
      })
    } catch (issue) {
      showError(issue)
    } finally {
      setLoadingCatalog(false)
    }
  }, [bridge, defaultDimensionFor, setDraft, showError])

  const enhanceContextFingerprint = useMemo(
    () =>
      JSON.stringify([
        'image',
        draft.providerId,
        draft.modelId,
        dimension?.ratio ?? '',
        draft.references.slice(0, 4).map((ref) => `${ref.length}:${ref.slice(-24)}`)
      ]),
    [draft.providerId, draft.modelId, dimension?.ratio, draft.references]
  )
  const applyEnhancedPrompt = useCallback(
    (nextPrompt: string) => {
      setDraft((current) => ({ ...current, prompt: nextPrompt }))
    },
    [setDraft]
  )
  const enhancement = usePromptEnhancement({
    media: 'image',
    active,
    hydrated,
    prompt: draft.prompt,
    images: draft.references,
    aspectRatio: dimension?.ratio || undefined,
    draftSessionKey: `${activeDraft ?? ''}:${draftSessionCounter}`,
    contextFingerprint: enhanceContextFingerprint,
    visionCatalog,
    visionCatalogLoaded,
    opLockRef,
    onApplyPrompt: applyEnhancedPrompt
  })

  const commitVoicePrompt = useCallback(
    (nextPrompt: string) => {
      // Clear old enhancement undo snapshot when voice commits a new prompt
      enhancement.invalidate({ clearUndo: true })
      setDraft((current) => ({ ...current, prompt: nextPrompt }))
    },
    [enhancement, setDraft]
  )
  const voice = useWorkbenchVoiceInput({
    contextId: `image:${activeDraft ?? ''}:${draftSessionCounter}`,
    prompt: draft.prompt,
    active,
    hydrated,
    opLockRef,
    onCommit: commitVoicePrompt
  })

  useEffect(() => {
    if (hydrated) void refresh()
  }, [hydrated, refresh])
  useEffect(() => {
    if (!active) void flushDraft()
  }, [active, flushDraft])
  useWorkbenchFlush(async () => {
    // Synchronous non-blocking cancellation to respect the 1500ms window close budget
    voice.cancel()
    enhancement.cancel()
    await uploads.current
    await flushDraft()
    if (hydrated) void refresh()
  })

  useEffect(() => {
    if (!bridge) return
    let cancelled = false
    const poll = async () => {
      try {
        const page = bridge.historyPage ? await bridge.historyPage(undefined, 30) : undefined
        const list = page ? page.items : await bridge.history()
        if (!cancelled) {
          setTasks((current) => [...list, ...current.filter((item) => !list.some((value) => value.id === item.id))])
          setHistoryTotal(page?.total ?? groupImageCanvasTasks(list).length)
          if (!olderLoaded.current) setNextCursor(page?.nextCursor)
          setSelectedId((id) => id ?? list[0]?.id ?? '')
        }
      } catch (issue) {
        if (!cancelled) showError(issue)
      }
    }
    void poll()
    const interval = setInterval(() => {
      void poll()
    }, 2000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [bridge, showError])
  const loadMoreHistory = async () => {
    if (!bridge?.historyPage || !nextCursor || loadingHistory) return
    setLoadingHistory(true)
    try {
      const page = await bridge.historyPage(nextCursor, 30)
      olderLoaded.current = true
      setTasks((current) => [
        ...current,
        ...page.items.filter((item) => !current.some((value) => value.id === item.id))
      ])
      setNextCursor(page.nextCursor)
      setHistoryTotal(page.total)
    } catch (issue) {
      showError(issue)
    } finally {
      setLoadingHistory(false)
    }
  }

  const addImages = async (files: File[], source: 'upload' | 'paste' = 'upload') => {
    if (!hydrated || !files.length) return
    pendingUploads.current++
    setReadingImages(true)
    const operation = uploads.current.then(async () => {
      try {
        if (files.some((file) => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)))
          throw new Error('invalid_image')
        if (files.length + draftRef.current.references.length > maxReferences)
          throw new Error('image_reference_or_count_unsupported')
        const existingBytes = draftRef.current.references.reduce(
          (sum, value) => sum + (value.length - value.indexOf(',') - 1) * 0.75,
          0
        )
        if (existingBytes + files.reduce((sum, file) => sum + file.size, 0) > 20 * 1024 * 1024)
          throw new Error('references_too_large')
        const values = await Promise.all(files.map(blobToDataUrl))
        const current = draftRef.current
        if (values.length + current.references.length > maxReferences)
          throw new Error('image_reference_or_count_unsupported')
        const next = {
          ...current,
          references: [...current.references, ...values],
          mask: undefined,
          expansion: undefined
        }
        if (
          next.references.reduce((sum, value) => sum + (value.length - value.indexOf(',') - 1) * 0.75, 0) >
          20 * 1024 * 1024
        )
          throw new Error('references_too_large')
        setDraft(next)
        setContinuingFromCurrent(false)
        setMessage('')
        if (source === 'paste') {
          setNotice(t('pastedReferences', { count: values.length, total: next.references.length }))
        }
      } catch (issue) {
        showError(issue)
      } finally {
        pendingUploads.current--
        if (!pendingUploads.current) setReadingImages(false)
      }
    })
    uploads.current = operation
    await operation
  }
  const chooseModel = (providerId: string, modelId: string) => {
    const nextModel = catalog.find((item) => item.id === providerId)?.models.find((item) => item.id === modelId)
    const autoKey = defaultDimensionFor(nextModel)
    setDraft((current) => ({
      ...current,
      providerId,
      modelId,
      ...(hasImageDraft(current) || !autoKey ? {} : { dimension: autoKey }),
      comparisons: current.comparisons?.filter(
        (target) => target.providerId !== providerId || target.modelId !== modelId
      )
    }))
    setMessage('')
  }

  const activeTask = tasks.some((item) => item.status === 'running')
  let valid =
    !!bridge &&
    !!model &&
    !!dimension &&
    !!draft.prompt.trim() &&
    !submitting &&
    !activeTask &&
    !readingImages &&
    !enhancement.enhancing &&
    !voice.isActive &&
    hydrated
  let incompatible = false
  if (capabilities && dimension) {
    try {
      validateImageCapabilities(
        {
          id: '',
          providerId: draft.providerId,
          modelId: draft.modelId,
          prompt: draft.prompt,
          references: draft.references,
          size: dimension.size,
          aspectRatio: dimension.ratio,
          resolution: dimension.resolution,
          count: draft.count,
          quality: draft.quality,
          background: draft.background,
          mask: draft.mask,
          expansion: draft.expansion
        },
        capabilities
      )
    } catch {
      valid = false
      incompatible = true
    }
  }
  const targets = [{ providerId: draft.providerId, modelId: draft.modelId }, ...(draft.comparisons || [])]
  const requestCount = targets.length * draft.count
  for (const target of targets.slice(1)) {
    const selected = catalog
      .find((provider) => provider.id === target.providerId)
      ?.models.find((model) => model.id === target.modelId)
    try {
      if (!selected?.capabilities || !dimension) throw new Error('model_unavailable')
      validateImageCapabilities(
        {
          id: '',
          ...target,
          prompt: draft.prompt,
          references: draft.references,
          size: dimension.size,
          resolution: dimension.resolution,
          aspectRatio: dimension.ratio,
          quality: draft.quality,
          background: draft.background,
          count: draft.count,
          mask: draft.mask,
          expansion: draft.expansion
        },
        selected.capabilities
      )
    } catch {
      valid = false
      incompatible = true
    }
  }
  const generate = async () => {
    if (
      !bridge ||
      !valid ||
      !dimension ||
      submittingRef.current ||
      pendingUploads.current ||
      enhancement.enhancing ||
      voice.isActive ||
      opLockRef.current !== 'idle'
    )
      return
    if (task?.status === 'uncertain' && !window.confirm(t('confirmGenerate'))) return
    opLockRef.current = 'submit'
    enhancement.invalidate()
    submittingRef.current = true
    setSubmitting(true)
    setMessage('')
    setNotice('')
    try {
      const input = {
        id: crypto.randomUUID(),
        providerId: draft.providerId,
        modelId: draft.modelId,
        prompt: draft.prompt,
        references: [...draft.references],
        size: dimension.size,
        aspectRatio: dimension.ratio,
        resolution: dimension.resolution,
        count: 1,
        quality: draft.quality,
        background: draft.background,
        mask: draft.mask,
        expansion: draft.expansion
      }
      let values: ImageCanvasTask[]
      if (requestCount > 1) {
        if (!bridge.submitBatch) throw new Error('batch_unavailable')
        const batchId = crypto.randomUUID()
        values = await bridge.submitBatch(
          targets.flatMap((target) =>
            Array.from({ length: draft.count }, () => ({ ...input, ...target, id: crypto.randomUUID(), batchId }))
          )
        )
      } else values = [await bridge.submit(input)]
      const first = values[0]
      if (!first) throw new Error('generic')
      setTasks((items) => [...values, ...items.filter((item) => !values.some((value) => value.id === item.id))])
      setHistoryTotal((total) => total + 1)
      if (values.some(({ status }) => status !== 'failed')) {
        setLastSubmitted({ prompt: draft.prompt, references: [...draft.references] })
        const autoKey = defaultDimensionFor(model)
        const cleanDraft: WorkbenchDraft = {
          ...draft,
          prompt: '',
          references: [],
          dimension: autoKey || draft.dimension,
          mask: undefined,
          expansion: undefined
        }
        submitDraft(draft, cleanDraft)
        setContinuingFromCurrent(false)
      }
      setSelectedId(first.id)
    } catch (issue) {
      showError(issue)
    } finally {
      if (opLockRef.current === 'submit') opLockRef.current = 'idle'
      submittingRef.current = false
      setSubmitting(false)
    }
  }
  const newImage = () => {
    if (!hydrated || submittingRef.current || pendingUploads.current) return
    enhancement.invalidate()
    setDraftSessionCounter((n) => n + 1)
    const autoKey = defaultDimensionFor(model)
    const next = {
      ...draftRef.current,
      prompt: '',
      references: [],
      dimension: autoKey || draftRef.current.dimension,
      mask: undefined,
      expansion: undefined,
      count: emptyDraft.count,
      comparisons: []
    }
    selectDraft(next)
    setContinuingFromCurrent(false)
    setLastSubmitted(undefined)
    setSelectedId('')
    setPreview(undefined)
    setConfiguration(false)
    setMessage('')
    setNotice('')
    promptInput.current?.focus()
  }
  const openDraft = (item: (typeof drafts)[number]) => {
    if (submittingRef.current || pendingUploads.current) return
    enhancement.invalidate()
    setDraftSessionCounter((n) => n + 1)
    selectDraft(item.value, item.id)
    setContinuingFromCurrent(false)
    setSelectedId('')
    setPreview(undefined)
    setMessage('')
    setNotice('')
  }
  const reuseTaskParams = async (sourceTask: ImageCanvasTask) => {
    if (!bridge || !hydrated || submittingRef.current || pendingUploads.current) return
    enhancement.invalidate()
    setDraftSessionCounter((n) => n + 1)
    try {
      const restoredRefs: string[] = []
      for (const refId of sourceTask.referenceAssets || []) {
        if (restoredRefs.length >= MAX_IMAGE_REFERENCES) break
        try {
          restoredRefs.push(await bridge.asset(refId))
        } catch {
          // Skip missing historical reference gracefully while restoring the rest
        }
      }
      setDraft((current) => ({
        ...current,
        prompt: sourceTask.prompt || '',
        references: restoredRefs,
        mask: undefined,
        expansion: undefined
      }))
      setContinuingFromCurrent(false)
      setMessage('')
      setNotice(
        restoredRefs.length
          ? t('reusedParamsWithRefs', { count: restoredRefs.length })
          : t('reusedParams')
      )
      promptInput.current?.focus()
    } catch (issue) {
      showError(issue)
    }
  }
  const recent = [
    ...drafts.map((draft) => ({ time: draft.updatedAt, draft })),
    ...records.map((task) => ({ time: Date.parse(task.latest.createdAt), task }))
  ].sort((a, b) => b.time - a.time)
  const total = historyTotal + drafts.length
  const onFiles = (event: ChangeEvent<HTMLInputElement>) => {
    void addImages(Array.from(event.target.files || []))
    event.target.value = ''
  }
  const taskStatus = (value: ImageCanvasTask) =>
    value.status === 'uncertain' && value.error === 'studio_download_failed'
      ? t('downloadPendingTitle')
      : value.status === 'running'
        ? t(value.phase || 'running')
        : t(value.status)
  const status = task ? taskStatus(task) : ''
  const openLocal = async (file?: File) => {
    if (!bridge?.importLocal || !file || importing) return
    setImporting(true)
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('references_too_large')
      const root = await bridge.importLocal(await blobToDataUrl(file))
      setMessage('')
      setNotice('')
      setHistory(false)
      enhancement.invalidate()
      setEditor(root)
    } catch (error) {
      showError(error)
    } finally {
      setImporting(false)
    }
  }
  const removeRecord = async () => {
    if (!bridge || !record || !window.confirm(t('deleteConfirm'))) return
    const removed = new Set<string>()
    const assets = new Set<string>()
    const trackRemoval = (node: ImageCanvasTask) => {
      removed.add(node.id)
      for (const id of node.assets) assets.add(id)
    }
    try {
      const chains = new Map<string, ImageCanvasTask[]>()
      if (bridge.versionTree && bridge.removeChain) {
        for (const member of record.tasks) {
          const root = member.rootTaskId ?? member.id
          const versions = await bridge.versionTree(root)
          if (versions.some((v) => v.parentTaskId === member.id)) chains.set(root, versions)
        }
        if (chains.size && !window.confirm(t('deleteChainConfirm'))) return
        for (const [root, versions] of chains) {
          await bridge.removeChain(root)
          for (const node of versions) trackRemoval(node)
        }
      }
      for (const member of record.tasks) {
        if (removed.has(member.id)) continue
        await bridge.remove(member.id)
        trackRemoval(member)
      }
    } catch (issue) {
      showError(issue)
    } finally {
      if (assets.size && bridge.versionTree) {
        void writeWorkbench('editDrafts', (store) => {
          for (const id of assets) store.delete(id)
        }).catch(showError)
      }
      setTasks((items) => items.filter((item) => !removed.has(item.id)))
      setSelectedId((id) =>
        id && removed.has(id) ? (record.tasks.find((item) => !removed.has(item.id))?.id ?? '') : id
      )
      const deleted = records.filter((r) => r.tasks.every((v) => removed.has(v.id))).length
      if (deleted) setHistoryTotal((total) => Math.max(0, total - deleted))
    }
  }
  if (editor && bridge)
    return (
      <EditWorkspace
        bridge={bridge}
        initial={editor}
        catalog={catalog}
        active={active}
        preferred={{ providerId: draft.providerId, modelId: draft.modelId }}
        onBack={(current, tree) => {
          setTasks((items) => [...tree, ...items.filter((t) => !tree.some((v) => v.id === t.id))])
          setSelectedId(current?.id ?? editor.rootTaskId)
          setEditor(undefined)
        }}
      />
    )
  return (
    <div
      className="workbench"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event) => {
        event.preventDefault()
        const files = Array.from(event.dataTransfer.files)
        if (bridge?.importLocal && files.length === 1 && !(event.target as HTMLElement).closest('.composer'))
          void openLocal(files[0])
        else void addImages(files)
      }}
      onPaste={(event) => {
        const files = extractClipboardImages(event.clipboardData)
        if (files.length) {
          event.preventDefault()
          void addImages(files, 'paste')
        }
      }}>
      <header className="topbar topbar-centered">
        <div className="topbar-left">
          <h1>{t('title')}</h1>
        </div>
        <div className="topbar-selectors">
          <FieldSelect
            className="topbar-select"
            label={t('provider')}
            value={draft.providerId}
            options={catalog.map((item) => ({ value: item.id, label: item.name }))}
            onChange={(id) => chooseModel(id, catalog.find((item) => item.id === id)?.models[0]?.id || '')}
          />
          <FieldSelect
            className="topbar-select topbar-select-model"
            label={t('model')}
            value={draft.modelId}
            options={provider?.models.map((item) => ({ value: item.id, label: item.name })) || []}
            onChange={(id) => chooseModel(draft.providerId, id)}
          />
        </div>
        <div className="actions">
          {bridge?.importLocal && (
            <>
              <button type="button" disabled={importing} onClick={() => localFile.current?.click()}>
                ↥ {t('importLocal')}
              </button>
            </>
          )}
          <button
            type="button"
            className="primary"
            disabled={!hydrated || submitting || readingImages}
            onClick={newImage}>
            + {t('newImage')}
          </button>
          <button type="button" disabled={loadingCatalog} onClick={() => void refresh()}>
            {loadingCatalog ? '◌' : '↻'} {t('refresh')}
          </button>
          <button
            ref={historyButton}
            type="button"
            aria-controls="image-history"
            aria-expanded={history}
            onClick={() => setHistory((value) => !value)}>
            ◷ {t('history')} {total > 0 && <span className="badge">{total}</span>}
          </button>
        </div>
      </header>
      <div className={`studio-layout ${history ? 'with-history' : ''}`}>
        {history && (
          <aside
            id="image-history"
            className="history"
            aria-label={t('history')}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setHistory(false)
                historyButton.current?.focus()
              }
            }}>
            <header>
              <strong>{t('history')}</strong>
              <button type="button" aria-label={t('close')} onClick={() => setHistory(false)}>
                ×
              </button>
            </header>
            <small className="muted">{t('historyLoaded', { loaded: recent.length, total })}</small>
            <div className="history-list">
              {!recent.length && <p className="muted">{t('noHistory')}</p>}
              {recent.map((item) => {
                if ('draft' in item)
                  return (
                    <DraftHistoryItem
                      key={item.draft.id}
                      record={item.draft}
                      selected={item.draft.id === activeDraft && !selectedId}
                      onClick={() => openDraft(item.draft)}
                    />
                  )
                const value = item.task
                return (
                  <button
                    type="button"
                    className={`history-item ${value.id === record?.id ? 'selected' : ''}`}
                    key={value.id}
                    aria-current={value.id === record?.id ? 'true' : undefined}
                    onClick={() => setSelectedId(value.tasks[0].id)}>
                    {bridge && value.latest.assets[0] && <AssetThumbnail bridge={bridge} id={value.latest.assets[0]} />}
                    <span className={`status-dot ${value.status}`} />
                    <div>
                      <strong>
                        {value.latest.importedLocal
                          ? t('localRoot')
                          : value.latest.displayPrompt || value.latest.prompt}
                      </strong>
                      <small>
                        {[
                          ...new Set(
                            value.tasks.map((task) =>
                              task.importedLocal
                                ? t('localRoot')
                                : task.importedLegacy
                                  ? t('legacyImage')
                                  : `${task.providerName || task.providerId} · ${task.modelName || task.modelId}`
                            )
                          )
                        ].join(' / ')}
                      </small>
                      <small>
                        {new Date(value.latest.createdAt).toLocaleString(i18n.language)} ·{' '}
                        {t(
                          value.status === 'uncertain' && value.tasks.some((task) => task.status === 'failed')
                            ? 'partialBatch'
                            : value.status
                        )}
                      </small>
                      <small>
                        {t('recordImages', { count: value.tasks.reduce((sum, task) => sum + task.assets.length, 0) })}
                      </small>
                    </div>
                  </button>
                )
              })}
            </div>
            {nextCursor && (
              <button type="button" disabled={loadingHistory} onClick={() => void loadMoreHistory()}>
                {loadingHistory ? t('loading') : t('loadMore')}
              </button>
            )}
          </aside>
        )}
        <main>
          {task && record && bridge ? (
            <CreationGallery
              onEdit={
                bridge.versionTree && bridge.submitEdit
                  ? (value, id) => {
                      enhancement.invalidate()
                      setEditor({ rootTaskId: value.rootTaskId ?? value.id, assetId: id })
                      setMessage('')
                      setNotice('')
                    }
                  : undefined
              }
              key={record.id}
              bridge={bridge}
              tasks={record.tasks}
              selectedTaskId={task.id}
              onSelect={setSelectedId}
              taskStatus={taskStatus}
              onRecover={(id, assetId) => {
                void bridge
                  .recover(id, assetId)
                  .then((value) => setTasks((items) => items.map((item) => (item.id === value.id ? value : item))))
                  .catch(showError)
              }}
              onPreview={(src) => openPreview({ src, alt: task.prompt })}
              onNotice={setNotice}
              onError={showError}
              onRemoveRecord={record.tasks.every((member) => member.status !== 'running') ? removeRecord : undefined}
              onUseVideo={onUseVideo}
              hasReferences={draft.references.length > 0}
              onReuseParams={(sourceTask) => void reuseTaskParams(sourceTask)}
              onUseReference={(data) => {
                if (draft.references.length >= maxReferences) {
                  showError(new Error('image_reference_or_count_unsupported'))
                  return
                }
                const startingFresh = draft.references.length === 0
                setDraft((current) => ({
                  ...current,
                  references: [...current.references, data],
                  mask: undefined,
                  expansion: undefined
                }))
                setContinuingFromCurrent(startingFresh)
                setNotice(startingFresh ? t('continuingFromImageHint') : t('addedAsReferenceHint'))
                promptInput.current?.focus()
              }}
            />
          ) : (
            <section className="preview" aria-live="polite">
              <div className="empty-preview">
                <div className="art-icon">▧</div>
                <h2>{t('emptyTitle')}</h2>
                <p>{t('emptyHint')}</p>
              </div>
            </section>
          )}
          {task && (
            <section className={`task-info ${task.status}`}>
              <div>
                <span className={`status-dot ${task.status}`} />
                <strong role="status">{status}</strong>
                <span className="muted">
                  {task.importedLocal
                    ? t('localRoot')
                    : [task.providerName || task.providerId, task.modelName || task.modelId].join(' · ')}
                </span>
              </div>
              {task.status === 'running' && <p>{t('runningHint')}</p>}
              {task.diagnostics?.generationSubmitted === false && task.status === 'failed' && (
                <p>{t('notSubmittedHint')}</p>
              )}
              {!!task.assets.length && task.assets.length < (task.parameters?.count || 1) && (
                <p>{t('partialResult', { have: task.assets.length, wanted: task.parameters?.count })}</p>
              )}
              {task.status === 'uncertain' && (
                <p>
                  {t(task.error === 'studio_download_failed' ? 'downloadPending' : 'uncertainHint')}
                  {!task.recoverable && task.diagnostics?.transport === 'direct' && ` ${t('directHint')}`}
                </p>
              )}
              {task.error && (
                <p>
                  {t('errors.' + task.error, {
                    defaultValue: /(?:upstream|studio)_http_(\d{3})/.test(task.error)
                      ? t('errors.http', { status: task.error.slice(-3) })
                      : t('errors.generic')
                  })}
                </p>
              )}
              <DownloadProgress task={task} />
              <TaskDiagnostics task={task} />
            </section>
          )}
        </main>
        <CreationComposer
          {...{
            draft,
            setDraft,
            catalog,
            readingImages,
            fileInput,
            promptInput,
            onFiles,
            setPreview: openPreview,
            setPromptEditorOpen,
            setConfiguration,
            hydrated,
            valid,
            incompatible,
            submitting,
            loadingCatalog,
            generate,
            requestCount,
            continuingFromCurrent,
            lastSubmittedRefCount: lastSubmitted ? lastSubmitted.references.length : undefined,
            onRestoreLastSubmitted: lastSubmitted
              ? () => {
                  enhancement.invalidate()
                  setDraftSessionCounter((n) => n + 1)
                  const snapshot = lastSubmitted
                  setDraft((current) => ({
                    ...current,
                    prompt: snapshot.prompt,
                    references: [...snapshot.references],
                    mask: undefined,
                    expansion: undefined
                  }))
                  setLastSubmitted(undefined)
                  setContinuingFromCurrent(false)
                  setNotice(
                    snapshot.references.length
                      ? t('reusedParamsWithRefs', { count: snapshot.references.length })
                      : t('reusedParams')
                  )
                  promptInput.current?.focus()
                }
              : undefined,
            onClearReferences: () => {
              enhancement.invalidate()
              setDraft((current) => ({ ...current, references: [], mask: undefined, expansion: undefined }))
              setContinuingFromCurrent(false)
            },
            onReferencesModified: () => {
              enhancement.invalidate({ clearUndo: false })
              setContinuingFromCurrent(false)
            },
            enhancement,
            voice
          }}
        />
      </div>
      {bridge?.importLocal && (
        <input
          type="file"
          aria-label={t('importLocal')}
          hidden
          ref={localFile}
          accept="image/png,image/jpeg,image/webp"
          onChange={(event) => {
            void openLocal(event.target.files?.[0])
            event.target.value = ''
          }}
        />
      )}
      {message && (
        <div role="alert" className="toast error">
          <span>{message}</span>
          <button type="button" aria-label={t('close')} onClick={() => setMessage('')}>
            ×
          </button>
        </div>
      )}
      {notice && (
        <div role="status" className="toast">
          <span>{notice}</span>
          <button type="button" aria-label={t('close')} onClick={() => setNotice('')}>
            ×
          </button>
        </div>
      )}
      {configuration && model && (
        <Configuration
          model={model}
          error={showError}
          onClose={() => setConfiguration(false)}
          onSave={async (settings) => {
            await bridge!.configure(draft.providerId, draft.modelId, settings)
            await refresh()
          }}
        />
      )}
      {preview && (
        <ImageViewerModal
          src={preview.src}
          alt={preview.alt}
          title={preview.alt || t('preview')}
          onClose={() => setPreview(undefined)}
        />
      )}
      {promptEditorOpen && (
        <PromptEditorModal
          value={draft.prompt}
          maxLength={32000}
          placeholder={t('promptPlaceholder')}
          enhancing={enhancement.enhancing}
          enhancement={enhancement}
          voice={voice}
          onChange={(value) => {
            enhancement.onManualPromptEdit()
            setDraft((current) => ({ ...current, prompt: value }))
          }}
          onSubmit={valid ? () => void generate() : undefined}
          onClose={() => setPromptEditorOpen(false)}
        />
      )}
    </div>
  )
}
