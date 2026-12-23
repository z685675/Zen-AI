import { isWin } from '@renderer/config/constant'
import { recordDiagnostic } from '@renderer/services/DiagnosticEvidenceService'
import type { ContextResource } from '@renderer/types'
import {
  isOcrApiProvider,
  isSupportedOcrFile,
  type OcrProvider,
  type OcrSystemConfig,
  type OcrTask,
  type SupportedOcrFile
} from '@renderer/types'
import type { ImageMessageBlock } from '@renderer/types/newMessage'
import type { ImagePart, ModelMessage, TextPart } from 'ai'

import { ocr } from '../ocr/OcrService'
import { escapeContextAttribute, type ImageCoverage } from './ContextAttachmentExcerptService'
import { findAnyCachedContextResource, saveCachedTextContextResource } from './ContextResourceService'
import { recordContextCache, setContextProcessingStatus } from './ContextTelemetryService'

function cleanCjkProse(segment: string) {
  return segment
    .replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu, '$1')
    .replace(/(\p{Script=Han}) (?=[，。！？；：、（）《》「」『』【】])/gu, '$1')
    .replace(/([，。！？；：、（）《》「」『』【】]) (?=\p{Script=Han})/gu, '$1')
}

function cleanProtectedSegments(line: string) {
  const protectedPattern =
    /("[^"\r\n]*"|'[^'\r\n]*'|`[^`\r\n]*`|\b(?:const|let|var|return|import|export|def|function|class)\b[^。！？；\r\n]*)/g
  let out = ''
  let cursor = 0
  for (const match of line.matchAll(protectedPattern)) {
    const start = match.index ?? 0
    if (start > cursor) out += cleanCjkProse(line.slice(cursor, start))
    out += match[0]
    cursor = start + match[0].length
  }
  if (cursor < line.length) out += cleanCjkProse(line.slice(cursor))
  return out
}

