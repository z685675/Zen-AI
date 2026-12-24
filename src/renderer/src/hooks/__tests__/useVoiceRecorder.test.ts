import type { AudioStreamClientEvent } from '@shared/managedAudio'
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  clearStreamingUnavailableCacheForTest,
  resolveManagedVoiceGateway,
  useVoiceRecorder
} from '../useVoiceRecorder'

vi.mock('@renderer/store', () => ({
  default: { getState: () => ({ llm: { providers: [{ apiHost: 'https://zenai.925636.xyz', apiKey: 'sk-test-key' }] } }) }
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }))

afterEach(() => {
  clearStreamingUnavailableCacheForTest()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function createAudioTestHarness() {
  const stopTrack = vi.fn()
  const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream
  const getUserMedia = vi.fn().mockResolvedValue(stream)

  let audioProcessHandler: ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null =
    null
  const closeContext = vi.fn().mockResolvedValue(undefined)

  class MockAudioContext {
    sampleRate = 16000
    state = 'running'
    close = closeContext
    resume = vi.fn().mockResolvedValue(undefined)
    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() }
    }
    createAnalyser() {
      return {
        fftSize: 128,
        smoothingTimeConstant: 0.72,
        frequencyBinCount: 64,
        getByteFrequencyData: vi.fn(),
        connect: vi.fn(),
        disconnect: vi.fn()
      }
    }
    createGain() {
      return { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }
    }
    createScriptProcessor() {
      const node = {
        set onaudioprocess(fn: typeof audioProcessHandler) {
          audioProcessHandler = fn
        },
        get onaudioprocess() {
          return audioProcessHandler
        },
        connect: vi.fn(),
        disconnect: vi.fn()
      }
      return node
    }
  }

  let streamListener: ((ev: AudioStreamClientEvent) => void) | null = null
  const startStream = vi.fn().mockImplementation(async (req: { sessionId: string }) => ({
    ok: true as const,
    sessionId: req.sessionId
  }))
  const sendStreamChunk = vi.fn()
  const stopStream = vi.fn().mockResolvedValue(true)
  const cancelStream = vi.fn().mockResolvedValue(true)
  const onStreamEvent = vi.fn().mockImplementation((cb: (ev: AudioStreamClientEvent) => void) => {
    streamListener = cb
    return () => {
      if (streamListener === cb) streamListener = null
    }
  })
  const transcribe = vi.fn().mockResolvedValue({ status: 'ok' as const, text: '完整兜底文本' })
  const cancelTranscribe = vi.fn().mockResolvedValue(true)
  const requestMicrophonePermission = vi.fn().mockResolvedValue('granted')

  const toast = { error: vi.fn(), info: vi.fn(), warning: vi.fn(), success: vi.fn() }

  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('AudioContext', MockAudioContext)
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('toast', toast)
  vi.stubGlobal('api', {
    audio: {
      requestMicrophonePermission,
      startStream,
      sendStreamChunk,
      stopStream,
      cancelStream,
      onStreamEvent,
      transcribe,
      cancelTranscribe
    }
  })

  const emitAudioSamples = (count = 1600, amplitude = 0.25) => {
    const samples = new Float32Array(count)
    for (let i = 0; i < count; i++) samples[i] = i % 2 === 0 ? amplitude : -amplitude
    audioProcessHandler?.({
      inputBuffer: { getChannelData: () => samples }
    })
  }

  const emitStreamEvent = (ev: AudioStreamClientEvent) => {
    streamListener?.(ev)
  }

  return {
    stopTrack,
    closeContext,
    getUserMedia,
    requestMicrophonePermission,
    startStream,
    sendStreamChunk,
    stopStream,
    cancelStream,
    onStreamEvent,
    transcribe,
    cancelTranscribe,
    toast,
    emitAudioSamples,
    emitStreamEvent
  }
}

