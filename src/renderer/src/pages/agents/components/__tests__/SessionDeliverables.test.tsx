import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  messages: [] as Message[],
  state: { messageBlocks: { entities: {} as Record<string, MessageBlock> } },
  check: vi.fn(),
  open: vi.fn(),
  reveal: vi.fn(),
  toast: vi.fn(),
  emit: vi.fn()
}))
vi.mock('@renderer/hooks/useMessageOperations', () => ({ useTopicMessages: () => mocks.messages }))
vi.mock('@renderer/store', () => ({ useAppSelector: (select: any) => select(mocks.state) }))
vi.mock('@renderer/services/EventService', () => ({
  EventEmitter: { emit: mocks.emit },
  EVENT_NAMES: { LOCATE_MESSAGE: 'LOCATE_MESSAGE' }
}))
vi.mock('react-i18next', async () => {
  const { default: locale } = await import('@renderer/i18n/locales/zh-cn.json')
  return {
    useTranslation: () => ({
      i18n: { language: 'zh-CN' },
      t: (key: string, values?: Record<string, unknown>) => {
        const template = key.split('.').reduce((object: any, field) => object?.[field], locale) ?? key
        return template.replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(values?.[name] ?? ''))
      }
    }),
    initReactI18next: { type: '3rdParty', init: vi.fn() }
  }
})
import SessionDeliverables from '../SessionDeliverables'
import SessionFileChanges from '../SessionFileChanges'

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }))
  })
  mocks.messages = [
    { id: 'user', role: 'user', blocks: [] },
    { id: 'reply', role: 'assistant', blocks: ['output'] }
  ] as Message[]
  mocks.state.messageBlocks.entities = {
    output: {
      id: 'output',
      messageId: 'reply',
      type: MessageBlockType.TOOL,
      status: MessageBlockStatus.SUCCESS,
      metadata: {
        rawMcpToolResponse: {
          status: 'done',
          tool: { id: 'mcp__assistant__present_files', name: 'mcp__assistant__present_files' },
          response: { files: [{ path: 'C:/output/report.xlsx' }, { path: 'C:/output/project', kind: 'directory' }] }
        }
      }
    } as MessageBlock
  }
  mocks.open.mockResolvedValue(undefined)
  mocks.reveal.mockResolvedValue(undefined)
  mocks.check
    .mockReset()
    .mockImplementation(async (paths: string[]) => paths.map((path) => ({ path, status: 'available' })))
  Object.assign(window, {
    api: { file: { openPath: mocks.open, showInFolder: mocks.reveal, checkPaths: mocks.check } },
    toast: { error: mocks.toast }
  })
})

describe('conversation file changes', () => {
  it('shows line deltas for an available text change and hides the badge for an empty session', async () => {
    const entry = {
      id: 'diff',
      turn: 'turn',
      path: 'C:/output/report.md',
      kind: 'modified',
      changedAt: 1,
      canRestore: false
    }
    const fileChanges = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([entry])
    const previewFileChange = vi.fn().mockResolvedValue({
      format: 'text',
      before: 'old\n',
      current: 'new\n',
      beforeBytes: 4,
      currentBytes: 4,
      partial: false,
      changedSince: false
    })
    Object.assign(window.api, { agentLifecycle: { fileChanges, previewFileChange } })
    const { rerender } = render(
      <SessionFileChanges key="empty" sessionId="empty" topicId="agent-session:empty" running={false} />
    )
    await waitFor(() => expect(fileChanges).toHaveBeenCalledWith('empty'))
    expect(screen.queryByRole('button', { name: '文件变更' })).not.toBeInTheDocument()
    rerender(<SessionFileChanges key="diff" sessionId="diff" topicId="agent-session:diff" running={false} />)
    fireEvent.click(await screen.findByRole('button', { name: '文件变更' }))
    expect(await screen.findByText('+1')).toBeVisible()
    expect(screen.getByText('−1')).toBeVisible()
  })

  it('requires an idle turn and explicit confirmation before restoring, and shows conflicts', async () => {
    const entry = {
      id: 'change',
      turn: 'turn',
      path: 'C:/output/report.xlsx',
      kind: 'modified',
      changedAt: 1,
      canRestore: true
    }
    const load = vi.fn().mockResolvedValue([entry])
    const restore = vi.fn().mockResolvedValue('conflict')
    const warning = vi.fn()
    Object.assign(window.api, { agentLifecycle: { fileChanges: load, restoreFileChange: restore } })
    Object.assign(window.toast, { warning })
    const { rerender } = render(<SessionFileChanges sessionId="one" topicId="agent-session:one" running />)
    fireEvent.click(await screen.findByRole('button', { name: '文件变更' }))
    const button = await screen.findByRole('button', { name: '恢复之前版本' })
    expect(button).toBeDisabled()
    rerender(<SessionFileChanges sessionId="one" topicId="agent-session:one" running={false} />)
    expect(button).toBeEnabled()
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByText('恢复到这次操作之前的版本？')).toBeVisible())
    expect(restore).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(warning).toHaveBeenCalledWith('文件随后发生了变化，已保留当前版本。'))
    expect(restore).toHaveBeenCalledExactlyOnceWith('one', 'change')
  })
})

