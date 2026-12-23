import type {
  BlockCompleteChunk,
  Chunk,
  LLMResponseCompleteChunk,
  TextCompleteChunk,
  TextDeltaChunk
} from '@renderer/types/chunk'
import { ChunkType } from '@renderer/types/chunk'
import type { SerializedError } from '@renderer/types/error'
import { getModelDailyQuotaErrorKind } from '@shared/utils/modelDailyQuota'
import type { ModelMessage } from 'ai'

import { connectionErrorText } from './connectionFailure'
import { isProviderContentFilter } from './providerContentFilter'

export const ZERO_OUTPUT_STREAM_RETRY_DELAY_MS = 600
export const STREAM_RESUME_DELAY_MS = 300
export const MIN_STREAM_RESUME_TEXT_CHARS = 20
export const DEFAULT_STREAM_RESUME_BUFFER_CHARS = 96
const DEFAULT_MAX_OVERLAP_CHARS = 160
const MIN_OVERLAP_CHARS = 3

export const STREAM_RESUME_INSTRUCTION =
  '上一段回复因网络波动中途断开。请紧接上一条 assistant 回复的最后一个字符无缝继续输出剩余内容：严禁重复已输出的内容、严禁寒暄或解释、严禁重新输出标题或表头；请严格保持原有格式（如 Markdown 表格列结构、列表缩进或代码块）。'

const TRANSIENT_STREAM_DISCONNECT_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: 'upstream_http2_stream_failed',
    pattern:
      /upstream\s+http\/?2\s+stream\s+failed|http\/?2\s+stream\s+failed|err_http2_stream_error|nghttp2_internal_error/i
  },
  { label: 'econnreset', pattern: /\beconnreset\b|connection\s+reset/i },
  { label: 'etimedout', pattern: /\betimedout\b/i },
  { label: 'epipe', pattern: /\bepipe\b/i },
  { label: 'und_err_socket', pattern: /\bund_err_socket\b/i },
  { label: 'socket_hang_up', pattern: /socket\s+hang\s+up/i },
  { label: 'premature_close', pattern: /premature\s+close/i },
  { label: 'terminated', pattern: /\bterminated\b/i },
  { label: 'network_error', pattern: /\bnetwork\s*error\b/i },
  {
    label: 'stream_disconnected',
    pattern:
      /stream\s+(?:closed|disconnected|interrupted|ended\s+unexpectedly)|ended\s+without\s+a\s+completion\s+signal/i
  }
]

const NON_TRANSIENT_EXCLUSION_PATTERN =
  /content_filter|content\s+filter|content_policy|safety|moderation|context_length_exceeded|maximum\s+context\s+length|too\s+many\s+tokens|exceeds\s+the\s+available\s+context\s+size|insufficient_quota|quota_exceeded|rate_limit|rate\s+limit|invalid_api_key|\bunauthorized\b|\bforbidden\b/i

