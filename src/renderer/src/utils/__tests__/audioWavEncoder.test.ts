import { describe, expect, it } from 'vitest'

import { downsampleTo16kHz, encodePcm16Wav, uint8ArrayToBase64, VOICE_TARGET_SAMPLE_RATE } from '../audioWavEncoder'

describe('audioWavEncoder', () => {
  it('downsamples 48kHz audio to 16kHz with 1/3 length', () => {
    const input = new Float32Array(480)
    for (let i = 0; i < input.length; i++) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000)
    }
    const out = downsampleTo16kHz(input, 48000)
    expect(out.length).toBe(160)
  })

  it('encodes valid 16kHz 16-bit mono PCM WAV header and clamped samples', () => {
    const chunkA = new Float32Array([0, 0.5, -0.5, 1.5, -1.5])
    const chunkB = new Float32Array([0.25, -0.25])
    const wav = encodePcm16Wav([chunkA, chunkB], VOICE_TARGET_SAMPLE_RATE)
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)

    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE')
    expect(String.fromCharCode(...wav.slice(12, 16))).toBe('fmt ')
    expect(view.getUint16(20, true)).toBe(1) // PCM
    expect(view.getUint16(22, true)).toBe(1) // Mono
    expect(view.getUint32(24, true)).toBe(16000) // Sample rate
    expect(view.getUint16(34, true)).toBe(16) // Bits per sample
    expect(String.fromCharCode(...wav.slice(36, 40))).toBe('data')
    expect(view.getUint32(40, true)).toBe(14) // 7 samples * 2 bytes
    expect(wav.byteLength).toBe(44 + 14)

    // Clamping check: +1.5 -> 32767, -1.5 -> -32768
    expect(view.getInt16(44 + 3 * 2, true)).toBe(32767)
    expect(view.getInt16(44 + 4 * 2, true)).toBe(-32768)

    const b64 = uint8ArrayToBase64(wav)
    expect(Buffer.from(b64, 'base64').equals(Buffer.from(wav))).toBe(true)
  })
})
