import { describe, expect, it } from 'vitest'

import {
  AUDIO_STREAM_BYTES_PER_SECOND,
  AUDIO_STREAM_DEFAULT_FRAME_BYTES,
  PcmFrameBuffer,
  PcmResampler,
  commitLiveSpan,
  createInitialTranscriptState,
  createInitialVoiceSessionState,
  encodePcm16FramesToWav,
  getDisplayTranscript,
  reduceTranscriptEvent,
  renderLiveSpan,
  transitionVoiceSession,
  type VoiceAnchor
} from '../index'

describe('@shared/audio PcmResampler', () => {
  it('downsamples 48kHz and 44.1kHz arbitrary block sizes to 16kHz without duration drift or clicks', () => {
    for (const rate of [48_000, 44_100, 16_000]) {
      const resampler = new PcmResampler(rate, 16_000)
      const totalIn = rate // 1.0 second of 440 Hz sine wave
      const fullWave = new Float32Array(totalIn)
      for (let i = 0; i < totalIn; i++) {
        fullWave[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / rate)
      }

      const chunks: Int16Array[] = []
      const blockSizes = [128, 377, 1024, 513, 2048]
      let offset = 0
      let b = 0
      while (offset < fullWave.length) {
        const size = Math.min(blockSizes[b++ % blockSizes.length], fullWave.length - offset)
        const out = resampler.process(fullWave.subarray(offset, offset + size))
        if (out.length > 0) chunks.push(out)
        offset += size
      }
      const tail = resampler.flush()
      if (tail.length > 0) chunks.push(tail)

      const totalOut = chunks.reduce((sum, c) => sum + c.length, 0)
      expect(totalOut).toBe(resampler.getTotalOutputSamples())
      // Within 0.5% of 16,000 samples (no drift)
      expect(Math.abs(totalOut - 16_000)).toBeLessThanOrEqual(80)

      // Verify smooth continuity across chunks (no NaN / wild spikes beyond sine amplitude + margin)
      let maxAbs = 0
      for (const c of chunks) {
        for (let i = 0; i < c.length; i++) {
          const a = Math.abs(c[i])
          if (a > maxAbs) maxAbs = a
        }
      }
      expect(maxAbs).toBeGreaterThan(10_000)
      expect(maxAbs).toBeLessThan(20_000)
    }
  })

  it('attenuates high-frequency energy above 8kHz Nyquist when downsampling 48kHz -> 16kHz', () => {
    const resampler = new PcmResampler(48_000, 16_000)
    // 14 kHz tone is above 8 kHz Nyquist of 16 kHz output
    const input = new Float32Array(4800)
    for (let i = 0; i < input.length; i++) {
      input[i] = 0.8 * Math.sin((2 * Math.PI * 14_000 * i) / 48_000)
    }
    const out = resampler.process(input)
    let sumSq = 0
    for (let i = 32; i < out.length - 32; i++) {
      sumSq += out[i] * out[i]
    }
    const rms = Math.sqrt(sumSq / Math.max(1, out.length - 64))
    // 0.8 full-scale sine has RMS ~18500; anti-aliased 14kHz should be strongly attenuated
    expect(rms).toBeLessThan(2500)
  })
})

