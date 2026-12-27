import { createHash, randomUUID } from 'node:crypto'

import { and, eq, gt, lt, sql } from 'drizzle-orm'

import { assertCurrent } from '../accountScope'
import {
  imageGrants as grants,
  imageSubmissions as jobs,
  rootTaskBudgets as roots
} from './database/schema/taskBudget.schema'
import { nativeAliases, type TurnContext } from './turnContext'

export type ImageIntent = {
  endpoint: string
  operation: string
  model: string
  prompt: string
  size?: string
  aspect?: string
  resolution?: string
  quality?: string
  background?: string
  count: 1
  references: string[]
  mask?: string
  // Only trusted host code may specify an explicit repeat. Never spread model args here.
  operationKey?: string
}
type Reservation =
  | { kind: 'submit'; submissionId: string; claim: string }
  | { kind: 'lookup' | 'in_progress'; submissionId: string }
  | { kind: 'limit'; revision: number; denied: boolean }
  | { kind: 'stopped' | 'expired' | 'conflict' }
export type ScopedSubmissionId = { ownerKey: string; sessionId: string; submissionId: string }
export type SubmissionEvidence =
  | { phase: 'accepted' | 'completed' | 'unknown' | 'local_failure' }
  | { phase: 'rejected'; status: number; code: string }
