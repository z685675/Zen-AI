import type { VoiceRecorderStatus } from '@renderer/hooks/useVoiceRecorder'
import { TopicType } from '@renderer/types'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { TextAreaRef } from 'antd/lib/input/TextArea'
import type { PropsWithChildren, Ref, TextareaHTMLAttributes } from 'react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { InputbarToolsProvider } from '../../context/InputbarToolsProvider'
import { InputbarCore } from '../InputbarCore'

const mocks = vi.hoisted(() => ({
  noop: vi.fn(),
  t: (key: string) => key,
  voiceState: {
    status: 'idle' as VoiceRecorderStatus,
    isActive: false,
    elapsedSec: 0,
    levels: [0.2, 0.3, 0.4, 0.3, 0.2],
    confirmedText: '',
    interimText: '',
    preservedPartialText: null as string | null,
    gatewayAvailable: true,
    onTranscribed: undefined as ((text: string) => void) | undefined,
    startRecording: vi.fn(),
    stopAndTranscribe: vi.fn(),
    cancelRecording: vi.fn(),
    toggleRecording: vi.fn(),
    acceptPreservedPartial: vi.fn(),
    dismissPreservedPartial: vi.fn()
  }
}))

vi.mock('@renderer/components/QuickPanel', async () => ({
  ...(await vi.importActual('@renderer/components/QuickPanel/types')),
  useQuickPanel: () => ({
    open: mocks.noop,
    close: mocks.noop,
    isVisible: false,
    symbol: '',
    multiple: false
  }),
  QuickPanelView: () => null
}))

vi.mock('antd/es/input/TextArea', async () => {
  const { useImperativeHandle, useRef: useReactRef } = await import('react')
  return {
    default: function MockTextArea({
      ref,
      value,
      readOnly,
      onChange,
      onKeyDown
    }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<TextAreaRef> }) {
      const element = useReactRef<HTMLTextAreaElement>(null)
      useImperativeHandle(ref, () => ({ resizableTextArea: { textArea: element.current } }) as TextAreaRef)
      return (
        <textarea
          ref={element}
          aria-label="message"
          value={value}
          readOnly={readOnly}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />
      )
    }
  }
})

vi.mock('antd', () => ({ Tooltip: ({ children }: PropsWithChildren) => children }))
vi.mock('@ant-design/icons', () => ({ HolderOutlined: () => null }))
vi.mock('@renderer/components/TranslateButton', () => ({ default: () => null }))
vi.mock('../../../Messages/NarrowLayout', () => ({ default: ({ children }: PropsWithChildren) => children }))
vi.mock('../../AttachmentPreview', () => ({ default: () => null, getFileIcon: () => null }))
vi.mock('../../SendMessageButton', () => ({
  default: ({ disabled, sendMessage }: { disabled?: boolean; sendMessage?: () => void }) => (
    <button type="button" aria-label="send" disabled={disabled} onClick={sendMessage}>
      Send
    </button>
  )
}))
vi.mock('@renderer/hooks/useRuntime', () => ({ useRuntime: () => ({ searching: false }) }))
vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({
    enableQuickPanelTriggers: false,
    enableSpellCheck: false,
    fontSize: 14,
    autoTranslateWithSpace: false,
    sendMessageShortcut: 'Enter'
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
  isSendMessageKeyPressed: (e: KeyboardEvent) => e.key === 'Enter',
  getSendMessageShortcutLabel: () => 'Enter'
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }))
vi.mock('../../hooks/usePasteHandler', () => ({ usePasteHandler: () => ({ handlePaste: mocks.noop }) }))
vi.mock('../../hooks/useFileDragDrop', () => ({ useFileDragDrop: () => ({ isDragging: false }) }))
vi.mock('@renderer/hooks/useVoiceRecorder', () => ({
  useVoiceRecorder: ({ onTranscribed }: { onTranscribed: (text: string) => void }) => {
    mocks.voiceState.onTranscribed = onTranscribed
    return mocks.voiceState
  }
}))

