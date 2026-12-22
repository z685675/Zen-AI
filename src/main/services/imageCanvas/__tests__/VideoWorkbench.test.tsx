// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { authoritativeVideo, videoFixture } from '@shared/__tests__/videoFixture'
import { videoChannels, type VideoRequest } from '@shared/config/videoGeneration'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { BrowserWindow } from 'electron'
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import type * as DraftModule from '../../../../../packages/image-workbench/src/draft'
import i18n from '../../../../../packages/image-workbench/src/i18n'
import { VideoWorkbench } from '../../../../../packages/image-workbench/src/VideoWorkbench'
import { ImageCanvasService } from '../../ImageCanvasService'
import { refreshModelAvailability } from '../../ModelAvailabilityService'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')

const env = vi.hoisted(() => ({
  directory: '',
  catalog: vi.fn(),
  send: vi.fn(),
  handlers: new Map<string, (event: unknown, input?: unknown) => unknown>(),
  frame: { url: '' },
  save: vi.fn<typeof DraftModule.writeDraftHistory>(async () => undefined)
}))
vi.mock('../../../../../packages/image-workbench/src/draft', async (original) => ({
  ...(await original<typeof DraftModule>()),
  readDraftHistory: async () => ({ records: [] }),
  writeDraftHistory: env.save
}))
vi.mock('../studioTransport', () => ({ createStudioDownloadFetch: () => env.send }))
vi.mock('electron', () => ({
  app: { getPath: () => env.directory },
  net: { fetch: env.catalog },
  ipcMain: {
    handle: (name: string, handler: (event: unknown) => unknown) => env.handlers.set(name, handler),
    removeHandler: vi.fn(),
    on: vi.fn()
  },
  session: {
    fromPartition: () => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() }
    })
  },
  WebContentsView: class {
    setBounds = vi.fn()
    setVisible = vi.fn()
    webContents = {
      mainFrame: env.frame,
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      isDestroyed: () => false,
      send: vi.fn(),
      loadFile: async (path: string) => {
        env.frame.url = pathToFileURL(path).href
      }
    }
  }
}))

afterEach(() => {
  cleanup()
  delete window.videoWorkbench
  if (env.directory) rmSync(env.directory, { recursive: true, force: true })
})

