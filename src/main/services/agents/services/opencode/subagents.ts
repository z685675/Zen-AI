import { OPENCODE_SUBAGENT_TURN_LIMIT, type OpenCodeSubagentProgress } from '@shared/agents/opencodeSubagents'

import type { OpenCodeClient } from './client'
import { type HistoryEntry, type OpenCodeEvent, type SubagentJob } from './protocol'
import { OpenCodeStreamState } from './transform'

/** The native plugin owns admission. This is a view of jobs belonging to this turn. */
export class OpenCodeSubagents {
  private jobs = new Map<string, OpenCodeSubagentProgress & { childID: string; started: number }>()
  private children = new Map<string, OpenCodeStreamState>()
  private startedAt = Date.now()
  private closed = false

  constructor(
    private client: Pick<OpenCodeClient, 'getSession' | 'messages' | 'cancelJob' | 'subagentJobs'>,
    readonly root: string,
    private zenId: string,
    private signal: AbortSignal,
    private publish: (items: OpenCodeSubagentProgress[]) => void,
    private observeNested?: (id: string, index: number, tool: string, input: unknown) => void
  ) {}

  private changed() {
    this.publish(
      Array.from(this.jobs.values(), ({ id, description, agent, status, toolCalls, lastTool, background }) => ({
        id,
        description,
        agent,
        status,
        toolCalls,
        lastTool,
        background
      }))
    )
  }

  toolCallPrefix(nativeSession: string) {
    return nativeSession === this.root ? this.zenId : this.zenId + ':child:' + nativeSession
  }

  owns(id: string) {
    return id === this.root || this.children.has(id)
  }

  async observe(job: SubagentJob) {
    if (job.sessionID !== this.root || this.closed || this.signal.aborted || job.time.started < this.startedAt) return
    const entry = this.jobs.get(job.id)
    if (
      entry &&
      (entry.childID !== job.childSessionID ||
        entry.started > job.time.started ||
        (entry.started === job.time.started && entry.status === 'cancelled'))
    )
      return
    if (!this.children.has(job.childSessionID)) {
      if (this.children.size >= OPENCODE_SUBAGENT_TURN_LIMIT) return
      const session = await this.client.getSession(job.childSessionID, this.signal)
      if (session.parentID !== this.root) return
      this.children.set(
        job.childSessionID,
        new OpenCodeStreamState(
          job.childSessionID,
          this.toolCallPrefix(job.childSessionID),
          new Set(),
          this.observeNested
        )
      )
    }
    const status = job.status === 'error' ? 'failed' : job.status
    if (entry && status === 'running' && ['running', 'waiting_permission', 'waiting_answer'].includes(entry.status))
      return
    this.jobs.set(job.id, {
      id: job.id,
      childID: job.childSessionID,
      started: job.time.started,
      description: job.description.slice(0, 500),
      agent: job.agent.toLowerCase(),
      background: true,
      toolCalls: entry?.toolCalls ?? 0,
      lastTool: entry?.lastTool,
      status
    })
    this.changed()
  }

  async refresh() {
    for (const job of await this.client.subagentJobs(this.root, this.signal)) await this.observe(job)
  }

  waitingFor(session: string, status: 'waiting_permission' | 'waiting_answer' | 'running') {
    for (const entry of this.jobs.values()) {
      if (entry.childID === session && ['running', 'waiting_permission', 'waiting_answer'].includes(entry.status)) {
        entry.status = status
        this.changed()
      }
    }
  }

  private activity(id: string, chunks: ReturnType<OpenCodeStreamState['consume']>) {
    const entry = [...this.jobs.values()].findLast((item) => item.childID === id)
    for (const chunk of chunks) {
      if (entry && chunk.type === 'tool-call') {
        entry.toolCalls++
        entry.lastTool = chunk.toolName.slice(0, 256)
        this.changed()
      }
    }
    return chunks
  }

  child(event: OpenCodeEvent, id: string) {
    return this.activity(id, this.children.get(id)?.consume(event) ?? [])
  }

  async reconcile() {
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(3000)])
    return (
      await Promise.all(
        [...this.children].map(async ([id, state]) => {
          const history = await this.client.messages(id, signal).catch(() => [])
          return history
            .flatMap((entry) =>
              entry.row.time.created >= this.startedAt ? this.activity(id, state.restore(entry)) : []
            )
            .filter((chunk) => ['tool-call', 'tool-result', 'tool-error'].includes(chunk.type))
        })
      )
    ).flat()
  }

  usages() {
    return [...this.children.values()].map((child) => child.usage())
  }

  get unfinished() {
    return [...this.jobs.values()].some((entry) =>
      ['running', 'waiting_permission', 'waiting_answer'].includes(entry.status)
    )
  }

  private notifications(history: HistoryEntry[]) {
    return history.filter(({ row }) => row.type === 'synthetic' && row.metadata?.source === 'subagent')
  }

  reconcileNotifications(history: HistoryEntry[]) {
    const notices = this.notifications(history)
    let changed = false
    for (const entry of this.jobs.values()) {
      if (!['running', 'waiting_permission', 'waiting_answer'].includes(entry.status)) continue
      const notice = notices.findLast(
        ({ row }) => row.metadata?.childID === entry.childID && row.time.created >= entry.started
      )
      if (!notice) continue
      entry.status = notice.row.metadata?.state === 'error' ? 'failed' : 'completed'
      changed = true
    }
    if (changed) this.changed()
  }

  /** Native job completion can precede the durable parent notification. */
  pendingResult(history: HistoryEntry[]) {
    const notices = this.notifications(history)
    return [...this.jobs.values()].some(
      (entry) =>
        ['completed', 'failed'].includes(entry.status) &&
        !notices.some(({ row }) => row.metadata?.childID === entry.childID && row.time.created >= entry.started)
    )
  }

  async cancelBackground() {
    const running = this.markUnfinished('cancelled')
    await Promise.all(running.map((id) => this.client.cancelJob(id, this.signal).catch(() => undefined)))
  }

  close(status: 'failed' | 'cancelled' = 'cancelled') {
    this.closed = true
    this.markUnfinished(status)
  }

  private markUnfinished(status: 'failed' | 'cancelled') {
    const changed: string[] = []
    for (const entry of this.jobs.values()) {
      if (['running', 'waiting_permission', 'waiting_answer'].includes(entry.status)) {
        entry.status = status
        changed.push(entry.id)
      }
    }
    if (changed.length) this.changed()
    return changed
  }
}
