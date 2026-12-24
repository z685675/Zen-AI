/**
 * Static AudioWorkletProcessor bundled as a local asset (no blob: URL / no CSP relaxation).
 * Captures mono Float32 PCM blocks on the audio rendering thread and transfers them to the main thread.
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const chunkSize = options?.processorOptions?.chunkSize
    this._chunkSize = Number.isInteger(chunkSize) && chunkSize >= 128 ? chunkSize : 1024
    this._buffer = new Float32Array(this._chunkSize)
    this._offset = 0
    this._stopped = false

    this.port.onmessage = (event) => {
      const type = event?.data?.type
      if (type === 'flush') {
        this._flush()
      } else if (type === 'stop') {
        this._flush()
        this._stopped = true
      }
    }
  }

  _flush() {
    if (this._offset <= 0) return
    const out = this._buffer.slice(0, this._offset)
    this._offset = 0
    this.port.postMessage({ type: 'pcm', samples: out }, [out.buffer])
  }

  process(inputs) {
    if (this._stopped) return false
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const channel0 = input[0]
    if (!channel0 || channel0.length === 0) return true

    let srcPos = 0
    while (srcPos < channel0.length) {
      const space = this._chunkSize - this._offset
      const take = Math.min(space, channel0.length - srcPos)
      this._buffer.set(channel0.subarray(srcPos, srcPos + take), this._offset)
      this._offset += take
      srcPos += take

      if (this._offset >= this._chunkSize) {
        const out = this._buffer
        this._buffer = new Float32Array(this._chunkSize)
        this._offset = 0
        this.port.postMessage({ type: 'pcm', samples: out }, [out.buffer])
      }
    }
    return true
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor)
