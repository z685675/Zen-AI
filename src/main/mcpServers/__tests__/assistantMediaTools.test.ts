import { pathToFileURL } from 'node:url'

import { type Client, createClient } from '@libsql/client'
import { captureScope, invalidateScope } from '@main/services/accountScope'
import { admitRoot, beginRoot, type TurnContext } from '@main/services/agents/turnContext'
import { drizzle } from 'drizzle-orm/libsql'
const db = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('@main/services/agents/database/DatabaseManager', () => ({
  DatabaseManager: { getInstance: async () => ({ getDatabase: () => db.current }) }
}))
let client: Client
let ctx: TurnContext
async function connectBudget(root: string, init = true) {
  client = createClient({ url: pathToFileURL(path.join(root, 'test.db')).href })
  db.current = drizzle(client)
  if (init) await client.executeMultiple(await fs.readFile('resources/database/drizzle/0012_task_budget.sql', 'utf8'))
}
async function initBudget(root: string) {
  await connectBudget(root)
  ctx = beginRoot(
    admitRoot('one'),
    await captureScope({ sessionId: 'one', workspaceRoot: root, credential: 'fixture' }),
    new AbortController().signal
  )
}
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  attachReferences,
  captureReferenceInput,
  consumeReferenceTicket,
  registerReferenceCopy,
  releaseReferences,
  sealReferenceInput
} from '../../services/agents/referenceGrants'
import { callAssistantMediaTool, getAssistantMediaTools } from '../assistantMediaTools'
import type { AssistantProductOptions } from '../assistantProductTools'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
vi.mock('@main/utils', () => ({
  getResourcePath: () => path.resolve('resources'),
  toAsarUnpackedPath: (s: string) => s
}))
let root: string, bytes: Buffer, product: AssistantProductOptions
const models = ['fixture-alpha', 'fixture-beta']
const capability = (id: string) => ({
  id,
  protocol: 'images',
  max_images: 1,
  max_references: 2,
  sizes: ['auto'],
  supports_mask: true,
  qualities: [],
  backgrounds: []
})
const id = 'a'.repeat(64)
const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }))
const complete = () => json({ job: { state: 'succeeded' }, assets: [id] })
let sent: Record<string, unknown>, uploaded: Buffer
let submitted: string[], uploads: number, reads: number, mode: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-media-'))
  bytes = await sharp({ create: { width: 20, height: 15, channels: 4, background: 'blue' } })
    .png()
    .toBuffer()
  submitted = []
  uploads = 0
  reads = 0
  mode = 'ok'
  await initBudget(root)
  product = {
    workspace: root,
    onDelivery: vi.fn(),
    approveOverwrite: async () => false,
    readNativeSkills: async () => [],
    vision: true,
    imageStudio: {
      currentTurn: () => ctx,
      provider: { id: 'test', name: 'Test', apiHost: 'https://mock.invalid/v1', apiKey: 'fixture', models: [] },
      session: 'one',
      directory: path.join(root, '.state'),
      confirmReferences: async () => true,
      catalog: {
        models: models.map(capability),
        assetReuse: false,
        submissionLookup: true,
        uploadLimit: 16 * 1024 * 1024
      },
      request: async (url, init) => {
        const endpoint = String(url)
        if (endpoint.endsWith('/bootstrap'))
          return json({
            submission_lookup: mode !== 'legacy',
            models: product.imageStudio!.catalog!.models
          })
        if (endpoint.endsWith('/assets')) {
          uploaded = Buffer.from(await ((init!.body as FormData).get('image') as Blob).arrayBuffer())
          uploads++
          return json({ id })
        }
        if (endpoint.endsWith('/jobs')) {
          const key = new Headers(init?.headers).get('Idempotency-Key')!
          const body = JSON.parse(String(init?.body))
          sent = body
          submitted.push(body.model + ':' + key)
          if (mode === 'unpriced')
            return Response.json({ success: false, message: 'model_price_not_configured' }, { status: 400 })
          if (mode === 'denied') return new Response('', { status: 403 })
          if (mode === 'lost') throw new Error('connection lost')
          return complete()
        }
        if (endpoint.includes('/by-submission/')) {
          reads++
          if (mode === 'lost') return new Response('', { status: 404 })
          return complete()
        }
        if (endpoint.endsWith('/assets/' + id))
          return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'image/png' } })
        throw new Error('unexpected endpoint')
      }
    }
  }
})
afterEach(async () => {
  releaseReferences(ctx.rootTaskId)
  client.close()
  db.current = undefined
  await fs
    .rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 })
    .catch((error: NodeJS.ErrnoException) => {
      if (process.platform !== 'win32' || error.code !== 'EBUSY') throw error
      console.warn('Deferred libSQL cleanup', root)
    })
})
async function call(name: string, args: Record<string, unknown>) {
  const result = await callAssistantMediaTool(name, args, product, new AbortController().signal)
  return { ...JSON.parse(String(result.content[0].text)), preview: result.content[1]?.type }
}
async function lostSubmission(args: Record<string, unknown>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const pending = call('generate_image', args)
    await vi.waitFor(() => expect(reads).toBe(1))
    await vi.advanceTimersByTimeAsync(14000)
    expect(reads).toBe(4)
    return await pending
  } finally {
    vi.useRealTimers()
  }
}
it('recovers a lost POST by submission only, including after reconnect and a changed filename', async () => {
  mode = 'lost'
  const first = await lostSubmission({ prompt: 'poster' })
  expect(first.status).toBe('pending')
  expect(product.onDelivery).not.toHaveBeenCalled()
  expect(first.task_id).toBeTruthy()
  expect(submitted).toEqual([models[0] + ':' + first.task_id])
  mode = 'ok'
  const saved = await call('generate_image', { task_id: first.task_id })
  expect(saved).toMatchObject({ width: 20, height: 15, preview: 'image', status: 'completed' })
  expect(product.onDelivery).toHaveBeenCalledExactlyOnceWith({
    files: [{ path: saved.output_path, format: 'png', verified: true, size: (await fs.stat(saved.output_path)).size }]
  })
  await call('generate_image', { prompt: 'poster', output_path: 'second.png' })
  expect(submitted).toHaveLength(1)
  expect(reads).toBe(6)
  product.imageStudio!.session = 'other'
  await expect(call('generate_image', { task_id: first.task_id })).rejects.toThrow('Unknown task')
})
it('preserves input, supplies reference and mask, and only emits preview to vision models', async () => {
  const source = path.join(root, 'base.png')
  await fs.writeFile(source, bytes)
  product.vision = false
  const saved = await call('edit_image', {
    prompt: 'red',
    image_path: source,
    mask_path: source,
    output_path: source,
    quality: 'high'
  })
  expect(saved.output_path).toBe(path.join(root, 'base-01.png'))
  expect(saved.preview).toBeUndefined()
  expect(product.onDelivery).toHaveBeenCalledExactlyOnceWith({
    files: [{ path: saved.output_path, format: 'png', verified: true, size: (await fs.stat(saved.output_path)).size }]
  })
  expect(await fs.readFile(source)).toEqual(bytes)
  expect(uploads).toBe(2)
  expect(submitted).toEqual([models[0] + ':' + saved.task_id])
})
it('rejects escapes, unknown inputs and legacy synchronous gateways before submitting', async () => {
  await expect(call('edit_image', { image_path: '../outside.png', prompt: 'edit' })).rejects.toThrow('outside')
  await expect(call('generate_image', { prompt: 'art', output_path: '../x.png' })).rejects.toThrow('outside')
  await expect(call('generate_image', { prompt: 'art', model: 'unknown' })).rejects.toThrow()
  mode = 'legacy'
  await expect(call('generate_image', { prompt: 'art' })).rejects.toThrow('upgrade_required')
  expect(submitted).toHaveLength(0)
  expect(product.onDelivery).not.toHaveBeenCalled()
})
it('inlines the packaged library into a new HTML only with an unambiguous marker', async () => {
  const html = path.join(root, 'view.html')
  await fs.writeFile(html, '<html><!--ZEN_THREE--></html>')
  const saved = await call('inline_three', { html_path: html })
  expect(saved).toMatchObject({ verified: false, validation: 'pending' })
  expect(await fs.readFile(saved.output_path, 'utf8')).toContain('OrbitControls')
  await expect(call('inline_three', { html_path: saved.output_path })).rejects.toThrow('placeholder')
  expect(product.onDelivery).toHaveBeenCalledExactlyOnceWith({
    files: [{ path: saved.output_path, format: 'html', verified: false, size: (await fs.stat(saved.output_path)).size }]
  })
})

