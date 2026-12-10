import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({ register: vi.fn(), unregister: vi.fn(), enabled: true }))
vi.mock('electron', () => ({
  globalShortcut: { register: mocked.register, unregister: mocked.unregister },
  systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'not-determined' }
}))
vi.mock('../ConfigManager', () => ({
  configManager: {
    getDesktopControlEnabled: () => mocked.enabled,
    setDesktopControlEnabled: (value: boolean) => {
      mocked.enabled = value
    }
  }
}))
vi.mock('../cuaDriverRuntime', () => ({ launchCuaDriver: vi.fn(), findCuaDriverBinary: vi.fn() }))

import type { launchCuaDriver } from '../cuaDriverRuntime'
import { CuaDriverService } from '../CuaDriverService'

function harness() {
  const stop = vi.fn(async () => {})
  const callTool = vi.fn<
    (...args: unknown[]) => Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }>
  >(async () => ({ content: [{ type: 'text', text: 'ok' }] }))
  const listTools = vi.fn(async () => ({ tools: [] }))
  const launch = vi.fn<typeof launchCuaDriver>(async () => ({
    client: { callTool, listTools },
    stop
  }))
  const notify = vi.fn()
  const service = new CuaDriverService(launch, () => 'test-driver', notify)
  return { service, launch, callTool, stop, notify }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.enabled = true
  mocked.register.mockReturnValue(true)
})