export function cleanChatOcr(text: string) {
  if (!text.includes('\n')) {
    if (/\t| {2}|^\s*\|/.test(text)) return text
    return cleanProtectedSegments(text)
  }
  let fence = ''
  return text
    .split('\n')
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
      if (marker) {
        if (!fence) fence = marker
        else if (marker.startsWith(fence)) fence = ''
        return line
      }
      if (
        fence ||
        /\t| {2}|^\s*\|.*\|?\s*$|[{}`;=<>]|\/\/|^\s*(?:#|\$|const\b|let\b|var\b|return\b|import\b|def\b|function\b)|\w+\s*\(/.test(
          line
        )
      )
        return line
      return cleanProtectedSegments(line)
    })
    .join('\n')
}

async function digest(input: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('')
}

export async function ocrCacheKey(
  file: SupportedOcrFile,
  provider: OcrProvider,
  effectiveLanguage: string,
  profile = 'default'
) {
  // Stored files have immutable UUIDs. Never store provider credentials in the key.
  return (
    'image-ocr:v2:' +
    (await digest(
      JSON.stringify({
        fingerprint: [file.id, file.size, file.ext, file.created_at],
        providerId: provider.id,
        effectiveLanguage,
        preprocessingProfile: profile,
        preprocessingVersion: 1,
        recognitionConfig: provider.config
      })
    ))
  )
}

function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
    if (signal.aborted) stop()
  })
}

type OcrRequest = { file: SupportedOcrFile; ocrProvider: OcrProvider; topicId: string; sourceMessageId: string }
type Outcome = { text: string; status: ImageCoverage['status']; cacheHit?: boolean }
type Entry = {
  block: ImageMessageBlock
  index: number
  messageId: string
  name: string
  visual?: string
  local?: Outcome
}
type Generate = (content: ModelMessage[], signal: AbortSignal) => Promise<string>

// Renderer-only custom clients must retain their permits until the actual call settles.
const apiActive = new Set<Promise<unknown>>()
async function limitedApi<T>(run: () => Promise<T>, signal: AbortSignal) {
  while (apiActive.size >= 2) await waitFor(Promise.race(apiActive), signal)
  signal.throwIfAborted()
  const call = run()
  const settled = call.then(
    () => undefined,
    () => undefined
  )
  apiActive.add(settled)
  try {
    return await call
  } finally {
    apiActive.delete(settled)
  }
}

function configuredLanguage(provider: OcrProvider) {
  const langs = (provider.config as OcrSystemConfig)?.langs
  return provider.id === 'system'
    ? 'auto'
    : Array.isArray(langs)
      ? langs.join('+')
      : Object.keys(langs ?? {}).join('+') || 'default'
}

async function cachedOcr(
  { file, ocrProvider: provider, topicId, sourceMessageId }: OcrRequest,
  signal: AbortSignal,
  task?: OcrTask,
  policy?: string
): Promise<Outcome> {
  signal.throwIfAborted()
  const chat = task?.preprocessingProfile
  let language = configuredLanguage(provider)
  if (!isOcrApiProvider(provider)) {
    const caps = await window.api.ocr.capabilities(
      provider.id === 'system' ? (provider.config as OcrSystemConfig)?.langs : undefined
    )
    if (!caps.providers.includes(provider.id)) return { text: '', status: 'unavailable' }
    if (provider.id === 'system') language = caps.languages[0] ?? 'auto'
  }
  let key = await ocrCacheKey(file, provider, language, chat)
  const cached = await findAnyCachedContextResource(key)
  signal.throwIfAborted()
  const started = Date.now()
  const run = () => ocr(file, provider, task)
  const result = cached ? undefined : await (isOcrApiProvider(provider) ? limitedApi(run, signal) : run())
  signal.throwIfAborted()
  const raw =
    result?.text ?? String(cached?.metadata.rawText ?? cached?.chunks.map((chunk) => chunk.text).join('\n\n') ?? '')
  const text = (chat && isWin && provider.id === 'system' ? cleanChatOcr(raw) : raw).trim()
  if (result?.effectiveLanguage && result.effectiveLanguage !== language) {
    language = result.effectiveLanguage
    key = await ocrCacheKey(file, provider, language, chat)
  }
  signal.throwIfAborted()
  recordDiagnostic(task?.operationId, 'context', 'image-ocr', {
    providerId: provider.id,
    effectiveLanguage: language,
    ...result?.timing,
    durationMs: Date.now() - started,
    cacheHit: !!cached,
    empty: !text
  })
  recordContextCache(topicId, !!cached)
  if (text)
    await saveCachedTextContextResource({
      conversationId: topicId,
      sourceMessageId,
      sourceName: file.origin_name,
      text,
      kind: 'image',
      contentHash: key,
      metadata: {
        analysisType: 'ocr',
        policy,
        ocrProviderId: provider.id,
        rawText: raw,
        effectiveLanguage: language,
        ...(result ? { confidence: result.confidence, lines: result.lines } : {})
      }
    })
  return { text, status: text ? 'ocr-success' : 'no-text', cacheHit: !!cached }
}

export async function getCachedImageOcr(request: OcrRequest) {
  return (await cachedOcr(request, new AbortController().signal)).text
}

async function pool<T>(values: T[], limit: number, process: (value: T) => Promise<void>) {
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (cursor < values.length) await process(values[cursor++])
    })
  )
}

export function parseDescriptions(value: string, expected: Set<number>) {
  const descriptions = new Map<number, string>()
  const seen = new Set<number>()
  for (const match of value.matchAll(/<<<IMAGE:(\d+)>>>\s*([\s\S]*?)(?=<<<IMAGE:\d+>>>|$)/g)) {
    const index = Number(match[1])
    const body = match[2].trim()
    if (!expected.has(index)) continue
    if (seen.has(index)) descriptions.delete(index)
    else if (
      body &&
      !/did not return a structured description|^\[IMAGE:|^Error:|^识别失败[：:]/i.test(body) &&
      !/^(?:\[?(?:error|failed|unavailable|unknown|n\/a)\]?|无法识别|识别失败)$/i.test(body)
    )
      descriptions.set(index, body)
    seen.add(index)
  }
  return descriptions
}

export class ImageAnalysisOperation {
  readonly deadline = Date.now() + 45_000
  readonly signal: AbortSignal
  readonly coverage = new Map<string, ImageCoverage>()
  private readonly controller = new AbortController()
  private readonly timer = setTimeout(
    () => this.controller.abort(new DOMException('图片与上下文准备超过 45 秒，请减少图片数量后重试', 'TimeoutError')),
    45_000
  )
  // Deferred engines only start their local clock after the visual attempt.
  // Retries share both deadlines and never get an extra local budget.
  private localDeadline?: number
  private readonly local = new Map<string, Promise<Outcome>>()
  private readonly messages = new Map<string, Promise<string[]>>()
  private policy?: Promise<string>
  policyKey() {
    this.policy ??= digest(
      JSON.stringify(['chat-batch:v2', this.provider?.id, this.provider?.config, this.visionModel])
    )
    return this.policy
  }
  // Retrieval is independent of the computation cache. Ignore legacy chat
  // evidence there too, including old visual placeholder descriptions.
  async eligibleResources(resources: ContextResource[]) {
    if (!resources.some((resource) => resource.kind === 'image')) return resources
    const policy = await this.policyKey()
    return resources.filter((resource) => {
      if (resource.kind !== 'image') return true
      if (resource.metadata.analysisType === 'ocr') return resource.metadata.policy === policy
      if (resource.metadata.analysisType === 'visual') return resource.contentHash?.startsWith('visual-analysis:v2:')
      return true
    })
  }
  private preparing = false
  private next = 1
  private readonly completedVisual = new Map<string, string>()
  constructor(
    readonly id: string,
    private topicId: string,
    private provider: OcrProvider | undefined,
    private visionModel: string | undefined,
    private generate: Generate,
    signal?: AbortSignal
  ) {
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal
    this.signal.addEventListener('abort', this.cancel, { once: true })
  }
  private cancel = () => {
    if (!this.preparing && this.controller.signal.aborted) return
    if (this.local.size) void window.api.ocr.cancel(this.id).catch(() => undefined)
    recordDiagnostic(this.id, 'context', 'images-aborted', {
      reason: this.controller.signal.aborted ? 'deadline' : 'cancelled',
      processed: this.coverage.size
    })
  }
  close() {
    clearTimeout(this.timer)
    this.signal.removeEventListener('abort', this.cancel)
  }
  wait<T>(work: Promise<T>) {
    this.preparing = true
    return waitFor(work, this.signal).finally(() => {
      this.preparing = false
    })
  }
  private async recognize(file: SupportedOcrFile, sourceMessageId: string, provider: OcrProvider): Promise<Outcome> {
    const policy = await this.policyKey()
    this.signal.throwIfAborted()
    this.localDeadline ??= Math.min(this.deadline, Date.now() + 20_000)
    const deadline = Math.min(this.localDeadline, Date.now() + (provider.id === 'system' ? 5000 : 12000))
    if (Date.now() >= deadline) return { status: 'timeout', text: '' }
    const task: OcrTask = {
      operationId: this.id,
      taskId: crypto.randomUUID(),
      deadline,
      preprocessingProfile: 'chat-batch'
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([this.signal, controller.signal])
    const timer = setTimeout(() => controller.abort(), deadline - Date.now())
    try {
      return await waitFor(
        cachedOcr({ file, sourceMessageId, ocrProvider: provider, topicId: this.topicId }, signal, task, policy),
        signal
      )
    } catch (error) {
      this.signal.throwIfAborted()
      const timeout = signal.aborted || Date.now() >= deadline || /deadline|TimeoutError/.test(String(error))
      if (timeout) void window.api.ocr.cancel(this.id, task.taskId).catch(() => undefined)
      return { text: '', status: timeout ? 'timeout' : 'failed' }
    } finally {
      clearTimeout(timer)
    }
  }
  read(file: SupportedOcrFile, messageId: string) {
    this.signal.throwIfAborted()
    const provider = this.provider
    if (!provider) return Promise.resolve<Outcome>({ text: '', status: 'unavailable' })
    const visual = this.completedVisual.get(file.id)
    if (visual) return Promise.resolve<Outcome>({ text: visual, status: 'visual-success' })
    const key = file.id
    const work = this.local.get(key) ?? this.recognize(file, messageId, provider)
    this.local.set(key, work)
    return work
  }
  analyze(messageId: string, blocks: ImageMessageBlock[]) {
    this.signal.throwIfAborted()
    const work = this.messages.get(messageId) ?? this.process(messageId, blocks)
    this.messages.set(messageId, work)
    return work
  }
  private async process(messageId: string, blocks: ImageMessageBlock[]) {
    const entries: Entry[] = blocks.map((block) => ({
      messageId,
      block,
      index: this.next++,
      name: block.file?.origin_name ?? 'image-' + block.id
    }))
    const engine = this.provider?.id
    const started = Date.now()
    const slow = engine === 'tesseract' || engine === 'ovocr'
    const deferred = this.visionModel && slow
    const local = async (items: Entry[]) => {
      let done = 0
      const progress = () =>
        setContextProcessingStatus(this.topicId, 'extracting', '正在本地识别图片', {
          processedItems: done,
          totalItems: items.length
        })
      if (items.length) progress()
      await pool(items, engine === 'system' ? 3 : slow ? 1 : 2, async (entry) => {
        this.signal.throwIfAborted()
        const file = entry.block.file
        entry.local =
          file && isSupportedOcrFile(file) ? await this.read(file, messageId) : { text: '', status: 'unavailable' }
        done++
        this.signal.throwIfAborted()
        progress()
      })
    }
    recordDiagnostic(this.id, 'context', 'images-started', {
      imageCount: entries.length,
      providerId: engine,
      visual: !!this.visionModel
    })
    await Promise.all([deferred ? undefined : local(entries), this.visionModel ? this.visual(entries) : undefined])
    this.signal.throwIfAborted()
    if (deferred) {
      const missing = entries.filter((e) => !e.visual)
      if (missing.length)
        recordDiagnostic(this.id, 'context', 'visual-fallback', {
          missing: missing.map((e) => e.index),
          reason: 'visual-evidence-missing'
        })
      await local(missing)
    }
    this.signal.throwIfAborted()
    const missing: number[] = []
    const sections = entries.map((e) => {
      const status = e.visual ? (e.local?.text ? 'both-success' : 'visual-success') : (e.local?.status ?? 'skipped')
      const attachmentId = e.block.file?.id ?? e.block.id
      if (e.visual) this.completedVisual.set(attachmentId, e.visual)
      const name = 'Image ' + e.index + ' [' + attachmentId + '] ' + e.name.replace(/[\r\n]/g, ' ')
      const evidence = [e.local?.text, e.visual].filter(Boolean).join('\n')
      if (!evidence) missing.push(e.index)
      this.coverage.set(e.block.id, { index: e.index, blockId: e.block.id, attachmentId, status, sourceName: name })
      const body = evidence ? evidence.replaceAll('<', '&lt;') : '未获得图片内容，禁止推断'
      return (
        '<file name="' +
        escapeContextAttribute(name) +
        '" image-status="' +
        status +
        '" extraction="' +
        (evidence ? 'complete' : 'failed') +
        '">\n' +
        body +
        '\n</file>'
      )
    })
    const counts = (status: Outcome['status']) => entries.filter((e) => e.local?.status === status).length
    recordDiagnostic(this.id, 'context', 'images-ready', {
      imageCount: entries.length,
      covered: entries.length - missing.length,
      durationMs: Date.now() - started,
      visualCovered: entries.filter((e) => !!e.visual).length,
      missing,
      cacheHits: entries.filter((e) => e.local?.cacheHit).length,
      empty: counts('no-text'),
      failed: counts('failed'),
      timeout: counts('timeout'),
      unavailable: counts('unavailable'),
      skipped: entries.filter((e) => !e.local).length,
      degradation: missing.length ? 'missing-image-evidence' : undefined
    })
    setContextProcessingStatus(this.topicId, 'compacting', '正在整理上下文', { processedItems: 0, totalItems: 0 })
    return sections
  }
  private async visual(entries: Entry[]) {
    const batches: Entry[][] = []
    for (let i = 0; i < entries.length; i += 6) batches.push(entries.slice(i, i + 6))
    let completed = 0
    let visualHits = 0
    let consecutiveFailures = 0
    let degraded = false
    let inFlight = 0
    const waiters: Array<() => void> = []
    const notify = () => {
      for (const wake of waiters.splice(0)) wake()
    }
    const progress = () =>
      setContextProcessingStatus(this.topicId, 'extracting', '正在分析图片（批次）', {
        processedItems: completed,
        totalItems: batches.length
      })
    progress()
    await pool(batches, 2, async (batch) => {
      this.signal.throwIfAborted()
      while (!degraded && visualHits === 0 && consecutiveFailures >= 1 && inFlight > 0) {
        await waitFor(
          new Promise<void>((resolve) => {
            waiters.push(resolve)
          }),
          this.signal
        )
      }
      this.signal.throwIfAborted()
      if (degraded) return
      inFlight++
      const started = Date.now()
      const before = batch.filter((e) => !!e.visual).length
      try {
        await this.sendBatch(batch)
      } catch {
        this.signal.throwIfAborted()
      } finally {
        inFlight--
        if (!this.signal.aborted) {
          const gained = batch.filter((e) => !!e.visual).length - before
          visualHits += gained
          consecutiveFailures = gained > 0 ? 0 : consecutiveFailures + 1
          completed++
          if (visualHits === 0 && consecutiveFailures >= 2 && !degraded) {
            degraded = true
            recordDiagnostic(this.id, 'context', 'visual-circuit-open', {
              failedBatches: consecutiveFailures,
              skippedBatches: Math.max(0, batches.length - completed)
            })
            setContextProcessingStatus(this.topicId, 'extracting', '视觉分析不可用，已切换本地识别', {
              processedItems: 0,
              totalItems: 0
            })
          } else if (!degraded) {
            progress()
          }
          recordDiagnostic(this.id, 'context', 'visual-batch', {
            durationMs: Date.now() - started,
            missing: batch.filter((e) => !e.visual).map((e) => e.index)
          })
        }
        notify()
      }
    })
  }
  private async sendBatch(entries: Entry[]) {
    const parts: (ImagePart | TextPart)[] = []
    const pending = new Map<number, { entry: Entry; key: string }>()
    const save = async (entry: Entry, key: string, text: string, hit: boolean) => {
      this.signal.throwIfAborted()
      entry.visual = text
      recordContextCache(this.topicId, hit)
      await saveCachedTextContextResource({
        conversationId: this.topicId,
        sourceMessageId: entry.messageId,
        sourceName: entry.name,
        text,
        kind: 'image',
        contentHash: key,
        metadata: { analysisType: 'visual', modelId: this.visionModel }
      })
    }
    for (const entry of entries) {
      this.signal.throwIfAborted()
      const { file, url } = entry.block
      try {
        const key =
          'visual-analysis:v2:' +
          (await digest(JSON.stringify([this.visionModel, file ? [file.id, file.size, file.created_at] : url])))
        const cached = await findAnyCachedContextResource(key)
        this.signal.throwIfAborted()
        const text = cached?.chunks
          .map((chunk) => chunk.text)
          .join('\n\n')
          .trim()
        if (text) {
          await save(entry, key, text, true)
          continue
        }
        const source = file ? file.id + (file.ext.startsWith('.') ? '' : '.') + file.ext : url
        if (!source) continue
        const thumbnail = !!file || /^data:/i.test(source)
        const image = thumbnail ? await window.api.file.chatThumbnail(source) : source
        if (!image) continue
        parts.push(
          { type: 'text', text: 'Image ' + entry.index + ': ' + entry.name },
          { type: 'image', image, ...(thumbnail ? { mediaType: 'image/webp' } : {}) }
        )
        pending.set(entry.index, { entry, key })
      } catch {
        this.signal.throwIfAborted()
      }
    }
    if (!pending.size) return
    this.signal.throwIfAborted()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), Math.min(15_000, Math.max(0, this.deadline - Date.now())))
    const signal = AbortSignal.any([this.signal, controller.signal])
    try {
      const output = await waitFor(this.generate([{ role: 'user', content: parts }], signal), signal)
      const parsed = parseDescriptions(output, new Set(pending.keys()))
      for (const [index, { entry, key }] of pending) {
        const text = parsed.get(index)
        if (text) await save(entry, key, text, false)
      }
    } finally {
      clearTimeout(timeout)
    }
  }
}
