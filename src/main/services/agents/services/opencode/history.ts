import { randomUUID } from 'node:crypto'

import type { AgentPersistedMessage, GetAgentSessionResponse } from '@types'

import { invalidateAutomationSession, prepareAutomationSession } from '../automation/bridge'
import { queueContinuationMemory } from './continuation'
import { prepareOpenCodeRuntime } from './prepare'
import type { OpenCodeProcess } from './process'
import { newOpenCodeMessageId } from './turnInput'

export type HistoryAction = 'retry' | 'delete' | 'fork'
type NativeEntry = {
  info: { id: string; role: string; parentID?: string; summary?: boolean; time?: { completed?: number } }
  row?: { status?: string; metadata?: Record<string, unknown> }
  parts: Array<{ type: string; synthetic?: boolean; [key: string]: unknown }>
}

/** Exact IDs for new turns; guarded ordinal migration for pre-ID preview history. */
export function planNativeHistory(
  entries: NativeEntry[],
  display: AgentPersistedMessage[],
  messageId: string,
  action: HistoryAction
) {
  if (display.find((item) => item.message.id === messageId)?.message.providerMetadata?.legacyContinuation)
    throw new Error('Imported historical records are read-only; continue with a new message')
  const index = display.findIndex((item) => item.message.id === messageId)
  if (index < 0) throw new Error('Message not found')
  const selected = display[index].message
  const userId = selected.role === 'user' ? selected.id : selected.askId
  const users = display.filter(
    (item) => item.message.role === 'user' && !item.message.providerMetadata?.legacyContinuation
  )
  const userIndex = users.findIndex((item) => item.message.id === userId)
  if (userIndex < 0) throw new Error('Original user message not found')
  const nativeUsers = entries.filter(
    (item) =>
      item.info.role === 'user' &&
      item.row?.metadata?.zenSteered !== true &&
      item.parts.some((part) => part.type === 'text' && !part.synthetic) &&
      !item.parts.some((part) => part.type === 'compaction')
  )
  const nativeMetadata = users[userIndex].message.providerMetadata?.opencode
  const exactId = nativeMetadata?.user_message_id
  const exact = typeof exactId === 'string' ? entries.findIndex((item) => item.info.id === exactId) : -1
  if (exact < 0 && userIndex === users.length - 1 && nativeUsers.length === users.length - 1) {
    // A local preflight/connection failure may not have admitted this turn.
    const userPosition = display.findIndex((item) => item.message.id === userId)
    return {
      cutoff: entries.length,
      remove: [],
      keepDisplay:
        action === 'retry'
          ? display.slice(0, userPosition + 1)
          : action === 'delete'
            ? display.filter(
                (item) => item.message.id !== selected.id && (selected.role !== 'user' || item.message.askId !== userId)
              )
            : display.slice(0, index + 1)
    }
  }
  if (exact < 0 && nativeUsers.length !== users.length)
    throw new Error('Native and display history do not match; no history was changed')
  const nativeIndex = exact >= 0 ? exact : entries.indexOf(nativeUsers[userIndex])
  const nativeUser = entries[nativeIndex]
  if (!nativeUser || nativeUser.info.role !== 'user') throw new Error('Native user message not found')
  const nextUser = entries.findIndex((item, i) => i > nativeIndex && nativeUsers.includes(item))
  const end = nextUser < 0 ? entries.length : nextUser
  const cutoff =
    action === 'retry'
      ? nativeIndex
      : action === 'fork'
        ? selected.role === 'user'
          ? nativeIndex + 1
          : end
        : entries.length
  const remove =
    action === 'delete'
      ? entries.flatMap((item, i) => {
          const inTurn =
            i >= nativeIndex &&
            i < end &&
            (selected.role === 'user' || item.info.role === 'assistant' || item.info.role === 'synthetic')
          // Later summaries may remember deleted text; remove summaries and their
          // compaction markers, retaining the original ordinary messages.
          const staleSummary =
            i >= nativeIndex &&
            (item.info.role === 'compaction' ||
              item.info.summary ||
              item.parts.some((part) => part.type === 'compaction'))
          return inTurn || staleSummary ? [item.info.id] : []
        })
      : []
  const keepDisplay =
    action === 'retry'
      ? display.slice(0, display.findIndex((item) => item.message.id === userId) + 1)
      : action === 'fork'
        ? display.slice(0, index + 1)
        : display.filter((item) =>
            selected.role === 'user'
              ? item.message.id !== userId && item.message.askId !== userId
              : item.message.id !== selected.id
          )
  return { cutoff, remove, keepDisplay }
}

