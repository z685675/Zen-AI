export const VOICE_TARGET_SAMPLE_RATE = 16000

/**
 * Downsamples mono float32 PCM samples to 16 kHz using linear interpolation.
 */
export function downsampleTo16kHz(samples: Float32Array, sourceSampleRate: number): Float32Array {
  if (!samples.length || sourceSampleRate <= 0 || sourceSampleRate === VOICE_TARGET_SAMPLE_RATE) {
    return samples
  }
  const ratio = sourceSampleRate / VOICE_TARGET_SAMPLE_RATE
  const targetLength = Math.max(1, Math.round(samples.length / ratio))
  const output = new Float32Array(targetLength)
  for (let i = 0; i < targetLength; i++) {
    const srcIndex = i * ratio
    const low = Math.floor(srcIndex)
    const high = Math.min(low + 1, samples.length - 1)
    const frac = srcIndex - low
    output[i] = samples[low] * (1 - frac) + samples[high] * frac
  }
  return output
}

function writeAscii(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < value.length; i++) {
    view.setUint8(offset + i, value.charCodeAt(i))
  }
}

/**
 * Concatenates Float32 PCM chunks and encodes them into a standard 16 kHz, 16-bit, mono PCM WAV buffer.
 */
export function encodePcm16Wav(chunks: readonly Float32Array[], sourceSampleRate: number): Uint8Array {
  let totalLength = 0
  for (const chunk of chunks) {
    totalLength += chunk.length
  }
  const merged = new Float32Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }

  const resampled = downsampleTo16kHz(merged, sourceSampleRate)
  const dataSize = resampled.length * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // Linear PCM
  view.setUint16(22, 1, true) // Mono
  view.setUint32(24, VOICE_TARGET_SAMPLE_RATE, true)
  view.setUint32(28, VOICE_TARGET_SAMPLE_RATE * 2, true) // Byte rate
  view.setUint16(32, 2, true) // Block align
  view.setUint16(34, 16, true) // Bits per sample
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  let pos = 44
  for (let i = 0; i < resampled.length; i++) {
    const clamped = Math.max(-1, Math.min(1, resampled[i]))
    view.setInt16(pos, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true)
    pos += 2
  }

  return new Uint8Array(buffer)
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return btoa(parts.join(''))
}
