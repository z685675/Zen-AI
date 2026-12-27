import { createHash, randomBytes } from 'node:crypto'

import type { AgentInputReceipt, AgentRunInput, AgentRunInputStatus } from '@shared/agents/sessionInput'

import { bindNativeMessage, type TurnContext } from '../../turnContext'
import type { OpenCodeClient } from './client'

const turns = new Map<string, OpenCodeTurnInput>()
const receipts = new Map<string, OpenCodeTurnInput>()
const key = (sessionId: string, id: string) => `${sessionId}:${id}`
let lastMessageClock = 0n
export const newOpenCodeMessageId = () => {
  const now = BigInt(Date.now()) * 4096n
  lastMessageClock = now > lastMessageClock ? now : lastMessageClock + 1n
  return `msg_${lastMessageClock.toString(16).padStart(12, '0')}${randomBytes(7).toString('hex')}`
}

/** Admit user additions into the SAME native run. Never start a second adapter
 * or retry an ambiguous POST. Running tools keep their native lifecycle. */
export class OpenCodeTurnInput {
  private open = true
  private accepting = false
  private entries = new Map<string, { hash: string; receipt: AgentInputReceipt; settled: Promise<void> }>()
  private latest: string
  private continuations = new Map<string, string>()

  constructor(
    readonly sessionId: string,
    readonly turnId: string,
    private client: Pick<OpenCodeClient, 'prompt' | 'messages' | 'inbox'>,
    private nativeSessionId: string,
    private signal: AbortSignal,
    private observe: (receipt: AgentInputReceipt) => void = () => {},
    private prepareText: (text: string) => Promise<string> = async (text) => text,
    private turn?: TurnContext
  ) {
    this.latest = turnId
    turns.set(sessionId, this)
  }

  status(): AgentRunInputStatus {
    return {
      active: this.open && !this.signal.aborted,
      ready: this.open && this.accepting && !this.signal.aborted,
      turnId: this.turnId
    }
  }

  ready(value: boolean) {
    this.accepting = value
  }

  get latestMessageId() {
    return this.latest
  }

  get hasAdditions() {
    return this.latest !== this.turnId
  }

  continued(messageId: string) {
    if (this.turn) bindNativeMessage(this.turn, this.nativeSessionId, messageId)
    // An internal continuation includes all user additions admitted before it.
    // Receipt application still waits for an assistant replying to that parent.
    this.continuations.set(messageId, this.latest)
    this.latest = messageId
  }

  async submit(input: AgentRunInput, ticket?: string): Promise<AgentInputReceipt> {
    const hash = createHash('sha256')
      .update(JSON.stringify([input.text, input.images]))
      .digest('hex')
    const existing = this.entries.get(input.id)
    if (existing) {
      if (existing.hash !== hash) return { id: input.id, state: 'rejected', code: 'invalid_input' }
      await existing.settled
      return { ...existing.receipt }
    }
    if (input.turnId !== this.turnId || !this.status().active)
      return { id: input.id, state: 'rejected', code: 'not_running' }
    if (!this.accepting) return { id: input.id, state: 'rejected', code: 'not_ready' }
    if (this.entries.size >= 50) return { id: input.id, state: 'rejected', code: 'invalid_input' }
    const receipt: AgentInputReceipt = {
      id: input.id,
      state: 'uncertain',
      nativeMessageId: newOpenCodeMessageId(),
      code: 'delivery_uncertain'
    }
    const entry = { hash, receipt, settled: Promise.resolve() }
    this.entries.set(input.id, entry)
    receipts.set(key(this.sessionId, input.id), this)
    while (receipts.size > 300) receipts.delete(receipts.keys().next().value!)
    entry.settled = (async () => {
      let dispatched = false
      try {
        const refs = ticket ? await import('../../referenceGrants') : undefined
        const grant = refs?.consumeReferenceTicket(ticket, input.sessionId, input.text, input.turnId, input.id)
        const text = await this.prepareText(input.text)
        if (!this.status().active) {
          receipt.state = 'rejected'
          receipt.code = 'not_running'
          return
        }
        if (this.turn) bindNativeMessage(this.turn, this.nativeSessionId, receipt.nativeMessageId!)
        dispatched = true
        await this.client.prompt(
          this.nativeSessionId,
          {
            id: receipt.nativeMessageId!,
            text,
            files: (input.images ?? []).map((image) => ({
              uri: 'data:' + image.media_type + ';base64,' + image.data
            })),
            metadata: { zenSteered: true },
            delivery: 'steer',
            resume: false
          },
          this.signal
        )

        if (this.turn && grant) refs?.attachReferences(this.turn.rootTaskId, grant)
        if (receipt.state === 'uncertain') receipt.state = 'accepted'
        delete receipt.code
        if (receipt.nativeMessageId! > this.latest) this.latest = receipt.nativeMessageId!
      } catch {
        // POST may have reached native storage before the connection failed.
        if (dispatched) await this.check(input.id)
        else {
          receipt.state = 'rejected'
          receipt.code = 'invalid_input'
        }
      }
      this.observe({ ...receipt })
    })()
    await entry.settled
    return { ...receipt }
  }

