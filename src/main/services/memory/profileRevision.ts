import fs from 'node:fs/promises'
import path from 'node:path'

import { getDataPath } from '@main/utils'

import { assertCurrent, type ScopeLease } from '../accountScope'
const listeners = new Set<(owner: string) => void>()
export function onProfileChanged(listener: (owner: string) => void) {
  listeners.add(listener)
}
export function notifyProfile(lease: ScopeLease) {
  for (const listener of listeners) listener(lease.ownerKey)
}
export function profileDirectory(lease: ScopeLease) {
  assertCurrent(lease)
  if (!/^[a-f0-9]{64}$/.test(lease.ownerKey)) throw Error('Invalid profile scope')
  return path.join(getDataPath('Memory'), 'scopes', lease.ownerKey)
}
export async function profileRevision(lease: ScopeLease) {
  try {
    const file = path.join(profileDirectory(lease), 'revision')
    await fs.lstat(file)
    const value = await fs.readFile(file, 'utf8')
    assertCurrent(lease)
    if (!/^[a-f0-9-]{36}$/.test(value)) throw Error('Invalid profile revision')
    return value
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'initial'
    throw e
  }
}
