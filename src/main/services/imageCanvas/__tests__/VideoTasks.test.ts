import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { authoritativeVideo, videoFixture } from '@shared/__tests__/videoFixture'
import type { ImageCanvasProvider } from '@shared/config/imageCanvas'
import type { VideoRequest } from '@shared/config/videoGeneration'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getVideoAvailability, refreshModelAvailability } from '../../ModelAvailabilityService'
import * as transport from '../../modelTransport/apiFetch'
import { installClientConnectionRouter, routeManagedFetch } from '../../modelTransport/apiFetch'
import { ClientConnectionRouter } from '../../modelTransport/routes'
import { videoConnection, VideoTasks } from '../VideoTasks'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')

const provider: ImageCanvasProvider = {
  id: 'gateway',
  name: 'Test gateway',
  apiHost: 'https://test.example',
  apiKey: 'fixture-key,another-key',
  models: []
}
const modelId = 'vendor/any-video-alias'
const clip = new Uint8Array(Buffer.from('00000014667479706d70343200000000', 'hex'))
const directories: string[] = []
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'zen-video-'))
  directories.push(path)
  return path
}
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

const request = (): VideoRequest => ({
  id: randomUUID(),
  providerId: provider.id,
  modelId,
  prompt: 'Pan left',
  size: '1280x720',
  seconds: 10
})

describe('v1 submission boundary', () => {
  const firstFrame = 'data:image/png;base64,iVBORw0KGgo='
  const setup = async (video: unknown = videoFixture()) => {
    const p = { ...provider, id: randomUUID(), apiHost: 'https://zenai.925636.xyz/v1' }
    const catalog = vi
      .spyOn(transport, 'managedApiFetch')
      .mockResolvedValueOnce(authoritativeVideo(modelId, video))
      .mockResolvedValueOnce(authoritativeVideo(modelId, videoFixture('wrong-key')))
    await refreshModelAvailability({ ...p, enabled: true }, true)
    const input: VideoRequest = {
      ...request(),
      providerId: p.id,
      mode: 'text_to_video',
      spec_id: 'opaque-spec',
      sourceId: getVideoAvailability(p)?.sourceId,
      resolution: '540P',
      ratio: '4:5',
      duration: 7
    }
    return { p, input, catalog }
  }
  afterEach(() => vi.restoreAllMocks())
  it.each(['text_to_video', 'image_to_video'] as const)('whitelists only the v1 %s fields', async (mode) => {
    const { p, input } = await setup()
    const send = vi.fn<typeof fetch>(async (_, init) =>
      Response.json(init?.method === 'POST' ? { id: 'job' } : { status: 'failed' })
    )
    const store = new VideoTasks(directory(), send)
    const image = mode === 'image_to_video'
    const params = {
      ...input,
      mode,
      ...(image ? { resolution: '720P', duration: 5, firstFrame } : {}),
      unexpected: 'omit'
    }
    const task = store.submit(p, params)
    expect(task.size).toBeUndefined()
    expect(task.seconds).toBe(params.duration)
    await vi.waitFor(() => expect(store.history()[0].status).toBe('failed'))
    const [url, init] = send.mock.calls[0]
    expect(url).toBe('https://zenai.925636.xyz/v1/videos')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: modelId,
      submit_format: 'zen-video-v1',
      spec_id: 'opaque-spec',
      mode,
      prompt: 'Pan left',
      resolution: params.resolution,
      duration: params.duration,
      ...(image ? {} : { ratio: '4:5' }),
      inputs: image ? { first_frame: firstFrame } : {}
    })
  })
  it('blocks stale, unavailable, wrong key, missing or malformed frames and invalid combinations before payment', async () => {
    const { p, input } = await setup()
    const send = vi.fn()
    const store = new VideoTasks(directory(), send)
    for (const change of [
      { spec_id: 'stale' },
      { duration: 11 },
      { ratio: '2:1' },
      { sourceId: 'other' },
      { mode: undefined }
    ])
      expect(() => store.submit(p, { ...input, ...change })).toThrow('video_capability_changed')
    for (const frame of [
      undefined,
      'not-a-url',
      firstFrame + '===',
      firstFrame.replace('png', 'jpeg'),
      'data:image/png;base64,' + 'A'.repeat(28_000_000)
    ])
      expect(() =>
        store.submit(p, { ...input, mode: 'image_to_video', resolution: '720P', duration: 5, firstFrame: frame })
      ).toThrow('invalid_image')
    expect(() => store.submit({ ...p, apiKey: 'changed' }, input)).toThrow('video_capability_changed')
    expect(() => store.submit({ ...p, apiHost: 'https://other.example' }, input)).toThrow('video_capability_changed')
    const disabled = await setup({ ...videoFixture(), available: false })
    expect(() => store.submit(disabled.p, disabled.input)).toThrow('model_unavailable')
    const future = await setup({ ...videoFixture(), schema_version: 2 })
    expect(() => store.submit(future.p, future.input)).toThrow('video_upgrade_required')
    expect(send).not.toHaveBeenCalled()
  })
  it('keeps the old multipart protocol with an authoritative but video-less model and rejects forged declarations', async () => {
    const { p, input } = await setup()
    const missing = () =>
      Response.json(
        { success: true, object: 'list', data: [{ id: modelId }] },
        { headers: { 'X-Zen-Models-Authoritative': '1' } }
      )
    vi.mocked(transport.managedApiFetch).mockImplementation(async () => missing())
    await refreshModelAvailability({ ...p, enabled: true }, true)
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 400 }))
    const store = new VideoTasks(directory(), send)
    expect(() => store.submit(p, input)).toThrow('video_capability_changed')
    store.submit(p, { ...request(), providerId: p.id, sourceId: input.sourceId })
    await vi.waitFor(() => expect(store.history()[0].error).toBe('video_http_400'))
    expect(send.mock.calls[0][1]?.body).toBeInstanceOf(FormData)
    expect(send).toHaveBeenCalledTimes(1)
  })
  it('does not retry a rejected first credential with another key', async () => {
    const { p, input } = await setup()
    const send = vi.fn(async () => new Response(null, { status: 401 }))
    const store = new VideoTasks(directory(), send)
    store.submit(p, input)
    await vi.waitFor(() => expect(store.history()[0].error).toBe('video_key_invalid'))
    expect(() => store.submit(p, { ...input, id: randomUUID() })).toThrow('video_key_invalid')
    expect(send).toHaveBeenCalledTimes(1)
  })
  it.each(['video_capability_changed', 'invalid_request'])('classifies %s without resubmitting', async (code) => {
    const { p, input, catalog } = await setup()
    catalog.mockClear().mockImplementation(async () => authoritativeVideo(modelId, videoFixture('updated')))
    const send = vi.fn(async () => Response.json({ code }, { status: 400 }))
    const store = new VideoTasks(directory(), send)
    store.submit(p, input)
    await vi.waitFor(() =>
      expect(store.history()[0]).toMatchObject({ status: 'failed', error: code, recoverable: false })
    )
    expect(send).toHaveBeenCalledTimes(1)
    expect(catalog).toHaveBeenCalledTimes(code === 'invalid_request' ? 0 : 2)
    if (code === 'video_capability_changed') expect(() => store.submit(p, input)).toThrow(code)
  })
})

