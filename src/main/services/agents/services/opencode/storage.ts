import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { getDataPath } from '@main/utils'
import type { AgentPersistedMessage } from '@types'

import { assertCurrent, captureAccount, type ScopeLease } from '../../../accountScope'
import { profileRevision } from '../../../memory/profileRevision'
import { OPENCODE_DATA_DIRECTORY, OPENCODE_VERSION } from './config'

export function openCodeSessionDirectory(id: string, root = path.join(getDataPath(), OPENCODE_DATA_DIRECTORY)) {
  return path.join(root, createHash('sha256').update(id).digest('hex'))
}

export async function historyScope(id: string, paths: unknown) {
  const roots = typeof paths === 'string' ? JSON.parse(paths) : paths
  if (!Array.isArray(roots) || typeof roots[0] !== 'string' || !roots[0]) throw Error('Missing history workspace')
  return captureAccount(id, roots[0])
}
export function scopedRoot(base: string, scope: ScopeLease, revision: string) {
  assertCurrent(scope)
  return path.join(
    base,
    'scope-' +
      createHash('sha256')
        .update(JSON.stringify([scope.ownerKey, OPENCODE_VERSION, revision]))
        .digest('hex')
  )
}
export function nativeBinding(scope: ScopeLease, directory: string, id: string) {
  assertCurrent(scope)
  return {
    id,
    sessionId: scope.sessionId,
    directory,
    ownerKey: scope.ownerKey,
    workspaceKey: scope.owner.workspaceKey,
    version: OPENCODE_VERSION
  }
}
export function ownedBinding(data: unknown, scope: ScopeLease, directory: string) {
  assertCurrent(scope)
  const b = data as ReturnType<typeof nativeBinding>
  return (
    typeof b?.id === 'string' &&
    b.id.length > 0 &&
    b.sessionId === scope.sessionId &&
    b.ownerKey === scope.ownerKey &&
    b.workspaceKey === scope.owner.workspaceKey &&
    b.directory === directory &&
    b.version === OPENCODE_VERSION
  )
}
export async function hasOpenCodeBinding(id: string, scope?: ScopeLease) {
  if (!scope) return false
  const dir = scopedRoot(openCodeSessionDirectory(id), scope, await profileRevision(scope))
  try {
    const binding = JSON.parse(await fs.readFile(path.join(dir, 'binding.json'), 'utf8'))
    return ownedBinding(binding, scope, binding.directory)
  } catch {
    assertCurrent(scope)
    return false
  }
}

export function readOpenCodeRowMetadata(metadata: unknown): Record<string, unknown> {
  try {
    const value = typeof metadata === 'string' ? JSON.parse(metadata) : metadata
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

export function openCodeHistoryVersion(metadata: unknown): 1 | 2 | undefined {
  const version = readOpenCodeRowMetadata(metadata).openCodeHistoryVersion
  return version === 1 || version === 2 ? version : undefined
}

export async function assertOpenCodeStorage(root: string) {
  const runtimeDirectories = [
    'data',
    'home',
    'home/AppData',
    'home/AppData/Local',
    'home/AppData/Roaming',
    'config',
    'config/opencode',
    'config/opencode/zen-runtime',
    'managed',
    'cache',
    'state',
    'run',
    'tmp',
    'inputs'
  ]
  for (const directory of [path.dirname(root), root, ...runtimeDirectories.map((name) => path.join(root, name))]) {
    if ((await lstatIfPresent(directory))?.isSymbolicLink())
      throw new Error('OpenCode v2 data directory is a symbolic link')
  }
  for (const relative of [
    'binding.json',
    'binding.json.tmp',
    ...['', '-wal', '-shm', '-journal'].map((suffix) => path.join('data', 'opencode.db' + suffix))
  ]) {
    const entry = await lstatIfPresent(path.join(root, relative))
    if (entry && (entry.isSymbolicLink() || entry.nlink > 1))
      throw new Error('OpenCode v2 storage contains a linked database or binding')
  }
}

async function lstatIfPresent(file: string) {
  try {
    return await fs.lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

export function projectOpenCodeHistory(
  item: AgentPersistedMessage,
  sessionId: string,
  version: 1 | 2 | undefined,
  hasBinding: boolean
): AgentPersistedMessage {
  const message = item?.message
  if (!message?.id || version === 2 || (version !== 1 && hasBinding)) return item
  return {
    ...item,
    message: {
      ...message,
      providerMetadata: {
        ...message.providerMetadata,
        legacyContinuation: {
          source_session_id: sessionId,
          source_message_id: message.id,
          ...message.providerMetadata?.legacyContinuation,
          openCodeV1: true
        }
      }
    }
  }
}

// Retain invalid scoped history outside the directory that the CLI will open.
export async function prepareNativeBinding(root: string, scope: ScopeLease, directory: string) {
  await assertOpenCodeStorage(root)
  if (
    !(await lstatIfPresent(path.join(root, 'binding.json'))) &&
    !(await lstatIfPresent(path.join(root, 'data', 'opencode.db')))
  )
    return undefined
  let raw: string
  try {
    raw = await fs.readFile(path.join(root, 'binding.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // An interrupted first start may have a database but no ownership evidence.
    if (!(await lstatIfPresent(path.join(root, 'data', 'opencode.db')))) return
    raw = 'null'
  }
  let binding: unknown
  try {
    binding = JSON.parse(raw)
  } catch {
    binding = null
  }
  if (ownedBinding(binding, scope, directory)) return (binding as ReturnType<typeof nativeBinding>).id
  assertCurrent(scope)
  await fs.rename(root, path.join(path.dirname(root), 'archived-' + randomUUID()))
  return undefined
}