describe('@shared/audio PcmFrameBuffer & WAV encoding', () => {
  it('maintains single FIFO send order across pre-ready backlog and live frames with token-bucket catch-up', () => {
    const buf = new PcmFrameBuffer({
      maxDurationSeconds: 10,
      catchupBytesPerSec: 48_000, // 1.5x realtime
      burstBytes: 9_600 // 3 frames initial burst
    })

    // Push 10 frames (1 second = 32,000 bytes) before ready
    const pcm1s = new Int16Array(16_000).fill(1000)
    const { emitted, capped } = buf.pushSamples(pcm1s)
    expect(capped).toBe(false)
    expect(emitted).toHaveLength(10)
    expect(emitted[0].seq).toBe(1)
    expect(emitted[9].seq).toBe(10)

    // At t=0, only burstBytes (3 frames) can drain immediately — never dumps all 10 frames at once
    const batch1 = buf.drainSendable(0)
    expect(batch1.map((f) => f.seq)).toEqual([1, 2, 3])
    expect(buf.getNextSendSeq()).toBe(4)

    // Push 2 new live frames while backlog still exists
    buf.pushSamples(new Int16Array(3_200).fill(2000))
    // Advance 100ms -> 4800 bytes refilled -> 1 frame (3200 B) sendable, MUST be seq=4 (no jumping ahead!)
    const batch2 = buf.drainSendable(100)
    expect(batch2.map((f) => f.seq)).toEqual([4])

    // Advance 2000ms -> remaining frames drain in strict FIFO order 5..12
    const rest: number[] = []
    let t = 200
    while (buf.getUnsentCount() > 0) {
      for (const f of buf.drainSendable(t)) rest.push(f.seq)
      t += 200
    }
    expect(rest).toEqual([5, 6, 7, 8, 9, 10, 11, 12])
  })

  it('flushes trailing <100ms tail frame and encodes valid 16kHz mono PCM16 WAV without resampling', () => {
    const buf = new PcmFrameBuffer({ maxDurationSeconds: 5 })
    // 1.5 frames = 2400 samples = 4800 bytes
    const samples = new Int16Array(2400)
    for (let i = 0; i < samples.length; i++) samples[i] = i % 1000
    buf.pushSamples(samples)
    expect(buf.getAllFrames()).toHaveLength(1)
    expect(buf.getAllFrames()[0].pcm.byteLength).toBe(AUDIO_STREAM_DEFAULT_FRAME_BYTES)

    const tail = buf.flushTail()
    expect(tail).not.toBeNull()
    expect(tail!.seq).toBe(2)
    expect(tail!.pcm.byteLength).toBe(1600)

    const wav = encodePcm16FramesToWav(buf.getAllFrames(), 16_000)
    expect(wav.byteLength).toBe(44 + 4800)
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe('WAVE')
    expect(view.getUint16(20, true)).toBe(1) // PCM
    expect(view.getUint16(22, true)).toBe(1) // mono
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint32(40, true)).toBe(4800)
  })

  it('enforces maxDurationSeconds cap cleanly', () => {
    const buf = new PcmFrameBuffer({ maxDurationSeconds: 2 })
    const res = buf.pushPcmBytes(new Uint8Array(AUDIO_STREAM_BYTES_PER_SECOND * 3))
    expect(res.capped).toBe(true)
    expect(buf.isCapped()).toBe(true)
    expect(buf.getTotalBytes()).toBe(AUDIO_STREAM_BYTES_PER_SECOND * 2)
  })
})

describe('@shared/audio transcriptReducer', () => {
  it('orders sentences by sentence_id, protects repeated identical text, ignores late partials/dup finals, and uses authoritative done.text', () => {
    let state = createInitialTranscriptState()

    state = reduceTranscriptEvent(state, {
      type: 'partial',
      sentence: { sentence_id: 1, revision: 1, text: '好', is_final: false }
    })
    expect(getDisplayTranscript(state)).toEqual({ confirmedText: '', interimText: '好', fullText: '好' })

    state = reduceTranscriptEvent(state, {
      type: 'final',
      sentence: { sentence_id: 1, revision: 2, text: '好的', is_final: true }
    })
    // Late partial for finalized sentence 1 must be ignored
    state = reduceTranscriptEvent(state, {
      type: 'partial',
      sentence: { sentence_id: 1, revision: 3, text: '好', is_final: false }
    })
    // Duplicate final for sentence 1 must be ignored
    state = reduceTranscriptEvent(state, {
      type: 'final',
      sentence: { sentence_id: 1, revision: 4, text: '好的', is_final: true }
    })
    // Second distinct sentence with identical text "好的" MUST be preserved!
    state = reduceTranscriptEvent(state, {
      type: 'final',
      sentence: { sentence_id: 2, revision: 1, text: '好的', is_final: true }
    })
    expect(getDisplayTranscript(state)).toEqual({ confirmedText: '好的好的', interimText: '', fullText: '好的好的' })

    // Authoritative done.text overrides on complete=true
    state = reduceTranscriptEvent(state, {
      type: 'done',
      text: '好的，好的。',
      complete: true,
      duration_ms: 2100
    })
    expect(state.isComplete).toBe(true)
    expect(getDisplayTranscript(state).fullText).toBe('好的，好的。')
  })
})

