import type { Worker as NativeWorker } from 'node:worker_threads'

import { loggerService } from '@logger'
import { getIpCountry } from '@main/utils/ipService'
import { loadOcrImage } from '@main/utils/ocr'
import { MB } from '@shared/config/constant'
import type { ImageFileMetadata, OcrResult, OcrTesseractConfig, SupportedOcrFile } from '@types'
import { isImageFileMetadata } from '@types'
import { app } from 'electron'
import fs from 'fs'
import { isEqual } from 'lodash'
import path from 'path'
import type { LanguageCode } from 'tesseract.js'
import type Tesseract from 'tesseract.js'
import { createWorker, PSM } from 'tesseract.js'

import { OcrBaseService } from './OcrBaseService'

const logger = loggerService.withContext('TesseractService')

// config
const MB_SIZE_THRESHOLD = 50
const defaultLangs = ['chi_sim', 'eng'] satisfies LanguageCode[]
enum TesseractLangsDownloadUrl {
  CN = 'https://gitcode.com/beyondkmp/tessdata-best/releases/download/1.0.0/'
}

export class TesseractService extends OcrBaseService {
  private worker: Tesseract.Worker | null = null
  private previousLangs: LanguageCode[]

  constructor() {
    super()
    this.previousLangs = []
  }

  private tail = Promise.resolve()
  private initialization?: Promise<Tesseract.Worker>

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run)
    this.tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  getWorker(options?: OcrTesseractConfig) {
    return this.exclusive(() => this.ensureWorker(options))
  }

  private async ensureWorker(options?: OcrTesseractConfig): Promise<Tesseract.Worker> {
    let langsArray: LanguageCode[]
    if (options?.langs) {
      // TODO: use type safe objectKeys
      langsArray = Object.keys(options.langs) as LanguageCode[]
      if (langsArray.length === 0) {
        logger.warn('Empty langs option. Fallback to defaultLangs.')
        langsArray = defaultLangs
      }
    } else {
      langsArray = defaultLangs
    }
    logger.debug('langsArray', langsArray)
    if (!this.worker || !isEqual(this.previousLangs, langsArray)) {
      if (this.worker) {
        await this.releaseWorker()
      }
      logger.debug('use langsArray to create worker', langsArray)
      const cachePath = await this._getCacheDir()
      // The v6 Worker isn't exposed until initialization has completed.
      // Keep network I/O out of it so an offline chat can release the slot.
      const chat = options?.preprocessingProfile === 'chat-batch' && options.signal
      const langPath = chat
        ? await this.prepareChatLanguages(langsArray, cachePath, chat)
        : await this._getLangPath(options?.signal)
      try {
        options?.signal?.throwIfAborted()
        this.initialization ??= new Promise<Tesseract.Worker>((resolve, reject) => {
          createWorker(langsArray, undefined, {
            langPath,
            cachePath,
            logger: (m) => logger.debug('From worker', { status: m.status }),
            errorHandler: (e) => {
              logger.error('Worker Error', e)
              reject(e)
            }
          })
            .then(resolve)
            .catch(reject)
        })
        this.worker = await this.initialization
      } finally {
        this.initialization = undefined
        if (chat && langPath !== cachePath) await this.removeDownloads(langPath, langsArray)
      }
      this.previousLangs = [...langsArray]
    }
    return this.worker
  }

  // tesseract.js v6's public terminate() returns before worker_threads exits.
  // An active job can be interrupted only if we can observe native exit.
  private async runRecognition(worker: Tesseract.Worker, buffer: Buffer, options?: OcrTesseractConfig) {
    const signal = options?.signal
    const thread = (worker as Tesseract.Worker & { worker?: NativeWorker }).worker
    const run = async () => {
      await worker.setParameters({
        tessedit_pageseg_mode: options?.pageSegMode ?? PSM.AUTO,
        preserve_interword_spaces: '1',
        user_defined_dpi: '300'
      })
      signal?.throwIfAborted()
      return worker.recognize(buffer, { rotateAuto: true }, { blocks: true, text: true })
    }
    if (!signal || !thread?.terminate) return run()
    let stopped: Promise<number> | undefined
    let rejectStopped!: (reason: unknown) => void
    const onExit = new Promise<never>((_, reject) => {
      rejectStopped = reject
    })
    const stop = () => {
      stopped = thread.terminate()
      void stopped.then(
        () => rejectStopped(signal.reason),
        () => undefined
      )
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      return await Promise.race([run(), onExit])
    } finally {
      signal.removeEventListener('abort', stop)
      if (stopped) {
        await stopped
        this.worker = null
        this.previousLangs = []
      }
    }
  }

  private async imageOcr(file: ImageFileMetadata, options?: OcrTesseractConfig): Promise<OcrResult> {
    options?.signal?.throwIfAborted()
    const stat = await fs.promises.stat(file.path)
    if (stat.size > MB_SIZE_THRESHOLD * MB) {
      throw new Error(`This image is too large (max ${MB_SIZE_THRESHOLD}MB)`)
    }
    const worker = await this.ensureWorker(options)
    options?.signal?.throwIfAborted()
    const started = Date.now()
    const buffer = await loadOcrImage(file, options?.preprocess, options?.preprocessingProfile)
    const preprocessMs = Date.now() - started
    options?.signal?.throwIfAborted()
    const result = await this.runRecognition(worker, buffer, options)
    options?.signal?.throwIfAborted()
    let paragraph = 0
    const lines =
      result.data.blocks?.flatMap((block) =>
        block.paragraphs.flatMap((entry) => {
          const paragraphIndex = paragraph++
          return entry.lines.map((line) => ({
            text: line.text.trimEnd(),
            confidence: line.confidence,
            bbox: line.bbox,
            paragraph: paragraphIndex
          }))
        })
      ) ?? undefined
    return {
      text: result.data.text,
      confidence: result.data.confidence,
      lines,
      ...(options?.preprocessingProfile ? { timing: { queueMs: 0, preprocessMs, recognitionMs: 0 } } : {})
    }
  }

  public ocr = async (file: SupportedOcrFile, options?: OcrTesseractConfig): Promise<OcrResult> => {
    if (!isImageFileMetadata(file)) {
      throw new Error('Only image files are supported currently')
    }
    return this.exclusive(() => this.imageOcr(file, options))
  }

  private async prepareChatLanguages(languages: LanguageCode[], cachePath: string, signal: AbortSignal) {
    const missing: LanguageCode[] = []
    for (const lang of languages) {
      if (!/^[a-z0-9_]+$/i.test(lang)) throw new Error('Invalid OCR language')
      const cached = await fs.promises.stat(path.join(cachePath, lang + '.traineddata')).catch(() => undefined)
      if (!cached?.size) missing.push(lang)
    }
    if (!missing.length) return cachePath
    signal.throwIfAborted()
    const base = await this._getLangPath(signal)
    const directory = await fs.promises.mkdtemp(path.join(cachePath, 'chat-'))
    try {
      for (const lang of missing) {
        signal.throwIfAborted()
        const prefix = base || 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/' + lang + '/4.0.0_best_int/'
        const name = lang + '.traineddata.gz'
        const response = await fetch(prefix + name, { signal })
        if (!response.ok) throw new Error('OCR language download failed (' + response.status + ')')
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (!bytes.length || bytes.length > 64 * MB) throw new Error('Invalid OCR language download size')
        await fs.promises.writeFile(path.join(directory, name), bytes, { signal })
      }
      return directory
    } catch (error) {
      await this.removeDownloads(directory, missing)
      throw error
    }
  }

  private async removeDownloads(directory: string, languages: LanguageCode[]) {
    for (const lang of languages)
      await fs.promises.unlink(path.join(directory, lang + '.traineddata.gz')).catch(() => undefined)
    await fs.promises.rmdir(directory).catch(() => undefined)
  }

  private async _getLangPath(signal?: AbortSignal): Promise<string> {
    const country = await getIpCountry(signal)
    return country.toLowerCase() === 'cn' ? TesseractLangsDownloadUrl.CN : ''
  }

  private async _getCacheDir(): Promise<string> {
    const cacheDir = path.join(app.getPath('userData'), 'tesseract')
    // use access to check if the directory exists
    if (
      !(await fs.promises
        .access(cacheDir, fs.constants.F_OK)
        .then(() => true)
        .catch(() => false))
    ) {
      await fs.promises.mkdir(cacheDir, { recursive: true })
    }
    return cacheDir
  }

  async dispose(): Promise<void> {
    await this.exclusive(() => this.releaseWorker())
  }
  private async releaseWorker(): Promise<void> {
    if (this.worker) {
      const thread = (this.worker as Tesseract.Worker & { worker?: NativeWorker }).worker
      if (thread?.terminate) await thread.terminate()
      else await this.worker.terminate()
      this.worker = null
      this.previousLangs = []
    }
  }
}

export const tesseractService = new TesseractService()
