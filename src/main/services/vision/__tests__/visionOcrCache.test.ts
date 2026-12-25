import { afterEach, describe, expect, it, vi } from 'vitest'

import { VisionOcrCache } from '../visionOcrCache'

const scope = {
  accountGen: 1,
  providerEndpointHash: 'provider',
  normalizedWorkspaceHash: 'workspace',
  sessionId: 'session'
}
const signal = () => new AbortController().signal
afterEach(() => vi.useRealTimers())

describe('vision OCR cache', () => {
  it('isolates every namespace component and merges concurrent reads of the same page', async () => {
    const cache = new VisionOcrCache()
    const original = cache.open(scope)
    const load = vi.fn(async () => 'ocr')
    expect(await Promise.all([original.run('page', signal(), load), original.run('page', signal(), load)])).toEqual([
      'ocr',
      'ocr'
    ])
    for (const update of [
      { accountGen: 2 },
      { providerEndpointHash: 'other' },
      { normalizedWorkspaceHash: 'other' },
      { sessionId: 'other' }
    ])
      await cache.open({ ...scope, ...update }).run('page', signal(), load)
    expect(load).toHaveBeenCalledTimes(5)
  })

  it('detaches cancelled subscribers and prevents a late write after revocation', async () => {
    const original = new VisionOcrCache().open(scope)
    const old = Promise.withResolvers<string>()
    const load = vi.fn(() => old.promise)
    const cancel = new AbortController()
    const a = original.run('page', cancel.signal, load)
    const b = original.run('page', signal(), load)
    cancel.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    expect(load).toHaveBeenCalledOnce()
    original.clear()
    await expect(b).rejects.toMatchObject({ code: 'turn_invalid' })
    old.resolve('stale')
    expect(await original.run('page', signal(), async () => 'fresh')).toBe('fresh')
    expect(await original.run('page', signal(), load)).toBe('fresh')
  })

  it('evicts by UTF-8 text bytes and TTL', async () => {
    vi.useFakeTimers()
    const original = new VisionOcrCache().open(scope)
    const load = vi.fn(async () => '雪'.repeat(3 * 1024 * 1024))
    await original.run('first', signal(), load)
    await original.run('second', signal(), load)
    await original.run('first', signal(), load)
    expect(load).toHaveBeenCalledTimes(3)
    await original.run('first', signal(), load)
    expect(load).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(30 * 60_000)
    await original.run('first', signal(), load)
    expect(load).toHaveBeenCalledTimes(4)
  })

  it('enforces the 50-page session and 200-page global ceilings and skips failed results', async () => {
    const cache = new VisionOcrCache()
    const original = cache.open(scope)
    const load = vi.fn(async () => 'ocr')
    for (let i = 0; i < 51; i++) await original.run(String(i), signal(), load)
    await original.run('0', signal(), load)
    expect(load).toHaveBeenCalledTimes(52)
    for (let sessionId = 0; sessionId < 4; sessionId++) {
      const other = cache.open({ ...scope, sessionId: String(sessionId) })
      for (let i = 0; i < 50; i++) await other.run(String(i), signal(), load)
    }
    await original.run('0', signal(), load)
    expect(load).toHaveBeenCalledTimes(253)
    await expect(
      original.run('bad', signal(), async () => {
        throw new Error('truncated')
      })
    ).rejects.toThrow('truncated')
    expect(await original.run('bad', signal(), load)).toBe('ocr')
  })
})