describe('useVoiceRecorder', () => {
  it('never picks an arbitrary new-api gateway', () => {
    expect(
      resolveManagedVoiceGateway([{ type: 'new-api', apiHost: 'https://example.org', apiKey: 'test' }] as Parameters<
        typeof resolveManagedVoiceGateway
      >[0])
    ).toBeNull()
  })

  it('serializes starts and stops a late stream after unmount', async () => {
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
    vi.stubGlobal('toast', { error: vi.fn(), info: vi.fn(), warning: vi.fn() })
    const permission = vi.fn().mockResolvedValue('granted')
    vi.stubGlobal('api', { audio: { requestMicrophonePermission: permission } })

    const hook = renderHook(() => useVoiceRecorder({ onTranscribed: vi.fn() }))
    let work!: Promise<void>
    await act(async () => {
      work = hook.result.current.startRecording()
      await hook.result.current.startRecording()
    })
    expect(hook.result.current.status).toBe('starting')
    expect(permission).toHaveBeenCalledOnce()
    expect(getUserMedia).toHaveBeenCalledOnce()
    hook.unmount()
    resolve(stream)
    await work
    expect(stop).toHaveBeenCalledOnce()
  })

  it('closes the audio context and tracks if initialization fails', async () => {
    const stop = vi.fn()
    const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) } })
    vi.stubGlobal('toast', { error: vi.fn(), info: vi.fn(), warning: vi.fn() })
    vi.stubGlobal('api', { audio: { requestMicrophonePermission: vi.fn().mockResolvedValue('granted') } })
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

    const hook = renderHook(() => useVoiceRecorder({ onTranscribed: vi.fn() }))
    await act(async () => {
      await hook.result.current.startRecording()
    })
    expect(stop).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(hook.result.current.status).toBe('idle')
    hook.unmount()
  })

  it('runs full streaming lifecycle: starting -> capturing -> streaming -> partial/final -> stop -> done single commit', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    const onTranscribed = vi.fn()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    await act(async () => {
      await hook.result.current.startRecording()
    })
    // Before first audio sample, status MUST remain 'starting'
    expect(hook.result.current.status).toBe('starting')
    expect(h.startStream).toHaveBeenCalledOnce()
    const sid = h.startStream.mock.calls[0][0].sessionId as string

    // First audio sample transitions starting -> capturing
    act(() => {
      h.emitAudioSamples(1600)
    })
    expect(hook.result.current.status).toBe('capturing')

    // Gateway ready transitions capturing -> streaming and flushes pre-ready buffered frame
    act(() => {
      h.emitStreamEvent({ sessionId: sid, type: 'ready', maxDurationSeconds: 60 })
    })
    expect(hook.result.current.status).toBe('streaming')
    expect(h.sendStreamChunk).toHaveBeenCalledTimes(1)

    // Partial & final updates
    act(() => {
      h.emitStreamEvent({
        sessionId: sid,
        type: 'partial',
        sentence: { sentence_id: 1, revision: 1, text: '你好', is_final: false }
      })
      vi.advanceTimersByTime(70)
    })
    expect(hook.result.current.interimText).toBe('你好')
    expect(onTranscribed).not.toHaveBeenCalled()

    act(() => {
      h.emitStreamEvent({
        sessionId: sid,
        type: 'final',
        sentence: { sentence_id: 1, revision: 2, text: '你好世界', is_final: true }
      })
    })
    expect(hook.result.current.confirmedText).toBe('你好世界')
    expect(hook.result.current.interimText).toBe('')
    expect(onTranscribed).not.toHaveBeenCalled()

    // Advance past MIN_RECORDING_MS and push a <100ms tail chunk, then stop
    act(() => {
      vi.advanceTimersByTime(500)
      h.emitAudioSamples(400)
    })

    await act(async () => {
      await hook.result.current.stopAndTranscribe()
    })
    expect(hook.result.current.status).toBe('finalizing')
    // Tail frame sent before stopStream
    expect(h.sendStreamChunk).toHaveBeenCalledTimes(2)
    expect(h.stopStream).toHaveBeenCalledWith({ sessionId: sid })

    // Gateway done commits once with authoritative text
    act(() => {
      h.emitStreamEvent({ sessionId: sid, type: 'done', text: '你好世界！', complete: true, durationMs: 600 })
    })
    expect(onTranscribed).toHaveBeenCalledExactlyOnceWith('你好世界！')
    expect(hook.result.current.status).toBe('idle')
    expect(h.transcribe).not.toHaveBeenCalled()
  })

  it('switches to fallbackRecording after 6s handshake timeout and falls back to full WAV HTTP transcribe on stop', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    const onTranscribed = vi.fn()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid = h.startStream.mock.calls[0][0].sessionId as string
    act(() => {
      h.emitAudioSamples(1600)
    })
    expect(hook.result.current.status).toBe('capturing')

    // 6s handshake budget expires -> cancels stream handshake and enters fallbackRecording without stopping mic
    act(() => {
      vi.advanceTimersByTime(6000)
    })
    expect(hook.result.current.status).toBe('fallbackRecording')
    expect(h.cancelStream).toHaveBeenCalledWith({ sessionId: sid })
    expect(h.stopTrack).not.toHaveBeenCalled()

    await act(async () => {
      await hook.result.current.stopAndTranscribe()
    })
    expect(h.transcribe).toHaveBeenCalledOnce()
    expect(onTranscribed).toHaveBeenCalledExactlyOnceWith('完整兜底文本')
    expect(hook.result.current.status).toBe('idle')
  })

  it('triggers full WAV HTTP fallback when stream disconnects mid-session or done.complete is false', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    const onTranscribed = vi.fn()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid = h.startStream.mock.calls[0][0].sessionId as string
    act(() => {
      h.emitAudioSamples(1600)
      h.emitStreamEvent({ sessionId: sid, type: 'ready', maxDurationSeconds: 60 })
      vi.advanceTimersByTime(500)
    })
    await act(async () => {
      await hook.result.current.stopAndTranscribe()
    })
    expect(hook.result.current.status).toBe('finalizing')

    // Incomplete done triggers full WAV HTTP fallback
    await act(async () => {
      h.emitStreamEvent({ sessionId: sid, type: 'done', text: '半截', complete: false, durationMs: 500 })
      await Promise.resolve()
    })
    expect(h.transcribe).toHaveBeenCalledOnce()
    expect(onTranscribed).toHaveBeenCalledExactlyOnceWith('完整兜底文本')
    expect(hook.result.current.status).toBe('idle')
  })

  it('caches audio_stream_disabled for 5 minutes but NEVER caches 429/401', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed: vi.fn() }))

    // 1. 429 (cacheUnavailable: false) must NOT be cached
    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid1 = h.startStream.mock.calls[0][0].sessionId as string
    act(() => {
      h.emitStreamEvent({
        sessionId: sid1,
        type: 'error',
        code: 'rate_limit_exceeded',
        httpStatus: 429,
        cacheUnavailable: false,
        fallbackEligible: true
      })
      hook.result.current.cancelRecording()
    })

    // Next start MUST still attempt startStream
    await act(async () => {
      await hook.result.current.startRecording()
    })
    expect(h.startStream).toHaveBeenCalledTimes(2)
    const sid2 = h.startStream.mock.calls[1][0].sessionId as string

    // 2. audio_stream_disabled (cacheUnavailable: true) IS cached for 5 min
    act(() => {
      h.emitStreamEvent({
        sessionId: sid2,
        type: 'error',
        code: 'audio_stream_disabled',
        httpStatus: 503,
        cacheUnavailable: true,
        fallbackEligible: true
      })
      hook.result.current.cancelRecording()
    })

    await act(async () => {
      await hook.result.current.startRecording()
    })
    // Did NOT call startStream again while cached
    expect(h.startStream).toHaveBeenCalledTimes(2)
    act(() => {
      h.emitAudioSamples(1600)
    })
    expect(hook.result.current.status).toBe('fallbackRecording')
    act(() => {
      hook.result.current.cancelRecording()
    })

    // After 5 minutes TTL expires, startStream is attempted again
    act(() => {
      vi.advanceTimersByTime(5 * 60_000 + 100)
    })
    await act(async () => {
      await hook.result.current.startRecording()
    })
    expect(h.startStream).toHaveBeenCalledTimes(3)
    act(() => {
      hook.result.current.cancelRecording()
    })
  })

  it('supports cancel in starting, finalizing, and httpTranscribing without triggering fallback or mutating draft', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    const onTranscribed = vi.fn()

    // Hang HTTP transcribe so we can cancel while in httpTranscribing
    let resolveHttp!: (v: { status: 'cancelled' }) => void
    h.transcribe.mockImplementation(
      () =>
        new Promise((r) => {
          resolveHttp = r
        })
    )

    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    // 1. Cancel during starting
    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid1 = h.startStream.mock.calls[0][0].sessionId as string
    act(() => {
      hook.result.current.cancelRecording()
    })
    expect(hook.result.current.status).toBe('idle')
    expect(h.cancelStream).toHaveBeenCalledWith({ sessionId: sid1 })

    // 2. Cancel during finalizing
    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid2 = h.startStream.mock.calls[1][0].sessionId as string
    act(() => {
      h.emitAudioSamples(1600)
      h.emitStreamEvent({ sessionId: sid2, type: 'ready', maxDurationSeconds: 60 })
      vi.advanceTimersByTime(500)
    })
    await act(async () => {
      await hook.result.current.stopAndTranscribe()
    })
    expect(hook.result.current.status).toBe('finalizing')
    act(() => {
      hook.result.current.cancelRecording()
    })
    expect(hook.result.current.status).toBe('idle')
    expect(h.cancelStream).toHaveBeenCalledWith({ sessionId: sid2 })

    // 3. Cancel during httpTranscribing calls cancelTranscribe with requestId
    await act(async () => {
      await hook.result.current.startRecording()
    })
    act(() => {
      h.emitAudioSamples(1600)
      vi.advanceTimersByTime(6000) // fallbackRecording
    })
    await act(async () => {
      void hook.result.current.stopAndTranscribe()
      await Promise.resolve()
    })
    expect(hook.result.current.status).toBe('httpTranscribing')
    const reqId = h.transcribe.mock.calls[0][0].requestId as string
    expect(reqId).toBeTruthy()
    act(() => {
      hook.result.current.cancelRecording()
    })
    expect(hook.result.current.status).toBe('idle')
    expect(h.cancelTranscribe).toHaveBeenCalledWith(reqId)
    resolveHttp({ status: 'cancelled' })
    expect(onTranscribed).not.toHaveBeenCalled()
  })

  it('preserves confirmed partial text when both streaming and HTTP fallback fail without auto-overwriting draft', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    h.transcribe.mockResolvedValue({ status: 'unavailable', message: 'offline' })
    const onTranscribed = vi.fn()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid = h.startStream.mock.calls[0][0].sessionId as string
    act(() => {
      h.emitAudioSamples(1600)
      h.emitStreamEvent({ sessionId: sid, type: 'ready', maxDurationSeconds: 60 })
      h.emitStreamEvent({
        sessionId: sid,
        type: 'final',
        sentence: { sentence_id: 1, revision: 1, text: '已确认半句', is_final: true }
      })
      vi.advanceTimersByTime(500)
    })
    await act(async () => {
      await hook.result.current.stopAndTranscribe()
    })
    await act(async () => {
      h.emitStreamEvent({ sessionId: sid, type: 'done', text: '已确认半句', complete: false, durationMs: 500 })
      await Promise.resolve()
    })

    // Must NOT auto-write to draft; exposes preservedPartialText for explicit user choice
    expect(onTranscribed).not.toHaveBeenCalled()
    expect(hook.result.current.preservedPartialText).toBe('已确认半句')

    act(() => {
      hook.result.current.acceptPreservedPartial()
    })
    expect(onTranscribed).toHaveBeenCalledExactlyOnceWith('已确认半句')
    expect(hook.result.current.preservedPartialText).toBeNull()
  })

  it('stops microphone immediately on server audio_stream_timeout without falling back to HTTP', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    const onTranscribed = vi.fn()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid = h.startStream.mock.calls[0][0].sessionId as string
    act(() => {
      h.emitAudioSamples(1600)
      h.emitStreamEvent({ sessionId: sid, type: 'ready', maxDurationSeconds: 60 })
      h.emitStreamEvent({
        sessionId: sid,
        type: 'final',
        sentence: { sentence_id: 1, revision: 1, text: '你好世界', is_final: true }
      })
      h.emitStreamEvent({
        sessionId: sid,
        type: 'error',
        code: 'audio_stream_timeout',
        message: 'Continuous silence timeout exceeded',
        fallbackEligible: false
      })
    })

    expect(hook.result.current.status).toBe('idle')
    expect(h.stopTrack).toHaveBeenCalled()
    expect(h.transcribe).not.toHaveBeenCalled()
    expect(onTranscribed).toHaveBeenCalledExactlyOnceWith('你好世界')
  })

  it('auto-cancels pure silence after 15s locally with zero HTTP fallback calls', async () => {
    vi.useFakeTimers()
    const h = createAudioTestHarness()
    const onTranscribed = vi.fn()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    await act(async () => {
      await hook.result.current.startRecording()
    })
    act(() => {
      // Emit zero-amplitude silence frames over 15+ seconds
      h.emitAudioSamples(1600, 0)
      vi.advanceTimersByTime(15_100)
      h.emitAudioSamples(1600, 0)
    })

    expect(hook.result.current.status).toBe('idle')
    expect(h.stopTrack).toHaveBeenCalled()
    expect(h.transcribe).not.toHaveBeenCalled()
    expect(onTranscribed).not.toHaveBeenCalled()
  })

  it('auto-polishes utterances >= 10 chars and passes rawText metadata for one-click undo', async () => {
    const h = createAudioTestHarness()
    const polishMock = vi.fn().mockResolvedValue({
      status: 'ok',
      text: '后天下午三点我们开会讨论新功能方案。',
      polished: true,
      model: 'glm-4-flash-250414',
      durationMs: 420
    })
    ;(window.api.audio as unknown as { polish?: typeof polishMock }).polish = polishMock

    const onTranscribed = vi.fn()
    const hook = renderHook(() => useVoiceRecorder({ onTranscribed }))

    await act(async () => {
      await hook.result.current.startRecording()
    })
    const sid = h.startStream.mock.calls[0][0].sessionId as string
    const rawUtterance = '那个就是明天不对后天下午三点我们开会讨论新功能方案'

    await act(async () => {
      h.emitAudioSamples(1600)
      h.emitStreamEvent({ sessionId: sid, type: 'ready', maxDurationSeconds: 60 })
      h.emitStreamEvent({
        sessionId: sid,
        type: 'done',
        text: rawUtterance,
        complete: true,
        durationMs: 2500
      })
      await Promise.resolve()
    })

    expect(polishMock).toHaveBeenCalledOnce()
    expect(onTranscribed).toHaveBeenCalledExactlyOnceWith('后天下午三点我们开会讨论新功能方案。', {
      rawText: rawUtterance,
      polished: true
    })
    expect(hook.result.current.isPolishing).toBe(false)
    expect(hook.result.current.isActive).toBe(false)
  })
})
