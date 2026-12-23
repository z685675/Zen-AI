import type { ImageCanvasBridge } from '@shared/config/imageCanvas'
import { useCallback, useEffect, useRef, useState } from 'react'

import { type DraftRecord, type DraftSelection, readDraftHistory, writeDraftHistory } from './draft'
import { flushWorkbenchWrites } from './workbenchDatabase'

export function useDraftHistory<T>(
  media: 'image' | 'video',
  empty: T,
  hasContent: (value: T) => boolean,
  showError: (issue: unknown) => void,
  readLegacy?: () => Promise<T>
) {
  const [value, updateValue] = useState(empty)
  const valueRef = useRef(value)
  const [records, setRecords] = useState<DraftRecord<T>[]>([])
  const [hydrated, setHydrated] = useState(false)
  const [activeId, setActiveId] = useState<string>()
  const idRef = useRef<string>(undefined)
  const pending = useRef<{ selection: DraftSelection<T>; record?: DraftRecord<T> }>(undefined)
  const timeout = useRef<ReturnType<typeof setTimeout>>(undefined)
  const writing = useRef(Promise.resolve())
  const onError = useRef(showError)
  onError.current = showError

  const loadEditor = useCallback((next: T, id?: string) => {
    valueRef.current = next
    idRef.current = id
    updateValue(next)
    setActiveId(id)
  }, [])

  const commit = useCallback(
    (selection: DraftSelection<T>, change?: { record: DraftRecord<T> } | { remove: string }) => {
      writing.current = writeDraftHistory(media, selection, change).catch((issue) => {
        onError.current(issue)
      })
      return writing.current
    },
    [media]
  )

  const flush = useCallback(() => {
    clearTimeout(timeout.current)
    const queued = pending.current
    pending.current = undefined
    if (queued) return commit(queued.selection, queued.record ? { record: queued.record } : undefined)
    return writing.current
  }, [commit])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const history = await readDraftHistory<T>(media)
      const selected = history.selection
      const existing = selected && 'id' in selected ? history.records.find(({ id }) => id === selected.id) : undefined
      if (selected) {
        if (cancelled) return
        setRecords(history.records)
        loadEditor(existing?.value ?? ('value' in selected ? selected.value : empty), existing?.id)
      } else {
        const old = (await readLegacy?.()) ?? empty
        if (cancelled) return
        const record = hasContent(old) ? { id: crypto.randomUUID(), updatedAt: Date.now(), value: old } : undefined
        setRecords(record ? [record, ...history.records] : history.records)
        loadEditor(old, record?.id)
        if (record) void commit({ id: record.id }, { record })
      }
    })()
      .catch((issue) => {
        if (!cancelled) onError.current(issue)
      })
      .finally(() => {
        if (!cancelled) setHydrated(true)
      })
    return () => {
      cancelled = true
      void flush()
    }
  }, [commit, empty, flush, hasContent, loadEditor, media, readLegacy])

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush()
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [flush])

  const setValue = useCallback(
    (nextValue: T | ((current: T) => T)) => {
      const current = valueRef.current
      const next = typeof nextValue === 'function' ? (nextValue as (current: T) => T)(current) : nextValue
      if (next === current) return
      const id = idRef.current
      if (hasContent(next)) {
        const record = { id: id ?? crypto.randomUUID(), updatedAt: Date.now(), value: next }
        loadEditor(next, record.id)
        setRecords((items) => [record, ...items.filter((item) => item.id !== record.id)])
        pending.current = { selection: { id: record.id }, record }
      } else {
        loadEditor(next)
        if (id) {
          clearTimeout(timeout.current)
          pending.current = undefined
          setRecords((items) => items.filter((item) => item.id !== id))
          void commit({ value: next }, { remove: id })
          return
        }
        pending.current = { selection: { value: next } }
      }
      clearTimeout(timeout.current)
      timeout.current = setTimeout(() => void flush(), 350)
    },
    [commit, flush, hasContent, loadEditor]
  )

  const select = (next: T, id?: string) => {
    void flush()
    loadEditor(next, id)
    void commit(id ? { id } : { value: next })
  }

  const submitted = (snapshot: T, nextValue: T = snapshot) => {
    const id = idRef.current
    if (!id || snapshot !== valueRef.current) return
    clearTimeout(timeout.current)
    pending.current = undefined
    loadEditor(nextValue)
    setRecords((items) => items.filter((item) => item.id !== id))
    void commit({ value: nextValue }, { remove: id })
  }

  return { value, valueRef, setValue, records, activeId, hydrated, select, submitted, flush }
}

const flushGroups = new Map<ImageCanvasBridge, { callbacks: Set<() => Promise<void>>; stop: () => void }>()

// Both tabs share one native view. Acknowledge its close after both have flushed.
export function useWorkbenchFlush(callback: () => Promise<void>) {
  const latest = useRef(callback)
  latest.current = callback
  const bridge = window.imageCanvas
  useEffect(() => {
    if (!bridge) return
    let group = flushGroups.get(bridge)
    if (!group) {
      const callbacks = new Set<() => Promise<void>>()
      group = {
        callbacks,
        stop: bridge.flush(async () => {
          await Promise.allSettled([...callbacks].map((flush) => flush()))
          await flushWorkbenchWrites()
        })
      }
      flushGroups.set(bridge, group)
    }
    const handler = () => latest.current()
    group.callbacks.add(handler)
    return () => {
      group.callbacks.delete(handler)
      if (!group.callbacks.size) {
        group.stop()
        flushGroups.delete(bridge)
      }
    }
  }, [bridge])
}
