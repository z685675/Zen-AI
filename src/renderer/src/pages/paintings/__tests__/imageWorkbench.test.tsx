import '../../../../../../packages/image-workbench/src/i18n'

import { videoFixture } from '@shared/__tests__/videoFixture'
import type { ImageCanvasTask } from '@shared/config/imageCanvas'
import { defaultImageCapabilities } from '@shared/config/imageCapabilities'
import { commonImageSizePresets } from '@shared/config/imageSizePresets'
import type { VideoBridge, VideoTask } from '@shared/config/videoGeneration'
import { parseVideoProfile } from '@shared/config/videoProfile'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { IDBFactory } from 'fake-indexeddb'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as DraftModule from '../../../../../../packages/image-workbench/src/draft'
import { emptyDraft, emptyVideoDraft } from '../../../../../../packages/image-workbench/src/draft'
import { canvasTransform } from '../../../../../../packages/image-workbench/src/editor/canvasTransform'
import { VideoWorkbench } from '../../../../../../packages/image-workbench/src/VideoWorkbench'
import Workbench from '../../../../../../packages/image-workbench/src/Workbench'
import { readWorkbench, writeWorkbench } from '../../../../../../packages/image-workbench/src/workbenchDatabase'

const storedDrafts = new Map<string, DraftModule.DraftHistory<unknown>>()

vi.mock('../../../../../../packages/image-workbench/src/draft', async () => {
  const original = await vi.importActual<typeof DraftModule>('../../../../../../packages/image-workbench/src/draft')
  return {
    ...original,
    readDraft: vi.fn(async () => ({ ...original.emptyDraft })),
    readDraftHistory: vi.fn(async (media: string) => structuredClone(storedDrafts.get(media) ?? { records: [] })),
    writeDraftHistory: vi.fn(
      async (
        media: string,
        selection: DraftModule.DraftSelection<unknown>,
        change?: { record: DraftModule.DraftRecord<unknown> } | { remove: string }
      ) => {
        let records = storedDrafts.get(media)?.records ?? []
        if (change && 'record' in change)
          records = [...records.filter((record) => record.id !== change.record.id), change.record]
        if (change && 'remove' in change) records = records.filter((record) => record.id !== change.remove)
        storedDrafts.set(media, structuredClone({ selection, records }))
      }
    )
  }
})

const model = { id: 'gpt-image-2', name: 'Image model', protocol: 'openai' as const }
const catalog = [
  { id: 'a', name: 'Gateway A', models: [{ ...model, capabilities: defaultImageCapabilities(model) }] },
  {
    id: 'b',
    name: 'Gateway B',
    models: [{ ...model, capabilities: { ...defaultImageCapabilities(model), maxReferences: 0 } }]
  }
]
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

function mockVideoBridge(overrides: Partial<VideoBridge> = {}) {
  window.videoWorkbench = {
    catalog: vi.fn(async () => [{ id: 'local', name: 'Local', models: [{ id: 'video', name: 'Video model' }] }]),
    history: vi.fn(async () => []),
    submit: vi.fn(),
    recover: vi.fn(),
    preview: vi.fn(),
    save: vi.fn(),
    copyPrompt: vi.fn(async () => undefined),
    remove: vi.fn(),
    ...overrides
  }
  return window.videoWorkbench
}

beforeEach(async () => {
  storedDrafts.clear()
  await i18next.changeLanguage('en')
  window.imageCanvas = {
    catalog: vi.fn(async () => structuredClone(catalog)),
    history: vi.fn(async () => []),
    submit: vi.fn(),
    task: vi.fn(),
    asset: vi.fn(),
    recover: vi.fn(),
    configure: vi.fn(),
    remove: vi.fn(),
    exportAsset: vi.fn(),
    copyPrompt: vi.fn(async () => undefined),
    flush: vi.fn(() => () => undefined)
  }
})
afterEach(() => {
  cleanup()
  delete window.imageCanvas
  delete window.videoWorkbench
  vi.restoreAllMocks()
})

describe('video settings from the authoritative catalog', () => {
  const gateway = (raw: unknown) => [
    { id: 'p', name: 'P', models: [{ id: 'm', name: 'M', video: parseVideoProfile(raw) }] }
  ]
  const button = (name: string) => screen.getByRole('button', { name })
  it.each([
    [768, '768P'],
    [1080, '540P']
  ] as const)('restores a %i numeric draft only by exact match', async (resolution, expected) => {
    storedDrafts.set('video', {
      records: [],
      selection: {
        value: { ...emptyVideoDraft, resolution, width: '1920', height: '1080', prompt: 'Legacy', seconds: '11' }
      }
    })
    mockVideoBridge({ catalog: async () => gateway(videoFixture()) })
    render(<VideoWorkbench active />)
    await waitFor(() => expect(button(expected)).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByLabelText('Prompt')).toHaveValue('Legacy')
    expect(screen.queryByLabelText('Width')).toBeNull()
    expect(button(resolution === 768 ? '11 s' : '7 s')).toHaveAttribute('aria-pressed', 'true')
  })
  it('reloads on model switch, blocks incompatible or disabled declarations, and never drops the prompt', async () => {
    const catalog = vi.fn(async () => [
      {
        id: 'p',
        name: 'P',
        models: [
          { id: 'legacy', name: 'Legacy' },
          { id: 'disabled', name: 'Disabled', video: parseVideoProfile({ ...videoFixture(), available: false }) },
          { id: 'unknown', name: 'Unknown', video: parseVideoProfile({ ...videoFixture(), modes: { future: {} } }) },
          { id: 'bad', name: 'Bad', blocked: 'video_key_invalid' as const }
        ]
      }
    ])
    const bridge = mockVideoBridge({ catalog })
    render(<VideoWorkbench active />)
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'draft' } })
    for (const [id, message] of [
      ['disabled', /unavailable/],
      ['unknown', /Update the app/],
      ['bad', /Invalid video key/]
    ] as const) {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: JSON.stringify(['p', id]) } })
      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(button('Generate')).toBeDisabled()
      expect(screen.queryByText('1080p')).toBeNull()
      expect(screen.getByLabelText('Prompt')).toHaveValue('draft')
    }
    expect(catalog).toHaveBeenCalledTimes(4)
    expect(bridge.submit).not.toHaveBeenCalled()
  })
  it('requires a frame for selectable image ratios, retains it locally when switching back to text', async () => {
    const video = videoFixture()
    const image = { ...video.modes.text_to_video, inputs: { first_frame: { required: true, ratio_mode: 'select' } } }
    const bridge = mockVideoBridge({
      catalog: async () => gateway({ ...video, modes: { ...video.modes, image_to_video: image } }),
      submit: vi.fn(async () => {
        throw new Error('invalid_request')
      })
    })
    render(<VideoWorkbench active />)
    fireEvent.click(await screen.findByText('Image to video'))
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'draft' } })
    expect(button('Generate')).toBeDisabled()
    fireEvent.click(button('4:5'))
    fireEvent.click(button('9 s'))
    fireEvent.paste(screen.getByLabelText('Prompt'), {
      clipboardData: { files: [new File([png], 'frame.png', { type: 'image/png' })] }
    })
    await screen.findByAltText('First frame (required)')
    fireEvent.click(button('Generate'))
    await screen.findByText(/Invalid video request/)
    expect(bridge.submit).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'image_to_video', ratio: '4:5', duration: 9, firstFrame: expect.any(String) })
    )
    fireEvent.click(button('Text to video'))
    fireEvent.click(button('Generate'))
    expect(bridge.submit).toHaveBeenCalledTimes(2)
    const input = vi.mocked(bridge.submit).mock.calls[1][0]
    expect(input).not.toHaveProperty('firstFrame')
    expect(input).not.toHaveProperty('size')
    fireEvent.click(button('Image to video'))
    expect(screen.getByAltText('First frame (required)')).toBeVisible()
  })
})

