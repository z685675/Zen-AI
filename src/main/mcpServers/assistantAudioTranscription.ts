import fs from 'node:fs/promises'
import path from 'node:path'

import { managedApiFetch } from '@main/services/modelTransport/apiFetch'
import type { ManagedSearch } from '@main/services/managedWebSearch'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'

const MAX_CLIENT_AUDIO_BYTES = 100 * 1024 * 1024
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.webm': 'audio/webm'
}

export const TRANSCRIBE_AUDIO_TOOL: Tool = {
  name: 'transcribe_audio',
  description:
    'Transcribe an authorized local audio file (MP3, WAV, M4A, AAC, OGG, FLAC, OPUS, WebM) into text via the Zen-API gateway speech-to-text service. Works with every model (GPT, Claude, Gemini, Grok) at much lower token cost than raw audio input. Use this first for voice memos, meetings, interviews and lectures. Do not fabricate transcripts if the service is disabled or unavailable.',
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: 'Authorized absolute path, or path relative to the workspace root.'
      },
      language: {
        type: 'string',
        description: 'Optional ISO-639-1 language hint such as "zh" or "en".',
        maxLength: 16
      },
      prompt: {
        type: 'string',
        description: 'Optional short terminology/context hint for transcription accuracy.',
        maxLength: 500
      }
    },
    required: ['file_path'],
    additionalProperties: false
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
}

function isInsideRoot(target: string, root: string) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

async function resolveAuthorizedAudioFile(rawPath: string, roots: string[]) {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 4096) throw new Error('Invalid audio file path')
  if (!roots.length) throw new Error('No authorized workspace folders available')
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(roots[0], trimmed)
  const canonicalRoots = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => path.resolve(root))))
  const realFile = await fs.realpath(candidate).catch(() => {
    throw new Error('Audio file does not exist or cannot be accessed')
  })
  if (!canonicalRoots.some((root) => isInsideRoot(realFile, root))) {
    throw new Error('Audio file is outside authorized folders')
  }
  const stat = await fs.stat(realFile)
  if (!stat.isFile()) throw new Error('Target path must be a regular audio file')
  const ext = path.extname(realFile).toLowerCase()
  const mime = AUDIO_MIME_BY_EXT[ext]
  if (!mime) {
    throw new Error(
      `Unsupported audio format "${ext || 'unknown'}". Supported formats: ${Object.keys(AUDIO_MIME_BY_EXT).join(', ')}.`
    )
  }
  if (stat.size === 0) throw new Error('Audio file is empty')
  if (stat.size > MAX_CLIENT_AUDIO_BYTES) {
    throw new Error('Audio file exceeds the 100 MiB client limit. Please split or compress the audio first.')
  }
  return { realFile, mime, fileName: path.basename(realFile), size: stat.size }
}

export async function transcribeAssistantAudio(
  args: Record<string, unknown>,
  roots: string[],
  managed: ManagedSearch | undefined,
  callerSignal?: AbortSignal,
  fetcher: typeof managedApiFetch = managedApiFetch
) {
  if (typeof args.file_path !== 'string' || !args.file_path.trim()) {
    throw new Error('file_path is required')
  }
  if (!managed?.baseURL || !managed.apiKey) {
    throw new Error(
      'Gateway speech-to-text is unavailable because this session is not connected to a managed Zen-API gateway.'
    )
  }

  const { realFile, mime, fileName } = await resolveAuthorizedAudioFile(args.file_path, roots)
  const audioBuffer = await fs.readFile(realFile)

  const endpoint = new URL('/v1/audio/transcribe', managed.baseURL)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error('Invalid managed gateway URL')
  }

  const form = new FormData()
  form.append('file', new Blob([audioBuffer], { type: mime }), fileName)
  if (typeof args.language === 'string' && args.language.trim()) {
    form.append('language', args.language.trim().slice(0, 16))
  }
  if (typeof args.prompt === 'string' && args.prompt.trim()) {
    form.append('prompt', args.prompt.trim().slice(0, 500))
  }

  const timeout = AbortSignal.timeout(180_000)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout

  const response = await fetcher(endpoint.href, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${managed.apiKey}`,
      Accept: 'application/json'
    },
    body: form,
    signal,
    redirect: 'error',
    credentials: 'omit'
  })

  const rawText = await response.text()
  if (Buffer.byteLength(rawText, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new Error('Transcription response exceeded size limit')
  }

  let payload: Record<string, unknown> | undefined
  try {
    payload = JSON.parse(rawText) as Record<string, unknown>
  } catch {
    payload = undefined
  }

  if (!response.ok) {
    const errObj = payload?.error as { code?: string; message?: string } | undefined
    const code = errObj?.code ?? ''
    if (
      code === 'audio_transcription_disabled' ||
      code === 'audio_transcription_not_configured' ||
      response.status === 404
    ) {
      throw new Error(
        'Gateway speech-to-text is not enabled or configured in the Zen-API panel yet. Ask the administrator to configure it under Voice Transcription.'
      )
    }
    if (code === 'file_too_large' || response.status === 413) {
      throw new Error('Audio file exceeds the gateway maximum size limit. Please compress or split the recording.')
    }
    throw new Error(errObj?.message || `Gateway speech-to-text failed (HTTP ${response.status})`)
  }

  const text = typeof payload?.text === 'string' ? payload.text : ''
  const language = typeof payload?.language === 'string' ? payload.language : undefined
  const duration = typeof payload?.duration === 'number' ? payload.duration : undefined
  const model = typeof payload?.model === 'string' ? payload.model : undefined
  const segments = Array.isArray(payload?.segments) ? payload.segments : undefined

  return {
    status: 'ok',
    file: fileName,
    model,
    language,
    duration,
    text,
    ...(segments?.length ? { segments } : {})
  }
}