describe('conversation output panel', () => {
  it('lists outputs outside tool folds and really opens, reveals and navigates to their origin', async () => {
    render(<SessionDeliverables topicId="agent-session:one" />)
    fireEvent.click(screen.getByRole('button', { name: '成果 · 2' }))
    expect(await screen.findByText('report.xlsx')).toBeVisible()
    expect(screen.getByText('project')).toBeVisible()
    await waitFor(() => expect(screen.getByRole('button', { name: '打开文件' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith('C:/output/report.xlsx'))
    fireEvent.click(screen.getByRole('button', { name: '打开文件所在文件夹' }))
    await waitFor(() => expect(mocks.reveal).toHaveBeenCalledWith('C:/output/report.xlsx'))
    fireEvent.click(screen.getAllByRole('button', { name: '查看对应回答' })[1])
    expect(mocks.emit).toHaveBeenCalledWith('LOCATE_MESSAGE', { topicId: 'agent-session:one', messageId: 'reply' })
  })
  it('searches locally, reports missing files without removing saved entries, and reconstructs after remount', async () => {
    const { unmount } = render(<SessionDeliverables topicId="agent-session:one" />)
    fireEvent.click(screen.getByRole('button', { name: '成果 · 2' }))
    const search = await screen.findByRole('searchbox', { name: '搜索文件名称或路径' })
    fireEvent.change(search, { target: { value: 'report' } })
    expect(screen.queryByText('project')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '打开文件' })).toBeEnabled())
    mocks.open.mockRejectedValue(new Error('missing'))
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalled())
    expect(screen.getByText('report.xlsx')).toBeVisible()
    unmount()
    render(<SessionDeliverables topicId="agent-session:one" />)
    fireEvent.click(screen.getByRole('button', { name: '成果 · 2' }))
    expect(await screen.findByText('project')).toBeVisible()
  })
  it('shows an empty panel after changing to a conversation without outputs', async () => {
    const { rerender } = render(<SessionDeliverables key="one" topicId="agent-session:one" />)
    mocks.messages = []
    rerender(<SessionDeliverables key="two" topicId="agent-session:two" />)
    fireEvent.click(screen.getByRole('button', { name: '成果 · 0' }))
    expect(await screen.findByText('本会话暂无已登记成果。')).toBeVisible()
    expect(mocks.open).not.toHaveBeenCalled()
  })

  it('labels missing history, disables shell actions, and enables restored paths after refresh', async () => {
    mocks.check.mockImplementation(async (paths: string[]) =>
      paths.map((path) => ({ path, status: path.endsWith('.xlsx') ? 'missing' : 'available' }))
    )
    render(<SessionDeliverables topicId="agent-session:one" />)
    fireEvent.click(screen.getByRole('button', { name: '成果 · 2' }))
    expect(await screen.findByText('文件已移动或删除')).toBeVisible()
    expect(screen.getByRole('button', { name: '成果 · 1' })).toBeVisible()
    expect(screen.getByRole('button', { name: '打开文件所在文件夹' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    expect(mocks.open).not.toHaveBeenCalled()
    mocks.check.mockImplementation(async (paths: string[]) => paths.map((path) => ({ path, status: 'available' })))
    fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '打开文件所在文件夹' })).toBeEnabled())
    expect(screen.queryByText('文件已移动或删除')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '成果 · 2' })).toBeVisible()
  })

  it('does not apply an old conversation check result to a new conversation', async () => {
    let finishOld!: (value: { path: string; status: string }[]) => void
    mocks.check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve
        })
    )
    const { rerender } = render(<SessionDeliverables topicId="agent-session:one" />)
    fireEvent.click(screen.getByRole('button', { name: '成果 · 2' }))
    await screen.findByText('report.xlsx')
    mocks.messages = []
    rerender(<SessionDeliverables topicId="agent-session:two" />)
    finishOld([{ path: 'C:/output/report.xlsx', status: 'missing' }])
    expect(await screen.findByText('本会话暂无已登记成果。')).toBeVisible()
    expect(screen.queryByText('文件已移动或删除')).not.toBeInTheDocument()
  })
})

it('lists recovered files after a cancelled stream and detaches on unmount', async () => {
  const off = vi.fn()
  let refresh: (session: string) => void = () => undefined
  const recoveredOutputs = vi.fn().mockResolvedValueOnce([]).mockResolvedValue(['C:/output/recovered.html'])
  Object.assign(window.api, {
    agentLifecycle: {
      recoveredOutputs,
      onRecoveredUpdated: (listener: typeof refresh) => {
        refresh = listener
        return off
      }
    }
  })
  const { unmount } = render(<SessionDeliverables topicId="agent-session:one" sessionId="one" />)
  refresh('other')
  expect(recoveredOutputs).toHaveBeenCalledTimes(1)
  refresh('one')
  fireEvent.click(await screen.findByText(/含中断保留文件/))
  expect(await screen.findByText('recovered.html')).toBeTruthy()
  expect(screen.getByText(/任务未完整结束/)).toBeTruthy()
  unmount()
  expect(off).toHaveBeenCalled()
})