export type VerifiedApproval = {
  approvalId: string
  ownerKey: string
  sessionId: string
  rootTaskId: string
  revision: number
  decision: 'approve' | 'deny'
  delta: 1
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const ids = (ctx: TurnContext) => ({
  ownerKey: ctx.scope.ownerKey,
  sessionId: ctx.sessionId,
  rootTaskId: ctx.rootTaskId
})
const rootWhere = (ctx: TurnContext) =>
  and(eq(roots.ownerKey, ctx.scope.ownerKey), eq(roots.sessionId, ctx.sessionId), eq(roots.rootTaskId, ctx.rootTaskId))
const jobWhere = (id: ScopedSubmissionId) =>
  and(eq(jobs.ownerKey, id.ownerKey), eq(jobs.sessionId, id.sessionId), eq(jobs.submissionId, id.submissionId))
const rootKey = (ctx: TurnContext) => JSON.stringify(Object.values(ids(ctx)))
const stopped = new Set<string>()
const approvals = new Map<string, Promise<boolean>>()
function active(ctx: TurnContext) {
  assertCurrent(ctx.scope)
  if (ctx.scope.sessionId !== ctx.sessionId) throw Error('Invalid submission scope')
  if (stopped.has(rootKey(ctx)) || ctx.signal.aborted || ctx.rootSignal?.aborted) return 'stopped'
  if (Date.now() >= ctx.deadlineAt) return 'expired'
  return undefined
}
function check(ctx: TurnContext) {
  if (active(ctx)) throw Error('Root task expired or stopped')
}
async function database() {
  const { DatabaseManager } = await import('./database/DatabaseManager')
  return (await DatabaseManager.getInstance()).getDatabase()
}
type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof database>>['transaction']>[0]>[0]
// Serialize local libSQL writers, including tests using a raw file client. No network or UI inside work.
let tail = Promise.resolve()
function write<T>(work: (tx: Transaction) => Promise<T>) {
  const pending = tail.then(async () => (await database()).transaction(work))
  tail = pending.then(
    () => {},
    () => {}
  )
  return pending
}
async function ensureRoot(tx: Transaction, ctx: TurnContext) {
  await tx
    .insert(roots)
    .values({ ...ids(ctx), status: 'active', deadlineAt: ctx.deadlineAt })
    .onConflictDoNothing()
}
export function imageFingerprint(ctx: TurnContext, i: ImageIntent) {
  return sha(
    JSON.stringify([
      ids(ctx),
      new URL(i.endpoint).href,
      i.operation,
      i.model,
      i.prompt,
      i.size ?? 'auto',
      i.aspect,
      i.resolution,
      i.quality ?? 'auto',
      i.background ?? 'auto',
      i.count,
      i.references.map(sha),
      i.mask && sha(i.mask)
    ])
  )
}
export async function reserveImageSlot(ctx: TurnContext, intent: ImageIntent): Promise<Reservation> {
  if (intent.count !== 1) return { kind: 'conflict' }
  const fingerprint = imageFingerprint(ctx, intent)
  const operationKey = intent.operationKey ?? fingerprint
  return write<Reservation>(async (tx) => {
    const blocked = active(ctx)
    if (blocked) return { kind: blocked }
    await ensureRoot(tx, ctx)
    const [root] = await tx.select().from(roots).where(rootWhere(ctx))
    if (root.status !== 'active') return { kind: 'stopped' }
    if (root.deadlineAt <= Date.now()) return { kind: 'expired' }
    const [existing] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.ownerKey, ctx.scope.ownerKey),
          eq(jobs.sessionId, ctx.sessionId),
          eq(jobs.rootTaskId, ctx.rootTaskId),
          eq(jobs.operationKey, operationKey)
        )
      )
    if (existing) {
      if (existing.fingerprint !== fingerprint || existing.phase === 'rejected') return { kind: 'conflict' }
      return { kind: existing.phase === 'reserved' ? 'in_progress' : 'lookup', submissionId: existing.submissionId }
    }
    const updated = await tx
      .update(roots)
      .set({ reservedCount: sql`${roots.reservedCount}+1` })
      .where(
        and(
          rootWhere(ctx),
          eq(roots.status, 'active'),
          gt(roots.deadlineAt, Date.now()),
          lt(roots.reservedCount, roots.imageLimit)
        )
      )
    if (!updated.rowsAffected) {
      const [deny] = await tx
        .select()
        .from(grants)
        .where(
          and(
            eq(grants.ownerKey, root.ownerKey),
            eq(grants.sessionId, root.sessionId),
            eq(grants.rootTaskId, root.rootTaskId),
            eq(grants.revision, root.revision)
          )
        )
      return { kind: 'limit', revision: root.revision, denied: !!deny }
    }
    const claim = randomUUID(),
      submissionId = randomUUID()
    await tx.insert(jobs).values({
      ...ids(ctx),
      submissionId,
      claim,
      operationKey,
      fingerprint,
      count: 1,
      phase: 'reserved',
      model: intent.model,
      updatedAt: Date.now()
    })
    check(ctx)
    return { kind: 'submit', submissionId, claim }
  })
}
export async function markDispatching(ctx: TurnContext, claim: string, ownerNode?: string) {
  await write(async (tx) => {
    check(ctx)
    const [root] = await tx
      .select()
      .from(roots)
      .where(and(rootWhere(ctx), eq(roots.status, 'active'), gt(roots.deadlineAt, Date.now())))
    if (!root) throw Error('Root task unavailable')
    const changed = await tx
      .update(jobs)
      .set({ phase: 'dispatching', claim: null, ownerNode, updatedAt: Date.now() })
      .where(
        and(
          eq(jobs.ownerKey, root.ownerKey),
          eq(jobs.sessionId, root.sessionId),
          eq(jobs.rootTaskId, root.rootTaskId),
          eq(jobs.phase, 'reserved'),
          eq(jobs.claim, claim)
        )
      )
    if (changed.rowsAffected !== 1) throw Error('Invalid or consumed claim')
    check(ctx)
  })
  check(ctx)
}
export async function lookupSubmission(ctx: TurnContext, submissionId: string) {
  check(ctx)
  const [job] = await (await database())
    .select()
    .from(jobs)
    .where(jobWhere({ ...ids(ctx), submissionId }))
  check(ctx)
  return job
}
export async function recordOutcome(id: ScopedSubmissionId, evidence: SubmissionEvidence) {
  await write(async (tx) => {
    const [row] = await tx.select().from(jobs).where(jobWhere(id))
    if (!row || row.phase === 'completed' || row.phase === 'rejected') return
    const release =
      (row.phase === 'reserved' && evidence.phase === 'local_failure') ||
      (row.phase === 'dispatching' &&
        evidence.phase === 'rejected' &&
        evidence.status === 400 &&
        evidence.code === 'studio_model_price_not_configured')
    if (row.phase === 'accepted' && evidence.phase !== 'completed') return
    if (row.phase === 'reserved' && !release) return
    const phase = release
      ? 'rejected'
      : evidence.phase === 'accepted' || evidence.phase === 'completed'
        ? evidence.phase
        : 'unknown'
    const result = await tx
      .update(jobs)
      .set({ phase, claim: null, updatedAt: Date.now() })
      .where(and(jobWhere(id), eq(jobs.phase, row.phase)))
    if (release && result.rowsAffected === 1)
      await tx
        .update(roots)
        .set({ reservedCount: sql`${roots.reservedCount}-1` })
        .where(
          and(eq(roots.ownerKey, id.ownerKey), eq(roots.sessionId, id.sessionId), eq(roots.rootTaskId, row.rootTaskId))
        )
  })
}
export async function grantExtraImageQuota(ctx: TurnContext, a: VerifiedApproval) {
  if (
    a.ownerKey !== ctx.scope.ownerKey ||
    a.sessionId !== ctx.sessionId ||
    a.rootTaskId !== ctx.rootTaskId ||
    a.delta !== 1 ||
    !a.approvalId
  )
    return false
  return write(async (tx) => {
    if (active(ctx)) return false
    const where = and(
      rootWhere(ctx),
      eq(roots.status, 'active'),
      eq(roots.revision, a.revision),
      gt(roots.deadlineAt, Date.now()),
      eq(roots.imageLimit, roots.reservedCount)
    )
    if (!(await tx.select().from(roots).where(where)).length) return false
    const inserted = await tx
      .insert(grants)
      .values({
        ...ids(ctx),
        approvalId: a.approvalId,
        delta: a.delta,
        revision: a.revision,
        decision: a.decision,
        consumedAt: Date.now()
      })
      .onConflictDoNothing()
    if (!inserted.rowsAffected || a.decision !== 'approve') return false
    const updated = await tx
      .update(roots)
      .set({ imageLimit: sql`${roots.imageLimit}+1`, revision: a.revision + 1 })
      .where(where)
    check(ctx)
    return updated.rowsAffected === 1
  })
}
export async function requestImageGrant(ctx: TurnContext, revision: number, ask: () => Promise<boolean>) {
  check(ctx)
  const key = rootKey(ctx) + ':' + revision
  const pending = approvals.get(key)
  if (pending) return pending
  const work = (async () => {
    const prior = await (await database())
      .select()
      .from(grants)
      .where(
        and(
          eq(grants.ownerKey, ctx.scope.ownerKey),
          eq(grants.sessionId, ctx.sessionId),
          eq(grants.rootTaskId, ctx.rootTaskId),
          eq(grants.revision, revision)
        )
      )
    if (prior.length || active(ctx)) return false
    const approvalId = randomUUID()
    const approved = await ask()
    return grantExtraImageQuota(ctx, {
      ...ids(ctx),
      approvalId,
      revision,
      delta: 1,
      decision: approved ? 'approve' : 'deny'
    })
  })().finally(() => approvals.delete(key))
  approvals.set(key, work)
  return work
}
export async function stopRootTask(ctx: TurnContext) {
  const key = rootKey(ctx)
  stopped.add(key)
  await write(async (tx) => {
    await ensureRoot(tx, ctx)
    await tx.update(roots).set({ status: 'stopped' }).where(rootWhere(ctx))
  })
  stopped.delete(key)
}

