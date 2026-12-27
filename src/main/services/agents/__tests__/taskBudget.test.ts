import { pathToFileURL } from 'node:url'

import { type Client, createClient } from '@libsql/client'
import { captureScope } from '@main/services/accountScope'
import { admitRoot, beginRoot, bindNativeMessage, type TurnContext } from '@main/services/agents/turnContext'
import { drizzle } from 'drizzle-orm/libsql'
const db = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('@main/services/agents/database/DatabaseManager', () => ({
  DatabaseManager: { getInstance: async () => ({ getDatabase: () => db.current }) }
}))
let client: Client
let ctx: TurnContext
async function connectBudget(root: string, init = true) {
  client = createClient({ url: pathToFileURL(path.join(root, 'test.db')).href })
  db.current = drizzle(client)
  if (init) await client.executeMultiple(await fs.readFile('resources/database/drizzle/0012_task_budget.sql', 'utf8'))
}
async function initBudget(root: string) {
  await connectBudget(root)
  ctx = beginRoot(
    admitRoot('one'),
    await captureScope({ sessionId: 'one', workspaceRoot: root, credential: 'fixture' }),
    new AbortController().signal
  )
}
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  grantExtraImageQuota,
  type ImageIntent,
  lookupSubmission,
  markDispatching,
  openImageBudget,
  recordOutcome,
  requestImageGrant,
  reserveImageSlot,
  stopRootTask
} from '../taskBudget'
vi.unmock('node:fs/promises')
vi.unmock('node:path')
vi.unmock('node:os')
let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-budget-'))
  await initBudget(root)
})
afterEach(async () => {
  client.close()
  db.current = undefined
  await fs
    .rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 })
    .catch((error: NodeJS.ErrnoException) => {
      if (process.platform !== 'win32' || error.code !== 'EBUSY') throw error
      console.warn('Deferred libSQL cleanup', root)
    })
})
const intent = (prompt: string, operationKey?: string): ImageIntent => ({
  prompt,
  model: 'fake',
  endpoint: 'https://mock.invalid/v1',
  operation: 'generate',
  count: 1,
  references: [],
  operationKey
})
async function reserve(prompt = 'one') {
  const result = await reserveImageSlot(ctx, intent(prompt))
  if (result.kind !== 'submit') throw Error('Expected a new slot')
  return { ...result, ownerKey: ctx.scope.ownerKey, sessionId: 'one' }
}
async function count() {
  return (await client.execute('SELECT reserved_count AS n FROM root_task_budgets')).rows[0].n
}
const approval = () =>
  ({
    ownerKey: ctx.scope.ownerKey,
    sessionId: 'one',
    rootTaskId: ctx.rootTaskId,
    approvalId: 'host',
    delta: 1,
    decision: 'approve',
    revision: 0
  }) as const
