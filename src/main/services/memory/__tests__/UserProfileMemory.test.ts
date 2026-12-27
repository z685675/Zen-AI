vi.unmock('node:fs')
import { captureScope, invalidateScope, type ScopeLease } from '../../accountScope'
import { readProfileTicket } from '../UserProfileMemory'
let lease: ScopeLease
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { callAssistantProductTool } from '../../../mcpServers/assistantProductTools'
import { clearProfile, forgetPreference, readProfile, rememberPreference, writeProfile } from '../UserProfileMemory'

vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
let root: string
vi.mock('@main/utils', () => ({
  getDataPath: (name: string) => {
    expect(name).toBe('Memory')
    return root
  }
}))
beforeEach(async () => {
  lease = await captureScope({ credential: 'A' })
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-profile-'))
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

it('uses atomic UTF-8 writes and preserves the previous profile on overflow', async () => {
  expect(await readProfile(lease)).toBe('')
  const limit = '\u4e00'.repeat(1024)
  await writeProfile(lease, limit)
  await expect(writeProfile(lease, limit + 'x')).rejects.toThrow('3072')
  await expect(rememberPreference(lease, 'style', 'brief')).rejects.toThrow('3072')
  expect(await readProfile(lease)).toBe(limit)
  expect((await fs.readdir(path.join(root, 'scopes', lease.ownerKey))).sort()).toEqual(['USER_PROFILE.md', 'revision'])
  await clearProfile(lease)
  expect(await readProfile(lease)).toBe('')
})
it('serializes updates, normalizes duplicate entries and forgets only matching lines', async () => {
  expect(
    await Promise.all([
      rememberPreference(lease, 'role', 'Office'),
      rememberPreference(lease, 'style', 'Prefer   lists'),
      rememberPreference(lease, 'rules', 'Use USD'),
      rememberPreference(lease, 'role', 'prefer lists')
    ])
  ).toEqual([true, true, true, false])
  expect(await readProfile(lease)).toContain('## style\n- Prefer   lists')
  await expect(writeProfile(lease, 'stale edit', '')).rejects.toThrow('Reload')
  expect(await forgetPreference(lease, 'LISTS')).toBe(1)
  expect(await forgetPreference(lease, 'lists')).toBe(0)
  expect(await readProfile(lease)).toBe('## role\n- Office\n\n## rules\n- Use USD\n')
  await forgetPreference(lease, 'USD')
  await forgetPreference(lease, 'Office')
  expect(await readProfile(lease)).toBe('')
})
it('blocks credentials, invalid sections and multiline or oversized entries', async () => {
  for (const value of ['sk-example', 'ghp_example', 'Bearer foo', 'password=demo']) {
    await expect(rememberPreference(lease, 'style', value)).rejects.toThrow('credentials')
    await expect(writeProfile(lease, value)).rejects.toThrow('credentials')
  }
  for (const value of ['', 'a\n## role', 'x'.repeat(201)])
    await expect(rememberPreference(lease, 'style', value)).rejects.toThrow()
  await expect(rememberPreference(lease, 'bogus', 'x')).rejects.toThrow()
  await expect(forgetPreference(lease, ' ')).rejects.toThrow()
  expect(await readProfile(lease)).toBe('')
})
it('removes only matching clauses from compound preference lines while preserving sibling items', async () => {
  expect(await rememberPreference(lease, 'style', '所有汇报默认结论先行、用中文分点输出')).toBe(true)
  expect(await forgetPreference(lease, '结论先行')).toBe(1)
  expect(await readProfile(lease)).toBe('## style\n- 用中文分点输出\n')
  expect(await forgetPreference(lease, '中文分点')).toBe(1)
  expect(await readProfile(lease)).toBe('')
})

it('lists the current profile from disk, including surviving compound preferences', async () => {
  const options = {
    workspace: root,
    scope: lease,
    enablePreferences: true,
    readNativeSkills: async () => [],
    approveOverwrite: async () => false
  }
  const list = () => callAssistantProductTool('list_preferences', {}, [root], options)
  await expect(list()).resolves.toEqual({ has_preferences: false, content: '', entries: [] })
  expect(await fs.readdir(root)).toEqual([])
  await rememberPreference(lease, 'role', 'Finance')
  await rememberPreference(lease, 'style', '结论先行、用中文分点输出')
  await rememberPreference(lease, 'rules', 'Use USD')
  await expect(list()).resolves.toMatchObject({
    has_preferences: true,
    entries: [
      { section: 'role', text: 'Finance' },
      { section: 'style', text: '结论先行、用中文分点输出' },
      { section: 'rules', text: 'Use USD' }
    ]
  })
  await callAssistantProductTool('forget_preference', { keyword: '结论先行' }, [root], options)
  const before = await readProfile(lease)
  await expect(list()).resolves.toMatchObject({
    content: before,
    entries: expect.arrayContaining([{ section: 'style', text: '用中文分点输出' }])
  })
  expect(await readProfile(lease)).toBe(before)
  await expect(
    callAssistantProductTool('list_preferences', {}, [root], { ...options, enablePreferences: false })
  ).rejects.toThrow('interactive Build mode')
})

it('preserves trailing clauses and refuses ambiguous removals', async () => {
  await rememberPreference(lease, 'style', '中文，默认用表格，单位为元')
  expect(await forgetPreference(lease, '文，默认用表')).toMatchObject({
    removed: 0,
    candidates: ['中文，默认用表格，单位为元']
  })
  expect(await forgetPreference(lease, '中文，默认用表格')).toBe(1)
  expect(await readProfile(lease)).toBe('## style\n- 单位为元\n')
  await rememberPreference(lease, 'rules', '单位为美元')
  expect(await forgetPreference(lease, '单位')).toMatchObject({ removed: 0 })
  expect(await readProfile(lease)).toContain('单位为元')
})

it('rejects stale tickets across account changes and same-text revisions; never silently imports legacy', async () => {
  await fs.writeFile(path.join(root, 'USER_PROFILE.md'), 'legacy')
  const view = await readProfileTicket(lease)
  expect(view.content).toBe('')
  expect((await readProfileTicket(lease, true)).content).toBe('legacy')
  await writeProfile(lease, 'first', view.ticket)
  const a = await readProfileTicket(lease)
  await writeProfile(lease, 'first')
  await expect(clearProfile(lease, a.ticket)).rejects.toThrow()
  const old = await readProfileTicket(lease)
  invalidateScope({ reason: 'account-switch' })
  const b = await captureScope({ credential: 'B' })
  expect(await readProfile(b)).toBe('')
  await expect(writeProfile(b, 'wrong', old.ticket)).rejects.toThrow()
  invalidateScope({ reason: 'account-switch' })
  const next = await captureScope({ credential: 'A' })
  await expect(clearProfile(next, old.ticket)).rejects.toThrow()
  expect(await readProfile(next)).toBe('first')
})