function TestHarness({
  text,
  voiceContextId,
  onTextChange,
  onSend
}: {
  text: string
  voiceContextId: string
  onTextChange: (next: string) => void
  onSend: () => void
}) {
  const textareaRef = useRef<TextAreaRef | null>(null)
  return (
    <InputbarToolsProvider>
      <InputbarCore
        scope={TopicType.Chat}
        voiceContextId={voiceContextId}
        text={text}
        onTextChange={onTextChange}
        textareaRef={textareaRef}
        resizeTextArea={mocks.noop}
        focusTextarea={mocks.noop}
        height={undefined}
        onHeightChange={mocks.noop}
        supportedExts={[]}
        isLoading={false}
        handleSendMessage={onSend}
      />
    </InputbarToolsProvider>
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  mocks.voiceState.status = 'idle'
  mocks.voiceState.isActive = false
  mocks.voiceState.confirmedText = ''
  mocks.voiceState.interimText = ''
  mocks.voiceState.preservedPartialText = null
})

describe('InputbarCore live voice span integration', () => {
  it('overlays partial/final transcripts without calling onTextChange and commits once on completion', () => {
    const onTextChange = vi.fn()
    const onSend = vi.fn()

    const { rerender } = render(
      <TestHarness text="前缀：" voiceContextId="topic-1" onTextChange={onTextChange} onSend={onSend} />
    )

    // Place caret at end of existing draft before clicking mic
    const initialTextbox = screen.getByRole('textbox', { name: 'message' }) as HTMLTextAreaElement
    initialTextbox.setSelectionRange(3, 3)

    // Click mic button -> captures VoiceAnchor
    fireEvent.click(screen.getByRole('button', { name: 'chat.input.voice.start' }))
    expect(mocks.voiceState.startRecording).toHaveBeenCalledOnce()

    // Simulate active streaming with partial + confirmed text
    mocks.voiceState.status = 'streaming'
    mocks.voiceState.isActive = true
    mocks.voiceState.confirmedText = '今天天气'
    mocks.voiceState.interimText = '不错'
    rerender(<TestHarness text="前缀：" voiceContextId="topic-1" onTextChange={onTextChange} onSend={onSend} />)

    const textbox = screen.getByRole('textbox', { name: 'message' }) as HTMLTextAreaElement
    expect(textbox.value).toBe('前缀：今天天气不错')
    expect(textbox.readOnly).toBe(true)
    // Partial/final MUST NOT persist to external draft store
    expect(onTextChange).not.toHaveBeenCalled()

    // Send button and Enter key are disabled while voice is active
    expect((screen.getByRole('button', { name: 'send' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(textbox, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()

    // Final authoritative commit writes once
    act(() => {
      mocks.voiceState.onTranscribed?.('今天天气不错。')
    })
    expect(onTextChange).toHaveBeenCalledExactlyOnceWith('前缀：今天天气不错。')
  })

  it('cancels recording on Escape and on voiceContextId switch without polluting the new context', () => {
    const onTextChange = vi.fn()
    const onSend = vi.fn()

    const { rerender } = render(
      <TestHarness text="旧草稿" voiceContextId="topic-A" onTextChange={onTextChange} onSend={onSend} />
    )

    // Start recording in topic-A
    fireEvent.click(screen.getByRole('button', { name: 'chat.input.voice.start' }))
    mocks.voiceState.status = 'streaming'
    mocks.voiceState.isActive = true
    mocks.voiceState.interimText = '说到一半'
    rerender(<TestHarness text="旧草稿" voiceContextId="topic-A" onTextChange={onTextChange} onSend={onSend} />)

    // Pressing Escape cancels immediately
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'message' }), { key: 'Escape' })
    expect(mocks.voiceState.cancelRecording).toHaveBeenCalledOnce()
    expect(onTextChange).not.toHaveBeenCalled()

    // Start again and switch topic-A -> topic-B
    mocks.voiceState.cancelRecording.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'chat.input.voice.cancel' }))
    mocks.voiceState.status = 'idle'
    mocks.voiceState.isActive = false
    rerender(<TestHarness text="旧草稿" voiceContextId="topic-A" onTextChange={onTextChange} onSend={onSend} />)

    fireEvent.click(screen.getByRole('button', { name: 'chat.input.voice.start' }))
    mocks.voiceState.status = 'streaming'
    mocks.voiceState.isActive = true
    mocks.voiceState.confirmedText = '串台风险'
    rerender(<TestHarness text="旧草稿" voiceContextId="topic-A" onTextChange={onTextChange} onSend={onSend} />)

    // Switch context to topic-B -> must cancel active recording and drop any late transcript
    rerender(<TestHarness text="新会话草稿" voiceContextId="topic-B" onTextChange={onTextChange} onSend={onSend} />)
    expect(mocks.voiceState.cancelRecording).toHaveBeenCalled()
    expect(onTextChange).not.toHaveBeenCalled()
  })
})