describe('@shared/audio voiceSessionMachine', () => {
  it('follows starting -> capturing -> streaming -> finalizing -> completed lifecycle', () => {
    let s = createInitialVoiceSessionState()
    s = transitionVoiceSession(s, { type: 'BEGIN_START', sessionId: 'sess-1' })
    expect(s.phase).toBe('starting')
    // Must not enter streaming before first audio sample
    s = transitionVoiceSession(s, { type: 'STREAM_READY' })
    expect(s.phase).toBe('starting')
    expect(s.streamReady).toBe(true)

    s = transitionVoiceSession(s, { type: 'FIRST_AUDIO_SAMPLE' })
    expect(s.phase).toBe('streaming')

    s = transitionVoiceSession(s, { type: 'STOP', hasAudio: true })
    expect(s.phase).toBe('finalizing')

    s = transitionVoiceSession(s, { type: 'STREAM_DONE', text: 'hello', complete: true })
    expect(s.phase).toBe('completed')
    expect(s.finalText).toBe('hello')
  })

  it('switches to fallbackRecording on 6s handshake timeout and triggers full WAV fallback on incomplete done', () => {
    let s = createInitialVoiceSessionState()
    s = transitionVoiceSession(s, { type: 'BEGIN_START', sessionId: 'sess-2' })
    s = transitionVoiceSession(s, { type: 'FIRST_AUDIO_SAMPLE' })
    expect(s.phase).toBe('capturing')

    s = transitionVoiceSession(s, { type: 'HANDSHAKE_TIMEOUT' })
    expect(s.phase).toBe('fallbackRecording')
    expect(s.usedFallback).toBe(true)

    s = transitionVoiceSession(s, { type: 'STOP', hasAudio: true })
    expect(s.phase).toBe('httpTranscribing')
    expect(s.needsHttpFallback).toBe(true)

    // Incomplete stream done also triggers HTTP fallback
    let s2 = createInitialVoiceSessionState()
    s2 = transitionVoiceSession(s2, { type: 'BEGIN_START', sessionId: 'sess-3' })
    s2 = transitionVoiceSession(s2, { type: 'FIRST_AUDIO_SAMPLE' })
    s2 = transitionVoiceSession(s2, { type: 'STREAM_READY' })
    s2 = transitionVoiceSession(s2, { type: 'STOP', hasAudio: true })
    s2 = transitionVoiceSession(s2, { type: 'STREAM_DONE', text: 'partial', complete: false })
    expect(s2.phase).toBe('httpTranscribing')
    expect(s2.needsHttpFallback).toBe(true)
  })

  it('never falls back to HTTP on cancel, permission_denied, or security_policy', () => {
    for (const reason of ['permission_denied', 'security_policy'] as const) {
      let s = createInitialVoiceSessionState()
      s = transitionVoiceSession(s, { type: 'BEGIN_START', sessionId: 'sess-deny' })
      s = transitionVoiceSession(s, { type: 'STREAM_FAILED', reason })
      expect(s.phase).toBe('idle')
      expect(s.needsHttpFallback).toBe(false)
      expect(s.errorReason).toBe(reason)
    }

    let c = createInitialVoiceSessionState()
    c = transitionVoiceSession(c, { type: 'BEGIN_START', sessionId: 'sess-cancel' })
    c = transitionVoiceSession(c, { type: 'FIRST_AUDIO_SAMPLE' })
    c = transitionVoiceSession(c, { type: 'STOP', hasAudio: true })
    expect(c.phase).toBe('httpTranscribing')
    c = transitionVoiceSession(c, { type: 'CANCEL' })
    expect(c.phase).toBe('cancelling')
    expect(c.needsHttpFallback).toBe(false)
    c = transitionVoiceSession(c, { type: 'CANCEL_COMPLETE' })
    expect(c.phase).toBe('idle')
  })
})

describe('@shared/audio liveSpan', () => {
  it('renders transient overlay at selection anchor and commits once only when contextId matches', () => {
    const anchor: VoiceAnchor = {
      contextId: 'topic-42',
      draftRevision: 3,
      originalText: 'Hello [replace] world',
      selectionStart: 6,
      selectionEnd: 15,
      selectionDirection: 'forward'
    }

    const rendered = renderLiveSpan(anchor, '实时', '语音')
    expect(rendered.displayText).toBe('Hello 实时语音 world')
    expect(rendered.confirmedStart).toBe(6)
    expect(rendered.confirmedEnd).toBe(8)
    expect(rendered.interimStart).toBe(8)
    expect(rendered.interimEnd).toBe(10)
    expect(rendered.caretPosition).toBe(10)

    const mismatch = commitLiveSpan(anchor, 'topic-99', '实时语音')
    expect(mismatch).toEqual({ committed: false, reason: 'context_mismatch' })

    const ok = commitLiveSpan(anchor, 'topic-42', '实时语音')
    expect(ok).toEqual({
      committed: true,
      nextText: 'Hello 实时语音 world',
      nextCursor: 10
    })
  })
})