it('runs an unknown alias from authoritative Key 0 through the workbench, IPC and wire, then refreshes without replay', async () => {
  env.directory = mkdtempSync(join(tmpdir(), 'zen-video-gate-'))
  await i18n.changeLanguage('en')
  const alias = randomUUID()
  const provider = {
    id: randomUUID(),
    name: 'Managed',
    enabled: true,
    apiKey: 'key-zero,key-one',
    apiHost: 'https://zenai.925636.xyz/v1',
    models: [],
    videoModels: []
  }
  const service = new ImageCanvasService({
    once: vi.fn(),
    isDestroyed: () => false,
    webContents: { getZoomFactor: () => 1 },
    contentView: {
      addChildView: vi.fn((view) => {
        sender = view.webContents
      }),
      removeChildView: vi.fn()
    }
  } as unknown as BrowserWindow)
  let sender: unknown
  const supply = (spec: string) =>
    env.catalog
      .mockResolvedValueOnce(authoritativeVideo(alias, videoFixture(spec)))
      .mockResolvedValueOnce(authoritativeVideo(randomUUID(), videoFixture('secondary')))
  supply('first')
  expect((await refreshModelAvailability(provider, true))?.models).toEqual([])
  await service.open({ providers: [provider], bounds: { x: 0, y: 0, width: 960, height: 700 } })
  const invoke = async <T,>(channel: string, input?: VideoRequest) =>
    structuredClone(await env.handlers.get(channel)!({ sender, senderFrame: env.frame }, structuredClone(input))) as T
  window.videoWorkbench = {
    catalog: vi.fn(() => invoke(videoChannels.catalog)),
    history: vi.fn(() => invoke(videoChannels.history)),
    submit: vi.fn((input) => invoke(videoChannels.submit, input)),
    save: vi.fn(),
    copyPrompt: vi.fn(),
    remove: vi.fn(),
    recover: vi.fn(),
    preview: vi.fn()
  }
  render(<VideoWorkbench active />)
  const button = (name: string) => screen.getByRole('button', { name })
  expect(await screen.findByRole('option', { name: alias + ' · Managed' })).toBeVisible()
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Keep this draft' } })
  expect(button('540P')).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(button('768P'))
  expect(button('11 s')).toHaveAttribute('aria-pressed', 'true')
  expect(button('2:1')).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByText('5:4')).toBeNull()
  fireEvent.click(button('Image to video'))
  expect(button('Generate')).toBeDisabled()
  const frame = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'f.png', { type: 'image/png' })
  fireEvent.paste(screen.getByLabelText('Prompt'), { clipboardData: { files: [frame] } })
  await screen.findByAltText('First frame (required)')
  expect(button('Generate')).toBeEnabled()
  expect(screen.getByText('Match the first frame aspect ratio')).toBeVisible()
  expect(env.catalog).toHaveBeenCalledTimes(2)

  // A new authority snapshot between display and submit must stop even a valid old selection.
  supply('second')
  await refreshModelAvailability(provider, true)
  fireEvent.click(button('Generate'))
  await screen.findByText(/Model settings changed/)
  expect(env.send).not.toHaveBeenCalled()
  await waitFor(() => expect(button('Generate')).toBeEnabled())
  supply('third')
  env.send.mockResolvedValueOnce(Response.json({ code: 'video_capability_changed' }, { status: 400 }))
  fireEvent.click(button('Generate'))
  await waitFor(() => expect(window.videoWorkbench!.catalog).toHaveBeenCalledTimes(3), { timeout: 4000 })
  expect(env.send).toHaveBeenCalledTimes(1)
  expect(env.catalog).toHaveBeenCalledTimes(6)
  const [url, init] = env.send.mock.calls[0]
  expect(url).toBe(provider.apiHost + '/videos')
  expect(init.method).toBe('POST')
  expect(init.headers.get('authorization')).toBe('Bearer key-zero')
  expect(JSON.parse(init.body)).toEqual({
    model: alias,
    submit_format: 'zen-video-v1',
    spec_id: 'second',
    mode: 'image_to_video',
    prompt: 'Keep this draft',
    duration: 5,
    resolution: '720P',
    inputs: { first_frame: 'data:image/png;base64,iVBORw0KGgo=' }
  })
  expect(screen.getByLabelText('Prompt')).toHaveValue('Keep this draft')
  expect(screen.getByAltText('First frame (required)')).toBeVisible()
  await waitFor(() =>
    expect(env.save).toHaveBeenCalledWith(
      'video',
      expect.anything(),
      expect.objectContaining({
        record: expect.objectContaining({
          value: expect.objectContaining({
            prompt: 'Keep this draft',
            firstFrame: 'data:image/png;base64,iVBORw0KGgo='
          })
        })
      })
    )
  )
  expect(env.save.mock.calls.some(([, , change]) => change?.remove)).toBe(false)
  await waitFor(() => expect(button('Generate')).toBeEnabled())
  env.send.mockResolvedValueOnce(Response.json({ code: 'invalid_request' }, { status: 400 }))
  fireEvent.click(button('Generate'))
  await screen.findByText(/Invalid video request/, {}, { timeout: 4000 })
  expect(JSON.parse(env.send.mock.calls[1][1].body).spec_id).toBe('third')
  expect(env.send).toHaveBeenCalledTimes(2)
  expect(env.catalog).toHaveBeenCalledTimes(6)
  expect(screen.queryByText(/Model settings changed/)).toBeNull()
  expect(screen.getByAltText('First frame (required)')).toBeVisible()

  // Only a new user action submits again. Hold polling until the UI sees acceptance.
  let finish!: (response: Response) => void
  env.send.mockResolvedValueOnce(Response.json({ id: 'accepted' })).mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve
    })
  )
  fireEvent.click(button('Text to video'))
  fireEvent.click(button('Generate'))
  try {
    await waitFor(() => expect(env.save.mock.calls.some(([, , change]) => change && 'remove' in change)).toBe(true), {
      timeout: 4000
    })
    expect(JSON.parse(env.send.mock.calls[2][1].body)).toEqual({
      model: alias,
      submit_format: 'zen-video-v1',
      spec_id: 'third',
      mode: 'text_to_video',
      prompt: 'Keep this draft',
      duration: 7,
      resolution: '540P',
      ratio: '5:4',
      inputs: {}
    })
    expect(env.send.mock.calls[3][0]).toBe(provider.apiHost + '/videos/accepted')
  } finally {
    finish(Response.json({ status: 'failed' }))
    await waitFor(async () => expect((await window.videoWorkbench!.history())[0].status).toBe('failed'))
  }
}, 20000)