function withFiles(paths: string[]) {
  const block = mocks.state.messageBlocks.entities.output
  const metadata = block.metadata as { rawMcpToolResponse: { response: unknown } }
  metadata.rawMcpToolResponse.response = { files: paths.map((path) => ({ path })) }
  const previewImage = vi.fn().mockResolvedValue('data:image/webp;base64,YQ==')
  Object.assign(window.api, {
    agentLifecycle: { previewImage, recoveredOutputs: async () => [], onRecoveredUpdated: () => () => {} }
  })
  return previewImage
}
it('displays trusted nested file receipts once across direct and bridged results', async () => {
  const names = ['office.dxf', 'budget.xlsx', 'poster.png', 'model.html']
  withFiles([])
  const entities = mocks.state.messageBlocks.entities
  mocks.messages[1].blocks = names.map((name, i) => {
    const id = 'receipt' + i
    const format = name.split('.')[1]
    const file = { path: 'C:/output/' + name, format, size: 1024, verified: format !== 'dxf' }
    entities[id] = {
      ...entities.output,
      id,
      metadata: {
        rawMcpToolResponse: {
          status: 'done',
          tool: { id: 'mcp__assistant__present_files', name: 'mcp__assistant__present_files' },
          response: { status: 'ready', files: [file] }
        }
      }
    } as MessageBlock
    return id
  })
  entities.direct = {
    ...entities.output,
    id: 'direct',
    metadata: {
      rawMcpToolResponse: {
        status: 'done',
        tool: { id: 'mcp__assistant__create_file', name: 'mcp__assistant__create_file' },
        response: { status: 'created', path: 'C:/output/budget.xlsx' }
      }
    }
  } as MessageBlock
  mocks.messages[1].blocks.push('direct')
  render(<SessionDeliverables topicId="agent-session:one" sessionId="one" />)
  fireEvent.click(screen.getByRole('button', { name: '成果 · 4' }))
  for (const name of names) expect(await screen.findByText(name)).toBeVisible()
})

it('shows file info, displays only safe thumbnails and opens HTML externally', async () => {
  const preview = withFiles([
    'C:/output/scene.html',
    'C:/output/photo.jpg',
    'C:/output/icon.svg',
    'C:/output/model.glb'
  ])
  mocks.check.mockImplementation(async (paths: string[]) =>
    paths.map((path) => ({ path, status: 'available', size: 250880, modifiedAt: 1700000000000 }))
  )
  render(<SessionDeliverables topicId="agent-session:one" sessionId="one" />)
  fireEvent.click(screen.getByRole('button', { name: '成果 · 4' }))
  expect((await screen.findAllByText('245 KB')).length).toBe(4)
  expect(screen.getAllByText(/修改于/)).toHaveLength(4)
  expect(screen.getByText(/GLB/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '打开预览' }))
  await waitFor(() => expect(mocks.open).toHaveBeenCalledWith('C:/output/scene.html'))
  expect(preview).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '快速预览' }))
  expect(await screen.findByRole('img', { name: 'photo.jpg' })).toHaveAttribute('src', 'data:image/webp;base64,YQ==')
  expect(preview).toHaveBeenCalledWith('one', 'C:/output/photo.jpg')
})
it('limits large files and handles denied previews without opening them', async () => {
  const preview = withFiles(['C:/output/huge.png', 'C:/output/test.gif'])
  preview.mockResolvedValue(null)
  mocks.check.mockImplementation(async (paths: string[]) =>
    paths.map((path) => ({ path, status: 'available', size: path.endsWith('png') ? 20971521 : 2000 }))
  )
  render(<SessionDeliverables topicId="agent-session:one" sessionId="one" />)
  fireEvent.click(screen.getByRole('button', { name: '成果 · 2' }))
  expect(await screen.findByText(/20 MB/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '快速预览' }))
  await waitFor(() => expect(mocks.toast).toHaveBeenCalled())
  expect(preview).toHaveBeenCalledTimes(1)
  expect(mocks.open).not.toHaveBeenCalled()
})

it('drops an outstanding thumbnail after the conversation changes', async () => {
  const preview = withFiles(['C:/output/late.png'])
  let finish!: (src: string) => void
  preview.mockReturnValue(
    new Promise<string>((resolve) => {
      finish = resolve
    })
  )
  const { rerender } = render(<SessionDeliverables topicId="agent-session:old" sessionId="old" />)
  fireEvent.click(screen.getByRole('button', { name: '成果 · 1' }))
  const button = await screen.findByRole('button', { name: '快速预览' })
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
  expect(preview).toHaveBeenCalledWith('old', 'C:/output/late.png')
  rerender(<SessionDeliverables topicId="agent-session:new" sessionId="new" />)
  await act(async () => {
    finish('data:image/webp;base64,YQ==')
  })
  expect(screen.queryByRole('img', { name: 'late.png' })).not.toBeInTheDocument()
  expect(mocks.toast).not.toHaveBeenCalled()
})