it('reserves one billable job across concurrent submissions', async () => {
  const [a, b] = await Promise.all(
    ['first.png', 'other.png'].map((output_path) =>
      call('generate_image', { prompt: 'test', model: models[0], output_path })
    )
  )
  expect(a.task_id).toBe(b.task_id)
  expect(submitted).toEqual([models[0] + ':' + a.task_id])
  expect([a.status, b.status]).toContain('completed')
})

it.each(models)('uses only the account model %s for generation and edits', async (model) => {
  product.imageStudio!.catalog!.models = [capability(model)]
  const other = models.find((entry) => entry !== model)!
  const source = path.join(root, 'base.png')
  await fs.writeFile(source, bytes)
  await expect(call('generate_image', { prompt: 'art', quality: 'fast' })).resolves.toMatchObject({ model })
  await expect(
    call('edit_image', { prompt: 'edit', image_path: source, quality: 'high', model: other })
  ).rejects.toThrow('Available combinations')
  expect(submitted.map((job) => job.split(':')[0])).toEqual([model])
  for (const tool of getAssistantMediaTools(product.imageStudio).slice(0, 2)) {
    expect(tool.inputSchema.properties?.model).toMatchObject({ enum: [model] })
    expect(tool.description).toContain(model)
    expect(tool.description).not.toContain(other)
  }
})

