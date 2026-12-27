import { randomUUID } from 'node:crypto'

import { assertCurrent, onScopeInvalidated, type ScopeLease, type ScopeStamp, scopeStamp } from '../accountScope'
export type TrustedAdmission = Readonly<{
  sessionId: string
  rootTaskId: string
  deadlineAt: number
  rootSignal?: AbortSignal
  stamp: ScopeStamp
}>
export type TurnContext = Readonly<{
  sessionId: string
  rootTaskId: string
  turnId: string
  deadlineAt: number
  rootSignal?: AbortSignal
  scope: ScopeLease
  signal: AbortSignal
}>
const aliases = new WeakMap<TurnContext, Map<string, string>>()
export function admitRoot(sessionId: string, rootSignal?: AbortSignal): TrustedAdmission {
  return Object.freeze({
    sessionId,
    rootSignal,
    stamp: scopeStamp(sessionId),
    rootTaskId: randomUUID(),
    deadlineAt: Date.now() + 86400000
  })
}
export function watchTurnAuthorization(sessionId: string, controller: AbortController) {
  return onScopeInvalidated((change) => {
    if (change.reason !== 'root-revoked' || change.sessionId === sessionId)
      controller.abort('Runtime authorization expired')
  })
}
export function beginRoot(input: TrustedAdmission, scope: ScopeLease, signal: AbortSignal): TurnContext {
  assertCurrent(input.stamp)
  assertCurrent(scope)
  signal.throwIfAborted()
  if (input.deadlineAt <= Date.now() || scope.sessionId !== input.sessionId) throw Error('Invalid turn admission')
  return Object.freeze({
    sessionId: input.sessionId,
    rootTaskId: input.rootTaskId,
    rootSignal: input.rootSignal,
    deadlineAt: input.deadlineAt,
    scope,
    signal,
    turnId: randomUUID()
  })
}
export function bindNativeMessage(turn: TurnContext, nativeSessionId: string, id: string) {
  assertCurrent(turn.scope)
  turn.signal.throwIfAborted()
  const ids = aliases.get(turn) ?? new Map<string, string>()
  if (ids.has(id) && ids.get(id) !== nativeSessionId) throw Error('Wrong native session')
  ids.set(id, nativeSessionId)
  aliases.set(turn, ids)
}

export function nativeAliases(turn: TurnContext) {
  assertCurrent(turn.scope)
  return Array.from(aliases.get(turn) ?? [])
}