it('limits five concurrent intents to four claims; coalesces denials and discards late approvals', async () => {
  const results = await Promise.all([1, 2, 3, 4, 5].map((n) => reserveImageSlot(ctx, intent(String(n)))))
  expect(results.filter((r) => r.kind === 'submit')).toHaveLength(4)
  expect(await count()).toBe(4)
  const ask = vi.fn(async () => false)
  expect(await Promise.all([requestImageGrant(ctx, 0, ask), requestImageGrant(ctx, 0, ask)])).toEqual([false, false])
  expect(await requestImageGrant(ctx, 0, ask)).toBe(false)
  expect(ask).toHaveBeenCalledOnce()
  expect(await grantExtraImageQuota(ctx, approval())).toBe(false)
  expect(await reserveImageSlot(ctx, intent('extra'))).toMatchObject({ kind: 'limit', denied: true })
  await stopRootTask(ctx)
  expect(await grantExtraImageQuota(ctx, approval())).toBe(false)
  expect(await reserveImageSlot(ctx, intent('late'))).toEqual({ kind: 'stopped' })
})
it('consumes approval only once, grants one slot and rejects a stopped late decision', async () => {
  for (let i = 0; i < 4; i++) await reserve(String(i))
  expect(await grantExtraImageQuota(ctx, approval())).toBe(true)
  expect(await grantExtraImageQuota(ctx, approval())).toBe(false)
  const fifth = await reserve('5')
  expect(await count()).toBe(5)
  const stop = stopRootTask(ctx)
  expect(await grantExtraImageQuota(ctx, { ...approval(), approvalId: 'late', revision: 1 })).toBe(false)
  await stop
  await expect(markDispatching(ctx, fifth.claim)).rejects.toThrow()
})
it('deduplicates fingerprints, distinguishes explicit retries and refuses conflicting operations', async () => {
  const first = await reserve()
  expect(await reserveImageSlot(ctx, intent('one'))).toEqual({ kind: 'in_progress', submissionId: first.submissionId })
  expect(await reserveImageSlot(ctx, intent('one', 'second'))).toMatchObject({ kind: 'submit' })
  expect(await reserveImageSlot(ctx, intent('different', 'second'))).toMatchObject({ kind: 'conflict' })
  expect(await reserveImageSlot(ctx, { ...intent('one'), references: ['B', 'A'] })).toMatchObject({ kind: 'submit' })
  expect(await reserveImageSlot(ctx, { ...intent('one'), references: ['A', 'B'] })).toMatchObject({ kind: 'submit' })
})
it('prevents dispatch replay after restart, isolates users and accepts only monotone evidence', async () => {
  const job = await reserve()
  await markDispatching(ctx, job.claim, 'nas')
  await expect(markDispatching(ctx, job.claim)).rejects.toThrow()
  client.close()
  await connectBudget(root, false)
  expect(await reserveImageSlot(ctx, intent('one'))).toEqual({ kind: 'lookup', submissionId: job.submissionId })
  for (const status of [404, 404, 408, 409, 425, 429, 500])
    await recordOutcome(job, { phase: 'rejected', status, code: 'not_found' })
  expect(await count()).toBe(1)
  expect(await lookupSubmission(ctx, job.submissionId)).toMatchObject({ phase: 'unknown', ownerNode: 'nas' })
  const b = beginRoot(
    admitRoot('one'),
    await captureScope({ sessionId: 'one', credential: 'B' }),
    new AbortController().signal
  )
  await recordOutcome(job, { phase: 'accepted' })
  await recordOutcome(job, { phase: 'unknown' })
  expect((await lookupSubmission(ctx, job.submissionId))?.phase).toBe('accepted')
  await recordOutcome(job, { phase: 'completed' })
  await recordOutcome(job, { phase: 'unknown' })
  expect((await lookupSubmission(ctx, job.submissionId))?.phase).toBe('completed')
  expect(await lookupSubmission(b, job.submissionId)).toBeUndefined()
})
it('releases once for proven predispatch failure or structured rejection only', async () => {
  const first = await reserve()
  await recordOutcome(first, { phase: 'local_failure' })
  await recordOutcome(first, { phase: 'local_failure' })
  expect(await count()).toBe(0)
  const job = await reserve('2')
  await markDispatching(ctx, job.claim)
  await recordOutcome(job, { phase: 'rejected', status: 400, code: 'studio_model_price_not_configured' })
  expect(await count()).toBe(0)
})

it('retains native aliases and deadline across restart without reopening a stopped root', async () => {
  bindNativeMessage(ctx, 'native', 'message')
  const release = await openImageBudget(ctx)
  release()
  client.close()
  await connectBudget(root, false)
  const row = (await client.execute('SELECT native_aliases,deadline_at FROM root_task_budgets')).rows[0]
  expect(row.deadline_at).toBe(ctx.deadlineAt)
  expect(JSON.parse(String(row.native_aliases))).toEqual([['message', 'native']])
  await stopRootTask(ctx)
  await expect(openImageBudget(ctx)).rejects.toThrow()
})