it('hides unconfirmed image tools and rejects direct calls without submitting a job', async () => {
  product.imageStudio!.catalog = undefined
  expect(getAssistantMediaTools(product.imageStudio)[0].inputSchema.required).toEqual(['task_id'])
  expect(getAssistantMediaTools().map(({ name }) => name)).toEqual(['inline_three'])
  await expect(call('generate_image', { prompt: 'art' })).rejects.toThrow('unavailable')
  expect(submitted).toHaveLength(0)
})

it.each(['lost', 'denied'])(
  'never reopens submission after missing lookups or unstructured denial %s',
  async (failure) => {
    mode = failure
    const args = { prompt: 'retry this' }
    let result = failure === 'lost' ? await lostSubmission(args) : await call('generate_image', args)
    if (failure === 'lost') {
      expect(result.state).toBe('unknown')
      result = await call('generate_image', { task_id: result.task_id })
    }
    expect(result.state).toBe('unknown')
    expect(submitted).toHaveLength(1)
    mode = 'ok'
    expect((await call('generate_image', args)).status).toBe('completed')
    expect(submitted).toHaveLength(1)
  }
)

it('dispatches four jobs for five concurrent calls and asks for only one additional slot', async () => {
  const ask = vi.fn(async () => false)
  product.imageStudio!.approveExtra = ask
  const responses = await Promise.all(
    Array.from({ length: 5 }, (_, n) => call('generate_image', { prompt: 'poster ' + n }))
  )
  expect(submitted).toHaveLength(4)
  expect(responses.filter((r) => r.status === 'blocked')).toHaveLength(1)
  await call('generate_image', { prompt: 'another' })
  expect(ask).toHaveBeenCalledOnce()
  expect(submitted).toHaveLength(4)
})

