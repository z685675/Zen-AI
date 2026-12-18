import { AgentApiClient } from '@renderer/api/agent'
import enUsLocale from '@renderer/i18n/locales/en-us.json'
import zhCnLocale from '@renderer/i18n/locales/zh-cn.json'
import zhTwLocale from '@renderer/i18n/locales/zh-tw.json'
import { TopicType } from '@renderer/types'
import { AssistantMessageStatus, type Message, UserMessageStatus } from '@renderer/types/newMessage'
import { buildAgentSessionTopicId } from '@renderer/utils/agentSession'
import { DEFAULT_OPENCODE_AGENT_ID } from '@shared/config/agents'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

import { useChatAssistantHandoff } from '../useChatAssistantHandoff'

// Exercise the real Axios error mapping with a local, network-free adapter.
vi.unmock('axios')

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  navigate: vi.fn(),
  toast: { error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  getAgent: vi.fn(),
  listAgents: vi.fn(),
  getModels: vi.fn(),
  createSession: vi.fn(),
  saveDraft: vi.fn(),
  markSelection: vi.fn(),
  sendMessage: vi.fn(),
  getState: vi.fn(),
  selectMessages: vi.fn()
}))
vi.mock('@renderer/store', () => ({
  default: { getState: mocks.getState },
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: (selector: (state: unknown) => unknown) => selector(mocks.getState())
}))
vi.mock('@renderer/store/newMessage', () => ({ selectMessagesForTopic: mocks.selectMessages }))
vi.mock('@renderer/store/runtime', () => ({
  setActiveAgentId: vi.fn(),
  setActiveSessionIdAction: vi.fn()
}))
vi.mock('@renderer/store/thunk/messageThunk', () => ({ sendMessage: mocks.sendMessage }))
vi.mock('@renderer/utils/agentEntrySelection', () => ({ markAgentEntrySelection: mocks.markSelection }))
vi.mock('@renderer/utils/agentSessionDraft', () => ({ saveAgentSessionDraft: mocks.saveDraft }))
vi.mock('@renderer/utils/messageAttachmentPath', () => ({ getMessageAttachmentPath: () => 'C:/work/budget.xlsx' }))
vi.mock('@renderer/utils/messageUtils/find', () => ({
  getMainTextContent: (message: Message) => (message.role === 'user' ? 'Create an Excel budget' : 'Budget outline'),
  findFileBlocks: () => [{ file: { origin_name: 'budget.xlsx' } }],
  findImageBlocks: () => []
}))
vi.mock('../agents/useAgentClient', () => ({
  useAgentClient: () => ({
    getModels: mocks.getModels,
    getAgent: mocks.getAgent,
    listAgents: mocks.listAgents,
    createSession: mocks.createSession
  })
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const model = { provider: 'provider', id: 'chat', name: 'Chat', group: 'Chat' }
const fallback = { ...model, id: 'fallback' }
const topic = {
  id: 'topic',
  type: TopicType.Chat,
  assistantId: 'chat-assistant',
  name: 'Budget',
  createdAt: '',
  updatedAt: '',
  messages: []
}
const assistant = { id: topic.assistantId, type: 'assistant', name: 'Chat', prompt: '', topics: [], model }
const user: Message = {
  id: 'request',
  role: 'user',
  topicId: topic.id,
  assistantId: topic.assistantId,
  createdAt: '',
  blocks: [],
  status: UserMessageStatus.SUCCESS
}
const reply: Message = {
  ...user,
  id: 'reply',
  role: 'assistant',
  status: AssistantMessageStatus.SUCCESS,
  askId: user.id
}
const sessionTopic = buildAgentSessionTopicId('session')
let history: Message[]

beforeEach(() => {
  vi.stubGlobal('modal', undefined)
  vi.resetAllMocks()
  window.navigate = mocks.navigate
  vi.stubGlobal('toast', mocks.toast)
  history = [user, reply]
  mocks.getState.mockReturnValue({
    messages: { loadingByTopic: {} },
    llm: { providers: [{ id: model.provider, enabled: true, models: [model, fallback] }] },
    settings: { enableDeveloperMode: false }
  })
  mocks.selectMessages.mockImplementation((_, topicId: string) => (topicId === topic.id ? history : []))
  mocks.getModels.mockResolvedValue({
    data: [
      { id: 'provider:chat', provider: 'provider', name: 'Chat' },
      { id: 'provider:fallback', provider: 'provider', name: 'Fallback' }
    ]
  })
  mocks.getAgent.mockResolvedValue({ configuration: { permission_mode: 'plan' } })
  mocks.createSession.mockResolvedValue({ id: 'session', name: 'Session' })
})

it('creates one Build session, prefers the chat model and sends through the agent session', async () => {
  mocks.sendMessage.mockImplementation((sent: Message) => {
    mocks.selectMessages.mockImplementation((_, topicId: string) =>
      topicId === sessionTopic ? [sent, { ...reply, askId: sent.id }] : history
    )
  })
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  expect(result.current.recommend).toBe(true)
  await act(async () => {
    await Promise.all([result.current.transfer('execute'), result.current.transfer('edit')])
  })
  expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith(
    DEFAULT_OPENCODE_AGENT_ID,
    expect.objectContaining({
      model: 'provider:chat',
      configuration: expect.objectContaining({ permission_mode: 'default' })
    })
  )
  expect(mocks.listAgents).not.toHaveBeenCalled()
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/new-assistant')
  expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ role: 'user', topicId: sessionTopic }),
    [expect.objectContaining({ content: expect.stringContaining('C:/work/budget.xlsx') })],
    expect.objectContaining({ model, type: 'agent-session' }),
    sessionTopic,
    expect.objectContaining({ agentId: DEFAULT_OPENCODE_AGENT_ID, sessionId: 'session' })
  )
  expect(mocks.saveDraft).not.toHaveBeenCalled()
})

