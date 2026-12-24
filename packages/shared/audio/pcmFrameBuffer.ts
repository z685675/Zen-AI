import { int16ToLittleEndianBytes } from './pcmResampler'

export const AUDIO_STREAM_SAMPLE_RATE = 16_000
export const AUDIO_STREAM_BYTES_PER_SAMPLE = 2
export const AUDIO_STREAM_BYTES_PER_SECOND = AUDIO_STREAM_SAMPLE_RATE * AUDIO_STREAM_BYTES_PER_SAMPLE // 32,000 B/s
export const AUDIO_STREAM_DEFAULT_FRAME_MS = 100
export const AUDIO_STREAM_DEFAULT_FRAME_SAMPLES = (AUDIO_STREAM_SAMPLE_RATE * AUDIO_STREAM_DEFAULT_FRAME_MS) / 1000 // 1,600 samples
export const AUDIO_STREAM_DEFAULT_FRAME_BYTES = AUDIO_STREAM_DEFAULT_FRAME_SAMPLES * AUDIO_STREAM_BYTES_PER_SAMPLE // 3,200 B
export const AUDIO_STREAM_MAX_FRAME_BYTES = 16 * 1024
export const AUDIO_STREAM_CATCHUP_BYTES_PER_SEC = 48_000 // ~1.5x realtime, safely below 64 KiB/s server limit
export const AUDIO_STREAM_DEFAULT_BURST_BYTES = 16_000 // 5 frames (500ms) initial burst allowance

export interface PcmFrame {
  readonly seq: number
  readonly startSample: number
  readonly samples: number
  readonly pcm: Uint8Array
}

export interface PcmFrameBufferOptions {
  readonly maxDurationSeconds?: number
  readonly frameSamples?: number
  readonly catchupBytesPerSec?: number
  readonly burstBytes?: number
}

/**
 * Single canonical PCM16 frame sequence with a unified FIFO send cursor and token-bucket catch-up limiter.
 * - Pre-ready frames and live frames share one sequence (no out-of-order jumps).
 * - Token-bucket paces catch-up at <= ~1.5x realtime (48 KiB/s) so post-ready draining does not trip gateway limits.
 * - Full WAV fallback encodes the exact same PCM16 frames without secondary resampling.
 */
export class PcmFrameBuffer {
  readonly maxDurationSeconds: number
  readonly maxTotalBytes: number
  readonly frameSamples: number
  readonly frameBytes: number
  readonly catchupBytesPerSec: number
  readonly burstBytes: number

  private frames: PcmFrame[] = []
  private pendingTail: Uint8Array = new Uint8Array(0)
  private totalSamples = 0
  private totalBytes = 0
  private nextSeq = 1
  private nextSendIndex = 0
  private capped = false

  // Token-bucket state for paced catch-up sending
  private bucketTokens: number
  private lastRefillMs: number | null = null

  constructor(options: PcmFrameBufferOptions = {}) {
    const maxSec = Math.min(180, Math.max(1, Math.floor(options.maxDurationSeconds ?? 60)))
    this.maxDurationSeconds = maxSec
    this.maxTotalBytes = maxSec * AUDIO_STREAM_BYTES_PER_SECOND
    const requestedSamples = options.frameSamples ?? AUDIO_STREAM_DEFAULT_FRAME_SAMPLES
    const clampedBytes = Math.min(
      AUDIO_STREAM_MAX_FRAME_BYTES,
      Math.max(320, Math.floor(requestedSamples) * AUDIO_STREAM_BYTES_PER_SAMPLE)
    )
    this.frameBytes = clampedBytes - (clampedBytes % 2)
    this.frameSamples = this.frameBytes / AUDIO_STREAM_BYTES_PER_SAMPLE
    this.catchupBytesPerSec = Math.max(
      AUDIO_STREAM_BYTES_PER_SECOND,
      options.catchupBytesPerSec ?? AUDIO_STREAM_CATCHUP_BYTES_PER_SEC
    )
    this.burstBytes = Math.max(this.frameBytes, options.burstBytes ?? AUDIO_STREAM_DEFAULT_BURST_BYTES)
    this.bucketTokens = this.burstBytes
  }

