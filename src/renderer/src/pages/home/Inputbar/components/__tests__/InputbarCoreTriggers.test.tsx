import type {
  QuickPanelCloseAction,
  QuickPanelOpenOptions,
  QuickPanelTriggerInfo
} from '@renderer/components/QuickPanel/types'
import { QuickPanelReservedSymbol } from '@renderer/components/QuickPanel/types'
import { type FileMetadata, TopicType } from '@renderer/types'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { TextAreaRef } from 'antd/lib/input/TextArea'
import type { PropsWithChildren, Ref, TextareaHTMLAttributes } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type InputbarToolsDispatch,
  InputbarToolsProvider,
  useInputbarToolsDispatch
} from '../../context/InputbarToolsProvider'
import type { InputbarScope } from '../../types'
import { InputbarCore } from '../InputbarCore'

const mocks = vi.hoisted(() => ({
  quickPanel: {
    open: vi.fn<(options: QuickPanelOpenOptions) => void>(),
    close: vi.fn(),
    isVisible: false,
    symbol: '',
    multiple: false,
    lastCloseAction: undefined as QuickPanelCloseAction,
    triggerInfo: undefined as QuickPanelTriggerInfo | undefined
  },
  saveText: vi.fn(),
  resourceTrigger: vi.fn(),
  noop: vi.fn(),
  t: (key: string) => key
}))

vi.mock('@renderer/components/QuickPanel', async () => ({
  ...(await vi.importActual('@renderer/components/QuickPanel/types')),
  useQuickPanel: () => mocks.quickPanel,
  QuickPanelView: () => null
}))

vi.mock('antd/es/input/TextArea', async () => {
  const { useImperativeHandle, useRef } = await import('react')
  return {
    default: function MockTextArea({
      ref,
      value,
      onChange,
      className,
      onKeyDown,
      onBlur
    }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<TextAreaRef> }) {
      const element = useRef<HTMLTextAreaElement>(null)
      useImperativeHandle(ref, () => ({ resizableTextArea: { textArea: element.current } }) as TextAreaRef)
      return (
        <textarea
          ref={element}
          aria-label="message"
          className={className}
          value={value}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onBlur={onBlur}
        />
      )
    }
  }
})

vi.mock('antd', () => ({ Tooltip: ({ children }: PropsWithChildren) => children }))
vi.mock('@ant-design/icons', () => ({ HolderOutlined: () => null }))
vi.mock('@renderer/components/Buttons', () => ({ ActionIconButton: () => null }))
vi.mock('@renderer/components/TranslateButton', () => ({ default: () => null }))
vi.mock('../../../Messages/NarrowLayout', () => ({ default: ({ children }: PropsWithChildren) => children }))
vi.mock('../../AttachmentPreview', () => ({
  default: ({ files, onMention }: { files: FileMetadata[]; onMention: (file: FileMetadata) => void }) => (
    <button type="button" onClick={() => onMention(files[0])}>
      Insert attachment chip
    </button>
  ),
  getFileIcon: () => null
}))
vi.mock('../../SendMessageButton', () => ({ default: () => null }))

vi.mock('@renderer/hooks/useRuntime', () => ({ useRuntime: () => ({ searching: false }) }))
vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({
    enableQuickPanelTriggers: true,
    enableSpellCheck: false,
    fontSize: 14,
    autoTranslateWithSpace: false
  })
}))
vi.mock('@renderer/hooks/useTimer', () => ({ useTimer: () => ({ setTimeoutTimer: mocks.noop }) }))
vi.mock('@renderer/hooks/useTranslate', () => ({ default: () => ({ getLanguageByLangcode: mocks.noop }) }))
vi.mock('@renderer/services/PasteService', () => ({
  default: {
    init: mocks.noop,
    registerHandler: mocks.noop,
    unregisterHandler: mocks.noop,
    setLastFocusedComponent: mocks.noop,
    getLastFocusedComponent: mocks.noop
  }
}))
vi.mock('@renderer/services/TranslateService', () => ({ translateText: vi.fn() }))
vi.mock('@renderer/store', () => ({ useAppDispatch: () => mocks.noop }))
vi.mock('@renderer/store/runtime', () => ({ setSearching: mocks.noop }))
vi.mock('@renderer/utils', () => ({ classNames: (...names: unknown[]) => names.filter(Boolean).join(' ') }))
vi.mock('@renderer/utils/formats', () => ({ formatQuotedText: (text: string) => text }))
vi.mock('@renderer/utils/input', () => ({
  isSendMessageKeyPressed: () => false,
  getSendMessageShortcutLabel: () => 'Enter'
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }))
vi.mock('../../hooks/usePasteHandler', () => ({ usePasteHandler: () => ({ handlePaste: mocks.noop }) }))
vi.mock('../../hooks/useFileDragDrop', () => ({ useFileDragDrop: () => ({ isDragging: false }) }))

