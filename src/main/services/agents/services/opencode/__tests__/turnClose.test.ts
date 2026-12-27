import { ModelDailyQuotaTurn } from '@shared/utils/modelDailyQuotaTurn'
import { expect, it } from 'vitest'
import { vi } from 'vitest'

import { TurnClose } from '../turnClose'
it('bounds observation, forces one closer and ignores late release', async () => {
  vi.useFakeTimers()
  try {
    const close = vi.fn(async () => ({ state: 'unknown' as const, reason: 'transport' as const }))
    const t = new TurnClose('one')
    const release = t.retain('a', () => close)
    const first = t.finish('cancel', 5)
    await vi.advanceTimersByTimeAsync(6)
    expect((await first).outstanding).toBe(1)
    await vi.advanceTimersByTimeAsync(500)
    release()
    expect((await t.finish('stop')).outstanding).toBe(0)
    expect(close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('stops the heartbeat, drains two permits and never repeats a successful close', async () => {
  vi.useFakeTimers()
  try {
    const calls: string[] = []
    const turn = new TurnClose('cancelled')
    const releases = []
    for (const model of ['one', 'two']) {
      const quota = new ModelDailyQuotaTurn('http://127.0.0.1/v1', model, async (_, init) => {
        const payload = JSON.parse(String(init?.body))
        calls.push(payload.close ? model : 'heartbeat')
        return Response.json({
          success: true,
          data: {
            model,
            date: '2026-12-26',
            current_date: '2026-12-26',
            limit: 10000,
            used: 2020,
            pending: false,
            exhausted: false,
            extra_allowed: false
          }
        })
      })
      const permit = await quota.getPermit(
        new Headers({ Authorization: 'Bearer fixture' }),
        new AbortController().signal
      )
      if (!permit) throw Error('Missing test permit')
      releases.push(turn.retain(permit, () => quota.detachReceipt()))
    }
    const waiting = turn.finish('cancel')
    releases.forEach((release) => release())
    await vi.advanceTimersByTimeAsync(1)
    const report = await waiting
    expect(report.items.map((r) => r.state)).toEqual(['settled', 'settled'])
    expect(await turn.finish('stop')).toEqual(report)
    await vi.advanceTimersByTimeAsync(120000)
    expect(calls).toEqual(['one', 'two'])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('bounds a hung closer independently of the observation budget', async () => {
  vi.useFakeTimers()
  try {
    const t = new TurnClose('hung')
    t.retain('p', () => () => new Promise(() => {}))()
    const peek = t.finish('cancel', 3)
    await vi.advanceTimersByTimeAsync(4)
    expect((await peek).outstanding).toBe(1)
    await vi.advanceTimersByTimeAsync(8000)
    expect(await t.done).toEqual({ turnId: 'hung', outstanding: 0, items: [{ state: 'unknown', reason: 'deadline' }] })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
it('rechecks pending with the same permit and no heartbeat', async () => {
  vi.useFakeTimers()
  try {
    const calls: string[] = []
    const quota = new ModelDailyQuotaTurn('http://127.0.0.1/v1', 'mock', async (_, init) => {
      const payload = JSON.parse(String(init?.body))
      calls.push(payload.permit)
      return Response.json({
        success: true,
        data: {
          model: 'mock',
          date: '2026-12-26',
          current_date: '2026-12-26',
          limit: 10000,
          used: 2020,
          pending: calls.length === 1,
          exhausted: false,
          extra_allowed: false
        }
      })
    })
    const permit = await quota.getPermit(new Headers({ Authorization: 'Bearer fake' }), new AbortController().signal)
    if (!permit) throw Error('Missing test permit')
    const t = new TurnClose('pending')
    t.retain(permit, () => quota.detachReceipt())()
    const done = t.finish('success')
    await vi.advanceTimersByTimeAsync(120000)
    expect((await done).items[0].state).toBe('settled')
    expect(calls).toEqual([permit, permit])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