describe('image workbench workflows', () => {
  it('keeps text and image-only drafts in recent records across New and reopening the page', async () => {
    const { container, unmount } = render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Watercolor sunrise' } })
    fireEvent.click(screen.getByRole('button', { name: /New image/ }))
    expect(screen.getByLabelText('Prompt')).toHaveValue('')
    const input = container.querySelector<HTMLInputElement>('input[type=file]')!
    fireEvent.change(input, { target: { files: [new File([png], 'reference.png', { type: 'image/png' })] } })
    await waitFor(() => expect(container.querySelectorAll('.reference img')).toHaveLength(1))
    unmount()

    const restored = render(<Workbench />)
    await waitFor(() => expect(restored.container.querySelectorAll('.reference img')).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: /Recent images/ }))
    const history = screen.getByRole('complementary', { name: 'Recent images' })
    expect(within(history).getAllByText('Draft')).toHaveLength(2)
    fireEvent.click(within(history).getByRole('button', { name: /Watercolor sunrise/ }))
    expect(screen.getByLabelText('Prompt')).toHaveValue('Watercolor sunrise')
    expect(restored.container.querySelectorAll('.reference img')).toHaveLength(0)
    fireEvent.click(within(history).getByRole('button', { name: /Draft with images/ }))
    expect(screen.getByLabelText('Prompt')).toHaveValue('')
    expect(restored.container.querySelectorAll('.reference img')).toHaveLength(1)
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })

  it.each(['files', 'items'])('pastes the first video frame from clipboard %s', async (source) => {
    mockVideoBridge()
    render(<VideoWorkbench active />)
    const prompt = screen.getByLabelText('Prompt')
    await waitFor(() => expect(prompt).toBeEnabled())
    const file = new File(['abc'], 'frame.png', { type: 'image/png' })
    const clipboardData =
      source === 'files' ? { files: [file] } : { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] }
    expect(fireEvent.paste(prompt, { clipboardData })).toBe(false)
    expect(await screen.findByAltText('First frame (optional)')).toHaveAttribute('src', 'data:image/png;base64,YWJj')
  })

  it('allows native text paste and rejects unsupported video frames', async () => {
    mockVideoBridge()
    render(<VideoWorkbench active />)
    const prompt = screen.getByLabelText('Prompt')
    await waitFor(() => expect(prompt).toBeEnabled())
    expect(fireEvent.paste(prompt, { clipboardData: { items: [{ kind: 'string', type: 'text/plain' }] } })).toBe(true)
    const file = new File(['gif'], 'frame.gif', { type: 'image/gif' })
    expect(fireEvent.paste(prompt, { clipboardData: { files: [file] } })).toBe(false)
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.queryByAltText('First frame (optional)')).not.toBeInTheDocument()
  })

  it('restores video text, first frame and settings from recent drafts and removes the draft after submission', async () => {
    const reference = 'data:image/png;base64,iVBORw0KGgo='
    const record = {
      id: 'generated-video',
      providerId: 'local',
      modelId: 'video',
      prompt: 'Pan left',
      status: 'queued' as const,
      recoverable: true,
      createdAt: new Date().toISOString()
    }
    const bridge = mockVideoBridge({ submit: vi.fn(async () => record) })
    const first = render(<VideoWorkbench active incomingFrame={{ data: reference }} />)
    await screen.findByAltText('First frame (optional)')
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Pan left' } })
    fireEvent.click(screen.getByRole('button', { name: '6 s' }))
    fireEvent.click(screen.getByRole('button', { name: /New video/ }))
    expect(screen.getByLabelText('Prompt')).toHaveValue('')
    expect(screen.queryByAltText('First frame (optional)')).not.toBeInTheDocument()
    first.unmount()

    render(<VideoWorkbench active />)
    await waitFor(() => expect(screen.getByRole('button', { name: /New video/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /Recent videos/ }))
    const history = screen.getByRole('complementary', { name: 'Recent videos' })
    const draft = within(history).getByRole('button', { name: /Pan left Draft/ })
    fireEvent.click(draft)
    expect(screen.getByLabelText('Prompt')).toHaveValue('Pan left')
    expect(screen.getByAltText('First frame (optional)')).toHaveAttribute('src', reference)
    expect(screen.getByRole('button', { name: '6 s' })).toHaveAttribute('aria-pressed', 'true')
    vi.mocked(bridge.history).mockResolvedValue([record])
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }))
    await waitFor(() => expect(within(history).queryByText('Draft')).not.toBeInTheDocument())
    expect(within(history).getByText('Queued')).toBeInTheDocument()
    expect(bridge.submit).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Pan left', firstFrame: reference, seconds: 6 })
    )
  })

  it('offers only recovery for a recoverable historical video lookup failure', async () => {
    const task: VideoTask = {
      id: 'legacy',
      providerId: 'local',
      modelId: 'video',
      prompt: 'Legacy clip',
      status: 'failed',
      error: 'video_http_400',
      recoverable: true,
      createdAt: new Date().toISOString()
    }
    const bridge = mockVideoBridge({ history: vi.fn(async () => [task]) })
    render(<VideoWorkbench active />)
    fireEvent.click(screen.getByRole('button', { name: /Recent videos/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Legacy clip/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Download video' }))
    await waitFor(() => expect(bridge.recover).toHaveBeenCalledExactlyOnceWith(task.id))
    expect(bridge.submit).not.toHaveBeenCalled()
  })

  it('copies the selected video prompt and confirms record deletion below the player', async () => {
    const finished: VideoTask = {
      id: 'finished',
      providerId: 'local',
      modelId: 'video',
      prompt: 'Zoom in.\nKeep the subject centered.',
      status: 'failed',
      recoverable: false,
      createdAt: new Date().toISOString()
    }
    const running: VideoTask = { ...finished, id: 'running', prompt: 'Pan left', status: 'running' }
    const history = vi.fn(async () => [finished, running])
    const bridge = mockVideoBridge({
      history,
      remove: vi.fn(async () => {
        history.mockResolvedValue([running])
      })
    })
    const { container } = render(<VideoWorkbench active />)
    fireEvent.click(screen.getByRole('button', { name: /Recent videos/ }))
    const recent = screen.getByRole('complementary', { name: 'Recent videos' })
    fireEvent.click(await within(recent).findByRole('button', { name: /Pan left/ }))
    const actions = screen.getByRole('group', { name: 'Current video actions' })
    expect(within(actions).queryByRole('button', { name: 'Delete record' })).not.toBeInTheDocument()
    fireEvent.click(within(recent).getByRole('button', { name: /Zoom in/ }))
    expect(container.querySelector('.video-player')?.nextElementSibling).toBe(actions)

    const input = screen.getByLabelText('Prompt')
    fireEvent.change(input, { target: { value: 'Current draft' } })
    fireEvent.click(within(actions).getByRole('button', { name: 'Copy prompt' }))
    await screen.findByText('Prompt copied')
    expect(bridge.copyPrompt).toHaveBeenCalledExactlyOnceWith(finished.id)
    expect(input).toHaveValue('Current draft')
    expect(screen.queryByRole('button', { name: 'Reuse prompt' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Delete record' })).toHaveLength(1)

    fireEvent.click(within(actions).getByRole('button', { name: 'Delete record' }))
    expect(bridge.remove).not.toHaveBeenCalled()
    fireEvent.click(within(actions).getByRole('button', { name: 'Cancel' }))
    expect(bridge.remove).not.toHaveBeenCalled()
    fireEvent.click(within(actions).getByRole('button', { name: 'Delete record' }))
    fireEvent.click(within(actions).getByRole('button', { name: 'Confirm deletion' }))
    await waitFor(() => expect(within(recent).queryByRole('button', { name: /Zoom in/ })).not.toBeInTheDocument())
    expect(bridge.remove).toHaveBeenCalledExactlyOnceWith(finished.id)
  })

  it('accepts more than four reference images and stops at the selected model limit', async () => {
    const channel = structuredClone(catalog[0])
    channel.models[0].capabilities.maxReferences = 5
    vi.mocked(window.imageCanvas!.catalog).mockResolvedValueOnce([channel])
    const { container } = render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    const input = container.querySelector('input[type=file]')!
    fireEvent.change(input, {
      target: { files: Array.from({ length: 5 }, (_, index) => new File([png], `${index}.png`, { type: 'image/png' })) }
    })
    await waitFor(() => expect(container.querySelectorAll('.reference img')).toHaveLength(5))
    expect(screen.getByRole('button', { name: /Add images/ })).toBeDisabled()
  })
  it('shows upload failures as not submitted with safe request evidence, not a billing warning', async () => {
    const task: ImageCanvasTask = {
      id: 'preparation-failed',
      providerId: 'a',
      modelId: model.id,
      prompt: 'edit the poster',
      createdAt: new Date().toISOString(),
      status: 'failed',
      assets: [],
      recoverable: false,
      error: 'studio_reference_upload_failed',
      diagnostics: {
        protocol: 'openai',
        capabilitySource: 'server',
        capabilityRevision: 'previous',
        attempts: 1,
        transport: 'studio',
        generationSubmitted: false,
        failedPhase: 'uploading',
        phaseDurationsMs: { uploading: 241000 },
        requestFailure: {
          operation: 'reference-upload',
          endpoint: '/api/image-studio/assets',
          method: 'POST',
          reason: 'timeout',
          errorName: 'TimeoutError',
          durationMs: 120000,
          timeoutMs: 120000,
          attempt: 2
        }
      }
    }
    vi.mocked(window.imageCanvas!.history).mockResolvedValue([task])
    render(<Workbench />)
    await screen.findByText(/No generation task was submitted and the image model has not been called/)
    expect(screen.getByText('Stopped during: Uploading references')).toBeInTheDocument()
    expect(screen.getByText('POST /api/image-studio/assets')).toBeInTheDocument()
    expect(screen.getByText(/Request timed out · TimeoutError/)).toBeInTheDocument()
    expect(screen.getByText('120.0 s / 120.0 s timeout · attempt 2')).toBeInTheDocument()
    expect(screen.queryByText(/may have accepted/)).not.toBeInTheDocument()
    expect(screen.queryByText(/direct endpoint/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retrieve original result' })).not.toBeInTheDocument()
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('does not infer a direct endpoint from a legacy server task without recovery metadata', async () => {
    vi.mocked(window.imageCanvas!.history).mockResolvedValue([
      {
        id: 'legacy-uncertain',
        providerId: 'a',
        modelId: model.id,
        prompt: 'legacy task',
        createdAt: new Date().toISOString(),
        status: 'uncertain',
        assets: [],
        recoverable: false,
        diagnostics: {
          protocol: 'openai',
          capabilitySource: 'server',
          capabilityRevision: 'previous',
          attempts: 1,
          phaseDurationsMs: { preparing: 30000 },
          failedPhase: 'preparing'
        }
      }
    ])
    render(<Workbench />)
    await screen.findByRole('heading', { name: 'Result unconfirmed' })
    expect(screen.queryByText(/direct endpoint/i)).not.toBeInTheDocument()
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('combines ratios and resolutions in one size selector and submits the selected 4K preference', async () => {
    const gemini = { id: 'gemini-2.5-flash-image', name: 'Gemini image', protocol: 'gemini' as const }
    vi.mocked(window.imageCanvas!.catalog).mockResolvedValue([
      {
        id: 'a',
        name: 'Zen',
        models: [{ ...gemini, capabilities: { ...defaultImageCapabilities(gemini), source: 'server' } }]
      }
    ])
    vi.mocked(window.imageCanvas!.submit).mockImplementation(async (input) => ({
      id: input.id,
      providerId: input.providerId,
      modelId: input.modelId,
      prompt: input.prompt,
      createdAt: new Date().toISOString(),
      status: 'running',
      assets: []
    }))
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(gemini.id))
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'a landscape' } })
    expect(screen.queryByLabelText('Aspect ratio')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Resolution / size')).not.toBeInTheDocument()
    const resolution = screen.getByLabelText('Image size')
    expect(resolution).toHaveValue(JSON.stringify(['auto', 'auto', '']))
    expect(resolution.querySelector('option')).toHaveTextContent('Auto (smart match)')
    expect(resolution).toHaveTextContent('1K')
    expect(resolution).toHaveTextContent('2K')
    expect(resolution).toHaveTextContent('4K')
    fireEvent.change(resolution, { target: { value: JSON.stringify(['16:9', '16:9', '4K']) } })
    fireEvent.click(screen.getByRole('button', { name: /Generate image/ }))
    await waitFor(() =>
      expect(window.imageCanvas!.submit).toHaveBeenCalledWith(
        expect.objectContaining({ size: '16:9', aspectRatio: '16:9', resolution: '4K' })
      )
    )
  })
  it('shows expanded settings by default and puts model comparison last', async () => {
    const { container } = render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(model.id))
    expect(screen.queryByRole('button', { name: /More settings/ })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Quality')).toBeVisible()
    expect(screen.getByLabelText('Background')).toBeVisible()
    expect(screen.getByLabelText('Images')).toBeVisible()
    const settings = screen.getByRole('region', { name: 'More settings' })
    expect(settings.lastElementChild).toBe(screen.getByRole('region', { name: 'Compare models' }))
    expect(screen.getByLabelText('Gateway B · Image model')).toBeVisible()
    expect(container.querySelector('#image-advanced details')).not.toBeInTheDocument()
  })
  it('puts automatic sizing first even when the model catalog lists it last', async () => {
    const reordered = structuredClone(catalog)
    reordered[0].models[0].capabilities.dimensions = [
      { ratio: '2:3', size: '1024x1536' },
      { ratio: '1:1', size: '1024x1024' },
      { ratio: 'auto', size: 'auto' }
    ]
    vi.mocked(window.imageCanvas!.catalog).mockResolvedValue(reordered)
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(model.id))
    const size = screen.getByLabelText('Image size')
    expect(size).toHaveValue(JSON.stringify(['auto', 'auto', '']))
    expect(size.querySelector('option')).toHaveTextContent('Auto (smart match)')
    expect(size).toHaveTextContent('Portrait · 1024 × 1536')
    expect(size).toHaveTextContent('Square · 1024 × 1024')
  })
  it('shows understandable Chinese size labels without changing the saved selection', async () => {
    const { readDraft } = await import('../../../../../../packages/image-workbench/src/draft')
    vi.mocked(readDraft).mockResolvedValueOnce({
      ...emptyDraft,
      providerId: 'a',
      modelId: model.id,
      dimension: JSON.stringify(['2:3', '1024x1536', ''])
    })
    await i18next.changeLanguage('zh')
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('模型')).toHaveValue(model.id))
    const size = await screen.findByLabelText('图片尺寸')
    expect(size).toHaveValue(JSON.stringify(['2:3', '1024x1536', '']))
    expect(size.querySelector('option')).toHaveTextContent('自动（智能匹配）')
    expect(size).toHaveTextContent('竖图 · 1024 × 1536')
    expect(size).toHaveTextContent('横图 · 1536 × 1024')
    expect(size).toHaveTextContent('方图 · 1024 × 1024')
  })
  it('offers only the local presets and submits 4K pixels unchanged', async () => {
    vi.mocked(window.imageCanvas!.submit).mockImplementation(async (input) => ({
      id: input.id,
      providerId: input.providerId,
      modelId: input.modelId,
      prompt: input.prompt,
      createdAt: new Date().toISOString(),
      status: 'running',
      assets: []
    }))
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(model.id))
    const size = screen.getByLabelText('Image size')
    const options = [...size.querySelectorAll('option')]
    expect(options.map((item) => JSON.parse(item.value)[1])).toEqual(commonImageSizePresets.map((item) => item.size))
    expect(size).toHaveTextContent('2K Landscape · 2560 × 1440')
    expect(size).toHaveTextContent('3K Landscape · 3072 × 2048')
    expect(size).toHaveTextContent('4K-class Landscape · 3840 × 2160')
    expect(size).not.toHaveTextContent('4096 × 4096')
    fireEvent.change(size, { target: { value: JSON.stringify(['16:9', '3840x2160', '']) } })
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'a landscape' } })
    fireEvent.click(screen.getByRole('button', { name: /Generate image/ }))
    await waitFor(() =>
      expect(window.imageCanvas!.submit).toHaveBeenCalledWith(
        expect.objectContaining({ size: '3840x2160', aspectRatio: '16:9', resolution: undefined })
      )
    )
  })
  it('displays and reuses a saved legacy size without exposing every old preset', async () => {
    const { readDraft } = await import('../../../../../../packages/image-workbench/src/draft')
    vi.mocked(readDraft).mockResolvedValueOnce({
      ...emptyDraft,
      providerId: 'a',
      modelId: model.id,
      dimension: JSON.stringify(['16:9', '4096x2304', ''])
    })
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(model.id))
    // A restored model ID is visible before the catalog supplies its controls.
    const size = await screen.findByLabelText('Image size')
    expect(size).toHaveValue(JSON.stringify(['16:9', '4096x2304', '']))
    expect(size.querySelectorAll('option')).toHaveLength(13)
    fireEvent.change(size, { target: { value: JSON.stringify(['auto', 'auto', '']) } })
    expect(size.querySelectorAll('option')).toHaveLength(12)
  })
  it('starts a blank draft without restoring old results on polling or removing history', async () => {
    const { readDraft, writeDraftHistory } = await import('../../../../../../packages/image-workbench/src/draft')
    const reference = 'data:image/png;base64,iVBORw0KGgo='
    vi.mocked(readDraft).mockResolvedValueOnce({
      ...emptyDraft,
      providerId: 'a',
      modelId: model.id,
      prompt: 'old edit',
      dimension: JSON.stringify(['auto', 'auto', '']),
      quality: 'high',
      count: 3,
      references: [reference],
      mask: reference,
      expansion: { top: 64, right: 0, bottom: 0, left: 0 },
      comparisons: [{ providerId: 'b', modelId: model.id }]
    })
    const record: ImageCanvasTask = {
      id: 'previous-image',
      providerId: 'a',
      modelId: model.id,
      prompt: 'previous landscape',
      createdAt: new Date().toISOString(),
      status: 'completed',
      assets: ['result']
    }
    vi.mocked(window.imageCanvas!.history).mockResolvedValue([record])
    vi.mocked(window.imageCanvas!.asset).mockResolvedValue(reference)
    const interval = vi.spyOn(globalThis, 'setInterval')
    const { container } = render(<Workbench />)
    await screen.findByAltText(record.prompt)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    expect(container.querySelectorAll('.reference img')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: /New image/ }))
    expect(screen.getByLabelText('Prompt')).toHaveValue('')
    expect(screen.getByLabelText('Prompt')).toHaveFocus()
    expect(screen.getByLabelText('Provider')).toHaveValue('a')
    expect(screen.getByLabelText('Model')).toHaveValue(model.id)
    expect(screen.getByLabelText('Images')).toHaveValue('1')
    expect(screen.getByLabelText('Gateway B · Image model')).not.toBeChecked()
    expect(screen.queryByAltText(record.prompt)).not.toBeInTheDocument()
    expect(container.querySelectorAll('.reference img')).toHaveLength(0)
    expect(screen.getByRole('heading', { name: 'Turn an idea into an image' })).toBeInTheDocument()
    const poll = interval.mock.calls.find((call) => call[1] === 2000)![0] as () => void
    await act(async () => {
      poll()
      await Promise.resolve()
    })
    expect(screen.queryByAltText(record.prompt)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Recent images/ }))
    expect(screen.getByText(record.prompt)).toBeInTheDocument()
    expect(window.imageCanvas!.remove).not.toHaveBeenCalled()
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(writeDraftHistory).toHaveBeenLastCalledWith(
        'image',
        {
          value: expect.objectContaining({
            providerId: 'a',
            modelId: model.id,
            quality: 'high',
            count: 1,
            prompt: '',
            references: [],
            mask: undefined,
            expansion: undefined,
            comparisons: []
          })
        },
        undefined
      )
    )
  })
  it('copies the selected image prompt without editing the current draft', async () => {
    const record: ImageCanvasTask = {
      id: 'selected-image',
      providerId: 'a',
      modelId: model.id,
      prompt: 'A peach on a plate.\nKeep the natural colors.',
      createdAt: new Date().toISOString(),
      status: 'completed',
      assets: ['image']
    }
    vi.mocked(window.imageCanvas!.history).mockResolvedValue([record])
    vi.mocked(window.imageCanvas!.asset).mockResolvedValue('data:image/png;base64,iVBORw0KGgo=')
    const { container } = render(<Workbench />)
    const actions = await screen.findByRole('group', { name: 'Current image actions' })
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    const input = screen.getByLabelText('Prompt')
    fireEvent.change(input, { target: { value: 'Current draft' } })
    fireEvent.click(within(actions).getByRole('button', { name: 'Copy prompt' }))
    await screen.findByText('Prompt copied')
    expect(window.imageCanvas!.copyPrompt).toHaveBeenCalledExactlyOnceWith(record.id)
    expect(input).toHaveValue('Current draft')
    expect(container.querySelector('.gallery-stage')?.nextElementSibling).toBe(actions)
    expect(within(actions).getByRole('button', { name: 'Delete record' })).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'Delete record' })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Reuse parameters' })).not.toBeInTheDocument()
  })
  it('loads older history through a cursor beyond the first page', async () => {
    const record = (id: string): ImageCanvasTask => ({
      id,
      providerId: 'a',
      modelId: model.id,
      prompt: id,
      createdAt: new Date().toISOString(),
      status: 'completed',
      assets: []
    })
    window.imageCanvas!.historyPage = vi.fn(async (cursor) =>
      cursor
        ? { items: [record('older record')], total: 151 }
        : { items: [record('latest record')], total: 151, nextCursor: 'older-cursor' }
    )
    render(<Workbench />)
    await waitFor(() => expect(window.imageCanvas!.historyPage).toHaveBeenCalledWith(undefined, 30))
    fireEvent.click(screen.getByRole('button', { name: /Recent images/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Load more records' }))
    await screen.findByText('older record')
    expect(window.imageCanvas!.historyPage).toHaveBeenCalledWith('older-cursor', 30)
    expect(window.imageCanvas!.history).not.toHaveBeenCalled()
  })
  it('explains separate billing and submits comparison targets as one durable batch', async () => {
    window.imageCanvas!.submitBatch = vi.fn(async (inputs) =>
      inputs.map((input) => ({ ...input, createdAt: new Date().toISOString(), status: 'running', assets: [] }))
    )
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'compare a waterfall' } })
    fireEvent.click(screen.getByLabelText('Gateway B · Image model'))
    expect(
      screen.getByText(
        '2 separate image requests will be submitted, one image per request and billed separately. Two tasks run at once.'
      )
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Generate with 2 models/ }))
    await waitFor(() => expect(window.imageCanvas!.submitBatch).toHaveBeenCalledOnce())
    const inputs = vi.mocked(window.imageCanvas!.submitBatch).mock.calls[0][0]
    expect(inputs.map((input) => input.providerId)).toEqual(['a', 'b'])
    expect(inputs[0].batchId).toBe(inputs[1].batchId)
    expect(inputs[0].id).not.toBe(inputs[1].id)
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it.each([false, true])(
    'submits two images as independent single-image tasks, with comparison: %s',
    async (compare) => {
      window.imageCanvas!.submitBatch = vi.fn(async (inputs) =>
        inputs.map((input, index) => ({
          ...input,
          parameters: { ...input },
          createdAt: new Date().toISOString(),
          status: 'completed',
          assets: [`image-${index}`]
        }))
      )
      vi.mocked(window.imageCanvas!.asset).mockResolvedValue('data:image/png;base64,iVBORw0KGgo=')
      render(<Workbench />)
      await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
      fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'two landscapes' } })
      fireEvent.change(screen.getByLabelText('Images'), { target: { value: '2' } })
      if (compare) fireEvent.click(screen.getByLabelText('Gateway B · Image model'))
      const count = compare ? 4 : 2
      expect(
        screen.getByText(
          `${count} separate image requests will be submitted, one image per request and billed separately. Two tasks run at once.`
        )
      ).toBeInTheDocument()
      const button = screen.getByRole('button', { name: compare ? /Generate with 2 models/ : /Generate image/ })
      fireEvent.click(button)
      fireEvent.click(button)
      await waitFor(() => expect(window.imageCanvas!.submitBatch).toHaveBeenCalledOnce())
      const inputs = vi.mocked(window.imageCanvas!.submitBatch).mock.calls[0][0]
      expect(inputs).toHaveLength(count)
      expect(inputs.every((input) => input.count === 1 && input.prompt === 'two landscapes')).toBe(true)
      expect(inputs.map((input) => input.providerId)).toEqual(compare ? ['a', 'a', 'b', 'b'] : ['a', 'a'])
      expect(new Set(inputs.map((input) => input.id)).size).toBe(count)
      expect(new Set(inputs.map((input) => input.batchId)).size).toBe(1)
      const results = await screen.findByRole('region', { name: 'Batch results' })
      await waitFor(() => expect(within(results).getAllByRole('button', { name: /Select result/ })).toHaveLength(count))
      expect(within(results).getAllByRole('img')).toHaveLength(1)
      expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: /New image/ }))
      expect(screen.getByLabelText('Images')).toHaveValue('1')
      expect(screen.getByLabelText('Gateway B · Image model')).not.toBeChecked()
      expect(screen.getByLabelText('Prompt')).toHaveValue('')
      expect(screen.queryByText(/separate image requests will be submitted/)).not.toBeInTheDocument()
      vi.mocked(window.imageCanvas!.submit).mockImplementation(async (input) => ({
        ...input,
        createdAt: new Date().toISOString(),
        status: 'completed',
        assets: ['new-image']
      }))
      fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'one new landscape' } })
      fireEvent.click(screen.getByRole('button', { name: /Generate image/ }))
      await waitFor(() => expect(window.imageCanvas!.submit).toHaveBeenCalledOnce())
      expect(window.imageCanvas!.submit).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'a', modelId: model.id, prompt: 'one new landscape', count: 1 })
      )
      expect(window.imageCanvas!.submitBatch).toHaveBeenCalledOnce()
    }
  )
  it('browses, copies prompts and deletes a comparison batch as one history record', async () => {
    const tasks: ImageCanvasTask[] = [0, 1, 2, 3].map((index) => ({
      id: `child-${index}`,
      batchId: 'comparison-batch',
      providerId: index < 2 ? 'a' : 'b',
      providerName: index < 2 ? 'Gateway A' : 'Gateway B',
      modelId: model.id,
      modelName: model.name,
      prompt: 'four landscapes',
      createdAt: new Date(1700000000000 + index * 1000).toISOString(),
      status: index === 3 ? 'failed' : 'completed',
      assets: index === 3 ? [] : [`image-${index}`],
      parameters: { size: 'auto', count: 1, quality: 'auto', background: 'auto' }
    }))
    vi.mocked(window.imageCanvas!.history).mockResolvedValue(tasks)
    vi.mocked(window.imageCanvas!.asset).mockImplementation(async (id) => `data:image/png;base64,${id}`)
    vi.mocked(window.imageCanvas!.exportAsset).mockResolvedValue(true)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { container } = render(<Workbench />)
    const gallery = await screen.findByRole('region', { name: 'Batch results' })
    await waitFor(() =>
      expect(within(gallery).getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,image-0')
    )
    expect(within(gallery).getAllByRole('button', { name: /Select result/ })).toHaveLength(4)
    expect(within(gallery).getByRole('button', { name: 'Previous image' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Recent images/ }))
    expect(container.querySelectorAll('.history-item')).toHaveLength(1)
    expect(screen.getByText('Saved images: 3')).toBeInTheDocument()
    fireEvent.click(within(gallery).getByRole('button', { name: /Select result 3:/ }))
    expect(within(gallery).getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,image-2')
    expect(container.querySelector('.task-info')).toHaveTextContent('Gateway B')
    fireEvent.click(within(gallery).getByRole('button', { name: 'Save image' }))
    await waitFor(() => expect(window.imageCanvas!.exportAsset).toHaveBeenCalledWith('image-2', 'save'))
    fireEvent.click(within(gallery).getByRole('button', { name: 'Use as reference' }))
    expect(screen.getByRole('button', { name: 'Remove reference 1' })).toBeInTheDocument()
    fireEvent.click(within(gallery).getByRole('button', { name: 'Next image' }))
    expect(within(gallery).getByRole('heading', { name: 'Failed' })).toBeInTheDocument()
    expect(within(gallery).getByRole('button', { name: 'Save image' })).toBeDisabled()
    expect(within(gallery).getByRole('button', { name: 'Next image' })).toBeDisabled()
    fireEvent.keyDown(gallery, { key: 'ArrowLeft' })
    expect(within(gallery).getByText('3 / 4')).toBeInTheDocument()
    const actions = within(gallery).getByRole('group', { name: 'Current image actions' })
    fireEvent.click(within(actions).getByRole('button', { name: 'Copy prompt' }))
    await waitFor(() => expect(window.imageCanvas!.copyPrompt).toHaveBeenCalledWith(tasks[2].id))
    fireEvent.click(within(actions).getByRole('button', { name: 'Delete record' }))
    await waitFor(() => expect(container.querySelectorAll('.history-item')).toHaveLength(1))
    expect(within(screen.getByRole('complementary', { name: 'Recent images' })).getByText('Draft')).toBeInTheDocument()
    expect(screen.queryByText('Saved images: 3')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove reference 1' })).toBeInTheDocument()
    expect(vi.mocked(window.imageCanvas!.remove).mock.calls.map(([id]) => id)).toEqual(tasks.map((task) => task.id))
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('keeps legacy multi-image results browsable when an individual asset cannot be read', async () => {
    vi.mocked(window.imageCanvas!.history).mockResolvedValue([
      {
        id: 'legacy-many',
        providerId: 'a',
        modelId: model.id,
        prompt: 'legacy outputs',
        createdAt: new Date().toISOString(),
        status: 'completed',
        assets: ['first', 'broken', 'last']
      }
    ])
    vi.mocked(window.imageCanvas!.asset).mockImplementation(async (id) => {
      if (id === 'broken') throw new Error('asset_not_found')
      return `data:image/png;base64,${id}`
    })
    const { container } = render(<Workbench />)
    const gallery = await screen.findByRole('region', { name: 'Batch results' })
    await waitFor(() => expect(within(gallery).getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,first'))
    fireEvent.click(within(gallery).getByRole('button', { name: 'Next image' }))
    await within(gallery).findByRole('heading', { name: 'This image could not be loaded' })
    fireEvent.click(within(gallery).getByRole('button', { name: 'Next image' }))
    expect(within(gallery).getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,last')
    expect(container.querySelector('.gallery-stage')?.nextElementSibling).toHaveClass('gallery-actions')
    fireEvent.click(within(gallery).getByRole('button', { name: 'Copy image' }))
    await waitFor(() => expect(window.imageCanvas!.exportAsset).toHaveBeenCalledWith('last', 'copy'))
  })
  it('keeps the selected request while another result finishes during polling', async () => {
    const tasks: ImageCanvasTask[] = [0, 1].map((index) => ({
      id: `pending-${index}`,
      batchId: 'pending-batch',
      providerId: 'a',
      modelId: model.id,
      prompt: 'pending landscapes',
      createdAt: new Date(1700000000000 + index * 1000).toISOString(),
      status: 'running',
      assets: []
    }))
    vi.mocked(window.imageCanvas!.history).mockResolvedValue(tasks)
    vi.mocked(window.imageCanvas!.asset).mockResolvedValue('data:image/png;base64,finished')
    let poll: (() => void) | undefined
    const interval = window.setInterval
    vi.spyOn(window, 'setInterval').mockImplementation((handler, timeout, ...args) => {
      if (timeout === 2000 && typeof handler === 'function') poll = handler as () => void
      return interval(handler, timeout, ...args)
    })
    render(<Workbench />)
    const gallery = await screen.findByRole('region', { name: 'Batch results' })
    fireEvent.click(within(gallery).getByRole('button', { name: 'Next image' }))
    vi.mocked(window.imageCanvas!.history).mockResolvedValue([
      { ...tasks[0], status: 'completed', assets: ['finished'] },
      tasks[1]
    ])
    expect(poll).toBeTypeOf('function')
    await act(async () => {
      poll!()
    })
    expect(within(gallery).getByText('2 / 2')).toBeInTheDocument()
    expect(within(gallery).getByRole('heading', { name: 'Generating' })).toBeInTheDocument()
    expect(within(gallery).queryByRole('img')).not.toBeInTheDocument()
    fireEvent.click(within(gallery).getByRole('button', { name: 'Previous image' }))
    await within(gallery).findByRole('img')
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('blocks every comparison task if one selected model rejects the reference images', async () => {
    const { readDraft } = await import('../../../../../../packages/image-workbench/src/draft')
    vi.mocked(readDraft).mockResolvedValueOnce({
      ...emptyDraft,
      providerId: 'a',
      modelId: model.id,
      prompt: 'edit',
      dimension: JSON.stringify(['auto', 'auto', '']),
      references: ['data:image/png;base64,iVBORw0KGgo='],
      comparisons: [{ providerId: 'b', modelId: model.id }]
    })
    window.imageCanvas!.submitBatch = vi.fn()
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    expect(screen.getByRole('button', { name: /Generate with 2 models/ })).toBeDisabled()
    expect(window.imageCanvas!.submitBatch).not.toHaveBeenCalled()
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('shows a generated image awaiting download and retrieves it without submitting generation', async () => {
    const task: ImageCanvasTask = {
      id: 'saved-job',
      providerId: 'a',
      modelId: model.id,
      prompt: 'a waterfall',
      createdAt: new Date().toISOString(),
      status: 'uncertain',
      assets: [],
      error: 'studio_download_failed',
      recoverable: true,
      diagnostics: {
        protocol: 'openai',
        capabilitySource: 'server',
        capabilityRevision: 'abc123',
        attempts: 1,
        phaseDurationsMs: { generating: 125000, downloading: 60000 },
        failedPhase: 'downloading',
        server: {
          jobId: 'server-task-id',
          phaseDurationsMs: { queued: 1200, relay: 245000, archiving: 5000 },
          httpStatus: 200
        }
      }
    }
    vi.mocked(window.imageCanvas!.history).mockResolvedValue([task])
    vi.mocked(window.imageCanvas!.recover).mockResolvedValue({ ...task, status: 'running', error: undefined })
    render(<Workbench />)
    await screen.findByRole('heading', { name: 'Image download pending' })
    expect(screen.getByText('The image has been generated and is waiting to be downloaded.')).toBeInTheDocument()
    expect(screen.getByText('Stopped during: Downloading images')).toBeInTheDocument()
    expect(screen.getByText('Task diagnostics', { exact: false })).toHaveTextContent('185.0 s')
    expect(screen.getByText('server-task-id')).toBeInTheDocument()
    expect(screen.getByText('245.0 s')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download image' }))
    await waitFor(() => expect(window.imageCanvas!.recover).toHaveBeenCalledWith(task.id, undefined))
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('does not submit a shortcut during IME composition or while references are being read', async () => {
    vi.mocked(window.imageCanvas!.submit).mockImplementation(async (input) => ({
      id: input.id,
      providerId: input.providerId,
      modelId: input.modelId,
      prompt: input.prompt,
      createdAt: new Date().toISOString(),
      status: 'running',
      assets: []
    }))
    const images = await import('../../../../../../packages/image-workbench/src/browserImages')
    let finishRead: (value: string) => void = () => undefined
    vi.spyOn(images, 'blobToDataUrl').mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRead = resolve
        })
    )
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    const area = screen.getByLabelText('Prompt')
    fireEvent.change(area, { target: { value: 'edit this image' } })
    fireEvent.keyDown(area, { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
    const input = document.querySelector('input[type="file"]')!
    fireEvent.change(input, { target: { files: [new File([png], 'reference.png', { type: 'image/png' })] } })
    await screen.findByText('Reading reference images…')
    expect(screen.getByRole('button', { name: /Generate image/ })).toBeDisabled()
    fireEvent.keyDown(area, { key: 'Enter', ctrlKey: true })
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
    finishRead('data:image/png;base64,iVBORw0KGgo=')
    await waitFor(() => expect(screen.queryByText('Reading reference images…')).not.toBeInTheDocument())
    fireEvent.keyDown(area, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(window.imageCanvas!.submit).toHaveBeenCalledOnce())
    expect(vi.mocked(window.imageCanvas!.submit).mock.calls[0][0].references).toHaveLength(1)
  })
  it('uses the configured provider instance and submits only once on rapid clicks', async () => {
    let accept: ((value: any) => void) | undefined
    vi.mocked(window.imageCanvas!.submit).mockImplementation(
      () =>
        new Promise((resolve) => {
          accept = resolve
        })
    )
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'b' } })
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'a house' } })
    const button = screen.getByRole('button', { name: /Generate image/ })
    await waitFor(() => expect(button).not.toBeDisabled())
    fireEvent.click(button)
    fireEvent.click(button)
    expect(window.imageCanvas!.submit).toHaveBeenCalledTimes(1)
    const payload = vi.mocked(window.imageCanvas!.submit).mock.calls[0][0]
    expect(payload).toMatchObject({ providerId: 'b', modelId: model.id, prompt: 'a house', count: 1, references: [] })
    accept!({ ...payload, status: 'running', createdAt: new Date().toISOString(), assets: [] })
    await screen.findByText('You can leave this page; tasks continue while the app is running.')
    expect(screen.getByRole('button', { name: /Generate image/ })).toBeDisabled()
  })
  it('retains multiple references on a switch to an incompatible provider and blocks submission', async () => {
    const { container } = render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'combine these' } })
    fireEvent.change(container.querySelector('input[type=file]')!, {
      target: {
        files: [new File([png], 'a.png', { type: 'image/png' }), new File([png], 'b.png', { type: 'image/png' })]
      }
    })
    await waitFor(() => expect(container.querySelectorAll('.reference img')).toHaveLength(2))
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'b' } })
    expect(container.querySelectorAll('.reference img')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /Generate image/ })).toBeDisabled()
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('keeps an invalid restored dimension unselected instead of silently substituting a new ratio', async () => {
    const { readDraft } = await import('../../../../../../packages/image-workbench/src/draft')
    vi.mocked(readDraft).mockResolvedValueOnce({
      ...emptyDraft,
      providerId: 'a',
      modelId: model.id,
      prompt: 'test',
      dimension: JSON.stringify(['16:9', '1536x1024', ''])
    })
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(model.id))
    expect(await screen.findByLabelText('Image size')).toHaveValue('')
    expect(screen.getByRole('button', { name: /Generate image/ })).toBeDisabled()
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
  })
  it('retains unsupported settings on a provider switch and allows explicit correction before generating', async () => {
    const restricted = structuredClone(catalog)
    restricted[1].models[0].capabilities = {
      ...restricted[1].models[0].capabilities,
      dimensions: [{ ratio: '1:1', size: '1024x1024' }],
      qualities: [],
      backgrounds: [],
      maxImages: 1
    }
    vi.mocked(window.imageCanvas!.catalog).mockResolvedValue(restricted)
    render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('a'))
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'a wide landscape' } })
    fireEvent.change(screen.getByLabelText('Image size'), {
      target: { value: JSON.stringify(['3:2', '1536x1024', '']) }
    })
    fireEvent.change(screen.getByLabelText('Quality'), { target: { value: 'high' } })
    fireEvent.change(screen.getByLabelText('Background'), { target: { value: 'transparent' } })
    fireEvent.change(screen.getByLabelText('Images'), { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'b' } })
    expect(screen.getByLabelText('Image size')).toHaveValue('')
    expect(screen.getByLabelText('Quality')).toHaveValue('high')
    expect(screen.getByLabelText('Background')).toHaveValue('transparent')
    expect(screen.getByLabelText('Images')).toHaveValue('4')
    expect(screen.getByRole('button', { name: /Generate image/ })).toBeDisabled()
    expect(window.imageCanvas!.submit).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Image size'), {
      target: { value: JSON.stringify(['1:1', '1024x1024', '']) }
    })
    fireEvent.change(screen.getByLabelText('Quality'), { target: { value: 'auto' } })
    fireEvent.change(screen.getByLabelText('Background'), { target: { value: 'auto' } })
    fireEvent.change(screen.getByLabelText('Images'), { target: { value: '1' } })
    expect(screen.getByRole('button', { name: /Generate image/ })).not.toBeDisabled()
  })
})

