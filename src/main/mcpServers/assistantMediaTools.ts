import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type { ImageFetch } from '@main/services/imageCanvas/protocol'
import { generateStudioImages, readStudioImages } from '@main/services/imageCanvas/studio'
import { ImageStudioRequestError } from '@main/services/imageCanvas/studioRequest'
import { managedApiFetch } from '@main/services/modelTransport/apiFetch'
import { getResourcePath, toAsarUnpackedPath } from '@main/utils'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { ImageCanvasProvider } from '@shared/config/imageCanvas'
import * as z from 'zod'

import { notifyDelivery } from './assistantDelivery'
import { assertSafeOutput, writeAssistantOutput } from './assistantFileSafety'
import { type AssistantImageModel, assistantImageModels as models } from './assistantImageAccess'
import type { AssistantProductOptions } from './assistantProductTools'
import { inlineThree } from './assistantThree'

export type AssistantStudio = {
  provider: ImageCanvasProvider
  session: string
  directory: string
  availableModels: readonly AssistantImageModel[]
  request?: ImageFetch
}
const file = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes('\0'))
const image = z
  .object({
    prompt: z.string().trim().min(1).max(16000),
    quality: z.enum(['fast', 'high']).optional(),
    model: z.enum([models.fast, models.high]).optional(),
    output_path: file.optional()
  })
  .strict()
const edit = image.extend({ image_path: file, mask_path: file.optional() })
const resume = z.object({ task_id: z.uuid(), output_path: file.optional() }).strict()
const three = z.object({ html_path: file, output_path: file.optional() }).strict()
const pathField = { type: 'string' }
export const assistantMediaTools: Tool[] = [
  ...['generate_image', 'edit_image'].map((name) => ({
    name,
    description:
      (name === 'edit_image'
        ? 'Edit a workspace image with prompt and optional same-size PNG mask. Always writes a numbered copy.'
        : 'Generate one PNG illustration or concept image.') +
      ' New jobs require prompt and, for edits, image_path. Uses the current Zen API image studio (billable). Fast selects Grok, high selects GPT. To recover pending work send task_id alone with optional output_path. Do not resubmit with a modified prompt.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 16000 },
        quality: { type: 'string', enum: ['fast', 'high'] },
        model: { type: 'string', enum: Object.values(models) },
        task_id: { type: 'string', format: 'uuid' },
        output_path: pathField,
        ...(name === 'edit_image' ? { image_path: pathField, mask_path: pathField } : {})
      }
    }
  })),
  {
    name: 'inline_three',
    description:
      'Embed offline THREE (THREE.OrbitControls, THREE.RoomEnvironment, THREE.PMREMGenerator, THREE.EffectComposer, THREE.RenderPass, THREE.UnrealBloomPass, THREE.OutputPass, THREE.GLTFLoader for embedded GLB/glTF) at one <!--ZEN_THREE--> before scene code. Saves a new standalone HTML. Check with validate_file.',
    inputSchema: {
      type: 'object',
      properties: { html_path: pathField, output_path: pathField },
      required: ['html_path'],
      additionalProperties: false
    }
  }
]

