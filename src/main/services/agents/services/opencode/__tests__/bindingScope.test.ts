import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import { captureScope, invalidateScope } from '../../../../accountScope'
import { onProfileChanged, profileRevision } from '../../../../memory/profileRevision'
import { clearProfile, writeProfile } from '../../../../memory/UserProfileMemory'
import { nativeBinding, ownedBinding, prepareNativeBinding, scopedRoot } from '../storage'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
let root: string
vi.mock('@main/utils', () => ({ getDataPath: () => root }))
it('partitions native history by owner, workspace, exact runtime version and persisted profile revision', async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-binding-'))
  try {
    const a = await captureScope({ credential: 'a', sessionId: 's', workspaceRoot: root })
    const b = await captureScope({ credential: 'b', sessionId: 's', workspaceRoot: root })
    const original = nativeBinding(a, root, 'native')
    expect(ownedBinding(original, a, root)).toBe(true)
    expect(ownedBinding(original, b, root)).toBe(false)
    for (const patch of [
      { version: '2.6.7' },
      { ownerKey: undefined },
      { workspaceKey: 'bad' },
      { sessionId: 'other' }
    ])
      expect(ownedBinding({ ...original, ...patch }, a, root)).toBe(false)
    expect(scopedRoot(root, a, 'initial')).not.toBe(scopedRoot(root, b, 'initial'))
    const scoped = scopedRoot(root, a, 'initial')
    await fs.mkdir(scoped)
    await fs.writeFile(path.join(scoped, 'binding.json'), JSON.stringify(original))
    expect(await prepareNativeBinding(scoped, a, root)).toBe('native')
    expect(await prepareNativeBinding(scoped, b, root)).toBeUndefined()
    const [archive] = await fs.readdir(root)
    expect(archive).toMatch(/^archived-/)
    expect(JSON.parse(await fs.readFile(path.join(root, archive, 'binding.json'), 'utf8'))).toEqual(original)
    const changed = vi.fn()
    onProfileChanged(changed)
    await writeProfile(a, 'text')
    const first = scopedRoot(root, a, await profileRevision(a))
    await clearProfile(a)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(scopedRoot(root, a, await profileRevision(a))).not.toBe(first)
    invalidateScope({ reason: 'account-switch' })
    expect(() => ownedBinding(original, a, root)).toThrow()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
