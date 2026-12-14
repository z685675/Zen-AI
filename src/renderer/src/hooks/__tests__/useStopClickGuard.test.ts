import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { useStopClickGuard } from '../useStopClickGuard'

afterEach(() => vi.restoreAllMocks())

it('ignores a stop click below 400 ms and allows it at 400 ms', () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const { result, rerender } = renderHook(({ id }) => useStopClickGuard(id), { initialProps: { id: 'one' } })
  expect(result.current.canStop()).toBe(true)
  result.current.markSent()
  clock.mockReturnValue(1399)
  expect(result.current.canStop()).toBe(false)
  clock.mockReturnValue(1400)
  expect(result.current.canStop()).toBe(true)

  result.current.markSent()
  rerender({ id: 'two' })
  expect(result.current.canStop()).toBe(true)
})