const rootItem = { label: 'Root tool', icon: null, action: mocks.noop }
const resourceItem = { label: 'Resource', icon: null, action: mocks.noop }
const supportedExts: string[] = []
const actions = {
  resizeTextArea: mocks.noop,
  addNewTopic: mocks.noop,
  clearTopic: mocks.noop,
  onNewContext: mocks.noop,
  onTextChange: mocks.noop,
  toggleExpanded: mocks.noop
}

function observeRegistry(dispatch: InputbarToolsDispatch) {
  return {
    ...dispatch,
    registerTrigger: vi.spyOn(dispatch.toolsRegistry, 'registerTrigger'),
    emit: vi.spyOn(dispatch.triggers, 'emit')
  }
}

type ObservedRegistry = ReturnType<typeof observeRegistry>

// Keep the production provider and its registry/dispatch implementation intact.
// These contributions stand in for toolbar tools, not InputbarCore's handlers.
function RegistryProbe({ capture, files }: { capture: (registry: ObservedRegistry) => void; files?: FileMetadata[] }) {
  const dispatch = useInputbarToolsDispatch()
  useEffect(() => {
    const disposeMenu = dispatch.toolsRegistry.registerRootMenu('test-root-tool', [rootItem])
    const disposeMention = dispatch.toolsRegistry.registerTrigger(
      'test-resources',
      QuickPanelReservedSymbol.MentionModels,
      (payload) => {
        mocks.resourceTrigger(payload)
        mocks.quickPanel.open({
          symbol: QuickPanelReservedSymbol.MentionModels,
          list: [resourceItem],
          triggerInfo: payload as QuickPanelTriggerInfo
        })
      }
    )
    capture(observeRegistry(dispatch))
    return () => {
      disposeMention()
      disposeMenu()
    }
  }, [capture, dispatch])
  useEffect(() => {
    if (files) dispatch.setFiles(files)
  }, [dispatch, files])
  return null
}

type HarnessOptions = {
  scope?: InputbarScope
  enableRootMenuTrigger?: boolean
  initialText?: string
  attachments?: FileMetadata[]
  enableAttachmentMentionMenu?: boolean
  folderAttachments?: React.ComponentProps<typeof InputbarCore>['folderAttachments']
}

function Harness({
  capture,
  scope = TopicType.Chat,
  enableRootMenuTrigger,
  initialText = '',
  attachments,
  enableAttachmentMentionMenu,
  folderAttachments
}: HarnessOptions & { capture: (registry: ObservedRegistry) => void }) {
  const [text, setText] = useState(initialText)
  const textareaRef = useRef<TextAreaRef>(null)
  const onTextChange = useCallback((next: string) => {
    mocks.saveText(next)
    setText(next)
  }, [])
  return (
    <InputbarToolsProvider actions={actions}>
      <RegistryProbe capture={capture} files={attachments} />
      <InputbarCore
        scope={scope}
        enableRootMenuTrigger={enableRootMenuTrigger}
        enableAttachmentMentionMenu={enableAttachmentMentionMenu}
        folderAttachments={folderAttachments}
        text={text}
        onTextChange={onTextChange}
        textareaRef={textareaRef}
        resizeTextArea={mocks.noop}
        focusTextarea={mocks.noop}
        height={undefined}
        onHeightChange={mocks.noop}
        supportedExts={supportedExts}
        isLoading={false}
        handleSendMessage={mocks.noop}
      />
    </InputbarToolsProvider>
  )
}

function renderInputbar(options: HarnessOptions = {}) {
  let registry!: ObservedRegistry
  const capture = (observed: ObservedRegistry) => {
    registry = observed
  }
  const view = render(<Harness {...options} capture={capture} />)
  const change = (value: string) => {
    fireEvent.change(screen.getByRole('textbox', { name: 'message' }), {
      target: { value, selectionStart: value.length, selectionEnd: value.length }
    })
  }
  return {
    ...view,
    registry,
    change,
    rerenderInputbar: (next: HarnessOptions) => view.rerender(<Harness {...next} capture={capture} />)
  }
}