it('uses the available fallback and opens the draft without sending', async () => {
  mocks.getModels.mockResolvedValue({ data: [{ id: 'provider:fallback', provider: 'provider', name: 'Fallback' }] })
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('edit')
  })
  expect(mocks.createSession).toHaveBeenCalledWith(
    DEFAULT_OPENCODE_AGENT_ID,
    expect.objectContaining({
      model: 'provider:fallback',
      configuration: expect.objectContaining({ permission_mode: 'plan' })
    })
  )
  expect(mocks.saveDraft).toHaveBeenCalledExactlyOnceWith(
    DEFAULT_OPENCODE_AGENT_ID,
    'session',
    expect.stringContaining('Budget outline')
  )
  expect(mocks.sendMessage).not.toHaveBeenCalled()
})

it('reports a missing model and neither creates nor navigates', async () => {
  mocks.getModels.mockResolvedValue({ data: [] })
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('edit')
  })
  expect(mocks.toast.warning).toHaveBeenCalledWith('agent.modelPolicy.noFallback')
  expect(mocks.createSession).not.toHaveBeenCalled()
  expect(mocks.navigate).not.toHaveBeenCalled()
})

it('keeps a draft if the automatic send could not enqueue an assistant reply', async () => {
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('execute')
  })
  expect(mocks.saveDraft).toHaveBeenCalledWith(
    DEFAULT_OPENCODE_AGENT_ID,
    'session',
    expect.stringContaining('Budget outline')
  )
  expect(mocks.toast.error).toHaveBeenCalledWith('assistantHandoff.sendFailed')
})

it('dismisses just this reply and keeps the manual action available', () => {
  const { result, rerender } = renderHook(({ message }) => useChatAssistantHandoff(message, topic, assistant), {
    initialProps: { message: reply }
  })
  act(() => result.current.dismiss())
  expect(result.current.recommend).toBe(false)
  expect(result.current.canHandoff).toBe(true)
  const next = { ...reply, id: 'next' }
  history.push(next)
  rerender({ message: next })
  expect(result.current.recommend).toBe(true)
})

