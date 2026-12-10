import { describe, expect, it, vi } from 'vitest'

import type { OpenCodeClient } from '../client'
import { type NativeHistoryRow, projectHistory, type SubagentJob, subagentJob } from '../protocol'
import { OpenCodeSubagents } from '../subagents'

function fixture() {
  const publish = vi.fn()
  const signal = new AbortController().signal
  const client = {
    getSession: vi.fn(async (id: string) => ({ id, parentID: id === 'foreign' ? 'other' : 'root' })),
    messages: vi.fn<OpenCodeClient['messages']>(async () => projectHistory([])),
    subagentJobs: vi.fn<OpenCodeClient['subagentJobs']>(async () => []),
    cancelJob: vi.fn(async () => {})
  }
  const tree = new OpenCodeSubagents(client, 'root', 'zen', signal, publish)
  const job = (child = 'child', status: SubagentJob['status'] = 'running', start = Date.now()): SubagentJob => ({
    id: 'job-' + child,
    sessionID: 'root',
    childSessionID: child,
    agent: 'Explore',
    description: 'Search fixture',
    status,
    time: { started: start }
  })
  return { tree, publish, client, job, signal }
}

describe('native background job ownership and progress', () => {
  it('ignores unstructured and unrelated job events', async () => {
    const { job, tree, publish } = fixture()
    const event = { id: 'event', type: 'experimental.job.updated', data: { info: { ...job(), kind: 'shell' } } }
    expect(subagentJob(event)).toBeUndefined()
    const native = subagentJob({ ...event, data: { info: { ...job(), kind: 'subagent' } } })
    expect(native?.childSessionID).toBe('child')
    await tree.observe({ ...native!, sessionID: 'unrelated' })
    expect(publish).not.toHaveBeenCalled()
  })
  it('updates parallel background Explore jobs as they finish independently', async () => {
    const { job, tree, publish } = fixture()
    await tree.observe(job('one'))
    await tree.observe(job('two'))
    expect(tree.unfinished).toBe(true)
    await tree.observe(job('one', 'completed'))
    expect(publish.mock.lastCall?.[0].map((item: any) => item.status)).toEqual(['completed', 'running'])
    expect(tree.unfinished).toBe(true)
    await tree.observe(job('two', 'error'))
    expect(tree.unfinished).toBe(false)
  })
  it('waits for the parent result after a job completion', async () => {
    const { job, tree } = fixture()
    await tree.observe(job('child', 'completed'))
    expect(tree.pendingResult([])).toBe(true)
    const row: NativeHistoryRow = {
      id: 'report',
      type: 'synthetic',
      time: { created: Date.now() },
      metadata: { source: 'subagent', childID: 'child', state: 'completed' }
    }
    expect(tree.pendingResult(projectHistory([row]))).toBe(false)
  })
  it('reconciles a missed terminal job event from the structured parent notice', async () => {
    const { job, tree } = fixture()
    await tree.observe(job())
    tree.reconcileNotifications(
      projectHistory([
        {
          id: 'notice',
          type: 'synthetic',
          time: { created: Date.now() },
          metadata: { source: 'subagent', childID: 'child', state: 'error' }
        }
      ])
    )
    expect(tree.unfinished).toBe(false)
  })
  it('restores running jobs on reconnect and ignores jobs predating this turn', async () => {
    const { job, tree, client, signal } = fixture()
    client.subagentJobs.mockResolvedValue([job('previous', 'running', 0), job()])
    await tree.refresh()
    expect(client.subagentJobs).toHaveBeenCalledWith('root', signal)
    expect(tree.owns('previous')).toBe(false)
    expect(tree.owns('child')).toBe(true)
    expect(tree.unfinished).toBe(true)
  })
  it('accepts only native direct children and namespaces their permissions', async () => {
    const { job, tree } = fixture()
    expect(tree.owns('child')).toBe(false)
    await tree.observe(job('foreign'))
    expect(tree.owns('foreign')).toBe(false)
    await tree.observe(job())
    expect(tree.owns('child')).toBe(true)
    expect(tree.toolCallPrefix('child')).toBe('zen:child:child')
  })
  it('shows child approval waits, tool progress and a failed result', async () => {
    const { job, tree, publish } = fixture()
    await tree.observe(job())
    tree.waitingFor('child', 'waiting_permission')
    expect(publish.mock.lastCall?.[0][0].status).toBe('waiting_permission')
    tree.child(
      {
        id: 'evt-1',
        type: 'session.tool.input.started',
        data: {
          sessionID: 'child',
          assistantMessageID: 'msg-one',
          id: 'call',
          name: 'read'
        }
      },
      'child'
    )
    tree.child(
      {
        id: 'evt-2',
        type: 'session.tool.called',
        data: {
          sessionID: 'child',
          assistantMessageID: 'msg-one',
          id: 'call',
          input: {}
        }
      },
      'child'
    )
    await tree.observe(job('child', 'error'))
    expect(publish.mock.lastCall?.[0][0]).toMatchObject({ status: 'failed', toolCalls: 1, lastTool: 'read' })
  })
  it('does not attach more children than the native per-turn admission limit', async () => {
    const { job, tree, client } = fixture()
    for (let i = 0; i < 18; i++) await tree.observe(job('child-' + i))
    expect(client.getSession).toHaveBeenCalledTimes(16)
    expect(tree.owns('child-16')).toBe(false)
  })
  it("recovers missed child results and usage once without exposing prose or a resumed child's older work", async () => {
    const { job, tree, client } = fixture()
    await tree.observe(job())
    client.messages.mockResolvedValue(
      projectHistory([
        {
          id: 'msg-old',
          type: 'assistant',
          time: { created: 1, completed: 2 },
          content: [{ type: 'text', text: 'old' }]
        },
        {
          id: 'msg-current',
          type: 'assistant',
          time: { created: Date.now(), completed: Date.now() },
          content: [
            { type: 'text', text: 'private answer' },
            {
              type: 'tool',
              id: 'call',
              name: 'read',
              state: { status: 'completed', input: {}, content: [{ type: 'text', text: 'new' }] }
            }
          ],
          tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 3, write: 0 } }
        }
      ])
    )
    expect((await tree.reconcile()).map((chunk) => chunk.type)).toEqual(['tool-call', 'tool-result'])
    expect(await tree.reconcile()).toEqual([])
    expect(tree.usages()[0]).toMatchObject({ inputTokens: 8, outputTokens: 2 })
  })
  it('ignores a cancelled generation and can observe a new job in the same recovered turn', async () => {
    const { job, tree } = fixture()
    const running = job()
    await tree.observe(running)
    await tree.cancelBackground()
    await tree.observe({ ...running, status: 'completed' })
    expect(tree.unfinished).toBe(false)
    expect(tree.pendingResult([])).toBe(false)
    await tree.observe(job('child', 'running', running.time.started + 1))
    expect(tree.unfinished).toBe(true)
  })
  it('cancels only running jobs and tolerates optional child history failures', async () => {
    const { job, tree, client, signal } = fixture()
    await tree.observe(job('running'))
    await tree.observe(job('finished', 'completed'))
    client.messages.mockRejectedValue(new Error('offline'))
    expect(await tree.reconcile()).toEqual([])
    await tree.cancelBackground()
    expect(client.cancelJob).toHaveBeenCalledExactlyOnceWith('job-running', signal)
    expect(tree.unfinished).toBe(false)
  })
})