  async check(id: string): Promise<AgentInputReceipt> {
    const entry = this.entries.get(id)
    if (!entry) return { id, state: 'rejected', code: 'not_running' }
    if (['applied', 'deferred'].includes(entry.receipt.state)) return { ...entry.receipt }
    try {
      const [messages, inbox] = await Promise.all([
        this.client.messages(this.nativeSessionId),
        this.client.inbox(this.nativeSessionId)
      ])
      this.reconcile(
        messages,
        !this.open || this.signal.aborted,
        inbox.map(({ id }) => id)
      )
    } catch {
      /* Keep ambiguous delivery visible; do not repeat a side effect. */
    }
    return { ...entry.receipt }
  }

  reconcile(
    messages: Array<{ info: { id: string; parentID?: string; role?: string } }>,
    finished = false,
    queued: string[] = []
  ) {
    const positions = new Map(messages.map((message, index) => [message.info.id, index]))
    const appliedThrough = messages.reduce((last, { info }) => {
      if (info.role !== 'assistant') return last
      let parent = info.parentID
      while (parent && this.continuations.has(parent)) parent = this.continuations.get(parent)
      return Math.max(last, positions.get(parent ?? '') ?? -1)
    }, -1)
    for (const entry of this.entries.values()) {
      if (entry.receipt.state === 'applied') continue
      const id = entry.receipt.nativeMessageId!
      const position = positions.get(id)
      if (position === undefined && !queued.includes(id) && entry.receipt.state !== 'accepted') continue
      entry.receipt.state =
        position !== undefined && position <= appliedThrough ? 'applied' : finished ? 'deferred' : 'accepted'
      delete entry.receipt.code
      if (id > this.latest) this.latest = id
    }
  }

  async settle() {
    await Promise.all([...this.entries.values()].map((entry) => entry.settled))
  }

  close() {
    this.open = this.accepting = false
    this.observe = () => {}
    this.prepareText = async (text) => text
    this.turn = undefined
    if (turns.get(this.sessionId) === this) turns.delete(this.sessionId)
  }
}

export const getAgentRunInputStatus = (sessionId: string): AgentRunInputStatus =>
  turns.get(sessionId)?.status() ?? { active: false, ready: false }

export const submitAgentRunInput = (input: AgentRunInput, ticket?: string): Promise<AgentInputReceipt> => {
  const turn = receipts.get(key(input.sessionId, input.id)) ?? turns.get(input.sessionId)
  return turn?.submit(input, ticket) ?? Promise.resolve({ id: input.id, state: 'rejected', code: 'not_running' })
}

export const checkAgentRunInput = (sessionId: string, id: string): Promise<AgentInputReceipt> =>
  receipts.get(key(sessionId, id))?.check(id) ??
  Promise.resolve({ id, state: 'uncertain', code: 'receipt_unavailable' })
