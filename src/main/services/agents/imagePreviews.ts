import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { assertCurrent } from '../accountScope'
import { nativeAliases, type TurnContext } from './turnContext'

type Receipt = { taskId: string; path: string; width: number; height: number; model: string; tool: string }
type RecordData = Receipt & {
  ownerKey: string
  workspace: string
  session: string
  root: string
  previewId: string
  sha: string
  originalSha: string
  native?: string
  message?: string
  parent?: string
  child?: string
  aggregate?: boolean
}
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
function location(dir: string, ctx: TurnContext, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid preview')
  return path.join(dir, 'previews', ctx.scope.ownerKey, hash(ctx.sessionId), id + '.json')
}
export async function registerPreview(dir: string, ctx: TurnContext, r: Receipt, jpeg: Buffer, original: Buffer) {
  const previewId = randomUUID()
  const file = location(dir, ctx, previewId)
  const row: RecordData = {
    ...r,
    ownerKey: ctx.scope.ownerKey,
    workspace: ctx.scope.owner.workspaceKey,
    session: ctx.sessionId,
    root: ctx.rootTaskId,
    sha: hash(jpeg),
    originalSha: hash(original),
    previewId
  }
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  assertCurrent(ctx.scope)
  await fs.writeFile(file, JSON.stringify(row), { flag: 'wx', mode: 0o600, flush: true })
  return previewId
}
export type PreviewEvent = {
  action: 'child' | 'parent' | 'fold'
  previewId: string
  sha: string
  native: string
  message: string
  id: string
  tool: string
  aggregate?: boolean
}
const locks = new Map<string, Promise<unknown>>()
export function reconcilePreview(dir: string, ctx: TurnContext, e: PreviewEvent) {
  const file = location(dir, ctx, e.previewId)
  const work = (locks.get(file) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (!e.id || !e.native || !nativeAliases(ctx).some(([, id]) => id === e.native)) return false
      const row: RecordData = JSON.parse(await fs.readFile(file, 'utf8'))
      assertCurrent(ctx.scope)
      if (
        row.ownerKey !== ctx.scope.ownerKey ||
        row.workspace !== ctx.scope.owner.workspaceKey ||
        row.session !== ctx.sessionId ||
        row.previewId !== e.previewId ||
        row.sha !== e.sha ||
        ctx.signal.aborted
      )
        return false
      if (e.action === 'fold')
        return (
          !!row.message &&
          !!row.child &&
          row.native === e.native &&
          row.parent === e.id &&
          row.root !== ctx.rootTaskId &&
          e.tool === (row.aggregate ? 'execute' : 'mcp__assistant__' + row.tool)
        )
      if (row.root !== ctx.rootTaskId || !e.message) return false
      if (e.action === 'child' && !row.child && e.tool === 'mcp__assistant__' + row.tool) {
        Object.assign(row, {
          native: e.native,
          message: e.message,
          child: e.id,
          aggregate: !!e.aggregate,
          parent: e.aggregate ? undefined : e.id
        })
      } else if (
        e.action === 'parent' &&
        row.aggregate &&
        row.child &&
        !row.parent &&
        row.native === e.native &&
        row.message === e.message &&
        e.tool === 'execute'
      ) {
        row.parent = e.id
      } else return false
      const tmp = file + '.' + randomUUID() + '.tmp'
      await fs.writeFile(tmp, JSON.stringify(row), { flag: 'wx', mode: 0o600, flush: true })
      assertCurrent(ctx.scope)
      await fs.rename(tmp, file)
      return true
    })
  locks.set(file, work)
  return work.finally(() => {
    if (locks.get(file) === work) locks.delete(file)
  })
}