describe('video generation tasks', () => {
  it('uses 90 seconds for submission and 35 seconds for polling', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) =>
        Response.json(init?.method === 'POST' ? { id: 'task_deadline' } : { status: 'failed' })
      )
      const store = new VideoTasks(directory(), fetch)
      store.submit(provider, request())
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      expect(timeout.mock.calls.slice(0, 2)).toEqual([[90_000], [35_000]])
      expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET'])
    } finally {
      timeout.mockRestore()
    }
  })

  it('sends the selected duration and first frame, then retries only the download after reopening', async () => {
    const data = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    const input = {
      ...request(),
      prompt: 'Pan left.\nKeep the subject centered.',
      firstFrame: `data:image/png;base64,${data.toString('base64')}`
    }
    const path = directory()
    let downloads = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (value, init) => {
      const url = String(value)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key')
      if (init?.method === 'POST') {
        expect(url).toBe('https://test.example/v1/videos')
        const body = init.body as FormData
        expect(new Headers(init.headers).has('content-type')).toBe(false)
        expect(body.get('model')).toBe(modelId)
        expect(body.get('seconds')).toBe('10')
        expect(body.get('size')).toBe('1280x720')
        expect(body.has('metadata')).toBe(false)
        const frame = body.get('input_reference') as File
        expect(frame.type).toBe('image/png')
        expect(Buffer.from(await frame.arrayBuffer())).toEqual(data)
        return Response.json({ id: 'task_remote', status: 'queued' })
      }
      if (url.endsWith('/content')) return ++downloads === 1 ? new Response(null, { status: 502 }) : new Response(clip)
      expect(url).toBe('https://test.example/v1/videos/task_remote')
      return Response.json({ status: 'completed' })
    })
    const store = new VideoTasks(path, fetch)
    expect(store.submit(provider, input)).toMatchObject({ status: 'submitting' })
    await vi.waitFor(() =>
      expect(store.history()[0]).toMatchObject({ status: 'uncertain', recoverable: true, readyToDownload: true })
    )
    const restored = new VideoTasks(path, fetch)
    expect(restored.prompt(input.id)).toBe(input.prompt)
    restored.recover(provider, input.id)
    await vi.waitFor(() => expect(restored.history()[0].status).toBe('completed'))
    expect(await restored.preview(input.id)).toEqual(clip)
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', undefined, undefined])
    const persisted = readFileSync(join(path, 'tasks.json'), 'utf8')
    expect(persisted).not.toContain('fixture-key')
    expect(persisted).not.toContain('data:image')
  })

  it('redownloads an unplayable completed video without submitting again or reusing the bad file', async () => {
    let downloads = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (init?.method === 'POST') return Response.json({ id: 'task_repair' })
      if (String(url).endsWith('/content'))
        return ++downloads === 2 ? new Response(null, { status: 502 }) : new Response(clip)
      return Response.json({ status: 'completed' })
    })
    const path = directory()
    const store = new VideoTasks(path, fetch)
    const input = request()
    store.submit(provider, input)
    await vi.waitFor(() => expect(store.history()[0]).toMatchObject({ status: 'completed', recoverable: true }))

    const file = store.file(input.id)
    writeFileSync(file, 'unplayable')
    store.recover(provider, input.id)
    await vi.waitFor(() => expect(store.history()[0]).toMatchObject({ status: 'uncertain', error: 'video_http_502' }))
    expect(readFileSync(file, 'utf8')).toBe('unplayable')

    const restored = new VideoTasks(path, fetch)
    restored.recover(provider, input.id)
    await vi.waitFor(() => expect(restored.history()[0].status).toBe('completed'))
    expect(await restored.preview(input.id)).toEqual(clip)
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', undefined, undefined, undefined])
  })

  it.each([
    { headers: { 'content-length': String(clip.length) }, totalBytes: clip.length },
    { headers: {}, totalBytes: undefined },
    { headers: { 'content-length': '4', 'content-encoding': 'gzip' }, totalBytes: undefined }
  ])('reports streamed video progress with total size $totalBytes', async ({ headers, totalBytes }) => {
    const { readable, writable } = new TransformStream<Uint8Array>()
    const writer = writable.getWriter()
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (init?.method === 'POST') return Response.json({ id: 'task_progress', status: 'queued' })
      if (String(url).endsWith('/content')) return new Response(readable, { headers: new Headers(headers) })
      return Response.json({ status: 'completed' })
    })
    const path = directory()
    const store = new VideoTasks(path, fetch)
    const input = request()
    store.submit(provider, input)
    await writer.write(clip.subarray(0, 8))
    await vi.waitFor(() =>
      expect(store.history()[0]).toMatchObject({
        status: 'downloading',
        readyToDownload: true,
        download: { receivedBytes: 8, totalBytes }
      })
    )
    expect(readFileSync(join(path, 'tasks.json'), 'utf8')).not.toContain('receivedBytes')
    await writer.write(clip.subarray(8))
    await writer.close()
    await vi.waitFor(() => expect(store.history()[0].status).toBe('completed'))
    expect(store.history()[0].download).toBeUndefined()
    expect(await store.preview(input.id)).toEqual(clip)
  })

  it('leaves unspecified settings to the model and supports a gateway result envelope', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (init?.method === 'POST') {
        const body = init.body as FormData
        expect(Array.from(body.keys())).toEqual(['model', 'prompt'])
        return Response.json({ data: { task_id: 'vendor_job' } })
      }
      if (String(url).endsWith('/content')) return new Response(clip)
      return Response.json({ data: { status: 'SUCCESS' } })
    })
    const store = new VideoTasks(directory(), fetch)
    store.submit(provider, { ...request(), size: undefined, seconds: undefined })
    await vi.waitFor(() => expect(store.history()[0].status).toBe('completed'))
  })

  it.each([false, true])('switches to JSON after a 415 with first frame enabled = %s', async (withFrame) => {
    const data = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    const firstFrame = withFrame ? `data:image/png;base64,${data.toString('base64')}` : undefined
    const input = { ...request(), modelId: 'sora-2', seconds: 4, size: undefined, firstFrame }
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (init?.method === 'POST') {
        if (init.body instanceof FormData) return new Response(null, { status: 415 })
        expect(url).toBe('https://test.example/v1/videos')
        expect(new Headers(init.headers).get('content-type')).toBe('application/json')
        expect(JSON.parse(init.body as string)).toEqual({
          model: input.modelId,
          prompt: input.prompt,
          seconds: '4',
          ...(firstFrame ? { input_reference: firstFrame } : {})
        })
        return Response.json({ id: 'task_json', status: 'queued' })
      }
      if (String(url).endsWith('/content')) return new Response(clip)
      return Response.json({ status: 'completed' })
    })
    const store = new VideoTasks(directory(), fetch)
    store.submit(provider, input)
    await vi.waitFor(() => expect(store.history()[0].status).toBe('completed'))
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'POST', 'GET', undefined])
  })

  it.each([
    { size: undefined, resolution: undefined, seconds: undefined, expected: '720p' },
    { size: '480x854', resolution: undefined, seconds: 1, expected: '480p' },
    { size: '1920x1080', resolution: undefined, seconds: 15, expected: '1080p' },
    { size: '1280x720', resolution: '1080p', seconds: 4, expected: '1080p' }
  ])('sends one Grok JSON POST then polls and downloads for %o', async ({ size, resolution, seconds, expected }) => {
    const firstFrame =
      'data:image/png;base64,' +
      (
        await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
          .png()
          .toBuffer()
      ).toString('base64')
    const input = { ...request(), modelId: 'Grok-imagine-video-1.5', size, resolution, seconds, firstFrame }
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'grok_job' }))
      .mockResolvedValueOnce(Response.json({ status: 'completed' }))
      .mockResolvedValueOnce(new Response(clip))
    const store = new VideoTasks(directory(), fetch)
    store.submit(provider, input)
    await vi.waitFor(() => expect(store.history()[0].status).toBe('completed'))
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', undefined])
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://test.example/v1/videos')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(init?.body as string)).toEqual({
      model: input.modelId,
      prompt: input.prompt,
      duration: seconds ?? 4,
      resolution: expected,
      n: 1,
      input_reference: firstFrame
    })
  })

  it.each([0, -1, 1.5, 16, NaN])('rejects Grok duration %s without a POST', (seconds) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const store = new VideoTasks(directory(), fetch)
    expect(() => store.submit(provider, { ...request(), modelId: 'grok-imagine-video-1.5', seconds })).toThrow(
      'video_parameters_unsupported'
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([{ resolution: '2160p' }, { size: '3840x2160' }])(
    'rejects unsupported Grok resolution %o before POST',
    (spec) => {
      const fetch = vi.fn<typeof globalThis.fetch>()
      const store = new VideoTasks(directory(), fetch)
      expect(() => store.submit(provider, { ...request(), modelId: 'grok-imagine-video-1.5', ...spec })).toThrow(
        'video_parameters_unsupported'
      )
      expect(fetch).not.toHaveBeenCalled()
    }
  )

  it.each([415, 502, 'timeout'])('never replays a Grok JSON submission after %s', async (status) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    if (typeof status === 'number') fetch.mockResolvedValue(new Response(null, { status }))
    else fetch.mockRejectedValue(new DOMException('Timed out', 'TimeoutError'))
    const store = new VideoTasks(directory(), fetch)
    const input = { ...request(), modelId: 'grok-imagine-video-1.5' }
    store.submit(provider, input)
    await vi.waitFor(() => expect(store.history()[0].status).not.toBe('submitting'))
    store.submit(provider, input)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({
      model: input.modelId,
      prompt: input.prompt,
      duration: 10,
      resolution: '720p',
      n: 1
    })
    expect(() => store.submit(provider, { ...input, resolution: '1080p' })).toThrow('request_id_conflict')
  })

  it('does not replay a submission with an uncertain server error', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 502 }))
    const store = new VideoTasks(directory(), fetch)
    store.submit(provider, request())
    await vi.waitFor(() =>
      expect(store.history()[0]).toMatchObject({ status: 'uncertain', error: 'video_http_502', recoverable: false })
    )
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid seconds without submitting a request', () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const store = new VideoTasks(directory(), fetch)
    expect(() => store.submit(provider, { ...request(), seconds: -1 })).toThrow('video_parameters_unsupported')
    expect(fetch).not.toHaveBeenCalled()
  })
})

