import { pathToFileURL } from 'node:url'

import { type Client, createClient } from '@libsql/client'
import { captureScope } from '@main/services/accountScope'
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

import { assistantImageModels } from '../assistantImageAccess'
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
const models = [assistantImageModels.high, assistantImageModels.fast]
const id = 'a'.repeat(64)
const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }))
const complete = () => json({ job: { state: 'succeeded' }, assets: [id] })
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
      availableModels: models,
      request: async (url, init) => {
        const endpoint = String(url)
        if (endpoint.endsWith('/bootstrap'))
          return json({
            submission_lookup: mode !== 'legacy',
            models: product.imageStudio!.availableModels.map((id) => ({
              id,
              protocol: 'images',
              max_images: 1,
              max_references: 2,
              sizes: ['auto']
            }))
          })
        if (endpoint.endsWith('/assets')) {
          uploads++
          return json({ id })
        }
        if (endpoint.endsWith('/jobs')) {
          const key = new Headers(init?.headers).get('Idempotency-Key')!
          const body = JSON.parse(String(init?.body))
          submitted.push(body.model + ':' + key)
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
  expect(submitted).toEqual([models[1] + ':' + first.task_id])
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
  product.imageStudio!.availableModels = [model]
  const other = models.find((entry) => entry !== model)!
  const source = path.join(root, 'base.png')
  await fs.writeFile(source, bytes)
  await expect(call('generate_image', { prompt: 'art', quality: 'fast' })).resolves.toMatchObject({ model })
  await expect(
    call('edit_image', { prompt: 'edit', image_path: source, quality: 'high', model: other })
  ).resolves.toMatchObject({ model })
  expect(submitted.map((job) => job.split(':')[0])).toEqual([model, model])
  for (const tool of getAssistantMediaTools(product.imageStudio).slice(0, 2)) {
    expect(tool.inputSchema.properties?.model).toMatchObject({ enum: [model] })
    expect(tool.description).toContain(model)
    expect(tool.description).not.toContain(other)
  }
})

it('hides unconfirmed image tools and rejects direct calls without submitting a job', async () => {
  product.imageStudio!.availableModels = []
  expect(getAssistantMediaTools(product.imageStudio).map(({ name }) => name)).toEqual(['inline_three'])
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
