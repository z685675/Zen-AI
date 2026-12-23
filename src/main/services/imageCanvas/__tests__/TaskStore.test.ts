import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ImageCanvasProvider, ImageCanvasRequest } from '@shared/config/imageCanvas'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')

import { installClientConnectionRouter, routeManagedFetch } from '../../modelTransport/apiFetch'
import { ClientConnectionRouter } from '../../modelTransport/routes'
import { pixelBlend } from '../edit/pixelBlend'
import { renderProtectionMask } from '../edit/renderEditMask'
import { ImageCanvasTaskStore } from '../TaskStore'

const directories: string[] = []
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'zen-canvas-'))
  directories.push(path)
  return path
}
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})
const provider: ImageCanvasProvider = {
  id: 'p',
  name: 'Test',
  apiHost: 'https://example.test',
  apiKey: 'never-persist-this-key',
  models: [{ id: 'gpt-image-test', name: 'Test', protocol: 'openai' }]
}
const input = (): ImageCanvasRequest => ({
  id: randomUUID(),
  providerId: 'p',
  modelId: 'gpt-image-test',
  prompt: 'Test image',
  references: [],
  count: 1,
  size: '1:1',
  quality: 'auto',
  background: ''
})

describe('durable image canvas tasks', () => {
  it('imports legacy prompts and images, retries unavailable files, and does not restore a deleted record', async () => {
    const path = directory()
    const request = vi.fn()
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    const record = { id: 'old', prompt: 'old prompt', assets: [{ name: 'first.png' }, { name: 'second.png' }] }
    const read = vi.fn().mockResolvedValueOnce(png).mockRejectedValueOnce(new Error('missing')).mockResolvedValue(png)
    const store = new ImageCanvasTaskStore(path, request)
    expect(await store.importLegacy(record, read)).toBe(1)
    const restored = new ImageCanvasTaskStore(path, request)
    expect(await restored.importLegacy(record, read)).toBe(0)
    const [task] = restored.history()
    expect(task).toMatchObject({ importedLegacy: true, prompt: record.prompt, status: 'completed' })
    expect(task.assets).toHaveLength(2)
    expect((await restored.asset(task.assets[0])).startsWith('data:image/png;base64,')).toBe(true)
    expect(read).toHaveBeenCalledTimes(3)
    restored.remove(task.id)
    expect(await new ImageCanvasTaskStore(path, request).importLegacy(record, read)).toBe(0)
    expect(new ImageCanvasTaskStore(path, request).history()).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })
  it('reuses a generated result as a reference after restart without uploading the normalized PNG', async () => {
    const zen = { ...provider, apiHost: 'https://zenai.925636.xyz' }
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } })
      .png({ compressionLevel: 0 })
      .toBuffer()
    const remoteId = 'a'.repeat(64)
    const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }))
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/bootstrap'))
        return json({
          submission_lookup: true,
          asset_reuse: true,
          models: [
            {
              id: 'gpt-image-test',
              protocol: 'images',
              sizes: ['auto'],
              qualities: [],
              backgrounds: [],
              max_references: 4,
              max_images: 1
            }
          ]
        })
      if (init?.method === 'HEAD') return new Response(null, { status: 200 })
      if (url.endsWith('/jobs')) return json({ job: { state: 'succeeded' }, assets: [remoteId] })
      if (url.endsWith('/assets')) {
        expect((init!.headers as Headers).get('Authorization')).toBe('Bearer rotated-key')
        return json({ id: 'b'.repeat(64) })
      }
      return new Response(new Uint8Array(png))
    })
    const path = directory()
    const first = input()
    const store = new ImageCanvasTaskStore(path, request)
    store.submit(zen, first)
    await vi.waitFor(() => expect(store.task(first.id)?.status).toBe('completed'))
    const reference = await store.asset(store.task(first.id)!.assets[0])
    const restored = new ImageCanvasTaskStore(path, request)
    const second = { ...input(), references: [reference] }
    restored.submit(zen, second)
    await vi.waitFor(() => expect(restored.task(second.id)?.status).toBe('completed'))
    const submissions = request.mock.calls.filter(([url]) => url.endsWith('/jobs'))
    expect(submissions).toHaveLength(2)
    expect(JSON.parse(submissions[1][1]!.body as string).asset_ids).toEqual([remoteId])
    expect(request.mock.calls.filter(([, init]) => init?.method === 'HEAD')).toHaveLength(1)
    expect(request.mock.calls.filter(([url]) => url.endsWith('/assets'))).toHaveLength(0)
    expect(readFileSync(join(path, 'studio-assets.json'), 'utf8')).not.toContain(zen.apiKey)
    const third = { ...input(), references: [reference] }
    restored.submit({ ...zen, apiKey: 'rotated-key' }, third)
    await vi.waitFor(() => expect(restored.task(third.id)?.status).toBe('completed'))
    expect(request.mock.calls.filter(([url]) => url.endsWith('/assets'))).toHaveLength(1)
    expect(request.mock.calls.filter(([, init]) => init?.method === 'HEAD')).toHaveLength(1)
    expect(request.mock.calls.filter(([url]) => url.endsWith('/jobs'))).toHaveLength(3)
    expect(readFileSync(join(path, 'studio-assets.json'), 'utf8')).not.toContain('rotated-key')
  })
  it.each(['bootstrap', 'reference-upload'] as const)(
    'records a %s failure as not submitted rather than possibly billed',
    async (operation) => {
      const zen = { ...provider, apiHost: 'https://zenai.925636.xyz' }
      const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
        .png()
        .toBuffer()
      const payload = { ...input(), references: [`data:image/png;base64,${png.toString('base64')}`] }
      const request = vi.fn(async (url: string) => {
        if (url.endsWith('/bootstrap') && operation !== 'bootstrap')
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                submission_lookup: true,
                models: [
                  {
                    id: payload.modelId,
                    protocol: 'images',
                    sizes: ['1024x1024'],
                    qualities: [],
                    backgrounds: [],
                    max_references: 4,
                    max_images: 1
                  }
                ]
              }
            })
          )
        throw new TypeError('private-key and upstream response must not be persisted')
      })
      const path = directory()
      const store = new ImageCanvasTaskStore(path, request)
      store.submit(zen, payload)
      await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('failed'), { timeout: 5000 })
      const task = store.task(payload.id)!
      expect(task).toMatchObject({
        recoverable: false,
        error: operation === 'bootstrap' ? 'studio_bootstrap_failed' : 'studio_reference_upload_failed',
        diagnostics: {
          transport: 'studio',
          generationSubmitted: false,
          failedPhase: operation === 'bootstrap' ? 'configuring' : 'uploading',
          requestFailure: { operation, reason: 'network', errorName: 'TypeError', attempt: 2 }
        }
      })
      expect(request.mock.calls.filter(([url]) => url.endsWith('/jobs'))).toHaveLength(0)
      expect(
        request.mock.calls.filter(([url]) => url.endsWith(operation === 'bootstrap' ? '/bootstrap' : '/assets'))
      ).toHaveLength(2)
      expect(readFileSync(join(path, 'tasks.json'), 'utf8')).not.toContain('private-key')
      const restored = new ImageCanvasTaskStore(path, request)
      expect(JSON.parse(JSON.stringify(restored.task(payload.id)))).toEqual(JSON.parse(JSON.stringify(task)))
      const previousCalls = request.mock.calls.length
      restored.submit(zen, payload)
      expect(request).toHaveBeenCalledTimes(previousCalls)
    }
  )
  it('marks interrupted preparation as not submitted, without replaying it on restart', () => {
    const path = directory()
    const payload = input()
    writeFileSync(
      join(path, 'tasks.json'),
      JSON.stringify([
        {
          ...payload,
          assets: [],
          createdAt: new Date().toISOString(),
          status: 'running',
          fingerprint: 'previous',
          phase: 'uploading',
          diagnostics: {
            transport: 'studio',
            generationSubmitted: false,
            protocol: 'openai',
            capabilityRevision: 'previous',
            capabilitySource: 'server',
            attempts: 1,
            phaseDurationsMs: {}
          }
        }
      ])
    )
    const request = vi.fn()
    const store = new ImageCanvasTaskStore(path, request)
    expect(store.task(payload.id)).toMatchObject({
      status: 'failed',
      error: 'studio_preparation_interrupted',
      diagnostics: { failedPhase: 'uploading', generationSubmitted: false }
    })
    expect(request).not.toHaveBeenCalled()
  })
  it('reads a legacy server resolution preflight rejection as failed without recovery or another submission', async () => {
    const zen: ImageCanvasProvider = { ...provider, apiHost: 'https://zenai.925636.xyz' }
    const request = vi.fn(async (url: string) => {
      if (url.endsWith('/bootstrap'))
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              submission_lookup: true,
              models: [
                {
                  id: 'gpt-image-test',
                  protocol: 'images',
                  sizes: ['1024x1024'],
                  qualities: [],
                  backgrounds: [],
                  max_references: 0,
                  max_images: 1
                }
              ]
            }
          })
        )
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            job: {
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              state: 'failed',
              error_code: 'image_resolution_unavailable',
              failed_stage: 'preparing'
            },
            assets: []
          }
        })
      )
    })
    const store = new ImageCanvasTaskStore(directory(), request)
    const payload = { ...input(), size: 'auto' }
    store.submit(zen, payload)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('failed'))
    expect(store.task(payload.id)).toMatchObject({
      recoverable: false,
      error: 'studio_server_image_resolution_unavailable',
      diagnostics: { failedPhase: 'preparing' }
    })
    expect(request.mock.calls.filter(([url]) => url.endsWith('/jobs'))).toHaveLength(1)
  })
  it('includes the current phase in live timing snapshots without changing durable counters', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(100)
    let respond: (response: Response) => void = () => {}
    const request = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve
        })
    )
    const path = directory()
    const store = new ImageCanvasTaskStore(path, request)
    const payload = input()
    try {
      store.submit(provider, payload)
      now.mockReturnValue(1100)
      expect(store.task(payload.id)?.diagnostics?.phaseDurationsMs.generating).toBe(1000)
      expect(store.task(payload.id)?.diagnostics?.phaseDurationsMs.generating).toBe(1000)
      expect(
        JSON.parse(readFileSync(join(path, 'tasks.json'), 'utf8'))[0].diagnostics.phaseDurationsMs.generating
      ).toBeUndefined()
      respond(new Response('', { status: 400 }))
      await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('failed'))
      expect(store.task(payload.id)?.diagnostics?.phaseDurationsMs.generating).toBe(1000)
    } finally {
      now.mockRestore()
    }
  })
  it('deduplicates accepted requests, archives images and restores results without another upstream request', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    const request = vi
      .fn()
      .mockImplementation(async () => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] })))
    const path = directory()
    const store = new ImageCanvasTaskStore(path, request)
    const payload = input()
    store.submit(provider, payload)
    store.submit(provider, payload)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('completed'))
    expect(request).toHaveBeenCalledOnce()
    const restored = new ImageCanvasTaskStore(path, request)
    restored.submit(provider, payload)
    expect(request).toHaveBeenCalledOnce()
    expect(await restored.asset(restored.task(payload.id)!.assets[0])).toMatch(/^data:image\/png;base64,/)
    expect(readFileSync(join(path, 'tasks.json'), 'utf8')).not.toContain(provider.apiKey)
    expect(restored.task(payload.id)?.diagnostics).toMatchObject({
      protocol: 'openai',
      capabilitySource: 'builtin',
      attempts: 1,
      capabilityRevision: expect.stringMatching(/^[a-f0-9]{16}$/),
      finishedAt: expect.any(String),
      phaseDurationsMs: { generating: expect.any(Number), decoding: expect.any(Number), saving: expect.any(Number) }
    })
    expect(() => restored.submit(provider, { ...payload, prompt: 'different paid request' })).toThrow(
      'request_id_conflict'
    )
    await expect(restored.asset('../secret')).rejects.toThrow('asset_unavailable')
  })

  it('does not replay interrupted tasks after restart', () => {
    const path = directory()
    const payload = input()
    writeFileSync(
      join(path, 'tasks.json'),
      JSON.stringify([
        { ...payload, status: 'running', createdAt: new Date().toISOString(), assets: [], fingerprint: 'existing' }
      ])
    )
    const request = vi.fn()
    const store = new ImageCanvasTaskStore(path, request)
    expect(store.task(payload.id)).toMatchObject({ status: 'uncertain', error: 'interrupted_check_provider' })
    expect(request).not.toHaveBeenCalled()
  })

  it('saves a generated image automatically after a temporary download failure', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    const payload = { ...input(), size: '4096x4096' }
    const zen = { ...provider, apiHost: 'https://zenai.925636.xyz' }
    const assetId = 'b'.repeat(64)
    const serverJobId = randomUUID()
    let downloads = 0
    const request = vi.fn().mockImplementation(async (url) => {
      if (url.endsWith('/bootstrap'))
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              submission_lookup: true,
              models: [
                {
                  id: payload.modelId,
                  protocol: 'images',
                  sizes: ['1024x1024'],
                  qualities: [],
                  backgrounds: [],
                  max_references: 4,
                  max_images: 1
                }
              ]
            }
          })
        )
      if (url.endsWith('/jobs'))
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              job: { id: serverJobId, state: 'succeeded', relay_ms: 245000, archiving_ms: 2000, relay_status: 200 },
              assets: [assetId]
            }
          })
        )
      downloads++
      if (downloads === 1) throw new TypeError('connection lost')
      return new Response(new Uint8Array(png))
    })
    const store = new ImageCanvasTaskStore(directory(), request)
    store.submit(zen, payload)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('completed'), { timeout: 5000 })
    expect(downloads).toBe(2)
    expect(store.task(payload.id)?.outputSizes).toEqual(['2x2'])
    expect(store.task(payload.id)?.diagnostics).toMatchObject({
      protocol: 'openai',
      capabilitySource: 'server',
      capabilityRevision: 'server-unversioned',
      attempts: 1,
      phaseDurationsMs: { downloading: expect.any(Number) },
      server: { jobId: serverJobId, phaseDurationsMs: { relay: 245000, archiving: 2000 }, httpStatus: 200 }
    })
    expect(store.task(payload.id)?.diagnostics?.phaseDurationsMs.downloading).toBeGreaterThanOrEqual(900)
    expect(request.mock.calls.filter(([url]) => url.endsWith('/jobs'))).toHaveLength(1)
    expect(await store.asset(store.task(payload.id)!.assets[0])).toMatch(/^data:image\/png;base64,/)
  })

  it('records ambiguous failures and never retries a possibly billed POST', async () => {
    const request = vi.fn().mockRejectedValue(new Error('socket lost after POST; secret-key'))
    const store = new ImageCanvasTaskStore(directory(), request)
    const payload = input()
    store.submit(provider, payload)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('uncertain'))
    store.submit(provider, payload)
    expect(request).toHaveBeenCalledOnce()
    expect(store.task(payload.id)?.error).not.toContain('secret-key')
    expect(store.task(payload.id)?.diagnostics?.failedPhase).toBe('generating')
  })

  it('recovers a persisted remote job with reads only after restart', async () => {
    const path = directory()
    const payload = input()
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    writeFileSync(
      join(path, 'tasks.json'),
      JSON.stringify([
        {
          id: payload.id,
          providerId: 'p',
          modelId: payload.modelId,
          prompt: payload.prompt,
          status: 'running',
          createdAt: new Date().toISOString(),
          assets: [],
          fingerprint: 'old',
          remote: { origin: 'https://zenai.925636.xyz', submissionId: payload.id }
        }
      ])
    )
    const asset = randomUUID()
    const request = vi
      .fn()
      .mockImplementation(async (url) =>
        url.includes('/jobs/')
          ? new Response(JSON.stringify({ success: true, data: { job: { state: 'succeeded' }, assets: [asset] } }))
          : new Response(new Uint8Array(png))
      )
    const store = new ImageCanvasTaskStore(path, request)
    expect(store.task(payload.id)).toMatchObject({ status: 'uncertain', recoverable: true })
    store.recover({ ...provider, apiHost: 'https://zenai.925636.xyz' }, payload.id)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('completed'))
    expect(request.mock.calls.every(([, init]) => !init.method || init.method === 'GET')).toBe(true)
    expect(readFileSync(join(path, 'tasks.json'), 'utf8')).not.toContain(provider.apiKey)
    const localAssetId = store.task(payload.id)!.assets[0]
    const saved = await store.asset(localAssetId)
    expect(saved).toMatch(/^data:image\/png;base64,/)

    writeFileSync(join(path, `${localAssetId}.png`), 'unreadable')
    const zen = { ...provider, apiHost: 'https://zenai.925636.xyz' }
    expect(() => store.recover(zen, payload.id, randomUUID())).toThrow('asset_unavailable')
    request.mockClear()
    expect(store.recover(zen, payload.id, localAssetId).status).toBe('running')
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('completed'))
    expect(request).toHaveBeenCalled()
    expect(request.mock.calls.every(([, init]) => !init.method || init.method === 'GET')).toBe(true)
    expect(store.task(payload.id)?.assets).toEqual([localAssetId])
    expect(await store.asset(localAssetId)).toBe(saved)
  })
  it('persists reusable parameters and references and removes only the selected record', async () => {
    const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: 'green' } })
      .png()
      .toBuffer()
    const reference = `data:image/png;base64,${png.toString('base64')}`
    const request = vi
      .fn()
      .mockImplementation(async () => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] })))
    const path = directory()
    const store = new ImageCanvasTaskStore(path, request)
    const payload = { ...input(), references: [reference], size: '1536x1024', aspectRatio: '3:2', quality: 'high' }
    store.submit(provider, payload)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('completed'))
    const restored = new ImageCanvasTaskStore(path, request)
    const task = restored.task(payload.id)!
    expect(task.parameters).toMatchObject({ size: '1536x1024', aspectRatio: '3:2', quality: 'high' })
    expect(await restored.asset(task.referenceAssets![0])).toBe(reference)
    expect(readFileSync(join(path, 'tasks.json'), 'utf8')).not.toContain(reference)
    expect(readFileSync(join(path, 'tasks.json'), 'utf8')).not.toContain(provider.apiKey)
    restored.remove(task.id)
    await expect(restored.asset(task.assets[0])).rejects.toThrow('asset_unavailable')
    expect(new ImageCanvasTaskStore(path, request).history()).toEqual([])
    expect(request).toHaveBeenCalledOnce()
  })
  it('binds a recoverable task to its original credentials and never queries with a replacement key', async () => {
    const payload = input()
    const zen = { ...provider, apiHost: 'https://zenai.925636.xyz' }
    const request = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/bootstrap'))
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              submission_lookup: true,
              models: [
                {
                  id: payload.modelId,
                  protocol: 'images',
                  sizes: ['1024x1024'],
                  qualities: [],
                  backgrounds: [],
                  max_references: 4,
                  max_images: 1
                }
              ]
            }
          })
        )
      if (url.endsWith('/jobs'))
        return new Response(
          JSON.stringify({ success: true, data: { job: { state: 'succeeded' }, assets: [randomUUID()] } })
        )
      return new Response('', { status: 403 })
    })
    const store = new ImageCanvasTaskStore(directory(), request)
    store.submit(zen, payload)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('uncertain'))
    const calls = request.mock.calls.length
    expect(() => store.recover({ ...zen, apiKey: 'another-account' }, payload.id)).toThrow(
      'provider_configuration_changed'
    )
    expect(request).toHaveBeenCalledTimes(calls)
    expect(request.mock.calls.filter(([url]) => url.endsWith('/jobs'))).toHaveLength(1)
  })
  it('rejects path-bearing asset records instead of using a corrupt index for cleanup', () => {
    const path = directory()
    writeFileSync(
      join(path, 'tasks.json'),
      JSON.stringify([{ ...input(), status: 'completed', assets: ['../../private'], fingerprint: 'old' }])
    )
    expect(() => new ImageCanvasTaskStore(path, vi.fn())).toThrow('invalid_task_index')
  })
  it('validates reference bytes before a generation can be billed', async () => {
    const request = vi.fn()
    const store = new ImageCanvasTaskStore(directory(), request)
    const payload = { ...input(), references: ['data:image/png;base64,iVBORw0KGgo='] }
    store.submit(provider, payload)
    await vi.waitFor(() => expect(store.task(payload.id)).toMatchObject({ status: 'failed', error: 'invalid_image' }))
    expect(request).not.toHaveBeenCalled()
  })
  it('keeps partial output visible without submitting the missing images again', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    const request = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] })))
    const store = new ImageCanvasTaskStore(directory(), request)
    const payload = { ...input(), count: 2 }
    store.submit(provider, payload)
    await vi.waitFor(() =>
      expect(store.task(payload.id)).toMatchObject({ status: 'uncertain', error: 'partial_image_result' })
    )
    expect(store.task(payload.id)?.assets).toHaveLength(1)
    expect(await store.asset(store.task(payload.id)!.assets[0])).toMatch(/^data:image\/png;base64,/)
    expect(request).toHaveBeenCalledOnce()
  })

  it('identifies an invalid result during decoding and keeps diagnostics isolated from credentials', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('not-an-image').toString('base64') }] }))
      )
    const path = directory()
    const store = new ImageCanvasTaskStore(path, request)
    const payload = input()
    store.submit(provider, payload)
    await vi.waitFor(() => expect(store.task(payload.id)?.status).toBe('uncertain'))
    expect(store.task(payload.id)).toMatchObject({
      error: 'invalid_result_image',
      diagnostics: { failedPhase: 'decoding', attempts: 1 }
    })
    const view = store.task(payload.id)!
    view.diagnostics!.phaseDurationsMs.decoding = -999
    expect(store.task(payload.id)?.diagnostics?.phaseDurationsMs.decoding).toBeGreaterThanOrEqual(0)
    expect(readFileSync(join(path, 'tasks.json'), 'utf8')).not.toContain(provider.apiKey)
    expect(request).toHaveBeenCalledOnce()
  })
})