  /**
   * Appends Int16 PCM samples into the canonical buffer, slicing complete 100ms frames.
   * Returns newly completed frames and whether the max duration cap was reached.
   */
  pushSamples(samples: Int16Array): { emitted: PcmFrame[]; capped: boolean } {
    if (samples.length === 0 || this.capped) {
      return { emitted: [], capped: this.capped }
    }
    return this.pushPcmBytes(int16ToLittleEndianBytes(samples))
  }

  /**
   * Appends little-endian 16-bit PCM bytes into the canonical buffer.
   */
  pushPcmBytes(raw: Uint8Array): { emitted: PcmFrame[]; capped: boolean } {
    if (raw.length === 0 || this.capped) {
      return { emitted: [], capped: this.capped }
    }

    const evenLen = raw.length - (raw.length % 2)
    if (evenLen === 0) return { emitted: [], capped: this.capped }

    const remainingBytes = this.maxTotalBytes - (this.totalBytes + this.pendingTail.byteLength)
    if (remainingBytes <= 0) {
      this.capped = true
      return { emitted: [], capped: true }
    }

    const usableLen = Math.min(evenLen, remainingBytes - (remainingBytes % 2))
    if (usableLen <= 0) {
      this.capped = true
      return { emitted: [], capped: true }
    }
    if (usableLen < evenLen) {
      this.capped = true
    }

    const combined = new Uint8Array(this.pendingTail.byteLength + usableLen)
    if (this.pendingTail.byteLength > 0) {
      combined.set(this.pendingTail, 0)
    }
    combined.set(raw.subarray(0, usableLen), this.pendingTail.byteLength)

    const emitted: PcmFrame[] = []
    let offset = 0
    while (offset + this.frameBytes <= combined.byteLength) {
      const slice = combined.slice(offset, offset + this.frameBytes)
      const frame = this.appendFrame(slice)
      emitted.push(frame)
      offset += this.frameBytes
    }

    this.pendingTail = offset < combined.byteLength ? combined.slice(offset) : new Uint8Array(0)
    if (this.totalBytes + this.pendingTail.byteLength >= this.maxTotalBytes) {
      this.capped = true
    }

    return { emitted, capped: this.capped }
  }

  /**
   * Flushes any trailing <100ms PCM bytes as the final frame before sending `stop`.
   */
  flushTail(): PcmFrame | null {
    if (this.pendingTail.byteLength < 2) {
      this.pendingTail = new Uint8Array(0)
      return null
    }
    const evenLen = this.pendingTail.byteLength - (this.pendingTail.byteLength % 2)
    const slice = this.pendingTail.slice(0, evenLen)
    this.pendingTail = new Uint8Array(0)
    return this.appendFrame(slice)
  }

  private appendFrame(pcm: Uint8Array): PcmFrame {
    const samples = pcm.byteLength / AUDIO_STREAM_BYTES_PER_SAMPLE
    const frame: PcmFrame = {
      seq: this.nextSeq++,
      startSample: this.totalSamples,
      samples,
      pcm
    }
    this.frames.push(frame)
    this.totalSamples += samples
    this.totalBytes += pcm.byteLength
    return frame
  }

  /**
   * Drains unsent frames in strict FIFO order subject to the token-bucket catch-up rate limit.
   */
  drainSendable(nowMs: number, maxFrames = Infinity): PcmFrame[] {
    this.refillBucket(nowMs)
    const out: PcmFrame[] = []
    while (this.nextSendIndex < this.frames.length && out.length < maxFrames) {
      const next = this.frames[this.nextSendIndex]
      if (this.bucketTokens < next.pcm.byteLength) {
        break
      }
      this.bucketTokens -= next.pcm.byteLength
      this.nextSendIndex++
      out.push(next)
    }
    return out
  }