it('pins video polling to cloud and resumes a download over CF after the reserve fails', async () => {
  const path = directory()
  const cloud = 'https://cloud.925636.xyz'
  const apiHost = 'https://zenai.925636.xyz'
  const source = { ...provider, apiHost }
  const input = request()
  const policy = {
    schemaVersion: 1,
    mode: 'auto',
    directOrigin: 'https://direct.925636.xyz:36843',
    secondaryDirectOrigin: cloud,
    fallbackOrigin: apiHost,
    version: 3,
    deploymentId: 'a'.repeat(32),
    updatedAt: '2026-12-01T00:00:00Z'
  }
  let restored = false
  const makeRouter = () =>
    new ClientConnectionRouter({
      load: () => ({ ...policy, receivedAt: Date.now() }),
      save: vi.fn(),
      fetch: async (target) => {
        const u = new URL(String(target))
        if (u.origin === apiHost) return Response.json({ data: policy })
        if ((u.origin === cloud) === restored) throw new Error('unavailable')
        return Response.json(policy)
      }
    })
  installClientConnectionRouter(makeRouter())
  const seen: string[] = []
  const send = routeManagedFetch(async (target, init) => {
    const u = new URL(String(target))
    seen.push(u.origin)
    if (init?.method === 'POST') {
      expect(JSON.parse(readFileSync(join(path, 'tasks.json'), 'utf8'))[0].ownerNode).toBe('cloud')
      return Response.json({ id: 'remote' })
    }
    if (!u.pathname.endsWith('/content')) return Response.json({ status: 'completed' })
    if (!restored) throw new Error('download interrupted')
    return new Response(clip)
  })
  const first = new VideoTasks(path, send)
  first.submit(source, input)
  await vi.waitFor(() => expect(first.history()[0].readyToDownload).toBe(true))
  await vi.waitFor(() => expect(first.history()[0].status).toBe('uncertain'))
  const disk = readFileSync(join(path, 'tasks.json'), 'utf8')
  expect(disk).not.toContain(cloud)
  expect(disk).not.toContain('36843')
  restored = true
  installClientConnectionRouter(makeRouter())
  const second = new VideoTasks(path, send)
  second.recover(source, input.id)
  await vi.waitFor(() => expect(second.history()[0].status).toBe('completed'))
  expect(seen).toEqual([cloud, cloud, cloud, apiHost])
})

