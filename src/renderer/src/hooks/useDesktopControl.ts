import type {
  DesktopControlPermissions,
  DesktopControlStateEvent,
  DesktopControlStatus,
  DesktopPermissionKind
} from '@shared/desktopControl'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

type DesktopControlSnapshot = {
  status: DesktopControlStatus | null
  loaded: boolean
  loadFailed: boolean
  stopFailed: boolean
  lastReason: DesktopControlStateEvent['reason'] | null
}

let snapshot: DesktopControlSnapshot = {
  status: null,
  loaded: false,
  loadFailed: false,
  stopFailed: false,
  lastReason: null
}

let stateRevision = 0
const listeners = new Set<() => void>()
let ipcUnsubscribe: (() => void) | null = null
let inflightLoad: Promise<DesktopControlStatus | null> | null = null

function emit() {
  for (const listener of listeners) listener()
}

function updateSnapshot(next: Partial<DesktopControlSnapshot>) {
  snapshot = { ...snapshot, ...next }
  emit()
}

function applyAuthoritativeStatus(
  status: DesktopControlStatus,
  extra?: Partial<Omit<DesktopControlSnapshot, 'status' | 'loaded' | 'loadFailed'>>
) {
  stateRevision += 1
  updateSnapshot({
    status,
    loaded: true,
    loadFailed: false,
    ...extra
  })
}

function getDesktopControlApi() {
  return typeof window !== 'undefined' ? window.api?.desktopControl : undefined
}

async function fetchStatus(): Promise<DesktopControlStatus | null> {
  const api = getDesktopControlApi()
  if (!api) {
    if (!snapshot.loaded) updateSnapshot({ loaded: true, loadFailed: false, status: null })
    return null
  }
  if (inflightLoad) return inflightLoad
  const startRevision = stateRevision
  inflightLoad = api
    .getStatus()
    .then((status) => {
      // Ignore stale responses if a newer IPC push or mutation already updated state.
      if (stateRevision !== startRevision) {
        if (!snapshot.loaded || snapshot.loadFailed) {
          updateSnapshot({ loaded: true, loadFailed: false })
        }
        return snapshot.status
      }
      applyAuthoritativeStatus(status)
      return status
    })
    .catch(() => {
      // Only mark loadFailed if no authoritative state arrived while loading.
      if (stateRevision === startRevision && !snapshot.status) {
        updateSnapshot({ loadFailed: true })
      }
      return null
    })
    .finally(() => {
      inflightLoad = null
    })
  return inflightLoad
}

function ensureSubscribed() {
  if (ipcUnsubscribe) return
  const api = getDesktopControlApi()
  if (!api) return
  ipcUnsubscribe = api.onStateChanged((event) => {
    applyAuthoritativeStatus(event.status, { lastReason: event.reason })
  })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  ensureSubscribed()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && ipcUnsubscribe) {
      ipcUnsubscribe()
      ipcUnsubscribe = null
    }
  }
}

function getSnapshot() {
  return snapshot
}

export function resetDesktopControlStoreForTest() {
  if (ipcUnsubscribe) {
    ipcUnsubscribe()
    ipcUnsubscribe = null
  }
  listeners.clear()
  inflightLoad = null
  stateRevision = 0
  snapshot = { status: null, loaded: false, loadFailed: false, stopFailed: false, lastReason: null }
}

export function formatDesktopShortcut(accelerator: string | null | undefined, platform?: NodeJS.Platform): string {
  if (!accelerator) return ''
  const isMacPlatform = platform ? platform === 'darwin' : navigator.platform.toLowerCase().includes('mac')
  return accelerator
    .replaceAll('CommandOrControl', isMacPlatform ? '⌘' : 'Ctrl')
    .replaceAll('Control', isMacPlatform ? '⌃' : 'Ctrl')
    .replaceAll('Alt', isMacPlatform ? '⌥' : 'Alt')
    .replaceAll('Shift', isMacPlatform ? '⇧' : 'Shift')
    .replaceAll('Escape', 'Esc')
}

export function needsMacDesktopPermissions(permissions: DesktopControlPermissions | undefined): boolean {
  if (!permissions || permissions.platform !== 'darwin') return false
  return permissions.accessibility !== 'granted' || permissions.screenRecording !== 'granted'
}

export function useDesktopControl() {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const [updating, setUpdating] = useState(false)
  const [checkingPermissions, setCheckingPermissions] = useState(false)
  const [stopping, setStopping] = useState(false)
  const attemptedMountFetchRef = useRef(false)

  useEffect(() => {
    if (!state.loaded && !attemptedMountFetchRef.current) {
      attemptedMountFetchRef.current = true
      void fetchStatus()
    }
  }, [state.loaded])

  const reload = useCallback(async (): Promise<DesktopControlStatus | null> => {
    return fetchStatus()
  }, [])

  const setEnabled = useCallback(async (enabled: boolean): Promise<DesktopControlStatus | null> => {
    const api = getDesktopControlApi()
    if (!api) return null
    setUpdating(true)
    try {
      const next = await api.setEnabled(enabled)
      applyAuthoritativeStatus(next, {
        ...(enabled ? {} : { stopFailed: false }),
        lastReason: 'state-changed'
      })
      return next
    } finally {
      setUpdating(false)
    }
  }, [])

  const refreshPermissions = useCallback(async (): Promise<DesktopControlPermissions | null> => {
    const api = getDesktopControlApi()
    if (!api) return null
    setCheckingPermissions(true)
    try {
      const permissions = await api.checkPermissions()
      const startRevision = stateRevision
      const next = await api.getStatus()
      if (stateRevision === startRevision) {
        applyAuthoritativeStatus(next)
      }
      return permissions
    } finally {
      setCheckingPermissions(false)
    }
  }, [])

  const openPermissionSettings = useCallback(async (kind: DesktopPermissionKind): Promise<boolean> => {
    const api = getDesktopControlApi()
    if (!api) return false
    return api.openPermissionSettings(kind)
  }, [])

  const emergencyStop = useCallback(async (): Promise<void> => {
    const api = getDesktopControlApi()
    if (!api) return
    setStopping(true)
    try {
      await api.emergencyStop()
      const startRevision = stateRevision
      const next = await api.getStatus().catch(() => null)
      if (next && stateRevision === startRevision) {
        applyAuthoritativeStatus(next, { stopFailed: false, lastReason: 'emergency-stop' })
      } else {
        updateSnapshot({ stopFailed: false, lastReason: 'emergency-stop' })
      }
    } catch (error) {
      updateSnapshot({ stopFailed: true })
      // Refresh status on a best-effort basis while preserving stopFailed until a stop succeeds.
      const startRevision = stateRevision
      const next = await api.getStatus().catch(() => null)
      if (next && stateRevision === startRevision) {
        applyAuthoritativeStatus(next, { stopFailed: true })
      }
      throw error
    } finally {
      setStopping(false)
    }
  }, [])

  return {
    status: state.status,
    loaded: state.loaded,
    loadFailed: state.loadFailed,
    stopFailed: state.stopFailed,
    lastReason: state.lastReason,
    updating,
    checkingPermissions,
    stopping,
    reload,
    setEnabled,
    refreshPermissions,
    openPermissionSettings,
    emergencyStop
  }
}