describe('refinement workspace', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  it('uses grid thumbnails with per-image fallback, switches modes and confirms deletion of descendants', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    const bridge = window.imageCanvas!
    const roots: ImageCanvasTask[] = ['left', 'right'].map((id) => ({
      id,
      batchId: 'grid',
      assets: [id + '-asset'],
      modelId: model.id,
      providerId: id,
      prompt: 'a lake',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'completed'
    }))
    const child = {
      ...roots[0],
      id: 'child',
      batchId: 'other',
      assets: ['descendant'],
      rootTaskId: 'left',
      parentTaskId: 'left'
    }
    await writeWorkbench('editDrafts', (store) => {
      store.put({}, 'descendant')
      store.put({}, 'unrelated')
    })
    bridge.history = vi.fn(async () => roots)
    bridge.versionTree = vi.fn(async (id) => (id === 'left' ? [roots[0], child] : [roots[1]]))
    bridge.removeChain = vi.fn()
    bridge.submitEdit = vi.fn()
    bridge.assetPreview = vi.fn(async (id) => {
      if (id === 'right-asset') throw new Error('preview_failed')
      return 'data:image/webp;base64,' + id
    })
    bridge.asset = vi.fn(async (id) => 'data:image/png;base64,' + id)
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)
      .mockReturnValue(true)
    render(<Workbench />)
    const gallery = await screen.findByRole('region', { name: 'Batch results' })
    const button = (name: RegExp) => within(gallery).getByRole('button', { name })
    await waitFor(() => expect(within(gallery).getAllByRole('img')).toHaveLength(2))
    expect(bridge.assetPreview).toHaveBeenCalledWith('left-asset', 1024)
    expect(bridge.asset).toHaveBeenCalledExactlyOnceWith('right-asset')
    expect(within(gallery).getAllByRole('button', { name: /Refine image/ })).toHaveLength(2)
    fireEvent.click(button(/Single image/))
    fireEvent.keyDown(gallery, { key: 'ArrowRight' })
    expect(within(gallery).getByText('2 / 2')).toBeInTheDocument()
    fireEvent.click(button(/Side by side/))
    fireEvent.click(screen.getByRole('button', { name: /Recent images/ }))
    await waitFor(() => expect(bridge.assetPreview).toHaveBeenCalledWith(expect.any(String), 512))
    fireEvent.click(button(/Delete record/))
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(bridge.removeChain).not.toHaveBeenCalled()
    expect(bridge.remove).not.toHaveBeenCalled()
    fireEvent.click(button(/Delete record/))
    await waitFor(() => expect(bridge.remove).toHaveBeenCalledExactlyOnceWith('right'))
    expect(bridge.removeChain).toHaveBeenCalledExactlyOnceWith('left')
    expect(
      await readWorkbench('editDrafts', (store) => {
        const req = store.getAllKeys()
        return () => req.result
      })
    ).toEqual(['unrelated'])
  })
  it('keeps live annotations during partial completion and failure, then forks from the chosen result', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('PointerEvent', MouseEvent)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 400))
    const bridge = window.imageCanvas!
    const root: ImageCanvasTask = {
      id: 'root',
      rootTaskId: 'root',
      assets: ['original'],
      providerId: 'a',
      modelId: model.id,
      prompt: 'lake',
      status: 'completed',
      createdAt: new Date().toISOString()
    }
    const more = ['Second', 'Third', 'Fourth', 'Fifth'].map((name) => ({
      ...model,
      id: name,
      name,
      capabilities: { ...defaultImageCapabilities(model), supportsMask: false }
    }))
    bridge.catalog = vi.fn(async () => [{ ...catalog[0], models: [...catalog[0].models, ...more] }])
    let nodes = [root]
    bridge.history = vi.fn(async () => [root])
    bridge.versionTree = vi.fn(async () => nodes)
    bridge.asset = vi.fn(async (id) => 'data:image/png;base64,' + id)
    bridge.assetPreview = vi.fn(async (id) => 'data:image/webp;base64,' + id)
    bridge.submitEdit = vi.fn<NonNullable<typeof bridge.submitEdit>>(async (input) => {
      const tasks: ImageCanvasTask[] = input.targets.map((v, i) => ({
        ...root,
        id: v.taskId,
        modelId: v.modelId,
        batchIndex: i,
        batchId: input.batchId,
        parentTaskId: 'root',
        parentAssetId: input.sourceAssetId,
        assets: [],
        status: 'running'
      }))
      nodes = [...nodes, ...tasks]
      return tasks
    })
    render(<Workbench />)
    fireEvent.click(await screen.findByRole('button', { name: /Refine image/ }))
    const click = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
    const draw = async () => {
      await screen.findByRole('toolbar')
      const img = screen.getByAltText('Current version')
      Object.defineProperties(img, {
        naturalWidth: { value: 600, configurable: true },
        naturalHeight: { value: 400, configurable: true }
      })
      fireEvent.load(img)
      click(/^Erase$/)
      click(/^Brush$/)
      const area = screen.getByLabelText('Refinement canvas')
      fireEvent.pointerDown(area, { button: 0, clientX: 120, clientY: 120 })
      fireEvent.pointerUp(area, { clientX: 150, clientY: 160 })
    }
    await draw()
    const protect = screen.getByLabelText('Protect pixels outside selections')
    expect(protect).toBeChecked()
    fireEvent.click(protect)
    fireEvent.change(screen.getByLabelText('Output resolution'), { target: { value: '2K' } })
    for (const name of [/Second/, /Third/, /Fourth/]) fireEvent.click(screen.getByRole('checkbox', { name }))
    expect(screen.getByRole('checkbox', { name: /Fifth/ })).toBeDisabled()
    click(/Refine with 4 models/)
    await screen.findByText(/Submitted. Choose/)
    expect(bridge.submitEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        resolution: '2K',
        protectOutside: false,
        targets: expect.arrayContaining([expect.objectContaining({ modelId: 'Second' })])
      })
    )
    expect(nodes).toHaveLength(5)
    await draw()
    nodes = nodes.map((v, i) =>
      i === 0 || i === 4 ? v : i === 1 ? { ...v, status: 'failed' } : { ...v, status: 'completed', assets: [v.modelId] }
    )
    await screen.findByRole('button', { name: 'Second' }, { timeout: 3000 })
    expect(screen.getByAltText('Current version')).toHaveAttribute('src', 'data:image/png;base64,original')
    expect(screen.getByRole('button', { name: 'Region 2' })).toBeInTheDocument()
    click(/Compare versions/)
    const pick = screen.getAllByRole('button', { name: 'Continue editing this version' })
    expect(pick).toHaveLength(2)
    fireEvent.click(pick[0])
    await draw()
    expect(screen.getByAltText('Current version')).toHaveAttribute('src', 'data:image/png;base64,Second')
    click(/Apply edits/)
    await waitFor(() =>
      expect(bridge.submitEdit).toHaveBeenLastCalledWith(
        expect.objectContaining({ sourceAssetId: 'Second', protectOutside: true })
      )
    )
  })
  it('round trips source pixels at fractional scale and keeps the zoom anchor stationary', () => {
    const size = { width: 4032, height: 3024 },
      view = { width: 801.25, height: 777 }
    const fit = canvasTransform(size, view)
    expect(fit.top).toBeGreaterThan(0)
    const anchor = { x: 325.25, y: 321.5 }
    const transform = canvasTransform(size, view, fit.zoomAt(anchor, 1.75))
    const p = transform.toView(fit.toUnit(anchor))
    expect(p.x).toBeCloseTo(anchor.x, 10)
    expect(p.y).toBeCloseTo(anchor.y, 10)
    const source = { x: 3726.3, y: 1901.8 }
    const pixels = transform.toPixels(transform.toUnit(transform.toView(transform.fromPixels(source))))
    expect(pixels.x).toBeCloseTo(source.x, 10)
    expect(pixels.y).toBeCloseTo(source.y, 10)
    expect(transform.zoomAt(anchor, 10).zoom).toBe(2.6)
    expect(transform.zoomAt(anchor, 0.1).zoom).toBe(0.45)
  })
  it('imports, draws, restores drafts, applies, switches versions, compares and reopens from history', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('PointerEvent', MouseEvent)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 400))
    const bridge = window.imageCanvas!
    const root: ImageCanvasTask = {
      id: 'root',
      rootTaskId: 'root',
      assets: ['base'],
      status: 'completed',
      importedLocal: true,
      providerId: '',
      modelId: '',
      prompt: '',
      createdAt: '2026-01-01T00:00:00Z'
    }
    const leaf: ImageCanvasTask = {
      ...root,
      id: 'edited',
      assets: ['after'],
      parentAssetId: 'base',
      parentTaskId: 'root',
      importedLocal: false,
      createdAt: '2026-01-02T00:00:00Z',
      prompt: 'internal',
      displayPrompt: 'brighter'
    }
    let tree = [root]
    bridge.importLocal = vi.fn(async () => ({ rootTaskId: root.id, assetId: 'base' }))
    bridge.versionTree = vi.fn(async () => tree)
    bridge.asset = vi.fn(async (id) => 'data:image/png;base64,' + id)
    bridge.assetPreview = vi.fn(async (id) => 'data:image/webp;base64,' + id)
    bridge.submitEdit = vi.fn(async () => {
      tree = [root, leaf]
      return [leaf]
    })
    const page = render(<Workbench />)
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(model.id))
    fireEvent.change(screen.getByLabelText('Import to refine'), {
      target: { files: [new File([png], 'image.png', { type: 'image/png' })] }
    })
    await screen.findByRole('toolbar')
    const load = () => {
      const img = screen.getByAltText('Current version')
      Object.defineProperties(img, {
        naturalWidth: { value: 1200, configurable: true },
        naturalHeight: { value: 800, configurable: true }
      })
      fireEvent.load(img)
    }
    load()
    expect(bridge.importLocal).toHaveBeenCalledOnce()
    const area = screen.getByLabelText('Refinement canvas')
    const down = () => fireEvent.pointerDown(area, { button: 0, clientX: 120, clientY: 100 })
    const move = () => fireEvent.pointerMove(area, { clientX: 290, clientY: 115 })
    const up = () => fireEvent.pointerUp(area, { clientX: 240, clientY: 250 })
    const button = (name: string | RegExp) => screen.getByRole('button', { name })
    const click = (name: string | RegExp) => fireEvent.click(button(name))
    down()
    move()
    fireEvent.pointerCancel(area)
    expect(screen.queryByRole('button', { name: 'Region 1' })).toBeNull()
    down()
    move()
    up()
    const field = screen.getByRole('textbox', { name: 'Region instruction' })
    fireEvent.change(field, { target: { value: 'blue' } })
    field.focus()
    fireEvent.keyDown(field, { key: 'e' })
    expect(button('Markup')).toHaveAttribute('aria-pressed', 'true')
    field.blur()
    fireEvent.keyDown(window, { key: 'e', isComposing: true })
    expect(button('Markup')).toHaveAttribute('aria-pressed', 'true')
    click('Done')
    click('Rectangle')
    down()
    move()
    fireEvent.lostPointerCapture(area)
    up()
    expect(button('Region 2')).toBeInTheDocument()
    click('Brighten')
    click('Done')
    fireEvent.keyDown(window, { key: 'e' })
    click('Brush')
    down()
    move()
    up()
    expect(button('Region 3')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Region instruction' })).toBeNull()
    click(/Back to creation/)
    await screen.findByRole('button', { name: /Refine image/ })
    click(/Refine image/)
    await screen.findByRole('button', { name: 'Region 3' })
    click(/Apply edits/)
    await waitFor(() =>
      expect(screen.getByAltText('Current version')).toHaveAttribute('src', 'data:image/png;base64,after')
    )
    expect(bridge.submitEdit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sourceAssetId: 'base',
        targets: [expect.objectContaining({ modelId: model.id })],
        annotations: [
          expect.objectContaining({ geometry: expect.objectContaining({ type: 'polygon' }) }),
          expect.objectContaining({ geometry: expect.objectContaining({ type: 'box' }) }),
          expect.objectContaining({ geometry: expect.objectContaining({ type: 'stroke' }), operation: 'erase' })
        ]
      })
    )
    expect(bridge.versionTree).toHaveBeenCalledWith('root')
    click(/^v1/)
    await waitFor(() =>
      expect(screen.getByAltText('Current version')).toHaveAttribute('src', 'data:image/png;base64,base')
    )
    page.unmount()
    bridge.history = vi.fn(async () => [leaf])
    render(<Workbench />)
    await screen.findByRole('button', { name: /Refine image/ })
    click(/Refine image/)
    await screen.findByRole('button', { name: /^v1/ })
    await waitFor(() => expect(button(/Hold for original/)).toBeEnabled())
    fireEvent.pointerDown(button(/Hold for original/))
    expect(screen.getByAltText('Before')).toHaveAttribute('src', 'data:image/png;base64,base')
    fireEvent.pointerUp(button(/Hold for original/))
    expect(screen.queryByAltText('Before')).toBeNull()
    click(/Split comparison/)
    expect(button('Drag comparison divider')).toBeInTheDocument()
    expect(bridge.submitEdit).toHaveBeenCalledOnce()
  })

  it('manually triggers vision detection, converts clicked elements to pins & erase marks, discards stale responses on version switch, and keeps manual drawing working when vision fails', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('PointerEvent', MouseEvent)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 400))
    const bridge = window.imageCanvas!
    const root: ImageCanvasTask = {
      id: 'root-v',
      rootTaskId: 'root-v',
      importedLocal: true,
      providerId: 'local',
      modelId: 'local',
      prompt: '',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'completed',
      assets: ['base-v'],
      outputSizes: ['1200x800']
    }
    const v2: ImageCanvasTask = {
      ...root,
      id: 'leaf-v',
      assets: ['after-v'],
      parentAssetId: 'base-v',
      parentTaskId: 'root-v',
      importedLocal: false,
      createdAt: '2026-01-02T00:00:00Z',
      prompt: 'internal',
      displayPrompt: 'v2'
    }
    bridge.history = vi.fn(async () => [v2])
    bridge.versionTree = vi.fn(async () => [root, v2])
    bridge.asset = vi.fn(async (id) => 'data:image/png;base64,' + id)
    bridge.assetPreview = vi.fn(async (id) => 'data:image/webp;base64,' + id)
    bridge.visionCatalog = vi.fn(async () => [
      {
        id: 'zen-api',
        name: 'Zen API',
        managed: true,
        visionModels: []
      }
    ])
    bridge.cancelAnalyzeElements = vi.fn(async () => undefined)
    bridge.submitEdit = vi.fn(async () => [v2])

    let resolveStale!: (value: any) => void
    let callIdx = 0
    bridge.analyzeElements = vi.fn(async (req) => {
      callIdx++
      if (callIdx === 1) {
        return {
          requestId: req.requestId || 'r1',
          sourceDigest: 'd1',
          providerId: 'zen-api',
          modelId: 'qwen3-vl-plus',
          analysisVersion: 1,
          cached: false,
          durationMs: 42,
          elements: [
            {
              id: 'el-1',
              label: 'Wooden Table',
              category: 'furniture',
              box: { x: 0.2, y: 0.4, width: 0.4, height: 0.3 }
            },
            {
              id: 'el-2',
              label: 'Ceiling Lamp',
              category: 'lighting',
              box: { x: 0.4, y: 0.05, width: 0.2, height: 0.2 }
            }
          ]
        }
      }
      if (callIdx === 2) {
        return new Promise((resolve) => {
          resolveStale = resolve
        })
      }
      throw new Error('vision_service_disabled')
    })

    const { container } = render(<Workbench />)
    await screen.findByRole('button', { name: /Refine image/ })
    fireEvent.click(screen.getByRole('button', { name: /Refine image/ }))
    await screen.findByRole('toolbar')
    const img = screen.getByAltText('Current version')
    Object.defineProperties(img, {
      naturalWidth: { value: 1200, configurable: true },
      naturalHeight: { value: 800, configurable: true }
    })
    fireEvent.load(img)

    // Strictly manual & zero engine picker: no Vision engine select in topbar, and switching to Detect never calls analyzeElements
    await waitFor(() => expect(bridge.visionCatalog).toHaveBeenCalled())
    expect(screen.queryByLabelText('Vision engine')).toBeNull()
    expect(container.querySelector('.vision-engine-select')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Detect' }))
    expect(bridge.analyzeElements).not.toHaveBeenCalled()

    // Click Detect elements button -> calls analyzeElements without providerId/modelId and renders 2 SVG element boxes
    fireEvent.click(screen.getAllByRole('button', { name: /Detect elements/ })[0])
    await waitFor(() => expect(container.querySelectorAll('.element-overlay-svg .element-box')).toHaveLength(2))
    expect(bridge.analyzeElements).toHaveBeenCalledTimes(1)
    expect(bridge.analyzeElements).toHaveBeenCalledWith(
      expect.not.objectContaining({ providerId: expect.anything(), modelId: expect.anything() })
    )

    // Hover first element -> plain-text tooltip appears
    const boxes = container.querySelectorAll('.element-overlay-svg .element-box')
    fireEvent.mouseEnter(boxes[0])
    expect(screen.getByRole('status')).toHaveTextContent('Wooden Table · Furniture')

    // Click first element in Detect mode -> converts to numbered pin #1 and opens PinPopover with label
    fireEvent.click(boxes[0])
    expect(screen.getByRole('button', { name: 'Region 1' })).toBeInTheDocument()
    const popover = screen.getByRole('group', { name: 'Region instruction' })
    expect(within(popover).getByText('Wooden Table')).toBeInTheDocument()
    fireEvent.change(within(popover).getByRole('textbox'), { target: { value: 'make darker' } })
    fireEvent.click(within(popover).getByRole('button', { name: 'Done' }))

    // Switch to Erase mode and click second element -> zero-typing erase pin #2 with label
    fireEvent.click(screen.getByRole('button', { name: 'Erase' }))
    fireEvent.click(container.querySelectorAll('.element-overlay-svg .element-box')[1])
    expect(screen.getByRole('button', { name: 'Region 2' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Region instruction' })).toBeNull()

    // Submit edit carries both labeled annotations
    await waitFor(() => expect(screen.getByRole('button', { name: /Apply edits/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /Apply edits/ }))
    await waitFor(() => expect(bridge.submitEdit).toHaveBeenCalledTimes(1))
    expect(bridge.submitEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        annotations: [
          expect.objectContaining({ number: 1, operation: 'markup', label: 'Wooden Table', prompt: 'make darker' }),
          expect.objectContaining({ number: 2, operation: 'erase', label: 'Ceiling Lamp' })
        ]
      })
    )

    // Stale response discarded on version switch
    fireEvent.click(screen.getByRole('button', { name: 'Detect' }))
    fireEvent.click(screen.getAllByRole('button', { name: /Re-detect/ })[0])
    await waitFor(() => expect(bridge.analyzeElements).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: /^v1/ }))
    await waitFor(() =>
      expect(screen.getByAltText('Current version')).toHaveAttribute('src', 'data:image/png;base64,base-v')
    )
    resolveStale({
      requestId: 'stale',
      sourceDigest: 'd-old',
      providerId: 'bailian',
      modelId: 'qwen3-vl-plus',
      analysisVersion: 1,
      cached: false,
      durationMs: 100,
      elements: [{ id: 'stale-1', label: 'Stale Box', category: 'object', box: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 } }]
    })
    await waitFor(() => expect(container.querySelectorAll('.element-overlay-svg .element-box')).toHaveLength(0))

    // Vision service disabled error shows alert without blocking manual drawing
    const v1Img = screen.getByAltText('Current version')
    Object.defineProperties(v1Img, {
      naturalWidth: { value: 1200, configurable: true },
      naturalHeight: { value: 800, configurable: true }
    })
    fireEvent.load(v1Img)
    fireEvent.click(screen.getAllByRole('button', { name: /Detect elements/ })[0])
    expect(await screen.findByRole('alert')).toHaveTextContent('Vision detection service is currently disabled')
    fireEvent.click(screen.getByRole('button', { name: 'Markup' }))
    const area = screen.getByLabelText('Refinement canvas')
    fireEvent.pointerDown(area, { button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(area, { clientX: 250, clientY: 110 })
    fireEvent.pointerUp(area, { clientX: 220, clientY: 220 })
    expect(screen.getByRole('button', { name: 'Region 1' })).toBeInTheDocument()
  })

  it('supports 3-tier restyle flyout (curated, style ref, my styles persistence), resize flyout with live preview, and all 6 tool shortcuts with IME protection', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('PointerEvent', MouseEvent)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 400))
    const bridge = window.imageCanvas!
    const root: ImageCanvasTask = {
      id: 'root-p4',
      rootTaskId: 'root-p4',
      importedLocal: true,
      providerId: 'local',
      modelId: 'local',
      prompt: '',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'completed',
      assets: ['base-p4'],
      outputSizes: ['1200x800']
    }
    const p4Out: ImageCanvasTask = {
      ...root,
      id: 'p4-out',
      assets: ['p4-out-asset'],
      parentAssetId: 'base-p4',
      parentTaskId: 'root-p4'
    }
    const versions: ImageCanvasTask[] = [root]
    bridge.history = vi.fn(async () => [...versions])
    bridge.versionTree = vi.fn(async () => [...versions])
    bridge.asset = vi.fn(async (id) => 'data:image/png;base64,' + id)
    bridge.assetPreview = vi.fn(async (id) => 'data:image/webp;base64,' + id)
    bridge.submitEdit = vi.fn(async () => {
      if (!versions.some((v) => v.id === p4Out.id)) versions.push(p4Out)
      return [p4Out]
    })

    const view = render(<Workbench />)
    await screen.findByRole('button', { name: /Refine image/ })
    fireEvent.click(screen.getByRole('button', { name: /Refine image/ }))
    await screen.findByRole('toolbar')
    const img = screen.getByAltText('Current version')
    Object.defineProperties(img, {
      naturalWidth: { value: 1200, configurable: true },
      naturalHeight: { value: 800, configurable: true }
    })
    fireEvent.load(img)

    // Verify all 6 tools exist in toolbar & shortcut R opens RestyleFlyout
    const toolbar = screen.getByRole('toolbar')
    expect(within(toolbar).getAllByRole('button')).toHaveLength(6)
    fireEvent.keyDown(window, { key: 'r', isComposing: true })
    expect(screen.queryByRole('region', { name: 'Restyle' })).toBeNull()
    fireEvent.keyDown(window, { key: 'r' })
    const restylePanel = await screen.findByRole('region', { name: 'Restyle' })

    // Tier 1: Curated preset enables Apply edits with zero typing & disables protectOutside in whole mode
    fireEvent.click(within(restylePanel).getByRole('button', { name: 'Cinematic Film' }))
    expect(screen.getByLabelText('Protect pixels outside selections')).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('button', { name: /Apply edits/ })).toBeEnabled())

    // Tier 3: Save to My Styles in IndexedDB
    fireEvent.click(within(restylePanel).getByRole('tab', { name: /My styles/ }))
    fireEvent.change(within(restylePanel).getByLabelText('Style name'), { target: { value: 'My Film Look' } })
    fireEvent.click(within(restylePanel).getByRole('button', { name: 'Save style' }))
    expect(await within(restylePanel).findByText('My Film Look')).toBeInTheDocument()

    // Shortcut C inside input does NOT switch tool
    const nameInput = within(restylePanel).getByLabelText('Style name')
    nameInput.focus()
    fireEvent.keyDown(nameInput, { key: 'c' })
    expect(screen.queryByRole('region', { name: 'Resize' })).toBeNull()
    nameInput.blur()

    // Submit whole-image restyle
    fireEvent.click(screen.getByRole('button', { name: /Apply edits/ }))
    await waitFor(() => expect(bridge.submitEdit).toHaveBeenCalledTimes(1))
    expect(bridge.submitEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        annotations: [],
        protectOutside: false,
        restyle: expect.objectContaining({ scope: 'whole', prompt: expect.stringContaining('Kodak Vision3') })
      })
    )

    // Switch to Resize via shortcut C -> select 16:9 -> live outpaint preview frame renders
    await waitFor(() =>
      expect(screen.getByAltText('Current version')).toHaveAttribute('src', 'data:image/png;base64,p4-out-asset')
    )
    await screen.findByRole('toolbar')
    const img2 = screen.getByAltText('Current version')
    Object.defineProperties(img2, {
      naturalWidth: { value: 1200, configurable: true },
      naturalHeight: { value: 800, configurable: true }
    })
    fireEvent.load(img2)
    fireEvent.keyDown(window, { key: 'c' })
    const resizePanel = await screen.findByRole('region', { name: 'Resize' })
    fireEvent.click(within(resizePanel).getByRole('button', { name: /16:9/ }))
    expect(screen.getByTestId('resize-preview-frame')).toBeInTheDocument()
    expect(screen.getByLabelText('Protect pixels outside selections')).toBeDisabled()

    // Advanced 4-side pixel expansion
    fireEvent.change(within(resizePanel).getByLabelText('Expand top'), { target: { value: '128' } })
    expect(screen.getByTestId('resize-preview-frame')).toHaveTextContent('+128/+0/+0/+0')

    // Unmount and remount to confirm My Styles persisted in IndexedDB
    view.unmount()
    render(<Workbench />)
    await screen.findByRole('button', { name: /Refine image/ })
    fireEvent.click(screen.getByRole('button', { name: /Refine image/ }))
    await screen.findByRole('toolbar')
    fireEvent.keyDown(window, { key: 'r' })
    const reloaded = await screen.findByRole('region', { name: 'Restyle' })
    fireEvent.click(within(reloaded).getByRole('tab', { name: /My styles/ }))
    expect(await within(reloaded).findByText('My Film Look')).toBeInTheDocument()
    fireEvent.click(within(reloaded).getByRole('button', { name: 'Delete style My Film Look' }))
    await waitFor(() => expect(within(reloaded).queryByText('My Film Look')).toBeNull())
  })
})
