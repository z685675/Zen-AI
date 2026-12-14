import fs from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import type { FolderAttachmentChange, FolderAttachmentResult } from '@shared/agents/folderAttachments'

type FolderPolicy = {
  platform: NodeJS.Platform
  home: string
  systemRoot?: string
  realpath: (value: string) => Promise<string>
  isDirectory: (value: string) => Promise<boolean>
}

const localPolicy: FolderPolicy = {
  platform: process.platform,
  home: homedir(),
  systemRoot: process.env.SystemRoot,
  realpath: fs.realpath,
  isDirectory: async (value) => (await fs.stat(value)).isDirectory()
}

function normalizedKey(value: string, policy: FolderPolicy) {
  const style = policy.platform === 'win32' ? path.win32 : path.posix
  const normalized = style.resolve(value)
  return policy.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isBlockedFolderPath(value: string, policy: FolderPolicy = localPolicy): boolean {
  const windows = policy.platform === 'win32'
  const style = windows ? path.win32 : path.posix
  if (
    !value ||
    !style.isAbsolute(value) ||
    /^[\\/]{2}/.test(value) ||
    (windows && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':'))) ||
    /[*?[\]\p{Cc}\p{Cf}]/u.test(value)
  )
    return true

  const key = normalizedKey(value, policy)
  const root = style.parse(key).root
  if (key === root || key === normalizedKey(policy.home, policy)) return true
  const broadRoots = windows ? [style.join(root, 'Users')] : ['/home', '/Users', '/var', '/private']
  if (broadRoots.some((directory) => key === normalizedKey(directory, policy))) return true
  const system = windows
    ? [
        style.join(root, 'Windows'),
        style.join(root, 'Program Files'),
        style.join(root, 'Program Files (x86)'),
        style.join(root, 'ProgramData'),
        ...(policy.systemRoot ? [policy.systemRoot] : [])
      ]
    : ['/System', '/etc', '/private/etc', '/usr', '/bin', '/sbin', '/dev', '/proc', '/sys', '/boot', '/run']
  return system.some((directory) => {
    const parent = normalizedKey(directory, policy)
    return key === parent || key.startsWith(parent + style.sep)
  })
}

export function validateFolderAttachmentChange(input: unknown): FolderAttachmentChange | undefined {
  if (!input || typeof input !== 'object' || !('action' in input) || !('paths' in input)) return undefined
  if (
    (input.action !== 'add' && input.action !== 'remove') ||
    !Array.isArray(input.paths) ||
    !input.paths.length ||
    input.paths.length > 32 ||
    input.paths.some((entry) => typeof entry !== 'string' || !entry || entry.length > 4096)
  )
    return undefined
  return { action: input.action, paths: input.paths }
}

export async function planFolderAttachmentChange(
  paths: string[],
  change: FolderAttachmentChange,
  policy: FolderPolicy = localPolicy
): Promise<FolderAttachmentResult> {
  if (!paths.length) return { status: 'unavailable', changed: [], rejected: [] }
  const nextPaths = [...paths]
  const result: FolderAttachmentResult = { status: 'unchanged', paths: nextPaths, changed: [], rejected: [] }
  const key = (value: string) => normalizedKey(value, policy)
  if (change.action === 'remove') {
    const remove = new Set(change.paths.map(key))
    result.paths = paths.filter((value, index) => {
      if (index === 0 || !remove.has(key(value))) return true
      result.changed.push(value)
      return false
    })
  } else {
    const physicalHome = await policy.realpath(policy.home).catch(() => undefined)
    const blocked = (value: string) =>
      isBlockedFolderPath(value, policy) || (physicalHome !== undefined && key(value) === key(physicalHome))
    const existing = new Set(paths.map(key))
    for (const value of paths) {
      if (!blocked(value)) {
        const canonical = await policy.realpath(value).catch(() => undefined)
        if (canonical) existing.add(key(canonical))
      }
    }
    for (const item of new Set(change.paths)) {
      const reject = (reason: 'blocked' | 'unavailable') => result.rejected.push({ path: item, reason })
      if (blocked(item)) {
        reject('blocked')
        continue
      }
      try {
        const canonical = await policy.realpath(item)
        if (blocked(canonical)) {
          reject('blocked')
        } else if (!(await policy.isDirectory(canonical))) {
          reject('unavailable')
        } else if (!existing.has(key(canonical))) {
          existing.add(key(canonical))
          nextPaths.push(canonical)
          result.changed.push(canonical)
        }
      } catch {
        reject('unavailable')
      }
    }
  }
  if (result.changed.length) result.status = 'updated'
  return result
}