describe('legacy video status lookup', () => {
  const nas = 'https://direct.925636.xyz:36843'
  const cloud = 'https://zenai.925636.xyz'
  const source = {
    ...provider,
    apiHost: cloud,
    headers: { 'X-Zen-Model-Turn': 'a'.repeat(64), 'X-Zen-Model-Turn-Mode': 'inline-v1' }
  }
  function fixture(status: 'failed' | 'queued' | 'completed' = 'failed', ownerNode?: 'nas') {
    const path = directory()
    const id = randomUUID()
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
    const file = join(path, 'tasks.json')
    writeFileSync(
      file,
      JSON.stringify([
        {
          ...request(),
          id,
          status,
          ownerNode,
          remoteId: 'task_old',
          binding: videoConnection(source).binding,
          error: status === 'failed' ? 'video_http_400' : undefined,
          recoverable: status !== 'failed',
          readyToDownload: status === 'completed'
        }
      ])
    )
    return { path, id, stored: () => JSON.parse(readFileSync(file, 'utf8'))[0] }
  }

  it.each(['failed', 'queued', 'completed'] as const)(
    'locates %s via status before saving and downloading',
    async (status) => {
      const { path, id, stored } = fixture(status)
      const seen: string[] = []
      const fetch = routeManagedFetch(async (input, init) => {
        expect(init?.method ?? 'GET').toBe('GET')
        expect(new Headers(init?.headers).has('X-Zen-Model-Turn')).toBe(false)
        expect(new Headers(init?.headers).has('X-Zen-Model-Turn-Mode')).toBe(false)
        const url = String(input)
        seen.push(url)
        if (url.endsWith('/content')) {
          expect(stored().ownerNode).toBe('cloud')
          return new Response(clip)
        }
        expect(stored().ownerNode).toBeUndefined()
        if (url.startsWith(nas)) return Response.json({ code: 'task_not_exist' }, { status: 400 })
        return Response.json({ id: 'task_old', status: 'completed' })
      })
      const store = new VideoTasks(path, fetch)
      expect(store.history()[0].recoverable).toBe(true)
      expect(() => store.recover({ ...source, apiKey: 'changed' }, id)).toThrow('provider_configuration_changed')
      if (status === 'queued') store.resume([source])
      else store.recover(source, id)
      await vi.waitFor(() => expect(stored().status).toBe('completed'))
      const suffix = '/v1/videos/task_old'
      expect(seen).toEqual([nas + suffix, cloud + suffix, cloud + suffix + '/content'])
      expect(stored().ownerNode).toBe('cloud')
    }
  )

  it.each([400, 401, 403, 429, 500, 504, 0, 200])('does not guess the owner for %i', async (status) => {
    const { path, id, stored } = fixture()
    const send = vi.fn(async () => {
      if (!status) throw new DOMException('deadline', 'TimeoutError')
      return Response.json({ message: 'other error' }, { status })
    })
    const store = new VideoTasks(path, routeManagedFetch(send))
    store.recover(source, id)
    await vi.waitFor(() => expect(stored().status).toBe('uncertain'))
    expect(send).toHaveBeenCalledOnce()
    expect(stored().ownerNode).toBeUndefined()
  })

  it('uses the first confirmed owner and never probes a second node for an oversized miss', async () => {
    for (const oversized of [true, false]) {
      const { path, id, stored } = fixture()
      const send = vi.fn(async (target: RequestInfo | URL) => {
        const url = String(target)
        if (oversized) return Response.json({ code: 'task_not_exist', extra: 'x'.repeat(4096) }, { status: 400 })
        if (url.endsWith('/content')) return new Response(clip)
        return Response.json({ status: 'completed' })
      })
      new VideoTasks(path, routeManagedFetch(send)).recover(source, id)
      await vi.waitFor(() => expect(stored().status).toBe(oversized ? 'uncertain' : 'completed'))
      expect(stored().ownerNode).toBe(oversized ? undefined : 'nas')
      expect(send).toHaveBeenCalledTimes(oversized ? 1 : 2)
      expect(send.mock.calls.every(([target]) => String(target).startsWith(nas))).toBe(true)
    }
  })

  it('can find an old NAS task after a cloud miss and NAS recovery', async () => {
    const { path, id, stored } = fixture()
    const policy = {
      schemaVersion: 1,
      mode: 'auto',
      directOrigin: nas,
      fallbackOrigin: cloud,
      version: 3,
      deploymentId: 'a'.repeat(32),
      updatedAt: '2026-12-01T00:00:00Z'
    }
    let online = false
    const router = new ClientConnectionRouter({
      load: () => policy,
      save: vi.fn(),
      fetch: async (target) => {
        if (String(target).endsWith('/connections')) return Response.json({ data: policy })
        if (!online) throw new Error('unavailable')
        return Response.json(policy)
      }
    })
    installClientConnectionRouter(router)
    const seen: string[] = []
    const send = routeManagedFetch(async (target) => {
      const url = new URL(String(target))
      seen.push(url.origin)
      if (url.origin === cloud) {
        online = true
        router.maintain(true)
        return Response.json({ code: 'task_not_exist' }, { status: 400 })
      }
      return url.pathname.endsWith('/content')
        ? new Response(clip)
        : Response.json({ id: 'task_old', status: 'completed' })
    })
    new VideoTasks(path, send).recover(source, id)
    await vi.waitFor(() => expect(stored().status).toBe('completed'))
    expect(seen).toEqual([cloud, nas, nas])
    expect(stored().ownerNode).toBe('nas')
  })

  it('stops after two confirmed misses without persisting a guess', async () => {
    const { path, id, stored } = fixture()
    const send = vi.fn(async () => new Response('task_not_exist', { status: 400 }))
    new VideoTasks(path, routeManagedFetch(send)).recover(source, id)
    await vi.waitFor(() => expect(stored().status).toBe('uncertain'))
    expect(send).toHaveBeenCalledTimes(2)
    expect(stored().ownerNode).toBeUndefined()
  })

  it('does not reopen a failed task with an existing owner', () => {
    const { path, id } = fixture('failed', 'nas')
    const send = vi.fn()
    expect(() => new VideoTasks(path, send).recover(source, id)).toThrow('video_task_unavailable')
    expect(send).not.toHaveBeenCalled()
  })
})