describe('CuaDriverService', () => {
  it('stays stopped while disabled and does not start on status queries or enable', async () => {
    const { service, launch } = harness()
    await service.setEnabled(false)
    expect(service.getStatus()).toMatchObject({ enabled: false, daemonRunning: false, activeLease: null })
    await expect(service.ensureStarted()).rejects.toThrow('disabled')
    await service.setEnabled(true)
    expect(launch).not.toHaveBeenCalled()
  })

  it('merges concurrent startups of the same generation', async () => {
    const { service, launch } = harness()
    const first = service.ensureStarted()
    const second = service.ensureStarted()
    expect(first).toBe(second)
    expect(await first).toBe(await second)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(service.getStatus()).toMatchObject({ elevated: false, permissions: { canRequestElevation: false } })
    await service.stop()
  })

  it('cleans up after an unexpected exit and lets the next startup replace it', async () => {
    const { service, launch, stop } = harness()
    await service.ensureStarted()
    const oldExit = launch.mock.calls[0][2]
    const revoke = vi.fn()
    service.acquireLease('task-a', revoke)
    oldExit()
    expect(revoke).toHaveBeenCalledOnce()
    expect(service.getActiveLease()).toBeNull()
    await service.ensureStarted()
    expect(launch).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledTimes(1)
    oldExit()
    expect(service.getStatus().daemonRunning).toBe(true)
    await service.stop()
  })

  it('enforces one desktop lease and unregisters only its own emergency hotkey', async () => {
    const { service } = harness()
    const lease = service.acquireLease('task-a')
    expect(lease.ok).toBe(true)
    expect(service.acquireLease('task-a')).toEqual(lease)
    expect(service.acquireLease('task-b')).toMatchObject({ ok: false, code: 'desktop_busy' })
    expect(mocked.register).toHaveBeenCalledExactlyOnceWith('CommandOrControl+Shift+Escape', expect.any(Function))
    await service.releaseLease('task-b')
    expect(mocked.unregister).not.toHaveBeenCalled()
    await service.releaseLease('task-a')
    expect(mocked.unregister).toHaveBeenCalledExactlyOnceWith('CommandOrControl+Shift+Escape')
    expect(service.acquireLease('task-b').ok).toBe(true)
    await service.stop()
  })

  it('reports and releases the Windows fallback emergency shortcut when the default is reserved', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { service } = harness()
    const fallback = 'CommandOrControl+Alt+Shift+Escape'
    try {
      mocked.register.mockReturnValueOnce(false)
      expect(service.acquireLease('task-a').ok).toBe(true)
      expect(service.getStatus().emergencyShortcut).toBe(fallback)
      await service.releaseLease('task-a')
      expect(mocked.unregister).toHaveBeenCalledExactlyOnceWith(fallback)
      expect(service.getStatus().emergencyShortcut).toBeNull()
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('aborts a live call on emergency stop, ends its session and retires the daemon before granting a new lease', async () => {
    const { service, callTool, notify, stop } = harness()
    const revoke = vi.fn()
    service.acquireLease('task-a', revoke)
    const entered = Promise.withResolvers<void>()
    callTool.mockImplementation(async (request, schema, options) => {
      if ((request as { name: string }).name !== 'click') return { content: [{ type: 'text', text: 'ok' }] }
      const signal = (options as { signal: AbortSignal }).signal
      entered.resolve()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    const action = service.callTool('task-a', 'click', { session: 'zen-task-a' }, new AbortController().signal)
    const rejection = expect(action).rejects.toMatchObject({ name: 'AbortError' })
    await entered.promise
    const emergency = service.emergencyStop()
    expect(service.getActiveLease()).toBeNull()
    expect(service.acquireLease('task-b')).toMatchObject({ ok: false, code: 'desktop_busy' })
    await Promise.all([emergency, rejection])
    expect(revoke).toHaveBeenCalledOnce()
    expect(callTool).toHaveBeenLastCalledWith(
      { name: 'end_session', arguments: { session: 'zen-task-a' } },
      expect.anything(),
      { timeout: 250 }
    )
    expect(stop).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ reason: 'emergency-stop' }))
    expect(service.acquireLease('task-b').ok).toBe(true)
    await service.stop()
  })

  it('stops idempotently, ending the active native session once before shutdown', async () => {
    const { service, callTool, stop } = harness()
    service.acquireLease('task-a')
    await service.callTool('task-a', 'list_apps', { session: 'zen-task-a' }, new AbortController().signal)
    const stopping = service.stop()
    expect(service.stop()).toBe(stopping)
    await stopping
    await service.stop()
    expect(stop).toHaveBeenCalledOnce()
    expect(callTool.mock.calls.map(([request]) => (request as { name: string }).name)).toEqual([
      'start_session',
      'list_apps',
      'end_session'
    ])
    expect(callTool.mock.invocationCallOrder.at(-1)).toBeLessThan(stop.mock.invocationCallOrder[0])
    expect(service.getStatus()).toMatchObject({ daemonRunning: false, activeLease: null })
  })

  it.each(['driver refusal', 'timeout'])('retries start_session on the same lease after a %s', async (failure) => {
    const { service, callTool, launch } = harness()
    const call = () => service.callTool('task-a', 'list_apps', { session: 'zen-task-a' }, new AbortController().signal)
    const lease = service.acquireLease('task-a')

    if (failure === 'driver refusal') callTool.mockResolvedValueOnce({ isError: true, content: [] })
    else callTool.mockRejectedValueOnce(new Error('start_session timed out'))

    await expect(call()).rejects.toThrow(failure === 'driver refusal' ? 'could not begin' : 'timed out')
    expect(callTool).toHaveBeenCalledOnce()
    expect(service.acquireLease('task-a')).toEqual(lease)
    await expect(Promise.all([call(), call()])).resolves.toHaveLength(2)
    expect(launch).toHaveBeenCalledOnce()
    expect(callTool.mock.calls.map(([request]) => (request as { name: string }).name)).toEqual([
      'start_session',
      'start_session',
      'list_apps',
      'list_apps'
    ])
    await service.stop()
  })

  it('blocks a replacement lease if native process shutdown cannot be confirmed', async () => {
    const { service, launch, stop } = harness()
    stop.mockRejectedValueOnce(new Error('daemon termination timed out'))
    await service.ensureStarted()
    await expect(service.stop()).rejects.toThrow('daemon termination timed out')
    expect(service.acquireLease('task-b')).toMatchObject({ ok: false, code: 'desktop_busy' })
    await expect(service.ensureStarted()).rejects.toThrow('shutdown could not be confirmed')
    expect(launch).toHaveBeenCalledOnce()

    await service.restart()
    expect(stop).toHaveBeenCalledTimes(2)
    expect(launch).toHaveBeenCalledTimes(2)
    expect(service.getStatus().daemonRunning).toBe(true)
    expect(service.acquireLease('task-b').ok).toBe(true)
    await service.stop()
  })
})