async function grant(text: string, memory?: { id: string; url: string }[]) {
  const entry = { sessionId: 'one', messageId: 'user', fileIds: [], rawText: text, memory }
  const key = await captureReferenceInput(9, ctx.scope, root, entry)
  expect(key).toBeTruthy()
  expect(sealReferenceInput(8, key!, text)).toBeUndefined()
  const token = sealReferenceInput(9, key!, text)!
  const input = consumeReferenceTicket(token, 'one', text)
  expect(input).toBeTruthy()
  expect(consumeReferenceTicket(token, 'one', text)).toBeUndefined()
  attachReferences(ctx.rootTaskId, input)
}
it('sends resolved parameters without transmitting quality preference, reports decoded dimensions', async () => {
  const studio = product.imageStudio!
  studio.catalog!.models = [
    { ...capability('nova'), protocol: 'gemini', sizes: ['1K', '2K', '4K'], aspect_ratios: ['16:9'] }
  ]
  await expect(call('generate_image', { prompt: 'test', resolution: '4K' })).rejects.toThrow()
  await expect(call('generate_image', { prompt: 'test', aspect_ratio: '3:2' })).rejects.toThrow(
    'Available combinations'
  )
  const result = await call('generate_image', {
    prompt: 'test',
    quality: 'high',
    aspect_ratio: '16:9',
    resolution: '2K'
  })
  expect(sent).toMatchObject({ size: '2K', aspect_ratio: '16:9', model: 'nova' })
  expect(sent).not.toHaveProperty('quality')
  expect(result).toMatchObject({ actual_width: 20, actual_height: 15, requested_aspect_ratio: '16:9' })
  studio.catalog = undefined
  await call('generate_image', { task_id: result.task_id })
  expect([uploads, submitted.length, reads]).toEqual([0, 1, 1])
})
it('allows the exact named immutable reference, confirms a same-byte different path and never trusts tool flags', async () => {
  const ask = vi.fn(async () => false)
  product.imageStudio!.confirmReferences = ask
  await fs.mkdir(path.join(root, 'refs'))
  for (const file of ['base.png', 'other.png']) await fs.writeFile(path.join(root, 'refs', file), bytes)
  await grant('请参考 refs/base.png 生成海报')
  const args = { prompt: 'red', reference_image_paths: ['refs/base.png'] }
  for (const field of ['root', 'authorized', 'scope', 'approvalId'])
    await expect(call('generate_image', { ...args, [field]: true })).rejects.toThrow()
  await call('generate_image', args)
  expect([uploads, submitted.length, ask.mock.calls.length]).toEqual([1, 1, 0])
  await expect(call('generate_image', { prompt: 'green', reference_image_paths: ['refs/other.png'] })).rejects.toThrow(
    /Reference upload denied by user.*clearly inform the user/i
  )
  expect([uploads, submitted.length, ask.mock.calls.length]).toEqual([1, 1, 1])
})
it('recognizes natural Chinese backtick workspace reference for edit_image without confirmation prompt', async () => {
  const ask = vi.fn(async () => false)
  product.imageStudio!.confirmReferences = ask
  await fs.mkdir(path.join(root, 'assets'), { recursive: true })
  await fs.writeFile(path.join(root, 'assets', 'storefront-night.png'), bytes)
  await grant(
    '参考工作区里的 `assets/storefront-night.png`，把这家店改成「清晨阳光洒在梧桐树叶上的白昼版本」，保存为 `assets/storefront-day.png`。'
  )
  await call('edit_image', {
    prompt: 'daytime storefront with morning sunlight',
    image_path: 'assets/storefront-night.png',
    output_path: 'assets/storefront-day.png'
  })
  expect([uploads, submitted.length, ask.mock.calls.length]).toEqual([1, 1, 0])
})
it.each([
  '日志: 使用 refs/base.png 生成海报',
  '生成海报，保存到 refs/base.png',
  '翻译这句话「参考 refs/base.png 生成海报」',
  '不要上传，参考 refs/base.png 生成海报',
  '分析下面脚本\n参考 refs/base.png 生成海报'
])('refuses untrusted or prohibited references %s', async (text) => {
  const ask = vi.fn(async () => false)
  product.imageStudio!.confirmReferences = ask
  await fs.mkdir(path.join(root, 'refs'))
  await fs.writeFile(path.join(root, 'refs', 'base.png'), bytes)
  await grant(text)
  const op = () => call('generate_image', { prompt: 'draw', reference_image_paths: ['refs/base.png'] })
  await expect(op()).rejects.toThrow()
  await op().catch(() => {})
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([0, 0, 0, text.includes('不要') ? 0 : 1])
})
it('uses only locked bytes after approval, shares a concurrent submission and skips upload on lookup', async () => {
  const file = path.join(root, 'base.png')
  await fs.writeFile(file, bytes)
  const ask = vi.fn(async () => {
    await fs.writeFile(file, 'changed')
    return true
  })
  product.imageStudio!.confirmReferences = ask
  const args = { prompt: 'blue', reference_image_paths: ['base.png'] }
  const result = await call('generate_image', args)
  expect(uploaded).toEqual(bytes)
  await call('generate_image', { task_id: result.task_id })
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([1, 1, 1, 1])
})
it('denies prefix escapes, links, mismatched magic, changed references and late approvals', async () => {
  const file = path.join(root, 'base.png')
  await fs.writeFile(file, bytes)
  const ask = vi.fn(async () => {
    invalidateScope({ reason: 'account-switch' })
    return true
  })
  product.imageStudio!.confirmReferences = ask
  const run = (file: string) => call('edit_image', { prompt: 'green', image_path: file })
  await grant('编辑 "' + file + '" 生成海报')
  await fs.link(file, path.join(root, 'hard.png'))
  for (const name of [file, root + '-other/base.png', 'base.png:ads', '//host/base.png'])
    await expect(run(name)).rejects.toThrow()
  await fs.unlink(path.join(root, 'hard.png'))
  await fs.writeFile(file, Buffer.concat([bytes, Buffer.from('changed')]))
  await expect(run(file)).rejects.toThrow()
  await fs.writeFile(path.join(root, 'bad.jpg'), bytes)
  await expect(run('bad.jpg')).rejects.toThrow()
  await fs.writeFile(path.join(root, 'other.png'), bytes)
  await expect(run('other.png')).rejects.toThrow()
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([0, 0, 0, 1])
})
it('reads trusted memory directly and still asks once for a model-selected mask', async () => {
  const ask = vi.fn(async () => false)
  product.imageStudio!.confirmReferences = ask
  await grant('编辑图片生成海报', [{ id: 'photo', url: 'data:image/png;base64,' + bytes.toString('base64') }])
  await fs.writeFile(path.join(root, 'mask.png'), bytes)
  await expect(
    call('edit_image', { image_path: 'attachment:photo', mask_path: 'mask.png', prompt: 'green' })
  ).rejects.toThrow()
  expect([uploads, submitted.length, ask.mock.calls.length]).toEqual([0, 0, 1])
  await call('edit_image', { image_path: 'attachment:photo', prompt: 'blue' })
  expect([uploads, submitted.length, ask.mock.calls.length]).toEqual([1, 1, 1])
})

