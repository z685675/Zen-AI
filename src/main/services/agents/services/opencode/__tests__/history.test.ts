import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ prepare: vi.fn(), bind: vi.fn(), request: vi.fn(), release: vi.fn() }))
vi.mock('../prepare', () => ({ prepareOpenCodeRuntime: mocks.prepare }))

import { OpenCodeClient } from '../client'
import { editNativeHistory, planNativeHistory } from '../history'

const native = () => [
  { info: { id: 'u1', role: 'user' }, parts: [{ type: 'text', text: 'first' }] },
  { info: { id: 'a1', role: 'assistant', parentID: 'u1' }, parts: [{ type: 'tool' }] },
  { info: { id: 'a2', role: 'assistant', parentID: 'u1' }, parts: [{ type: 'text' }] },
  { info: { id: 'u2', role: 'user' }, parts: [{ type: 'text', text: 'second' }] },
  { info: { id: 'a3', role: 'assistant', parentID: 'u2' }, parts: [{ type: 'text' }] }
]
const display = () =>
  [
    {
      message: { id: 'zen-u1', role: 'user', blocks: [], providerMetadata: { opencode: { user_message_id: 'u1' } } },
      blocks: []
    },
    { message: { id: 'zen-a1', role: 'assistant', askId: 'zen-u1', blocks: [] }, blocks: [] },
    {
      message: { id: 'zen-u2', role: 'user', blocks: [], providerMetadata: { opencode: { user_message_id: 'u2' } } },
      blocks: []
    },
    { message: { id: 'zen-a2', role: 'assistant', askId: 'zen-u2', blocks: [] }, blocks: [] }
  ] as any
const nativeRows = () =>
  native().map(({ info, parts }, position) => ({
    id: info.id,
    type: info.role,
    time: { created: position + 1, completed: position + 1 },
    text: parts.find((part) => part.type === 'text')?.text
  }))
