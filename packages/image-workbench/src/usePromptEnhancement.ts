import {
  type ImageCanvasVisionCatalog,
  type PromptEnhanceMedia,
  selectDefaultVisionModel
} from '@shared/config/imageCanvas'
import type { TFunction } from 'i18next'
import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PromptOperation } from './useWorkbenchVoiceInput'

export const MAX_ENHANCE_PROMPT_RUNES = 4000
export const MAX_ENHANCE_IMAGE_REFS = 4
export const OUT_OF_RANGE_REF_RE = /(?:图|Image\s*)([5-9]|1[0-6])(?:\b|[^\d])/i

const DISABLED_CACHE_TTL_MS = 5 * 60 * 1000
const JUST_ENHANCED_MS = 800

type DisabledCacheEntry = {
  accountId: string
  code: 'vision_service_disabled' | 'vision_service_not_configured'
  expiresAt: number
}

type ActiveEnhanceContext = {
  requestId: string
  draftSessionId: number
  draftRevision: number
  originalPrompt: string
  contextFingerprint: string
}

export type PendingThirdPartyConfirm = {
  providerName: string
  modelId: string
}

export type PromptEnhancementController = {
  enhancing: boolean
  justEnhanced: boolean
  canEnhance: boolean
  isDescribeMode: boolean
  buttonLabel: string
  cancelTooltip: string
  canUndo: boolean
  error: string
  errorCode: string
  canRecheck: boolean
  notice: string
  overflowRefCount: number
  outOfRangeRefHint: boolean
  unavailableHint: string
  pendingThirdPartyConfirm: PendingThirdPartyConfirm | null
  trigger: () => void
  confirmThirdParty: () => void
  dismissThirdParty: () => void
  cancel: () => void
  undo: () => void
  recheck: () => void
  clearError: () => void
  onManualPromptEdit: () => void
  invalidate: (options?: { clearUndo?: boolean }) => void
}

function extractErrorCode(issue: unknown): string {
  const raw = issue instanceof Error ? issue.message : String(issue)
  const http = /vision_http_(\d{3})/.exec(raw)
  if (http) return `vision_http_${http[1]}`
  const match = raw.match(/(?:Error:\s*)?([a-z][a-z0-9_]+)$/)
  return match?.[1] || 'vision_enhance_failed'
}

export function formatPromptEnhanceError(code: string, t: TFunction): string {
  switch (code) {
    case 'vision_service_disabled':
      return t('promptEnhance.errors.vision_service_disabled')
    case 'vision_service_not_configured':
      return t('promptEnhance.errors.vision_service_not_configured')
    case 'vision_http_401':
    case 'vision_http_403':
    case 'unauthorized':
    case 'forbidden':
      return t('promptEnhance.errors.auth_failed')
    case 'vision_rate_limited':
    case 'rate_limit_exceeded':
    case 'vision_http_429':
      return t('promptEnhance.errors.vision_rate_limited')
    case 'vision_refused':
      return t('promptEnhance.errors.vision_refused')
    case 'vision_prompt_too_long':
      return t('promptEnhance.errors.vision_prompt_too_long', { max: MAX_ENHANCE_PROMPT_RUNES })
    case 'vision_file_too_large':
    case 'file_too_large':
      return t('promptEnhance.errors.vision_file_too_large')
    case 'vision_request_timeout':
      return t('promptEnhance.errors.vision_request_timeout')
    case 'vision_model_unavailable':
      return t('promptEnhance.errors.vision_model_unavailable')
    case 'vision_enhance_failed':
    case 'vision_response_invalid':
    case 'vision_empty_response':
    case 'vision_network_error':
    default:
      return t('promptEnhance.errors.vision_enhance_failed')
  }
}