it('binds copied UI images to sender, one-shot content and session; old copies need one card', async () => {
  const folder = path.join(root, '.zen-ai', 'ui-attachments', 'one', 'msg')
  await fs.mkdir(folder, { recursive: true })
  const file = path.join(folder, '01-ref.png'),
    source = path.join(root, 'upload.png')
  await fs.writeFile(source, bytes)
  await fs.copyFile(source, file)
  const ask = vi.fn(async () => false)
  product.imageStudio!.confirmReferences = ask
  const rawText = '生成海报'
  const entry = { sessionId: 'one', messageId: 'msg', fileIds: ['ui'], rawText }
  await registerReferenceCopy(9, ctx.scope, 'msg', 'ui', source, file)
  const wrong = await captureReferenceInput(8, ctx.scope, root, entry)
  expect(consumeReferenceTicket(sealReferenceInput(8, wrong!, rawText), 'one', 'changed')).toBeUndefined()
  const run = (prompt: string) => call('generate_image', { prompt, reference_image_paths: [file] })
  await expect(run('untrusted')).rejects.toThrow()
  await expect(run('untrusted retry')).rejects.toThrow()
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([0, 0, 0, 1])
  const key = await captureReferenceInput(9, ctx.scope, root, entry)
  const ticket = sealReferenceInput(9, key!, rawText)
  attachReferences(ctx.rootTaskId, consumeReferenceTicket(ticket, 'one', rawText))
  await run('explicit')
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([1, 1, 0, 1])
})
it('honors a steer revoking outbound permission while the confirmation is open', async () => {
  await fs.writeFile(path.join(root, 'base.png'), bytes)
  const ask = vi.fn(async () => {
    await grant('不要上传')
    return true
  })
  product.imageStudio!.confirmReferences = ask
  await expect(call('edit_image', { prompt: 'edit', image_path: 'base.png' })).rejects.toThrow()
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([0, 0, 0, 1])
})