beforeEach(() => {
  vi.clearAllMocks()
  mocks.bind.mockResolvedValue(undefined)
  const client = new OpenCodeClient('http://127.0.0.1', '', '')
  client.request = mocks.request
  mocks.prepare.mockResolvedValue({
    session: async () => 'source',
    bindSession: mocks.bind,
    release: mocks.release,
    client
  })
  let copied: any[] = []
  mocks.request.mockImplementation(async (route: string, _method?: string, body?: any) => {
    if (route.startsWith('/api/session/source/message')) return { data: nativeRows(), cursor: {} }
    if (route.endsWith('/export')) return { data: { info: { id: 'source' }, messages: nativeRows() } }
    if (route.endsWith('/import')) {
      copied = body.messages
      return { data: { id: 'copy' } }
    }
    if (route.startsWith('/api/session/copy/message')) return { data: copied, cursor: {} }
    throw new Error('Unexpected request: ' + route)
  })
})
describe('native conversation operations', () => {
  it('branches at the selected answer and includes all tool steps in that turn', () => {
    expect(planNativeHistory(native(), display(), 'zen-a1', 'fork')).toMatchObject({
      cutoff: 3,
      keepDisplay: display().slice(0, 2)
    })
  })
  it('retries from before the question and discards later display history', () => {
    expect(planNativeHistory(native(), display(), 'zen-a1', 'retry')).toMatchObject({
      cutoff: 0,
      keepDisplay: display().slice(0, 1)
    })
  })
  it('deletes a whole native assistant turn but retains later questions and answers', () => {
    const plan = planNativeHistory(native(), display(), 'zen-a1', 'delete')
    expect(plan.remove).toEqual(['a1', 'a2'])
    expect(plan.keepDisplay.map((item) => item.message.id)).toEqual(['zen-u1', 'zen-u2', 'zen-a2'])
  })
  it('deletes question and related tool/reply messages together', () => {
    expect(planNativeHistory(native(), display(), 'zen-u1', 'delete').remove).toEqual(['u1', 'a1', 'a2'])
    expect(planNativeHistory(native(), display(), 'zen-u1', 'delete').keepDisplay).toEqual(display().slice(2))
  })
  it('invalidates later compaction summaries so deleted text cannot survive in memory', () => {
    const entries = [
      ...native(),
      { info: { id: 'compact', role: 'user' }, parts: [{ type: 'compaction' }] },
      { info: { id: 'summary', role: 'assistant', summary: true }, parts: [{ type: 'text' }] }
    ]
    expect(planNativeHistory(entries, display(), 'zen-a1', 'delete').remove).toEqual(['a1', 'a2', 'compact', 'summary'])
  })
  it('migrates old preview history only when normal user-turn counts match', () => {
    const old = display()
    old.forEach((item: any) => delete item.message.providerMetadata)
    expect(planNativeHistory(native(), old, 'zen-a1', 'retry').cutoff).toBe(0)
    expect(() => planNativeHistory(native().slice(0, 3), old, 'zen-a1', 'retry')).toThrow('do not match')
  })
  it('allows retrying an unadmitted final question after local startup failure', () => {
    const old = display()
    delete old[2].message.providerMetadata
    const plan = planNativeHistory(native().slice(0, 3), old, 'zen-a2', 'retry')
    expect(plan.cutoff).toBe(3)
    expect(plan.keepDisplay).toHaveLength(3)
  })
  it('creates a fresh native binding when a failed first turn left an empty transcript', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route.startsWith('/api/session/source/message') || route.startsWith('/api/session/copy/message'))
        return { data: [], cursor: {} }
      if (route === '/api/session') return { data: { id: 'copy' } }
      throw new Error('unexpected native request: ' + route)
    })
    const commit = vi.fn()
    await editNativeHistory({} as any, display().slice(0, 2), 'zen-a1', 'retry', commit)
    expect(mocks.request).toHaveBeenCalledWith(
      '/api/session',
      'POST',
      {
        title: 'Zen AI New Assistant',
        location: { directory: '' }
      },
      expect.any(AbortSignal)
    )
    expect(commit).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          message: expect.objectContaining({ id: 'zen-u1', agentSessionId: 'copy' })
        })
      ],
      'copy'
    )
  })
  it('uses a filtered native copy, preserves the original and remaps IDs', async () => {
    const commit = vi.fn().mockResolvedValue(undefined)
    const input = display()
    await editNativeHistory({} as any, input, 'zen-a1', 'delete', commit)
    const transfer = mocks.request.mock.calls.find(([route]) => route.endsWith('/import'))?.[2]
    expect(transfer.messages.map((row: any) => row.type)).toEqual(['user', 'user', 'assistant'])
    expect(transfer.messages.map((row: any) => row.id)).not.toContain('u1')
    expect(mocks.request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false)
    expect(commit.mock.calls[0][0][0].message.providerMetadata.opencode).toMatchObject({
      user_message_id: transfer.messages[0].id,
      session_id: 'copy'
    })
    expect(input).toEqual(display())
    expect(mocks.release).toHaveBeenCalledOnce()
  })
  it('restores the old binding when display persistence fails', async () => {
    await expect(
      editNativeHistory({} as any, display(), 'zen-a1', 'delete', async () => {
        throw new Error('disk full')
      })
    ).rejects.toThrow('disk full')
    expect(mocks.bind.mock.calls.map(([id]) => id)).toEqual(['copy', 'source'])
    expect(mocks.release).toHaveBeenCalledOnce()
  })
  it('does not switch bindings or touch display history after native copy/delete failure', async () => {
    mocks.request.mockRejectedValue(new Error('busy'))
    const commit = vi.fn()
    await expect(editNativeHistory({} as any, display(), 'zen-a1', 'delete', commit)).rejects.toThrow('busy')
    expect(mocks.bind).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
    expect(mocks.release).toHaveBeenCalledOnce()
  })
  it('refuses an incomplete native copy before committing display history', async () => {
    const request = mocks.request.getMockImplementation()!
    mocks.request.mockImplementation(async (route: string, ...args: any[]) =>
      route.startsWith('/api/session/copy/message') ? { data: [], cursor: {} } : request(route, ...args)
    )
    const commit = vi.fn()
    await expect(editNativeHistory({} as any, display(), 'zen-a1', 'delete', commit)).rejects.toThrow('incomplete')
    expect(commit).not.toHaveBeenCalled()
  })
})