it('copies attachments into the workspace when user confirms yes', async () => {
  const copyHandoffAttachments = vi.fn().mockResolvedValue({
    copied: [
      {
        name: 'budget.xlsx',
        relativePath: 'handoff-attachments/budget.xlsx',
        workspacePath: 'C:/ws/handoff-attachments/budget.xlsx'
      }
    ],
    failed: []
  })
  vi.stubGlobal('modal', {
    confirm: vi.fn((opts: { onOk?: () => void }) => {
      opts.onOk?.()
    })
  })
  vi.stubGlobal('api', { agentLifecycle: { copyHandoffAttachments } })

  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('edit')
  })

  expect(copyHandoffAttachments).toHaveBeenCalledWith('session', [{ name: 'budget.xlsx', path: 'C:/work/budget.xlsx' }])
  expect(mocks.saveDraft).toHaveBeenCalledWith(
    DEFAULT_OPENCODE_AGENT_ID,
    'session',
    expect.stringContaining('handoff-attachments/budget.xlsx')
  )
  expect(mocks.toast.info).toHaveBeenCalledWith('assistantHandoff.attachmentsCopied')
})

it('falls back to user assistant default model when chat model is disallowed in assistant', async () => {
  const userDefault = { ...model, id: 'assistant-default' }
  mocks.getState.mockReturnValue({
    messages: { loadingByTopic: {} },
    llm: {
      providers: [{ id: model.provider, enabled: true, models: [model, fallback, userDefault] }],
      modelPolicy: {
        policy: {
          assistant: { blockedModels: ['chat'], nonDeveloperAllowlist: [], fallbackModels: ['fallback'] },
          defaults: { assistant: 'fallback', assistantNewSession: 'fallback' }
        }
      }
    },
    settings: { enableDeveloperMode: false }
  })
  mocks.getModels.mockResolvedValue({
    data: [
      { id: 'provider:chat', provider: 'provider', name: 'Chat' },
      { id: 'provider:fallback', provider: 'provider', name: 'Fallback' },
      { id: 'provider:assistant-default', provider: 'provider', name: 'User Default' }
    ]
  })
  mocks.getAgent.mockResolvedValue({
    model: 'provider:assistant-default',
    configuration: { permission_mode: 'default' }
  })
  vi.stubGlobal('modal', {
    confirm: vi.fn((opts: { onCancel?: () => void }) => {
      opts.onCancel?.()
    })
  })

  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('edit')
  })

  expect(mocks.createSession).toHaveBeenCalledWith(
    DEFAULT_OPENCODE_AGENT_ID,
    expect.objectContaining({ model: 'provider:assistant-default' })
  )
})

it('initializes a missing OpenCode agent once before handing off a confirmed attachment', async () => {
  const emptyClient = new AgentApiClient(
    {
      baseURL: 'http://localhost',
      headers: { Authorization: 'test' },
      adapter: async () => {
        throw Object.assign(new Error('Missing'), {
          isAxiosError: true,
          response: {
            status: 404,
            data: { error: { code: 'agent_not_found', type: 'not_found', message: 'Agent not found' } }
          }
        })
      }
    },
    'v1',
    'opencode'
  )
  const agents: Array<{ id: string; configuration: { permission_mode: string } }> = []
  mocks.getAgent.mockImplementation(async (id: string) => {
    const agent = agents.find((item) => item.id === id)
    return agent ?? emptyClient.getAgent(id)
  })
  mocks.listAgents.mockImplementation(async () => {
    agents.push({ id: DEFAULT_OPENCODE_AGENT_ID, configuration: { permission_mode: 'plan' } })
    return { data: agents }
  })
  const copyHandoffAttachments = vi.fn().mockResolvedValue({
    copied: [
      {
        name: 'budget.xlsx',
        relativePath: 'handoff-attachments/budget.xlsx',
        workspacePath: 'C:/ws/handoff-attachments/budget.xlsx'
      }
    ],
    failed: []
  })
  const confirm = vi.fn(({ onOk }: { onOk: () => void }) => onOk())
  vi.stubGlobal('modal', { confirm })
  vi.stubGlobal('api', { agentLifecycle: { copyHandoffAttachments } })
  mocks.sendMessage.mockImplementation((sent: Message) => {
    mocks.selectMessages.mockImplementation((_, topicId: string) =>
      topicId === sessionTopic ? [sent, { ...reply, askId: sent.id }] : history
    )
  })
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('execute')
  })
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(mocks.listAgents).toHaveBeenCalledTimes(1)
  expect(mocks.getAgent).toHaveBeenCalledTimes(2)
  expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith(
    DEFAULT_OPENCODE_AGENT_ID,
    expect.objectContaining({ model: 'provider:chat' })
  )
  expect(copyHandoffAttachments).toHaveBeenCalledExactlyOnceWith('session', [
    { name: 'budget.xlsx', path: 'C:/work/budget.xlsx' }
  ])
  expect(mocks.navigate).toHaveBeenCalledWith('/new-assistant')
  expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
  expect(mocks.toast.error).not.toHaveBeenCalled()
})

