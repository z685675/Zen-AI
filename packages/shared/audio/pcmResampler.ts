export const DEFAULT_TARGET_SAMPLE_RATE = 16_000

function clampInt16(sample: number): number {
  if (sample >= 1) return 32767
  if (sample <= -1) return -32768
  return sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767)
}

/**
 * Stateful anti-aliasing resampler that converts arbitrary Float32 audio blocks
 * (e.g. 48 kHz / 44.1 kHz / 16 kHz) into a continuous 16 kHz signed 16-bit PCM stream.
 * Maintains fractional phase and filter history across chunk boundaries to avoid clicks and drift.
 */
export class PcmResampler {
  readonly inputSampleRate: number
  readonly outputSampleRate: number
  private readonly ratio: number
  private readonly halfTaps: number
  private readonly cutoff: number
  private history: Float32Array = new Float32Array(0)
  private nextPhase = 0
  private totalInputSamples = 0
  private totalOutputSamples = 0

  constructor(inputSampleRate: number, outputSampleRate = DEFAULT_TARGET_SAMPLE_RATE) {
    if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
      throw new Error(`Invalid inputSampleRate: ${inputSampleRate}`)
    }
    if (!Number.isFinite(outputSampleRate) || outputSampleRate <= 0) {
      throw new Error(`Invalid outputSampleRate: ${outputSampleRate}`)
    }
    this.inputSampleRate = inputSampleRate
    this.outputSampleRate = outputSampleRate
    this.ratio = inputSampleRate / outputSampleRate
    // For downsampling, use a windowed-sinc low-pass filter with cutoff slightly below Nyquist.
    // For 1:1 or upsampling, linear interpolation (halfTaps = 1) is sufficient.
    if (this.ratio > 1) {
      this.halfTaps = Math.max(4, Math.min(24, Math.ceil(this.ratio * 4)))
      this.cutoff = (0.45 * outputSampleRate) / inputSampleRate
    } else {
      this.halfTaps = 1
      this.cutoff = 0.5
    }
  }

  process(input: Float32Array): Int16Array {
    if (input.length === 0) return new Int16Array(0)
    this.totalInputSamples += input.length

    // Exact 1:1 fast path
    if (this.inputSampleRate === this.outputSampleRate) {
      const out = new Int16Array(input.length)
      for (let i = 0; i < input.length; i++) {
        out[i] = clampInt16(input[i])
      }
      this.totalOutputSamples += out.length
      return out
    }

    const combined = new Float32Array(this.history.length + input.length)
    if (this.history.length > 0) {
      combined.set(this.history, 0)
    }
    combined.set(input, this.history.length)

    const limit = combined.length - this.halfTaps
    if (limit <= this.nextPhase) {
      this.history = combined
      return new Int16Array(0)
    }

    const estimatedCount = Math.ceil((limit - this.nextPhase) / this.ratio)
    const out = new Int16Array(estimatedCount)
    let outIdx = 0
    let pos = this.nextPhase

    if (this.ratio > 1) {
      const half = this.halfTaps
      const cutoff = this.cutoff
      while (pos < limit) {
        const center = Math.floor(pos)
        let acc = 0
        let weightSum = 0
        const start = Math.max(0, center - half + 1)
        const end = Math.min(combined.length - 1, center + half)
        for (let i = start; i <= end; i++) {
          const x = i - pos
          const absX = Math.abs(x)
          if (absX >= half) continue
          const window = 0.5 * (1 + Math.cos((Math.PI * x) / half))
          const sinc = absX < 1e-7 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x)
          const w = sinc * window
          acc += combined[i] * w
          weightSum += w
        }
        const sample = weightSum > 1e-9 ? acc / weightSum : combined[center]
        out[outIdx++] = clampInt16(sample)
        pos += this.ratio
      }
    } else {
      while (pos < limit) {
        const idx = Math.floor(pos)
        const frac = pos - idx
        const s0 = combined[idx]
        const s1 = combined[idx + 1] ?? s0
        out[outIdx++] = clampInt16(s0 + (s1 - s0) * frac)
        pos += this.ratio
      }
    }

    const keepFrom = Math.max(0, Math.floor(pos) - this.halfTaps)
    this.history = combined.slice(keepFrom)
    this.nextPhase = pos - keepFrom
    this.totalOutputSamples += outIdx

    return outIdx === out.length ? out : out.subarray(0, outIdx)
  }

  /**
   * Flushes any remaining buffered samples at the end of a recording session.
   */
  flush(): Int16Array {
    if (this.inputSampleRate === this.outputSampleRate || this.history.length === 0) {
      this.history = new Float32Array(0)
      this.nextPhase = 0
      return new Int16Array(0)
    }

    const padded = new Float32Array(this.history.length + this.halfTaps)
    padded.set(this.history, 0)
    // Pad with the last sample value to avoid a sharp step-to-zero click
    const tailVal = this.history[this.history.length - 1] ?? 0
    for (let i = this.history.length; i < padded.length; i++) {
      padded[i] = tailVal
    }

    const outSamples: number[] = []
    let pos = this.nextPhase
    const endPos = this.history.length
    const half = this.halfTaps
    const cutoff = this.cutoff

    while (pos < endPos) {
      const center = Math.floor(pos)
      if (this.ratio > 1) {
        let acc = 0
        let weightSum = 0
        const start = Math.max(0, center - half + 1)
        const end = Math.min(padded.length - 1, center + half)
        for (let i = start; i <= end; i++) {
          const x = i - pos
          const absX = Math.abs(x)
          if (absX >= half) continue
          const window = 0.5 * (1 + Math.cos((Math.PI * x) / half))
          const sinc = absX < 1e-7 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x)
          const w = sinc * window
          acc += padded[i] * w
          weightSum += w
        }
        const sample = weightSum > 1e-9 ? acc / weightSum : padded[center]
        outSamples.push(clampInt16(sample))
      } else {
        const frac = pos - center
        const s0 = padded[center] ?? 0
        const s1 = padded[center + 1] ?? s0
        outSamples.push(clampInt16(s0 + (s1 - s0) * frac))
      }
      pos += this.ratio
    }

    this.history = new Float32Array(0)
    this.nextPhase = 0
    this.totalOutputSamples += outSamples.length
    return Int16Array.from(outSamples)
  }

  reset(): void {
    this.history = new Float32Array(0)
    this.nextPhase = 0
    this.totalInputSamples = 0
    this.totalOutputSamples = 0
  }

  getTotalInputSamples(): number {
    return this.totalInputSamples
  }

  getTotalOutputSamples(): number {
    return this.totalOutputSamples
  }
}

export const AUDIO_SILENCE_RMS_THRESHOLD = 120
export const AUDIO_LOCAL_SILENCE_TIMEOUT_MS = 15_000

export function computePcm16Rms(samples: Int16Array): number {
  if (samples.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]
    sumSq += v * v
  }
  return Math.sqrt(sumSq / samples.length)
}

export function int16ToLittleEndianBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, samples[i], true)
  }
  return bytes
}