/** Fork first: errors never partially destroy the currently bound history. */
export async function editNativeHistory(
  session: GetAgentSessionResponse,
  display: AgentPersistedMessage[],
  messageId: string,
  action: HistoryAction,
  commit: (items: AgentPersistedMessage[], nativeId: string) => Promise<void>
) {
  let runtime: OpenCodeProcess | undefined
  const signal = AbortSignal.timeout(90_000)
  try {
    session = await prepareAutomationSession(session)
    if (action === 'delete') await invalidateAutomationSession(session.id)
    let usableInput = 128_000
    runtime = await prepareOpenCodeRuntime(session, signal, {
      onInputBudget: (tokens) => {
        usableInput = tokens
      }
    })
    const previous = await runtime.session(signal, async (id) => {
      const { continueOpenCodeV1 } = await import('./upgrade')
      await continueOpenCodeV1(session, runtime!, id, usableInput, signal)
    })
    const entries = await runtime.client.messages(previous, signal)
    const plan = planNativeHistory(entries, display, messageId, action)
    const removed = new Set(plan.remove)
    const copies = entries
      .slice(0, plan.cutoff)
      .filter(
        ({ row }) =>
          !(row.type === 'assistant' && !row.time.completed) &&
          !(row.type === 'compaction' && row.status === 'running') &&
          !(row.type === 'shell' && row.status === 'running')
      )
    const expected = copies.filter(({ info }) => !removed.has(info.id))
    const firstRemoved = copies.findIndex(({ info }) => removed.has(info.id))
    const removesSuffix = firstRemoved >= 0 && copies.slice(firstRemoved).every(({ info }) => removed.has(info.id))
    let fork
    if (!entries.length) {
      // Create a fresh native session when the source has no message to fork at.
      fork = await runtime.client.createSession('Zen AI New Assistant', signal)
    } else if (firstRemoved >= 0 && !removesSuffix) {
      // Revert can truncate a suffix. Import a filtered copy for a middle deletion.
      const exported = await runtime.client.exportSession(previous, signal)
      const rows = new Map(exported.messages.map((row) => [row.id, row]))
      const messages = expected.map(({ info }) => {
        const row = rows.get(info.id)
        if (!row) throw new Error('Native history export is incomplete')
        return { ...row, id: newOpenCodeMessageId() }
      })
      fork = await runtime.client.importSession({ ...exported.info, id: 'ses_' + randomUUID() }, messages, signal)
    } else {
      fork = await runtime.client.fork(previous, entries[plan.cutoff]?.info.id, signal)
      if (removesSuffix) {
        const cloned = await runtime.client.messages(fork.id, signal)
        if (cloned.length !== copies.length) throw new Error('Native history copy is incomplete')
        await runtime.client.revert(fork.id, cloned[firstRemoved].info.id, signal)
      }
    }
    if (
      display.some(({ message }) => message.providerMetadata?.legacyContinuation) &&
      !expected.some(({ row }) => row.type === 'synthetic' && row.metadata?.zenLegacyContinuation === true)
    ) {
      const pending = (await runtime.client.inbox(previous, signal)).find(
        ({ type, payload }) => type === 'synthetic' && payload?.metadata?.zenLegacyContinuation === true
      )
      if (pending?.payload?.text) await queueContinuationMemory(runtime.client, fork.id, pending.payload.text, signal)
    }
    const cloned = await runtime.client.messages(fork.id, signal)
    if (
      cloned.length !== expected.length ||
      cloned.some(
        (entry, index) =>
          entry.row.type !== expected[index].row.type || entry.row.time.created !== expected[index].row.time.created
      )
    )
      throw new Error('Native history copy is incomplete')
    const ids = new Map(expected.map((entry, i) => [entry.info.id, cloned[i].info.id]))
    const items = structuredClone(plan.keepDisplay)
    for (const item of items) {
      if (item.message.providerMetadata?.legacyContinuation) continue
      const metadata = item.message.providerMetadata?.opencode
      const oldId = metadata?.user_message_id
      if (metadata) {
        const mapped = typeof oldId === 'string' ? ids.get(oldId) : undefined
        item.message.providerMetadata = {
          ...item.message.providerMetadata,
          opencode: { ...metadata, user_message_id: mapped, session_id: fork.id }
        }
      }
      item.message.agentSessionId = fork.id
    }
    await runtime.bindSession(fork.id)
    try {
      await commit(items, fork.id)
    } catch (error) {
      await runtime.bindSession(previous)
      throw error
    }
    return fork.id
  } finally {
    runtime?.release()
  }
}