it.each([404, 401, 403, 429, 500, 0])('locates legacy image jobs only for an explicit miss (%i)', async (status) => {
  const nas = 'https://direct.925636.xyz:36843'
  const cloud = 'https://zenai.925636.xyz'
  const policy = {
    schemaVersion: 1,
    mode: 'auto',
    directOrigin: nas,
    fallbackOrigin: cloud,
    version: 3,
    deploymentId: 'a'.repeat(32),
    updatedAt: '2026-12-01T00:00:00Z'
  }
  installClientConnectionRouter(
    new ClientConnectionRouter({
      load: () => policy,
      save: vi.fn(),
      fetch: async (target) => Response.json(String(target).endsWith('/connections') ? { data: policy } : policy)
    })
  )
  const zen = { ...provider, apiHost: cloud }
  const path = directory()
  const id = randomUUID()
  const file = join(path, 'tasks.json')
  const providerBinding = createHash('sha256')
    .update(JSON.stringify([cloud, zen.apiKey, []]))
    .digest('hex')
  writeFileSync(
    file,
    JSON.stringify([
      {
        ...input(),
        id,
        status: 'uncertain',
        createdAt: new Date().toISOString(),
        assets: [],
        fingerprint: 'old',
        providerBinding,
        remote: { origin: cloud, submissionId: id }
      }
    ])
  )
  const owner = () => JSON.parse(readFileSync(file, 'utf8'))[0].remote.ownerNode
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
    .png()
    .toBuffer()
  const seen: string[] = []
  const request = routeManagedFetch(async (target, init) => {
    expect(init?.method).toBe('GET')
    const u = new URL(String(target))
    seen.push(u.origin)
    if (u.pathname.includes('/assets/')) {
      expect(owner()).toBe('cloud')
      return new Response(new Uint8Array(png))
    }
    expect(owner()).toBeUndefined()
    if (u.origin === nas)
      return Response.json(
        { success: false, message: status ? 'job_unavailable' : 'unknown' },
        { status: status || 404 }
      )
    return Response.json({ success: true, data: { job: { state: 'succeeded' }, assets: [randomUUID()] } })
  })
  const store = new ImageCanvasTaskStore(path, request)
  expect(() => store.recover({ ...zen, apiKey: 'changed' }, id)).toThrow('provider_configuration_changed')
  store.recover(zen, id)
  await vi.waitFor(() => expect(store.task(id)?.status).not.toBe('running'))
  expect(seen).toEqual(status === 404 ? [nas, cloud, cloud] : [nas])
  expect(owner()).toBe(status === 404 ? 'cloud' : undefined)
  if (status === 404) expect(store.task(id)?.status).toBe('completed')
})

