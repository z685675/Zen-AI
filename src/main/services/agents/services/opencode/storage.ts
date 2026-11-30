import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { getDataPath } from '@main/utils'
import type { AgentPersistedMessage } from '@types'

import { OPENCODE_DATA_DIRECTORY } from './config'

export function openCodeSessionDirectory(id: string, root = path.join(getDataPath(), OPENCODE_DATA_DIRECTORY)) {
  return path.join(root, createHash('sha256').update(id).digest('hex'))
}

/** A history view never opens a binding or a native database. */
export async function hasOpenCodeBinding(id: string) {
  try {
    await fs.lstat(path.join(openCodeSessionDirectory(id), 'binding.json'))
    return true
  } catch (error) {
    // Treat unexpected filesystem errors as unknown. Runtime startup owns the
    // diagnosis. The display transcript remains available.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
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
