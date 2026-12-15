import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { resolveManagedVoiceGateway, useVoiceRecorder } from '../useVoiceRecorder'

vi.mock('@renderer/store', () => ({
  default: { getState: () => ({ llm: { providers: [{ apiHost: 'https://zenai.925636.xyz', apiKey: 'test' }] } }) }
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
function setup() {
  const stop = vi.fn()
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream
  let resolve!: (value: MediaStream) => void
  const getUserMedia = vi.fn(
    () =>
      new Promise<MediaStream>((r) => {
        resolve = r
      })
  )
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('toast', { error: vi.fn() })
  const permission = vi.fn().mockResolvedValue('granted')
  vi.stubGlobal('api', { audio: { requestMicrophonePermission: permission } })
  const hook = renderHook(() => useVoiceRecorder({ onTranscribed: vi.fn() }))
  return { hook, stop, finish: () => resolve(stream), getUserMedia, permission }
}
it('never picks an arbitrary new-api gateway', () => {
  expect(
    resolveManagedVoiceGateway([{ type: 'new-api', apiHost: 'https://example.org', apiKey: 'test' }] as Parameters<
      typeof resolveManagedVoiceGateway
    >[0])
  ).toBeNull()
})
it('serializes starts and stops a late stream after unmount', async () => {
  const { hook, stop, finish, getUserMedia, permission } = setup()
  let work!: Promise<void>
  await act(async () => {
    work = hook.result.current.startRecording()
    await hook.result.current.startRecording()
  })
  expect(hook.result.current.status).toBe('starting')
  expect(permission).toHaveBeenCalledOnce()
  expect(getUserMedia).toHaveBeenCalledOnce()
  hook.unmount()
  finish()
  await work
  expect(stop).toHaveBeenCalledOnce()
})
it('closes the audio context and tracks if initialization fails', async () => {
  const { hook, stop, finish } = setup()
  const close = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal(
    'AudioContext',
    class {
      close = close
      createMediaStreamSource() {
        throw new Error('setup failed')
      }
    }
  )
  await act(async () => {
    const work = hook.result.current.startRecording()
    await Promise.resolve()
    finish()
    await work
  })
  expect(stop).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(hook.result.current.status).toBe('idle')
  hook.unmount()
})