export function usePromptEnhancement({
  media,
  active,
  hydrated,
  prompt,
  images,
  aspectRatio,
  durationSeconds,
  draftSessionKey,
  contextFingerprint,
  visionCatalog,
  visionCatalogLoaded,
  opLockRef,
  onApplyPrompt
}: {
  media: PromptEnhanceMedia
  active: boolean
  hydrated: boolean
  prompt: string
  images: string[]
  aspectRatio?: string
  durationSeconds?: number
  draftSessionKey: string
  contextFingerprint: string
  visionCatalog: ImageCanvasVisionCatalog
  visionCatalogLoaded: boolean
  opLockRef?: MutableRefObject<PromptOperation>
  onApplyPrompt: (nextPrompt: string) => void
}): PromptEnhancementController {
  const { t } = useTranslation()
  const [enhancing, setEnhancing] = useState(false)
  const [undoPrompt, setUndoPrompt] = useState<string | undefined>(undefined)
  const [justEnhanced, setJustEnhanced] = useState(false)
  const [error, setError] = useState('')
  const [errorCode, setErrorCode] = useState('')
  const [notice, setNotice] = useState('')
  const [pendingThirdPartyConfirm, setPendingThirdPartyConfirm] = useState<PendingThirdPartyConfirm | null>(null)
  const [disabledState, setDisabledState] = useState<DisabledCacheEntry | null>(null)

  const activeRef = useRef<ActiveEnhanceContext | null>(null)
  const draftSessionIdRef = useRef(0)
  const draftRevisionRef = useRef(0)
  const currentFingerprintRef = useRef(contextFingerprint)
  const justEnhancedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onApplyRef = useRef(onApplyPrompt)
  onApplyRef.current = onApplyPrompt

  const managedProvider = useMemo(() => visionCatalog.find((item) => item.managed), [visionCatalog])
  const defaultVision = useMemo(() => selectDefaultVisionModel(visionCatalog), [visionCatalog])
  const defaultVisionProvider = useMemo(
    () => (defaultVision ? visionCatalog.find((item) => item.id === defaultVision.providerId) : undefined),
    [defaultVision, visionCatalog]
  )

  const activeDisabledState = useMemo(() => {
    if (!disabledState || !managedProvider) return null
    if (disabledState.accountId !== managedProvider.id) return null
    if (disabledState.expiresAt <= Date.now()) return null
    return disabledState
  }, [disabledState, managedProvider])

  // Invalidate cached disabled state whenever vision catalog updates (e.g., provider sync).
  const prevCatalogRef = useRef(visionCatalog)
  useEffect(() => {
    if (prevCatalogRef.current !== visionCatalog) {
      prevCatalogRef.current = visionCatalog
      setDisabledState(null)
    }
  }, [visionCatalog])

  const maxImages = media === 'video' ? 1 : MAX_ENHANCE_IMAGE_REFS
  const effectiveImages = useMemo(() => images.slice(0, maxImages), [images, maxImages])
  const overflowRefCount = media === 'image' && images.length > MAX_ENHANCE_IMAGE_REFS ? images.length : 0
  const outOfRangeRefHint = overflowRefCount > 0 && OUT_OF_RANGE_REF_RE.test(prompt)

  const isDescribeMode = effectiveImages.length > 0 && prompt.trim().length === 0
  const buttonLabel = isDescribeMode ? t('promptEnhance.describeButton') : t('promptEnhance.enhanceButton')
  const cancelTooltip = t('promptEnhance.cancelTooltip')

  const noEngineAvailable = visionCatalogLoaded && !managedProvider && !defaultVision
  const unavailableHint = noEngineAvailable
    ? t('promptEnhance.noVisionModel')
    : activeDisabledState
      ? formatPromptEnhanceError(activeDisabledState.code, t)
      : ''

  const hasInput = prompt.trim().length > 0 || effectiveImages.length > 0
  const canEnhance = hydrated && hasInput && !noEngineAvailable && !activeDisabledState

  const clearJustEnhancedTimer = useCallback(() => {
    if (justEnhancedTimerRef.current !== undefined) {
      clearTimeout(justEnhancedTimerRef.current)
      justEnhancedTimerRef.current = undefined
    }
  }, [])

  const cancelInFlight = useCallback(() => {
    const current = activeRef.current
    if (!current) return
    activeRef.current = null
    if (opLockRef?.current === 'enhance') opLockRef.current = 'idle'
    setEnhancing(false)
    void window.imageCanvas?.cancelEnhancePrompt?.(current.requestId)
  }, [opLockRef])

  const invalidate = useCallback(
    (options?: { clearUndo?: boolean }) => {
      draftSessionIdRef.current += 1
      cancelInFlight()
      setPendingThirdPartyConfirm(null)
      setError('')
      setErrorCode('')
      setNotice('')
      if (options?.clearUndo !== false) {
        setUndoPrompt(undefined)
        clearJustEnhancedTimer()
        setJustEnhanced(false)
      }
    },
    [cancelInFlight, clearJustEnhancedTimer]
  )

  // Cancel & invalidate on draft session switch
  const prevSessionKeyRef = useRef(draftSessionKey)
  useEffect(() => {
    if (prevSessionKeyRef.current !== draftSessionKey) {
      prevSessionKeyRef.current = draftSessionKey
      invalidate({ clearUndo: true })
    }
  }, [draftSessionKey, invalidate])

  // Cancel & invalidate when context fingerprint changes (refs, video frame/model/duration/ratio)
  useEffect(() => {
    if (currentFingerprintRef.current !== contextFingerprint) {
      currentFingerprintRef.current = contextFingerprint
      draftRevisionRef.current += 1
      if (activeRef.current) {
        cancelInFlight()
      }
      setPendingThirdPartyConfirm(null)
    }
  }, [contextFingerprint, cancelInFlight])

  // Cancel when tab becomes inactive
  const prevActiveRef = useRef(active)
  useEffect(() => {
    if (prevActiveRef.current && !active) {
      invalidate({ clearUndo: true })
    }
    prevActiveRef.current = active
  }, [active, invalidate])

  // Cancel on unmount
  useEffect(() => {
    return () => {
      clearJustEnhancedTimer()
      const current = activeRef.current
      if (current) {
        activeRef.current = null
        void window.imageCanvas?.cancelEnhancePrompt?.(current.requestId)
      }
    }
  }, [clearJustEnhancedTimer])

  const executeEnhance = useCallback(
    async (confirmThirdParty: boolean) => {
      if (!hydrated || activeRef.current) return
      if (opLockRef && opLockRef.current !== 'idle') return
      setError('')
      setErrorCode('')
      setNotice('')

      const trimmedPrompt = prompt.trim()
      if (!trimmedPrompt && effectiveImages.length === 0) return

      if (Array.from(prompt).length > MAX_ENHANCE_PROMPT_RUNES) {
        setErrorCode('vision_prompt_too_long')
        setError(formatPromptEnhanceError('vision_prompt_too_long', t))
        return
      }

      if (noEngineAvailable) {
        setErrorCode('vision_model_unavailable')
        setError(formatPromptEnhanceError('vision_model_unavailable', t))
        return
      }

      if (activeDisabledState) {
        setErrorCode(activeDisabledState.code)
        setError(formatPromptEnhanceError(activeDisabledState.code, t))
        return
      }

      if (!managedProvider) {
        if (!defaultVision || !defaultVisionProvider) {
          setErrorCode('vision_model_unavailable')
          setError(formatPromptEnhanceError('vision_model_unavailable', t))
          return
        }
        if (!confirmThirdParty) {
          setPendingThirdPartyConfirm({
            providerName: defaultVisionProvider.name || defaultVisionProvider.id,
            modelId: defaultVision.modelId
          })
          return
        }
      }

      const bridge = window.imageCanvas
      if (!bridge?.enhancePrompt) {
        setErrorCode('vision_enhance_failed')
        setError(formatPromptEnhanceError('vision_enhance_failed', t))
        return
      }

      setPendingThirdPartyConfirm(null)
      if (opLockRef) opLockRef.current = 'enhance'
      const requestId = crypto.randomUUID()
      const snapshot: ActiveEnhanceContext = {
        requestId,
        draftSessionId: draftSessionIdRef.current,
        draftRevision: draftRevisionRef.current,
        originalPrompt: prompt,
        contextFingerprint: currentFingerprintRef.current
      }
      activeRef.current = snapshot
      setEnhancing(true)

      const isCurrent = () =>
        activeRef.current?.requestId === snapshot.requestId &&
        draftSessionIdRef.current === snapshot.draftSessionId &&
        draftRevisionRef.current === snapshot.draftRevision &&
        currentFingerprintRef.current === snapshot.contextFingerprint

      try {
        const result = await bridge.enhancePrompt({
          requestId,
          media,
          prompt,
          ...(effectiveImages.length > 0 ? { images: effectiveImages } : {}),
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(media === 'video' && durationSeconds !== undefined ? { durationSeconds } : {}),
          ...(confirmThirdParty ? { confirmThirdParty: true } : {})
        })

        if (!isCurrent()) return

        onApplyRef.current(result.prompt)
        setUndoPrompt(snapshot.originalPrompt)
        setDisabledState(null)
        clearJustEnhancedTimer()
        setJustEnhanced(true)
        justEnhancedTimerRef.current = setTimeout(() => {
          setJustEnhanced(false)
          justEnhancedTimerRef.current = undefined
        }, JUST_ENHANCED_MS)
      } catch (issue) {
        if (!isCurrent()) return
        const code = extractErrorCode(issue)
        if (code === 'vision_request_cancelled') {
          return
        }
        if (code === 'vision_third_party_confirmation_required' && defaultVision && defaultVisionProvider) {
          setPendingThirdPartyConfirm({
            providerName: defaultVisionProvider.name || defaultVisionProvider.id,
            modelId: defaultVision.modelId
          })
          return
        }
        if ((code === 'vision_service_disabled' || code === 'vision_service_not_configured') && managedProvider) {
          setDisabledState({
            accountId: managedProvider.id,
            code,
            expiresAt: Date.now() + DISABLED_CACHE_TTL_MS
          })
        }
        setErrorCode(code)
        setError(formatPromptEnhanceError(code, t))
      } finally {
        if (activeRef.current?.requestId === snapshot.requestId) {
          activeRef.current = null
          if (opLockRef?.current === 'enhance') opLockRef.current = 'idle'
          setEnhancing(false)
        }
      }
    },
    [
      activeDisabledState,
      aspectRatio,
      clearJustEnhancedTimer,
      defaultVision,
      defaultVisionProvider,
      durationSeconds,
      effectiveImages,
      hydrated,
      managedProvider,
      media,
      noEngineAvailable,
      opLockRef,
      prompt,
      t
    ]
  )

  const trigger = useCallback(() => {
    void executeEnhance(false)
  }, [executeEnhance])

  const confirmThirdParty = useCallback(() => {
    void executeEnhance(true)
  }, [executeEnhance])

  const dismissThirdParty = useCallback(() => {
    setPendingThirdPartyConfirm(null)
  }, [])

  const undo = useCallback(() => {
    if (undoPrompt === undefined) return
    const prev = undoPrompt
    setUndoPrompt(undefined)
    clearJustEnhancedTimer()
    setJustEnhanced(false)
    setError('')
    setErrorCode('')
    onApplyRef.current(prev)
  }, [clearJustEnhancedTimer, undoPrompt])

  const recheck = useCallback(() => {
    setDisabledState(null)
    setError('')
    setErrorCode('')
  }, [])

  const clearError = useCallback(() => {
    setError('')
    setErrorCode('')
  }, [])

  const onManualPromptEdit = useCallback(() => {
    if (undoPrompt !== undefined) setUndoPrompt(undefined)
    if (justEnhanced) {
      clearJustEnhancedTimer()
      setJustEnhanced(false)
    }
    if (error) {
      setError('')
      setErrorCode('')
    }
    if (pendingThirdPartyConfirm) setPendingThirdPartyConfirm(null)
  }, [clearJustEnhancedTimer, error, justEnhanced, pendingThirdPartyConfirm, undoPrompt])

  const canRecheck =
    Boolean(activeDisabledState) ||
    errorCode === 'vision_service_disabled' ||
    errorCode === 'vision_service_not_configured'

  return {
    enhancing,
    justEnhanced,
    canEnhance,
    isDescribeMode,
    buttonLabel,
    cancelTooltip,
    canUndo: undoPrompt !== undefined,
    error,
    errorCode,
    canRecheck,
    notice,
    overflowRefCount,
    outOfRangeRefHint,
    unavailableHint,
    pendingThirdPartyConfirm,
    trigger,
    confirmThirdParty,
    dismissThirdParty,
    cancel: cancelInFlight,
    undo,
    recheck,
    clearError,
    onManualPromptEdit,
    invalidate
  }
}
