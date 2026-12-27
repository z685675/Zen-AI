import { createHash } from 'node:crypto'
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

import { assertCurrent } from '../services/accountScope'
import {
  type ImageIntent,
  importLegacySubmission,
  lookupSubmission,
  markDispatching,
  recordOutcome,
  requestImageGrant,
  reserveImageSlot
} from '../services/agents/taskBudget'
import type { TurnContext } from '../services/agents/turnContext'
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
  currentTurn?: () => TurnContext | undefined
  approveExtra?: (signal: AbortSignal) => Promise<boolean>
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

function readTask(file: string): TaskRecord | undefined {
  if (!fs.existsSync(file)) return
  if (!fs.lstatSync(file).isFile() || fs.lstatSync(path.dirname(file)).isSymbolicLink())
    throw Error('Invalid legacy marker')
  const raw = fs.readFileSync(file, 'utf8')
  // Earlier clients stored only the model. Treat it as a possibly submitted job.
  return raw.startsWith('{') ? JSON.parse(raw) : { model: raw, state: 'unknown' }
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
  const ctx = studio.currentTurn?.()
  if (!ctx || ctx.sessionId !== session || ctx.scope.sessionId !== session)
    throw Error('Unknown task in this session and account')
  const check = () => {
    assertCurrent(ctx.scope)
    ctx.rootSignal?.throwIfAborted()
    ctx.signal.throwIfAborted()
    turn.throwIfAborted()
    if (studio.currentTurn?.() !== ctx || Date.now() >= ctx.deadlineAt) throw Error('Image task expired')
  }
  check()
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
  let id = 'task_id' in input ? input.task_id : identity([scope, payload])
  const legacy = readTask(path.join(dir, id))
  if (legacy) await importLegacySubmission(ctx, id, legacy)
  let known = await lookupSubmission(ctx, id)
  if (!payload && !known) throw Error('Unknown task in this session and account')
  let claim: string | undefined
  if (payload && !known) {
    if (input.output_path) await assertSafeOutput(resolve(input.output_path), roots)
    const intent: ImageIntent = {
      endpoint: provider.apiHost,
      operation: name,
      model: payload.modelId,
      prompt: String(args.prompt),
      size: 'auto',
      quality: 'auto',
      background: 'auto',
      count: 1,
      references: payload.references,
      mask: payload.mask
    }
    check()
    let result = await reserveImageSlot(ctx, intent)
    if (result.kind === 'limit' && !result.denied && studio.approveExtra) {
      const granted = await requestImageGrant(ctx, result.revision, () => studio.approveExtra!(turn))
      if (granted) result = await reserveImageSlot(ctx, intent)
    }
    if (!('submissionId' in result))
      return report({ status: 'blocked', state: result.kind, next: 'Stop. Do not submit another job.' })
    id = result.submissionId
    if (result.kind === 'in_progress') return report({ status: 'pending', task_id: id, state: 'reserved' })
    if (result.kind === 'submit') claim = result.claim
    else known = await lookupSubmission(ctx, id)
  }
  const receipt = { ownerKey: ctx.scope.ownerKey, sessionId: session, submissionId: id }
  if (!claim && !known) throw Error('Unknown task in this session and account')
  if (known?.phase === 'reserved' || known?.phase === 'rejected')
    return report({ status: known.phase === 'reserved' ? 'pending' : 'failed', state: known.phase, task_id: id })
  let dispatched = false
  let results: Buffer[]
  const model = known?.model ?? payload!.modelId
  let output: string
  try {
    check()
    const target = resolve(
      input.output_path ?? (source ? source.replace(/\.[^./\\]+$/, '') + '-edit.png' : 'image-' + id + '.png')
    )
    if (!/\.png$/i.test(target)) throw new Error('Output must be a PNG')
    output = name === 'edit_image' ? target.slice(0, -4) + '-01.png' : target
    await assertSafeOutput(output, roots)
    const bounded = AbortSignal.any([turn, AbortSignal.timeout(60000)])
    const request: ImageFetch = (url, init) => {
      check()
      const combined = init?.signal ? AbortSignal.any([bounded, init.signal]) : bounded
      combined.throwIfAborted()
      const params = { ...init, signal: combined, redirect: 'error' as const }
      return studio.request ? studio.request(url, params) : managedApiFetch(url instanceof URL ? url.href : url, params)
    }
    const confirm = () => recordOutcome(receipt, { phase: 'accepted' })
    if (claim && payload) {
      results = await generateStudioImages(
        provider,
        { ...payload, id, providerId: provider.id, size: 'auto', background: 'auto', quality: 'auto', count: 1 },
        request,
        () => {},
        undefined,
        undefined,
        bounded,
        confirm,
        async (remote) => {
          check()
          await markDispatching(ctx, claim, remote.ownerNode)
          dispatched = true
          check()
        }
      )
    } else {
      const node = known?.ownerNode
      results = await readStudioImages(
        provider,
        { origin, submissionId: id, ownerNode: node === 'nas' || node === 'cloud' ? node : undefined },
        request,
        undefined,
        undefined,
        undefined,
        bounded,
        confirm
      )
    }
    await recordOutcome(receipt, { phase: 'completed' })
  } catch (error) {
    if (claim && !dispatched) {
      await recordOutcome(receipt, { phase: 'local_failure' })
      throw error
    }
    const failure = error instanceof ImageStudioRequestError ? error.failure : undefined
    const rejected =
      dispatched &&
      failure?.operation === 'job-submit' &&
      failure.httpStatus === 400 &&
      error instanceof Error &&
      error.message === 'studio_model_price_not_configured'
    await recordOutcome(
      receipt,
      rejected ? { phase: 'rejected', status: 400, code: 'studio_model_price_not_configured' } : { phase: 'unknown' }
    )
    check()
    const current = await lookupSubmission(ctx, id)
    const reason = error instanceof Error && /^studio_[a-z0-9_]+$/.test(error.message) ? error.message : undefined
    return report({
      status:
        current?.phase === 'rejected' || reason === 'studio_generation_failed' || reason === 'studio_server_cancelled'
          ? 'failed'
          : 'pending',
      state: current?.phase,
      task_id: id,
      reason,
      next: 'Look up this task_id only. Never resubmit automatically.'
    })
  }
  check()
  const sharp = (await import('sharp')).default
  const { data, info } = await sharp(results[0], { limitInputPixels: 40000000 })
    .png()
    .toBuffer({ resolveWithObject: true })
  check()
  const saved = await writeAssistantOutput(output, data, roots, options)
  check()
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
  check()
  notifyDelivery(product, { files: [{ path: saved.path, format: 'png', size: data.length, verified: true }] }, turn)
  return result
}