function extractHttpStatusCode(error: unknown): number | undefined {
  const seen = new Set<object>()
  const inspect = (value: unknown, depth: number): number | undefined => {
    if (depth > 4 || !value || typeof value !== 'object' || seen.has(value)) return undefined
    seen.add(value)
    const record = value as Record<string, unknown>
    for (const key of ['statusCode', 'status'] as const) {
      const raw = record[key]
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      if (typeof raw === 'string') {
        const parsed = Number.parseInt(raw, 10)
        if (Number.isFinite(parsed)) return parsed
      }
    }
    for (const nestedKey of ['response', 'cause', 'data', 'lastError'] as const) {
      const nested = inspect(record[nestedKey], depth + 1)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  return inspect(error, 0)
}

function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { name?: unknown; message?: unknown; cause?: unknown }
  if (error instanceof DOMException && error.name === 'TimeoutError') return false
  if (record.cause instanceof DOMException && record.cause.name === 'TimeoutError') return false
  const message = String(record.message ?? '')
  if (message === 'Request was aborted.' || message.includes('signal is aborted without reason')) return true
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (record.name === 'AbortError' && message.toLowerCase().includes('abort')) return true
  return false
}

function collectDisconnectErrorText(error: unknown): string {
  const parts: string[] = [connectionErrorText(error)]
  if (error && typeof error === 'object' && 'lastError' in error) {
    const lastError = (error as { lastError?: unknown }).lastError
    if (lastError) parts.push(connectionErrorText(lastError))
  }
  return parts.filter(Boolean).join('\n').toLowerCase()
}

function matchTransientStreamDisconnectPattern(error: unknown): string | undefined {
  if (error == null) return undefined
  if (isAbortLikeError(error)) return undefined
  if (getModelDailyQuotaErrorKind(error)) return undefined

  const statusCode = extractHttpStatusCode(error)
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return undefined
  }

  const text = collectDisconnectErrorText(error)
  if (!text) return undefined

  if (isProviderContentFilter(error as SerializedError, text)) return undefined
  if (NON_TRANSIENT_EXCLUSION_PATTERN.test(text)) return undefined

  for (const entry of TRANSIENT_STREAM_DISCONNECT_PATTERNS) {
    if (entry.pattern.test(text)) {
      return entry.label
    }
  }
  return undefined
}

/**
 * Strictly identifies transient transport/stream-level disconnect errors
 * (e.g. HTTP/2 stream failure, ECONNRESET, socket hang up, premature close).
 * Excludes user aborts, 4xx/business/auth/quota/context errors, and content filters.
 */
export function isTransientStreamDisconnectError(error: unknown): boolean {
  return matchTransientStreamDisconnectPattern(error) !== undefined
}

export function getTransientStreamDisconnectReason(error: unknown): string {
  return matchTransientStreamDisconnectPattern(error) ?? 'transient_stream_disconnect'
}

export function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    signal?.throwIfAborted()
    return Promise.resolve()
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Request was aborted.', 'AbortError'))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Request was aborted.', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function buildStreamResumeMessages(
  attemptMessages: ModelMessage[],
  accumulatedMainText: string
): ModelMessage[] {
  return [
    ...attemptMessages,
    {
      role: 'assistant',
      content: accumulatedMainText
    },
    {
      role: 'user',
      content: STREAM_RESUME_INSTRUCTION
    }
  ]
}

/**
 * Finds the longest suffix of `existingText` (up to `maxOverlapChars`)
 * that matches a prefix of `continuationText` (minimum `MIN_OVERLAP_CHARS`).
 */
export function findStreamResumeOverlap(
  existingText: string,
  continuationText: string,
  maxOverlapChars = DEFAULT_MAX_OVERLAP_CHARS
): number {
  if (!existingText || !continuationText) return 0
  const maxLen = Math.min(existingText.length, continuationText.length, maxOverlapChars)
  if (maxLen < MIN_OVERLAP_CHARS) return 0

  for (let len = maxLen; len >= MIN_OVERLAP_CHARS; len--) {
    if (existingText.endsWith(continuationText.slice(0, len))) {
      return len
    }
  }
  return 0
}

export interface StreamResumeStitcher {
  pushDelta: (chunk: TextDeltaChunk) => TextDeltaChunk | undefined
  finishText: (chunk: TextCompleteChunk) => TextCompleteChunk
  flushPendingDelta: () => TextDeltaChunk | undefined
  patchBlockComplete: (chunk: BlockCompleteChunk) => BlockCompleteChunk
  patchResponseComplete: (chunk: LLMResponseCompleteChunk) => LLMResponseCompleteChunk
  getStitchedText: () => string
  getDedupedChars: () => number
}