describe('phase zero preflight and asset ownership', () => {
  const png = async (color = 'blue') =>
    sharp({ create: { width: 4, height: 3, channels: 4, background: color } })
      .png()
      .toBuffer()
  const url = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64')
  const response = (bytes: Buffer) => Response.json({ data: [{ b64_json: bytes.toString('base64') }] })
  const compiled = (asset: string, reference: string) => ({
    provider,
    input: { ...input(), references: [reference], batchId: randomUUID() },
    sourceAssetId: asset,
    editFingerprint: 'a'.repeat(64),
    displayPrompt: 'display only',
    editMeta: { strategy: 'native-mask' as const, annotationCount: 1, protectOutside: false }
  })
  it('preserves legacy hashes and isolates malformed optional display fields without rewriting damaged indexes', () => {
    const path = directory(),
      file = join(path, 'tasks.json')
    const id = '12345678-0000-ffff-0000-123456789abc'
    const task = {
      ...input(),
      id,
      assets: [randomUUID()],
      createdAt: new Date().toISOString(),
      status: 'completed',
      fingerprint: id,
      importedLegacy: true,
      batchIndex: -1,
      displayPrompt: 123,
      editMeta: { strategy: 'unknown', secret: 'private' }
    }
    writeFileSync(file, JSON.stringify([task]))
    const store = new ImageCanvasTaskStore(path, vi.fn())
    expect(store.task(id)).toMatchObject({
      id,
      importedLegacy: true,
      batchIndex: undefined,
      displayPrompt: undefined,
      editMeta: undefined
    })
    for (const patch of [
      { parentAssetId: '../secret' },
      { batchId: '-'.repeat(36) },
      { postProcess: { sourceAssetId: 'oops' } },
      { rootTaskId: randomUUID() }
    ]) {
      const contents = JSON.stringify([{ ...task, ...patch }])
      writeFileSync(file, contents)
      expect(() => new ImageCanvasTaskStore(path, vi.fn())).toThrow('invalid_task_index')
      expect(readFileSync(file, 'utf8')).toBe(contents)
    }
  })
  it('rejects the entire batch for an invalid late reference or opaque black mask', async () => {
    const path = directory(),
      request = vi.fn(),
      store = new ImageCanvasTaskStore(path, request)
    const batchId = randomUUID(),
      image = url(await png('black'))
    for (const second of [
      { references: ['data:image/png;base64,iVBORw0KGgo='] },
      { references: [image], mask: image }
    ]) {
      await expect(
        store.submitBatch(
          [provider, provider],
          [
            { ...input(), batchId },
            { ...input(), batchId, ...second }
          ]
        )
      ).rejects.toThrow()
    }
    expect(request).not.toHaveBeenCalled()
    expect(store.history()).toEqual([])
    expect(readdirSync(path)).toHaveLength(0)
  })
  it('rolls back all staged files and memory on index write failure, leaving zero POSTs', async () => {
    const path = directory(),
      request = vi.fn(),
      store = new ImageCanvasTaskStore(path, request)
    const image = url(await png()),
      mask = url(await png('transparent'))
    const root = await store.importLocalImage(image)
    const batchId = randomUUID()
    mkdirSync(join(path, 'tasks.json.tmp'))
    const before = readdirSync(path),
      index = readFileSync(join(path, 'tasks.json'), 'utf8')
    await expect(
      store.submitBatch(
        [provider, provider],
        [
          { ...input(), batchId, references: [image] },
          { ...input(), batchId, references: [image], mask }
        ]
      )
    ).rejects.toThrow('image_storage_failed')
    expect(readdirSync(path)).toEqual(before)
    expect(readFileSync(join(path, 'tasks.json'), 'utf8')).toBe(index)
    expect(store.history().map((task) => task.id)).toEqual([root.rootTaskId])
    expect(request).not.toHaveBeenCalled()
  })
  it('rejects normalized PNGs over 40 MiB before storing any asset', async () => {
    const path = directory(),
      request = vi.fn()
    const store = new ImageCanvasTaskStore(path, request)
    const image = url(await png())
    const output = vi
      .spyOn(sharp.prototype, 'toBuffer')
      .mockResolvedValueOnce({ data: Buffer.alloc(40 * 1024 * 1024 + 1), info: { width: 4096, height: 4096 } } as never)
    try {
      await expect(store.importLocalImage(image)).rejects.toThrow('result_too_large')
      expect(readdirSync(path)).toEqual([])
      expect(store.history()).toEqual([])
      expect(request).not.toHaveBeenCalled()
    } finally {
      output.mockRestore()
    }
  })
  it('normalizes EXIF imports and caches only owned bounded previews', async () => {
    const path = directory(),
      request = vi.fn(),
      store = new ImageCanvasTaskStore(path, request)
    const bytes = await sharp({ create: { width: 800, height: 400, channels: 3, background: 'red' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer()
    const { rootTaskId, assetId } = await store.importLocalImage('data:image/jpeg;base64,' + bytes.toString('base64'))
    expect(store.task(rootTaskId)).toMatchObject({
      rootTaskId,
      importedLocal: true,
      status: 'completed',
      recoverable: false,
      outputSizes: ['400x800']
    })
    const preview = await store.assetPreview(assetId, 256)
    expect(preview).toMatch(/^data:image\/webp;base64,/)
    expect(await sharp(Buffer.from(preview.split(',')[1], 'base64')).metadata()).toMatchObject({
      width: 128,
      height: 256
    })
    expect(await store.assetPreview(assetId, 256)).toBe(preview)
    await expect(store.assetPreview(assetId, 1025)).rejects.toThrow('invalid_preview_size')
    await expect(store.assetPreview(randomUUID(), 256)).rejects.toThrow('asset_unavailable')
    store.remove(rootTaskId)
    expect(store['previews'].size).toBe(0)
    await expect(store.assetPreview(assetId, 256)).rejects.toThrow('asset_unavailable')
    expect(request).not.toHaveBeenCalled()
  })
  it('binds edit retries to intent and assets, persists private context and protects the chain', async () => {
    const path = directory(),
      bytes = await png(),
      image = url(bytes)
    const request = vi.fn(async () => response(bytes))
    const store = new ImageCanvasTaskStore(path, request)
    const root = await store.importLocalImage(image)
    const blendMask = await sharp(bytes).removeAlpha().toColourspace('b-w').png().toBuffer()
    const edit = {
      ...compiled(root.assetId, image),
      protection: { blendMask, featherPx: 2, protectOutsideRequested: false }
    }
    const [[task], [retry]] = await Promise.all([store.submitCompiledBatch([edit]), store.submitCompiledBatch([edit])])
    expect(task.id).toBe(retry.id)
    await vi.waitFor(() => expect(store.task(task.id)?.status).toBe('completed'))
    const restored = new ImageCanvasTaskStore(path, request)
    const [previous] = await restored.submitCompiledBatch([edit])
    expect(previous).toMatchObject({
      parentTaskId: root.rootTaskId,
      parentAssetId: root.assetId,
      rootTaskId: root.rootTaskId,
      batchIndex: 0,
      displayPrompt: 'display only',
      editMeta: edit.editMeta
    })
    expect(previous).not.toHaveProperty('postProcess')
    expect(previous).not.toHaveProperty('editFingerprint')
    const stored = JSON.parse(readFileSync(join(path, 'tasks.json'), 'utf8')).find((t: any) => t.id === task.id)
    expect(stored.postProcess).toMatchObject({
      sourceAssetId: root.assetId,
      sourceWidth: 4,
      sourceHeight: 3,
      featherPx: 2,
      algorithmVersion: 1,
      processingState: 'pending'
    })
    expect(await restored.asset(stored.postProcess.blendMaskAssetId)).toBe(url(blendMask))
    await expect(restored.submitCompiledBatch([{ ...edit, editFingerprint: 'b'.repeat(64) }])).rejects.toThrow(
      'request_id_conflict'
    )
    await expect(
      restored.submitCompiledBatch([{ ...edit, protection: { ...edit.protection, protectOutsideRequested: true } }])
    ).rejects.toThrow('request_id_conflict')
    await expect(
      restored.submitCompiledBatch([{ ...edit, input: { ...edit.input, id: randomUUID() } }])
    ).rejects.toThrow('batch_id_conflict')
    expect(request).toHaveBeenCalledOnce()
    const [leaf] = await restored.submitCompiledBatch([compiled(previous.assets[0], image)])
    expect(() => restored.removeChain(root.rootTaskId)).toThrow('task_running')
    expect(() => restored.remove(root.rootTaskId)).toThrow('task_has_descendants')
    expect(() => restored.remove(previous.id)).toThrow('task_has_descendants')
    await vi.waitFor(() => expect(restored.task(leaf.id)?.status).toBe('completed'))
    expect(restored.versionTree(root.rootTaskId).map((t) => t.id)).toEqual([root.rootTaskId, previous.id, leaf.id])
    restored.removeChain(root.rootTaskId)
    expect(restored.history()).toEqual([])
    expect(readdirSync(path)).toEqual(['tasks.json'])
  })
  it('preflights protocol-specific failures before any member can submit', async () => {
    const request = vi.fn(),
      store = new ImageCanvasTaskStore(directory(), request)
    const batchId = randomUUID()
    for (const protocol of ['dashscope', 'comfyui'] as const) {
      const bad = { ...provider, models: [{ ...provider.models[0], protocol, id: 'bad' }] }
      await expect(
        store.submitBatch(
          [provider, bad],
          [
            { ...input(), batchId },
            { ...input(), modelId: 'bad', batchId }
          ]
        )
      ).rejects.toThrow()
    }
    const zen = { ...provider, apiHost: 'https://zenai.925636.xyz' }
    expect(() =>
      store.submitBatch(
        [provider, zen],
        [
          { ...input(), batchId },
          { ...input(), batchId, prompt: '\u0001'.repeat(16000) }
        ]
      )
    ).toThrow('invalid_request')
    expect(request).not.toHaveBeenCalled()
  })
  it('commits protection assets before scheduling and only accepts derived pixels from an installed processor', async () => {
    const path = directory(),
      raw = await png(),
      result = await png('green'),
      image = url(raw)
    const blendMask = await sharp(raw).removeAlpha().toColourspace('b-w').png().toBuffer()
    const snapshots: unknown[] = []
    const request = vi.fn(async () => {
      const records = JSON.parse(readFileSync(join(path, 'tasks.json'), 'utf8'))
      snapshots.push(records[0].postProcess.processingState)
      return response(raw)
    })
    const store = new ImageCanvasTaskStore(path, request)
    const root = await store.importLocalImage(image)
    const edit = compiled(root.assetId, image)
    edit.editMeta.protectOutside = true
    const entry = { ...edit, protection: { blendMask, featherPx: 1, protectOutsideRequested: true } }
    await expect(store.submitCompiledBatch([entry])).rejects.toThrow('edit_protection_unavailable')
    expect(request).not.toHaveBeenCalled()
    const processor = vi.fn(async () => ({ buffer: result, state: 'applied' as const }))
    const ready = new ImageCanvasTaskStore(path, request, processor)
    const [task] = await ready.submitCompiledBatch([entry])
    await vi.waitFor(() => expect(ready.task(task.id)?.status).toBe('completed'))
    expect(snapshots).toEqual(['pending'])
    expect(processor).toHaveBeenCalledWith(expect.objectContaining({ source: raw, blendMask }))
    expect(await ready.asset(ready.task(task.id)!.assets[0])).toBe(url(result))
    const stored = JSON.parse(readFileSync(join(path, 'tasks.json'), 'utf8'))[0]
    expect(stored.postProcess.processingState).toBe('applied')
    expect((await ready['finalizeResult'](stored, raw)).remoteEquivalent).toBe(false)
    const rotated = await sharp(raw).withMetadata({ orientation: 6 }).png().toBuffer()
    const missing = { ...stored, postProcess: undefined }
    await expect(ready['finalizeResult'](missing, rotated)).rejects.toThrow('edit_protection_assets_missing')
    const unprotected = { ...missing, editMeta: { ...stored.editMeta, protectOutside: false } }
    expect((await ready['finalizeResult'](unprotected, rotated)).remoteEquivalent).toBe(false)
    writeFileSync(join(path, stored.postProcess.blendMaskAssetId + '.reference'), 'corrupt')
    await expect(ready['finalizeResult'](stored, raw)).rejects.toThrow('edit_protection_assets_missing')
  })
  it('blends identically on completion, restart and repair, never aliases derived pixels, and fails closed on loss', async () => {
    const path = directory(),
      zen = { ...provider, apiHost: 'https://zenai.925636.xyz' }
    const source = await png('red'),
      remote = await png('blue')
    const json = (data: unknown) => Response.json({ success: true, data })
    const request = vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.endsWith('/bootstrap'))
        return json({
          submission_lookup: true,
          asset_reuse: true,
          models: [
            {
              id: 'gpt-image-test',
              protocol: 'images',
              sizes: ['auto'],
              qualities: [],
              backgrounds: [],
              max_references: 4,
              max_images: 1
            }
          ]
        })
      if (init?.method === 'HEAD') return new Response(null)
      if (endpoint.endsWith('/assets')) return json({ id: randomUUID() })
      if (endpoint.includes('/jobs')) return json({ job: { state: 'succeeded' }, assets: ['c'.repeat(64)] })
      return new Response(new Uint8Array(remote))
    })
    const routed = routeManagedFetch(async (target, init) => request(String(target), init))
    const store = new ImageCanvasTaskStore(path, routed, pixelBlend)
    const root = await store.importLocalImage(url(source))
    const blendMask = await renderProtectionMask(
      [
        {
          number: 1,
          operation: 'erase',
          color: '#ffffff',
          geometry: { type: 'box', x: 0.25, y: 0, width: 0.5, height: 1 }
        }
      ],
      4,
      3
    )
    const entry = {
      ...compiled(root.assetId, url(source)),
      provider: zen,
      protection: { blendMask, featherPx: 2, protectOutsideRequested: true }
    }
    entry.editMeta.protectOutside = true
    const [{ id }] = await store.submitCompiledBatch([entry])
    await vi.waitFor(() => expect(store.task(id)?.protectOutsideState).toBe('applied'))
    const result = store.sourceBuffer(store.task(id)!.assets[0])
    expect(result.equals(remote)).toBe(false)
    const file = join(path, 'tasks.json')
    const index = JSON.parse(readFileSync(file, 'utf8'))
    const saved = index.find((v: { id: string }) => v.id === id)
    Object.assign(saved, { status: 'running', assets: [], outputSizes: [] })
    writeFileSync(file, JSON.stringify(index))
    const restarted = new ImageCanvasTaskStore(path, routed, pixelBlend)
    restarted.recover(zen, id)
    await vi.waitFor(() => expect(restarted.task(id)?.status).toBe('completed'))
    const asset = restarted.task(id)!.assets[0]
    expect(restarted.sourceBuffer(asset)).toEqual(result)
    writeFileSync(join(path, asset + '.png'), 'damaged')
    restarted.recover(zen, id, asset)
    await vi.waitFor(() => expect(restarted.task(id)?.status).toBe('completed'))
    expect(restarted.sourceBuffer(asset)).toEqual(result)
    expect(request.mock.calls.filter(([endpoint]) => endpoint.endsWith('/jobs'))).toHaveLength(1)
    request.mockClear()
    const [child] = await restarted.submitCompiledBatch([{ ...compiled(asset, url(result)), provider: zen }])
    await vi.waitFor(() => expect(restarted.task(child.id)?.status).toBe('completed'))
    expect(request.mock.calls.filter(([endpoint]) => endpoint.endsWith('/assets'))).toHaveLength(1)
    expect(request.mock.calls.some(([, init]) => init?.method === 'HEAD')).toBe(false)
    // Now even the exact protected bytes are in the upload cache. Another
    // branch must still upload its own source, not trust a prior alias.
    request.mockClear()
    const [again] = await restarted.submitCompiledBatch([{ ...compiled(asset, url(result)), provider: zen }])
    await vi.waitFor(() => expect(restarted.task(again.id)?.status).toBe('completed'))
    expect(request.mock.calls.filter(([endpoint]) => endpoint.endsWith('/assets'))).toHaveLength(1)
    expect(request.mock.calls.some(([, init]) => init?.method === 'HEAD')).toBe(false)
    for (const filename of [saved.postProcess.blendMaskAssetId + '.reference', root.assetId + '.png']) {
      const original = readFileSync(join(path, filename))
      rmSync(join(path, filename))
      restarted.recover(zen, id, asset)
      await vi.waitFor(() =>
        expect(restarted.task(id)).toMatchObject({ status: 'uncertain', error: 'edit_protection_assets_missing' })
      )
      expect(restarted.sourceBuffer(asset)).toEqual(result)
      writeFileSync(join(path, filename), original)
    }
  })
  it('retains shared source and protection files until the last owner is removed', async () => {
    const path = directory(),
      bytes = await png()
    const sourceAssetId = randomUUID(),
      blendMaskAssetId = randomUUID()
    const shared = {
      sourceAssetId,
      blendMaskAssetId,
      sourceDigest: 'a'.repeat(64),
      blendMaskDigest: 'b'.repeat(64),
      sourceWidth: 4,
      sourceHeight: 3,
      featherPx: 1,
      algorithmVersion: 1,
      protectOutsideRequested: false,
      processingState: 'pending'
    }
    const records = [0, 1].map(() => ({
      ...input(),
      assets: [],
      createdAt: new Date().toISOString(),
      status: 'completed',
      fingerprint: 'old',
      postProcess: shared
    }))
    writeFileSync(join(path, 'tasks.json'), JSON.stringify(records))
    writeFileSync(join(path, sourceAssetId + '.png'), bytes)
    writeFileSync(join(path, blendMaskAssetId + '.reference'), bytes)
    const store = new ImageCanvasTaskStore(path, vi.fn())
    store.remove(records[0].id)
    expect(await store.asset(sourceAssetId)).toBe(url(bytes))
    expect(await store.asset(blendMaskAssetId)).toBe(url(bytes))
    store.remove(records[1].id)
    expect(readdirSync(path)).toEqual(['tasks.json'])
  })
  it('reads a full tree beyond the history page, sorting same-time siblings by batch index', () => {
    const path = directory()
    const root = {
      ...input(),
      assets: [randomUUID()],
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'completed',
      fingerprint: 'old'
    }
    const nodes = Array.from({ length: 34 }, (_, i) => ({
      ...root,
      id: randomUUID(),
      assets: [randomUUID()],
      parentTaskId: root.id,
      parentAssetId: root.assets[0],
      rootTaskId: root.id,
      createdAt: new Date(1800000000000 + Math.floor(i / 2)).toISOString(),
      batchIndex: i % 2
    }))
    writeFileSync(join(path, 'tasks.json'), JSON.stringify([root, ...[...nodes].reverse()]))
    const store = new ImageCanvasTaskStore(path, vi.fn())
    expect(store.historyPage().items).toHaveLength(30)
    expect(store.versionTree(root.id).map((t) => t.id)).toEqual([root, ...nodes].map((t) => t.id))
  })
})