export function getAssistantMediaTools(studio?: AssistantStudio): Tool[] {
  const available = studio?.availableModels ?? []
  return assistantMediaTools.flatMap((tool) => {
    if (tool.name === 'inline_three') return [tool]
    if (!available.length) return []
    return [
      {
        ...tool,
        description: tool.description?.replace(
          'Fast selects Grok, high selects GPT.',
          available.length === 1
            ? `Both quality options use the only available model, ${available[0]}.`
            : 'Fast selects Grok, high selects GPT.'
        ),
        inputSchema: {
          ...tool.inputSchema,
          properties: { ...tool.inputSchema.properties, model: { type: 'string', enum: [...available] } }
        }
      }
    ]
  })
}
const digest = (data: string) => createHash('sha256').update(data).digest('hex')
function identity(payload: unknown) {
  const h = digest(JSON.stringify(payload))
  return [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-')
}
async function safeInput(file: string, roots: string[]) {
  await assertSafeOutput(file, roots)
  const stat = await fs.promises.lstat(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024)
    throw new Error('Expected a regular workspace file up to 16 MiB')
  return fs.promises.readFile(file)
}
async function reference(file: string, roots: string[]) {
  const sharp = (await import('sharp')).default
  const data = await safeInput(file, roots)
  const pipeline = sharp(data, { limitInputPixels: 40000000 })
  const meta = await pipeline.metadata()
  if (!['png', 'jpeg', 'webp'].includes(meta.format)) throw new Error('Use a PNG, JPEG or WebP reference')
  const { data: bytes, info } = await pipeline.rotate().png().toBuffer({ resolveWithObject: true })
  if (bytes.length > 16 * 1024 * 1024) throw new Error('Reference PNG exceeds 16 MiB')
  return { url: 'data:image/png;base64,' + bytes.toString('base64'), width: info.width, height: info.height }
}
function report(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

type TaskRecord = {
  ownerNode?: 'nas' | 'cloud'
  model: string
  state: 'reserved' | 'accepted' | 'rejected' | 'unknown' | 'completed'
  missing?: boolean
}
const submitting = new Set<string>()
function readTask(file: string): TaskRecord | undefined {
  if (!fs.existsSync(file)) return
  const raw = fs.readFileSync(file, 'utf8')
  // Earlier clients stored only the model. Treat it as a possibly submitted job.
  return raw.startsWith('{') ? JSON.parse(raw) : { model: raw, state: 'unknown' }
}
function recordTask(file: string, record: TaskRecord) {
  const tmp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

export async function callAssistantMediaTool(
  name: string,
  args: Record<string, unknown>,
  product: AssistantProductOptions,
  signal: AbortSignal
): Promise<CallToolResult> {
  const roots = [product.workspace]
  const resolve = (s: string) => path.resolve(product.workspace, s)
  const turn = product.signal ? AbortSignal.any([signal, product.signal]) : signal
  turn.throwIfAborted()
  const options = { signal: turn, onWrite: product.onFileWrite }
  if (name === 'inline_three') {
    const input = three.parse(args)
    const html = resolve(input.html_path)
    const output = resolve(input.output_path ?? html.replace(/\.html?$/i, '-offline.html'))
    if (!/\.html?$/i.test(html) || !output.toLowerCase().endsWith('.html')) throw new Error('HTML files required')
    const bundle = await fs.promises.readFile(
      path.join(toAsarUnpackedPath(getResourcePath()), 'three', 'three.min.js'),
      'utf8'
    )
    const text = inlineThree((await safeInput(html, roots)).toString('utf8'), bundle)
    if (Buffer.byteLength(text) > 16 * 1024 * 1024)
      throw new Error('Standalone HTML exceeds 16 MiB offline review limit')
    const result = await writeAssistantOutput(output, text, roots, options)
    const size = Buffer.byteLength(text)
    notifyDelivery(product, { files: [{ path: result.path, format: 'html', size, verified: false }] }, turn)
    return report({ output_path: result.path, size, status: 'generated', verified: false, validation: 'pending' })
  }
  const studio = product.imageStudio
  if (!studio?.availableModels.length) throw new Error('Image Studio is unavailable for this session')
  const { provider, session, directory } = studio
  const origin = new URL(provider.apiHost).origin
  const scope = digest(JSON.stringify([session, origin, provider.apiKey, name]))
  const dir = path.join(directory, scope)
  const input = 'task_id' in args ? resume.parse(args) : name === 'edit_image' ? edit.parse(args) : image.parse(args)
  const source = 'image_path' in input && typeof input.image_path === 'string' ? resolve(input.image_path) : undefined
  const base = source ? await reference(source, roots) : undefined
  const mask =
    'mask_path' in input && typeof input.mask_path === 'string'
      ? await reference(resolve(input.mask_path), roots)
      : undefined
  if (mask && (mask.width !== base?.width || mask.height !== base.height))
    throw new Error('Mask dimensions must match the source')
  const preferredModel =
    'prompt' in input ? (input.model ?? models[input.quality ?? (source ? 'high' : 'fast')]) : undefined
  const payload =
    'prompt' in input
      ? {
          modelId:
            preferredModel && studio.availableModels.includes(preferredModel)
              ? preferredModel
              : studio.availableModels[0],
          prompt: input.prompt,
          references: base ? [base.url] : [],
          mask: mask?.url
        }
      : undefined
  const id = 'task_id' in input ? input.task_id : identity([scope, payload])
  const marker = path.join(dir, id)
  const known = readTask(marker)
  if (!payload && !known) throw new Error('Unknown task in this session and account')
  const target = resolve(
    input.output_path ?? (source ? source.replace(/\.[^./\\]+$/, '') + '-edit.png' : 'image-' + id + '.png')
  )
  if (!/\.png$/i.test(target)) throw new Error('Output must be a PNG')
  const output = name === 'edit_image' ? target.slice(0, -4) + '-01.png' : target
  await assertSafeOutput(output, roots)
  const bounded = AbortSignal.any([turn, AbortSignal.timeout(60000)])
  const request: ImageFetch = (url, init) => {
    const combined = init?.signal ? AbortSignal.any([bounded, init.signal]) : bounded
    combined.throwIfAborted()
    const params = { ...init, signal: combined, redirect: 'error' as const }
    return studio.request ? studio.request(url, params) : managedApiFetch(url instanceof URL ? url.href : url, params)
  }
  let results: Buffer[]
  const model = payload?.modelId ?? known!.model
  let reserved = false
  const confirm = () => {
    const current = readTask(marker)
    if (current && (current.state === 'reserved' || current.state === 'unknown'))
      recordTask(marker, { model, ownerNode: current.ownerNode, state: 'accepted' })
  }
  if (!payload && known?.state === 'rejected')
    return report({
      status: 'failed',
      state: 'rejected',
      task_id: id,
      next: 'Submit the original request explicitly to retry.'
    })
  try {
    if ((known && known.state !== 'rejected') || !payload) {
      results = await readStudioImages(
        provider,
        { origin, submissionId: id, ownerNode: known?.ownerNode },
        request,
        undefined,
        undefined,
        undefined,
        bounded,
        confirm
      )
    } else {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
      results = await generateStudioImages(
        provider,
        { ...payload, id, providerId: provider.id, size: 'auto', background: 'auto', quality: 'auto', count: 1 },
        request,
        (remote) => {
          // Atomic reservation before POST. Concurrent or restarted calls only read status.
          const existing = readTask(marker)
          const record: TaskRecord = { state: 'reserved', model, ownerNode: remote.ownerNode }
          if (existing) {
            if (existing.state !== 'rejected') throw new Error('Submission already reserved')
            recordTask(marker, record)
          } else fs.writeFileSync(marker, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
          reserved = true
          submitting.add(marker)
        },
        undefined,
        undefined,
        bounded,
        confirm
      )
    }
  } catch (error) {
    const current = readTask(marker)
    const reason =
      error instanceof Error &&
      /^studio_(?:http_4\d\d|generation_failed|server_cancelled|model_unavailable|reference_limit|upgrade_required|parameters_unsupported|model_price_not_configured)$/.test(
        error.message
      )
        ? error.message
        : undefined
    const failure = error instanceof ImageStudioRequestError ? error.failure : undefined
    if (current && current.state !== 'completed' && current.state !== 'rejected') {
      const denied =
        reserved &&
        failure?.operation === 'job-submit' &&
        failure.reason === 'http' &&
        /^4\d\d$/.test(String(failure.httpStatus)) &&
        ![408, 409, 425].includes(Number(failure.httpStatus))
      const missing = failure?.operation === 'job-status' && failure.httpStatus === 404
      // A lost POST may race the first lookup. Require a second independent
      // miss, and never reopen a previously confirmed or still active job.
      if (denied || (missing && current.state === 'unknown' && current.missing && !submitting.has(marker))) {
        recordTask(marker, { model, ownerNode: current.ownerNode, state: 'rejected' })
      } else if ((reserved || !submitting.has(marker)) && current.state !== 'accepted') {
        recordTask(marker, { model, ownerNode: current.ownerNode, state: 'unknown', missing })
      }
    }
    turn.throwIfAborted()
    const task = readTask(marker)
    if (!task) throw new Error(reason ?? 'Image studio unavailable before submission')
    const retry = task.state === 'rejected'
    return report({
      status:
        retry || reason === 'studio_generation_failed' || reason === 'studio_server_cancelled' ? 'failed' : 'pending',
      state: task.state,
      task_id: id,
      reason,
      next: retry
        ? 'Submission not accepted. Retry the original request only on explicit request.'
        : 'Look up this task_id only. Never submit another generation automatically.'
    })
  } finally {
    if (reserved) submitting.delete(marker)
  }
  turn.throwIfAborted()
  const sharp = (await import('sharp')).default
  const { data, info } = await sharp(results[0], { limitInputPixels: 40000000 })
    .png()
    .toBuffer({ resolveWithObject: true })
  const saved = await writeAssistantOutput(output, data, roots, options)
  recordTask(marker, { model, ownerNode: readTask(marker)?.ownerNode, state: 'completed' })
  const result = report({
    status: 'completed',
    task_id: id,
    model,
    output_path: saved.path,
    width: info.width,
    height: info.height
  })
  if (product.vision)
    result.content.push({
      type: 'image',
      mimeType: 'image/jpeg',
      data: (
        await sharp(data)
          .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
          .jpeg()
          .toBuffer()
      ).toString('base64')
    })
  notifyDelivery(product, { files: [{ path: saved.path, format: 'png', size: data.length, verified: true }] }, turn)
  return result
}