  /**
   * Returns how many milliseconds to wait before the next queued frame has enough token budget.
   */
  msUntilNextSend(nowMs: number): number {
    this.refillBucket(nowMs)
    if (this.nextSendIndex >= this.frames.length) return 0
    const next = this.frames[this.nextSendIndex]
    const deficit = next.pcm.byteLength - this.bucketTokens
    if (deficit <= 0) return 0
    return Math.ceil((deficit / this.catchupBytesPerSec) * 1000)
  }

  private refillBucket(nowMs: number): void {
    if (this.lastRefillMs === null) {
      this.lastRefillMs = nowMs
      return
    }
    const elapsedMs = Math.max(0, nowMs - this.lastRefillMs)
    if (elapsedMs > 0) {
      const added = (elapsedMs / 1000) * this.catchupBytesPerSec
      this.bucketTokens = Math.min(this.burstBytes, this.bucketTokens + added)
      this.lastRefillMs = nowMs
    }
  }

  getUnsentCount(): number {
    return this.frames.length - this.nextSendIndex
  }

  getNextSendSeq(): number {
    return this.nextSendIndex < this.frames.length ? this.frames[this.nextSendIndex].seq : this.nextSeq
  }

  getAllFrames(): readonly PcmFrame[] {
    return this.frames
  }

  getTotalSamples(): number {
    return this.totalSamples
  }

  getTotalBytes(): number {
    return this.totalBytes + this.pendingTail.byteLength
  }

  getDurationMs(): number {
    return Math.round((this.getTotalBytes() / AUDIO_STREAM_BYTES_PER_SECOND) * 1000)
  }

  isCapped(): boolean {
    return this.capped
  }

  hasAudio(): boolean {
    return this.totalBytes > 0 || this.pendingTail.byteLength >= 2
  }

  /**
   * Encodes the full recorded PCM16 audio (including any unflushed tail) as a standard 16kHz mono WAV.
   */
  encodeWav(): Uint8Array {
    if (this.pendingTail.byteLength >= 2) {
      const evenLen = this.pendingTail.byteLength - (this.pendingTail.byteLength % 2)
      const tailFrame: PcmFrame = {
        seq: this.nextSeq,
        startSample: this.totalSamples,
        samples: evenLen / AUDIO_STREAM_BYTES_PER_SAMPLE,
        pcm: this.pendingTail.subarray(0, evenLen)
      }
      return encodePcm16FramesToWav([...this.frames, tailFrame], AUDIO_STREAM_SAMPLE_RATE)
    }
    return encodePcm16FramesToWav(this.frames, AUDIO_STREAM_SAMPLE_RATE)
  }

  reset(): void {
    this.frames = []
    this.pendingTail = new Uint8Array(0)
    this.totalSamples = 0
    this.totalBytes = 0
    this.nextSeq = 1
    this.nextSendIndex = 0
    this.capped = false
    this.bucketTokens = this.burstBytes
    this.lastRefillMs = null
  }
}

/**
 * Encodes little-endian 16-bit mono PCM frames into a standard 44-byte RIFF/WAVE payload.
 */
export function encodePcm16FramesToWav(
  frames: readonly PcmFrame[],
  sampleRate = AUDIO_STREAM_SAMPLE_RATE
): Uint8Array {
  let dataBytes = 0
  for (const frame of frames) {
    dataBytes += frame.pcm.byteLength
  }

  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const out = new Uint8Array(buffer)

  // RIFF chunk descriptor
  writeAscii(out, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(out, 8, 'WAVE')

  // fmt sub-chunk
  writeAscii(out, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM subchunk size
  view.setUint16(20, 1, true) // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true) // NumChannels = 1 (mono)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * AUDIO_STREAM_BYTES_PER_SAMPLE, true) // ByteRate
  view.setUint16(32, AUDIO_STREAM_BYTES_PER_SAMPLE, true) // BlockAlign
  view.setUint16(34, 16, true) // BitsPerSample

  // data sub-chunk
  writeAscii(out, 36, 'data')
  view.setUint32(40, dataBytes, true)

  let offset = 44
  for (const frame of frames) {
    out.set(frame.pcm, offset)
    offset += frame.pcm.byteLength
  }

  return out
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    target[offset + i] = text.charCodeAt(i) & 0xff
  }
}