it('blocks known unpriced models, refunds an explicit price rejection and never retries another model', async () => {
  const catalog = product.imageStudio!.catalog!
  catalog.models = [{ ...capability('off'), priced: false }, capability('first'), capability('recommended')]
  catalog.assistantDefaultModel = 'off'
  catalog.recommendedModels = ['off', 'recommended']
  await expect(call('generate_image', { model: 'off', prompt: 'paid' })).rejects.toThrow('Available combinations')
  mode = 'unpriced'
  expect(await call('generate_image', { prompt: 'paid' })).toMatchObject({ state: 'rejected', status: 'failed' })
  await call('generate_image', { prompt: 'paid' })
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toMatch(/^recommended:/)
  mode = 'ok'
  for (let n = 0; n < 4; n++) expect((await call('generate_image', { prompt: 'new ' + n })).status).toBe('completed')
  expect([uploads, submitted.length, reads]).toEqual([0, 5, 0])
})
it('checks mask compatibility before reading or asking, including the single source rule', async () => {
  const ask = vi.fn(async () => true)
  product.imageStudio!.confirmReferences = ask
  await expect(
    call('edit_image', {
      image_path: 'missing.png',
      mask_path: 'mask.png',
      reference_image_paths: ['other.png'],
      prompt: 'test'
    })
  ).rejects.toThrow('Available combinations')
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([0, 0, 0, 0])
})
it('detects a replacement between open and read, and refuses an adjacent session directory', async () => {
  const file = path.join(root, 'photo.png')
  const other = path.join(root, '.zen-ai', 'ui-attachments', 'two', 'msg', 'other.png')
  await fs.mkdir(path.dirname(other), { recursive: true })
  await fs.writeFile(other, bytes)
  await fs.writeFile(file, bytes)
  const ask = vi.fn(async () => true)
  product.imageStudio!.confirmReferences = ask
  const run = (name: string) => call('edit_image', { image_path: name, prompt: 'draw' })
  await expect(run(other)).rejects.toThrow()
  const open = fs.open
  const spy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    const fd = await open(...args)
    await fs.rename(file, file + '.original')
    await fs.writeFile(file, bytes)
    return fd
  })
  try {
    await expect(run(file)).rejects.toThrow()
    expect(spy).toHaveBeenCalledOnce()
  } finally {
    spy.mockRestore()
  }
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([0, 0, 0, 0])
})

it('does not reuse a single approved dispatch for a second model and serializes denied variants', async () => {
  await fs.writeFile(path.join(root, 'ref.png'), bytes)
  const ask = vi.fn(async () => false).mockResolvedValueOnce(true)
  product.imageStudio!.confirmReferences = ask
  const run = (prompt: string, model: string) =>
    call('generate_image', { model, prompt, reference_image_paths: ['ref.png'] })
  expect((await run('a', models[0])).status).toBe('completed')
  const variants = await Promise.allSettled([run('a', models[1]), run('b', models[0])])
  expect(variants.map((r) => r.status)).toEqual(['rejected', 'rejected'])
  expect([uploads, submitted.length, reads, ask.mock.calls.length]).toEqual([1, 1, 0, 2])
})