// Old credential-scoped markers can only restore lookup rights, never submit rights.
export async function importLegacySubmission(
  ctx: TurnContext,
  submissionId: string,
  legacy: { model: string; state: string; ownerNode?: string }
) {
  await write(async (tx) => {
    check(ctx)
    const id = { ...ids(ctx), submissionId }
    if (typeof legacy.model !== 'string' || !legacy.model) throw Error('Invalid legacy marker')
    const [known] = await tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.ownerKey, id.ownerKey), eq(jobs.submissionId, submissionId)))
    if (known) {
      if (
        known.sessionId !== ctx.sessionId ||
        known.model !== legacy.model ||
        (known.ownerNode && legacy.ownerNode && known.ownerNode !== legacy.ownerNode)
      )
        throw Error('Conflicting image ownership')
      return
    }
    await ensureRoot(tx, ctx)
    await tx.insert(jobs).values({
      ...id,
      operationKey: 'legacy:' + submissionId,
      fingerprint: sha(submissionId),
      count: 1,
      phase: ['accepted', 'completed'].includes(legacy.state) ? legacy.state : 'unknown',
      model: legacy.model,
      ownerNode: legacy.ownerNode,
      updatedAt: Date.now()
    })
  })
}
export async function openImageBudget(ctx: TurnContext) {
  check(ctx)
  await write(async (tx) => {
    await ensureRoot(tx, ctx)
    const [row] = await tx.select().from(roots).where(rootWhere(ctx))
    if (row.status !== 'active' || row.deadlineAt <= Date.now() || row.deadlineAt !== ctx.deadlineAt)
      throw Error('Root task unavailable')
    const aliases = new Map<string, string>(JSON.parse(row.nativeAliases))
    for (const [id, session] of nativeAliases(ctx)) {
      if (aliases.has(id) && aliases.get(id) !== session) throw Error('Native message conflict')
      aliases.set(id, session)
    }
    await tx
      .update(roots)
      .set({ nativeAliases: JSON.stringify([...aliases]) })
      .where(rootWhere(ctx))
    check(ctx)
  })
  check(ctx)
  const signal = ctx.rootSignal ?? ctx.signal
  const stop = () => {
    void stopRootTask(ctx).catch(() => {
      /* stopped remains closed in memory */
    })
  }
  signal.addEventListener('abort', stop, { once: true })
  return () => signal.removeEventListener('abort', stop)
}
