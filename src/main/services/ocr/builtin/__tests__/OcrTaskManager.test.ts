import type { OcrResult } from '@types'
import { afterEach, expect, it, vi } from 'vitest'

import { OcrTaskManager } from '../../OcrTaskManager'

afterEach(() => {
  vi.useRealTimers()
})
const task = (taskId: string, deadline = Date.now() + 5000) => ({ taskId, operationId: 'chat', deadline })
it.each([
  ['ovocr', 1],
  ['tesseract', 1],
  ['system', 3],
  ['custom', 2]
] as const)('bounds real %s work', async (engine, limit) => {
  const manager = new OcrTaskManager()
  let active = 0,
    peak = 0
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      manager.submit(engine, task(String(i)), async () => {
        peak = Math.max(peak, ++active)
        await Promise.resolve()
        active--
        return { text: 'ok' }
      })
    )
  )
  expect(peak).toBe(limit)
})
it.each(['cancel', 'deadline'])('keeps busy permits after %s and drops queued work', async (kind) => {
  vi.useFakeTimers()
  const manager = new OcrTaskManager()
  let release!: (result: OcrResult) => void
  let signal: AbortSignal | undefined
  const work = manager.submit('tesseract', task('1', Date.now() + 100), (s) => {
    signal = s
    return new Promise((resolve) => {
      release = resolve
    })
  })
  const queued = vi.fn(async () => ({ text: 'queued' }))
  const other = manager.submit('tesseract', task('2', Date.now() + 100), queued)
  const results = Promise.allSettled([other, work])
  if (kind === 'cancel') manager.cancel('chat')
  else await vi.advanceTimersByTimeAsync(100)
  expect((await results).every((r) => r.status === 'rejected')).toBe(true)
  expect(signal?.aborted).toBe(true)
  const next = manager.submit('tesseract', task('3'), queued)
  expect(queued).not.toHaveBeenCalled()
  release({ text: 'stale' })
  await next
  expect(queued).toHaveBeenCalledTimes(1)
})