it('does not initialize on other failures or retry a missing agent indefinitely', async () => {
  mocks.getAgent.mockRejectedValueOnce(new Error('unavailable'))
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('edit')
  })
  expect(mocks.listAgents).not.toHaveBeenCalled()
  mocks.getAgent.mockRejectedValue(Object.assign(new Error('Missing'), { code: 'agent_not_found' }))
  mocks.listAgents.mockResolvedValue({ data: [] })
  await act(async () => {
    await result.current.transfer('edit')
  })
  expect(mocks.listAgents).toHaveBeenCalledTimes(1)
  expect(mocks.getAgent).toHaveBeenCalledTimes(3)
  expect(mocks.toast.error).toHaveBeenCalledWith('assistantHandoff.failed')
  expect(mocks.createSession).not.toHaveBeenCalled()
  expect(mocks.navigate).not.toHaveBeenCalled()
})

it('warns about unavailable models instead of Agent not found when policy/models are not ready yet', async () => {
  mocks.getModels.mockResolvedValue({ data: [] })
  mocks.getAgent.mockRejectedValue(Object.assign(new Error('Missing'), { code: 'agent_not_found' }))
  mocks.listAgents.mockResolvedValue({ data: [] })
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('edit')
  })
  expect(mocks.listAgents).toHaveBeenCalledTimes(1)
  expect(mocks.toast.warning).toHaveBeenCalledWith('agent.modelPolicy.noFallback')
  expect(mocks.toast.error).not.toHaveBeenCalled()
  expect(mocks.createSession).not.toHaveBeenCalled()
  expect(mocks.navigate).not.toHaveBeenCalled()
})

it('warns about policy not ready when managed catalog is non-empty but remote policy is still builtin', async () => {
  mocks.getState.mockReturnValue({
    messages: { loadingByTopic: {} },
    llm: {
      modelPolicy: { source: 'builtin', version: 0 },
      providers: [
        {
          id: model.provider,
          enabled: true,
          apiHost: 'https://zenai.925636.xyz',
          models: [model, fallback]
        }
      ]
    },
    settings: { enableDeveloperMode: false }
  })
  mocks.getModels.mockResolvedValue({
    data: [
      { id: 'provider:chat', provider: 'provider', name: 'Chat', is_official_provider: true },
      { id: 'provider:fallback', provider: 'provider', name: 'Fallback', is_official_provider: true }
    ]
  })
  mocks.getAgent.mockRejectedValue(Object.assign(new Error('Missing'), { code: 'agent_not_found' }))
  mocks.listAgents.mockResolvedValue({ data: [] })
  const { result } = renderHook(() => useChatAssistantHandoff(reply, topic, assistant))
  await act(async () => {
    await result.current.transfer('edit')
  })
  expect(mocks.listAgents).toHaveBeenCalledTimes(1)
  expect(mocks.toast.warning).toHaveBeenCalledWith('assistantHandoff.policyUnavailable')
  expect(mocks.toast.error).not.toHaveBeenCalled()
  expect(mocks.createSession).not.toHaveBeenCalled()
  expect(mocks.navigate).not.toHaveBeenCalled()
})

it('provides human-readable translations for both handoff warning keys across all three locales', () => {
  for (const locale of [zhCnLocale, zhTwLocale, enUsLocale]) {
    expect(locale.agent.modelPolicy.noFallback).toEqual(expect.any(String))
    expect(locale.agent.modelPolicy.noFallback.trim().length).toBeGreaterThan(5)
    expect(locale.agent.modelPolicy.noFallback).not.toBe('agent.modelPolicy.noFallback')
    expect(locale.assistantHandoff.policyUnavailable).toEqual(expect.any(String))
    expect(locale.assistantHandoff.policyUnavailable.trim().length).toBeGreaterThan(5)
    expect(locale.assistantHandoff.policyUnavailable).not.toBe('assistantHandoff.policyUnavailable')
  }
})
