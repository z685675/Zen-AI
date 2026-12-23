import type { OcrResult, OcrTask } from '@types'

type Job = {
  task: OcrTask
  engine: string
  controller: AbortController
  start: () => Promise<void>
  running: boolean
}

// Separate caller settlement from actual slot ownership. Cancellation never
// removes a running job; only completion of the handler can release it.
export class OcrTaskManager {
  private jobs = new Set<Job>()

  cancel(operationId: string, taskId?: string) {
    for (const job of this.jobs) {
      if (job.task.operationId === operationId && (!taskId || job.task.taskId === taskId)) job.controller.abort()
    }
  }

  submit(engine: string, task: OcrTask, run: (signal: AbortSignal) => Promise<OcrResult>): Promise<OcrResult> {
    const queued = Date.now()
    return new Promise((resolve, reject) => {
      const controller = new AbortController()
      const { signal } = controller
      const job: Job = {
        engine,
        task,
        controller,
        running: false,
        start: async () => {
          const started = Date.now()
          try {
            signal.throwIfAborted()
            const result = await run(signal)
            if (Date.now() >= task.deadline) expire()
            signal.throwIfAborted()
            if (task.preprocessingProfile) {
              const preprocessMs = result.timing?.preprocessMs ?? 0
              result.timing = {
                queueMs: started - queued,
                preprocessMs,
                recognitionMs: Math.max(0, Date.now() - started - preprocessMs)
              }
            }
            resolve(result)
          } catch (error) {
            reject(error)
          } finally {
            clearTimeout(timer)
            this.jobs.delete(job)
            this.pump(engine)
          }
        }
      }
      const expire = () => controller.abort(new DOMException('OCR deadline exceeded', 'TimeoutError'))
      const timer = setTimeout(expire, Math.max(0, Math.min(2147483647, task.deadline - queued)))
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          if (!job.running) this.jobs.delete(job)
          reject(signal.reason)
        },
        { once: true }
      )
      this.jobs.add(job)
      this.pump(engine)
    })
  }

  private pump(engine: string) {
    const limit = engine === 'system' ? 3 : engine === 'tesseract' || engine === 'ovocr' ? 1 : 2
    const jobs = [...this.jobs].filter((job) => job.engine === engine)
    let free = limit - jobs.filter((job) => job.running).length
    for (const job of jobs) {
      if (!free) break
      if (job.running || job.controller.signal.aborted) continue
      if (Date.now() >= job.task.deadline) {
        job.controller.abort(new DOMException('OCR deadline exceeded', 'TimeoutError'))
        continue
      }
      free--
      job.running = true
      void job.start()
    }
  }
}