describe('InputbarCore root and resource triggers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.quickPanel.isVisible = false
    mocks.quickPanel.symbol = ''
    mocks.quickPanel.lastCloseAction = undefined
    mocks.quickPanel.triggerInfo = undefined
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('shows the folder path, inserts its name at the caret and delegates removing the extra grant', () => {
    const onRemove = vi.fn()
    renderInputbar({
      scope: TopicType.Session,
      initialText: 'Review quarterly',
      folderAttachments: { paths: ['C:\\Evidence Folder'], busy: false, onRemove, onDrop: vi.fn() }
    })
    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'message' })
    textarea.setSelectionRange(7, 7)
    const name = screen.getByText('Evidence Folder')
    expect(name.closest('button')?.title).toContain('C:\\Evidence Folder')
    fireEvent.click(name, { altKey: true })
    expect(textarea.value).toBe('Review @Evidence Folder quarterly')
    fireEvent.click(screen.getByRole('button', { name: 'new_assistant.folders.remove' }))
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('C:\\Evidence Folder')
  })

  it.each(['/', '/hello', 'hello /hello'])('saves %j without emitting or opening root menus when disabled', (text) => {
    const { change, registry } = renderInputbar({ scope: TopicType.Session, enableRootMenuTrigger: false })
    expect(registry.triggers.getRootMenu()).toEqual([rootItem])
    expect(registry.registerTrigger).not.toHaveBeenCalledWith('inputbar-root', '/', expect.any(Function))

    change(text)

    expect(mocks.saveText).toHaveBeenLastCalledWith(text)
    expect(screen.getByRole('textbox', { name: 'message' })).toHaveValue(text)
    expect(registry.emit).not.toHaveBeenCalled()
    expect(mocks.quickPanel.open).not.toHaveBeenCalled()
    expect(mocks.quickPanel.close).not.toHaveBeenCalled()

    // A direct registry dispatch must not find a hidden/stale root handler either.
    registry.triggers.emit(QuickPanelReservedSymbol.Root, { type: 'button' })
    expect(mocks.quickPanel.open).not.toHaveBeenCalled()
  })

  it('does not resume slash search when deleting text with the root trigger disabled', () => {
    const { change, registry } = renderInputbar({
      scope: TopicType.Session,
      enableRootMenuTrigger: false,
      initialText: '/hello'
    })

    change('/hell')
    change('/')

    expect(mocks.saveText.mock.calls.map(([text]) => text)).toEqual(['/hell', '/'])
    expect(screen.getByRole('textbox', { name: 'message' })).toHaveValue('/')
    expect(registry.emit).not.toHaveBeenCalled()
    expect(mocks.quickPanel.open).not.toHaveBeenCalled()
  })

  it.each(['@', '@resource'])('still emits and opens resources for %j with the root trigger disabled', (text) => {
    const { change, registry } = renderInputbar({
      scope: TopicType.Session,
      enableRootMenuTrigger: false,
      enableAttachmentMentionMenu: true
    })
    change(text)

    const triggerInfo = { type: 'input', position: 0, originalText: text }
    expect(mocks.saveText).toHaveBeenLastCalledWith(text)
    expect(screen.getByRole('textbox', { name: 'message' })).toHaveValue(text)
    expect(registry.emit).toHaveBeenCalledWith(QuickPanelReservedSymbol.MentionModels, triggerInfo)
    expect(registry.emit).not.toHaveBeenCalledWith(QuickPanelReservedSymbol.Root, expect.anything())
    expect(mocks.resourceTrigger).toHaveBeenCalledWith(triggerInfo)
    expect(mocks.quickPanel.open).toHaveBeenCalledWith({
      symbol: QuickPanelReservedSymbol.MentionModels,
      list: [resourceItem],
      triggerInfo
    })
  })

  const attachments = [
    { id: 'one', origin_name: 'cost detail.xlsx', ext: '.xlsx' },
    { id: 'two', origin_name: 'notes.pdf', ext: '.pdf' }
  ] as FileMetadata[]

  it('filters attached files and inserts at the caret on keyboard or mouse selection', () => {
    const { change, registry } = renderInputbar({
      scope: TopicType.Session,
      enableAttachmentMentionMenu: true,
      attachments
    })
    const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'message' })
    change('use @')
    expect(screen.getAllByRole('option')).toHaveLength(2)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: 'notes.pdf' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue('use @notes.pdf ')
    expect(input.selectionStart).toBe(input.value.length)
    expect(registry.emit).not.toHaveBeenCalledWith('@', expect.anything())
    fireEvent.change(input, { target: { value: 'use @cos next', selectionStart: 8, selectionEnd: 8 } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    fireEvent.click(screen.getByRole('option', { name: 'cost detail.xlsx' }))
    expect(input).toHaveValue('use @cost detail.xlsx next')
    expect(input.selectionStart).toBe('use @cost detail.xlsx '.length)
  })

  it('keeps the chat @ model trigger and inserts chip mentions without opening it', () => {
    const { change } = renderInputbar({ scope: TopicType.Chat, attachments })
    change('@')
    expect(mocks.resourceTrigger).toHaveBeenCalled()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    change('use next')
    const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'message' })
    input.setSelectionRange(4, 4)
    fireEvent.click(screen.getByRole('button', { name: 'Insert attachment chip' }))
    expect(input).toHaveValue('use @cost detail.xlsx next')
    expect(input.selectionStart).toBe('use @cost detail.xlsx '.length)
  })

  it('keeps the default chat slash trigger registered and opening its root menu', () => {
    const { change, registry } = renderInputbar()
    expect(registry.registerTrigger).toHaveBeenCalledWith('inputbar-root', '/', expect.any(Function))

    change('/')

    expect(mocks.saveText).toHaveBeenLastCalledWith('/')
    expect(screen.getByRole('textbox', { name: 'message' })).toHaveValue('/')
    expect(registry.emit).toHaveBeenCalledWith('/', { type: 'input', position: 0, originalText: '/' })
    expect(mocks.quickPanel.open).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: '/', list: expect.arrayContaining([rootItem]) })
    )
  })

  it('unregisters root handlers across chat/session switches and restores them only when enabled', () => {
    const { registry, change, rerenderInputbar } = renderInputbar()
    change('/hello')
    expect(mocks.quickPanel.open).toHaveBeenCalled()

    rerenderInputbar({ scope: TopicType.Session, enableRootMenuTrigger: false })
    mocks.quickPanel.open.mockClear()
    registry.emit.mockClear()
    registry.triggers.emit(QuickPanelReservedSymbol.Root, { type: 'button' })
    expect(mocks.quickPanel.open).not.toHaveBeenCalled()
    registry.emit.mockClear()
    change('/')
    expect(registry.emit).not.toHaveBeenCalled()

    change('@')
    expect(mocks.resourceTrigger).toHaveBeenCalled()

    rerenderInputbar({ scope: TopicType.Chat })
    mocks.quickPanel.open.mockClear()
    change('/')
    expect(mocks.quickPanel.open).toHaveBeenCalledWith(expect.objectContaining({ symbol: '/' }))

    rerenderInputbar({ scope: TopicType.Session, enableRootMenuTrigger: false })
    mocks.quickPanel.open.mockClear()
    registry.triggers.emit(QuickPanelReservedSymbol.Root, { type: 'button' })
    expect(mocks.quickPanel.open).not.toHaveBeenCalled()
  })

  it('cleans up the root handler on unmount', () => {
    const enabled = renderInputbar()
    enabled.unmount()
    // Keep a menu entry after unmount so an accidentally retained handler cannot
    // hide behind the normal "no menu items" early return.
    const disposeMenu = enabled.registry.toolsRegistry.registerRootMenu('post-unmount', [rootItem])
    mocks.quickPanel.open.mockClear()
    enabled.registry.triggers.emit(QuickPanelReservedSymbol.Root, { type: 'button' })
    expect(mocks.quickPanel.open).not.toHaveBeenCalled()
    disposeMenu()
  })
})

const toggleVoice = vi.hoisted(() => vi.fn())
vi.mock('@renderer/hooks/useVoiceRecorder', () => ({
  useVoiceRecorder: () => ({ status: 'idle', gatewayAvailable: true, toggleRecording: toggleVoice })
}))
it('ignores repeated Alt+M and IME keyboard events', () => {
  renderInputbar()
  const input = screen.getByRole('textbox', { name: 'message' })
  const key = { altKey: true, code: 'KeyM', key: 'm' }
  fireEvent.keyDown(input, { ...key, repeat: true })
  fireEvent.keyDown(input, { ...key, isComposing: true })
  expect(toggleVoice).not.toHaveBeenCalled()
  fireEvent.keyDown(input, key)
  expect(toggleVoice).toHaveBeenCalledOnce()
})