export function createStreamResumeStitcher(
  existingText: string,
  bufferChars = DEFAULT_STREAM_RESUME_BUFFER_CHARS,
  maxOverlapChars = DEFAULT_MAX_OVERLAP_CHARS
): StreamResumeStitcher {
  let flushed = false
  let rawContinuationText = ''
  let dedupedChars = 0
  let stitchedText = existingText
  let lastDeltaChunk: TextDeltaChunk | undefined

  const computeStitched = (continuation: string): string => {
    if (!flushed) {
      dedupedChars = findStreamResumeOverlap(existingText, continuation, maxOverlapChars)
      flushed = true
    }
    stitchedText = existingText + continuation.slice(dedupedChars)
    return stitchedText
  }

  return {
    pushDelta(chunk: TextDeltaChunk): TextDeltaChunk | undefined {
      if (!chunk.text) return undefined
      rawContinuationText = chunk.text
      lastDeltaChunk = chunk

      if (!flushed && rawContinuationText.length < bufferChars) {
        return undefined
      }

      const combined = computeStitched(rawContinuationText)
      return {
        ...chunk,
        text: combined
      }
    },

    finishText(chunk: TextCompleteChunk): TextCompleteChunk {
      const finalContinuation = chunk.text || rawContinuationText
      rawContinuationText = finalContinuation
      const combined = computeStitched(finalContinuation)
      return {
        ...chunk,
        text: combined
      }
    },

    flushPendingDelta(): TextDeltaChunk | undefined {
      if (flushed || !rawContinuationText) return undefined
      const combined = computeStitched(rawContinuationText)
      return {
        ...(lastDeltaChunk ?? { type: ChunkType.TEXT_DELTA }),
        type: ChunkType.TEXT_DELTA,
        text: combined
      }
    },

    patchBlockComplete(chunk: BlockCompleteChunk): BlockCompleteChunk {
      if (!flushed && rawContinuationText) {
        computeStitched(rawContinuationText)
      }
      if (!chunk.response) return chunk
      return {
        ...chunk,
        response: {
          ...chunk.response,
          text: stitchedText
        }
      }
    },

    patchResponseComplete(chunk: LLMResponseCompleteChunk): LLMResponseCompleteChunk {
      if (!flushed && rawContinuationText) {
        computeStitched(rawContinuationText)
      }
      if (!chunk.response) return chunk
      return {
        ...chunk,
        response: {
          ...chunk.response,
          text: stitchedText
        }
      }
    },

    getStitchedText: () => stitchedText,
    getDedupedChars: () => dedupedChars
  }
}

export const RESUME_SUPPRESSED_CHUNK_TYPES: ReadonlySet<ChunkType> = new Set<ChunkType>([
  ChunkType.LLM_RESPONSE_CREATED,
  ChunkType.BLOCK_CREATED,
  ChunkType.TEXT_START,
  ChunkType.THINKING_START,
  ChunkType.THINKING_DELTA,
  ChunkType.THINKING_COMPLETE
])

export const STREAM_SIDE_EFFECT_CHUNK_TYPES: ReadonlySet<ChunkType> = new Set<ChunkType>([
  ChunkType.MCP_TOOL_CREATED,
  ChunkType.MCP_TOOL_PENDING,
  ChunkType.MCP_TOOL_IN_PROGRESS,
  ChunkType.MCP_TOOL_COMPLETE,
  ChunkType.MCP_TOOL_STREAMING,
  ChunkType.EXTERNEL_TOOL_IN_PROGRESS,
  ChunkType.EXTERNEL_TOOL_COMPLETE,
  ChunkType.WEB_SEARCH_IN_PROGRESS,
  ChunkType.WEB_SEARCH_COMPLETE,
  ChunkType.LLM_WEB_SEARCH_IN_PROGRESS,
  ChunkType.LLM_WEB_SEARCH_COMPLETE,
  ChunkType.IMAGE_CREATED,
  ChunkType.IMAGE_DELTA,
  ChunkType.IMAGE_COMPLETE
])

export function isSuppressedResumeChunk(chunk: Chunk): boolean {
  return RESUME_SUPPRESSED_CHUNK_TYPES.has(chunk.type)
}
