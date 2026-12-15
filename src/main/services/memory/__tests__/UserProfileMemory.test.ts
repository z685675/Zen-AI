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
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-profile-'))
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

it('uses atomic UTF-8 writes and preserves the previous profile on overflow', async () => {
  expect(await readProfile()).toBe('')
  const limit = '\u4e00'.repeat(1024)
  await writeProfile(limit)
  await expect(writeProfile(limit + 'x')).rejects.toThrow('3072')
  await expect(rememberPreference('style', 'brief')).rejects.toThrow('3072')
  expect(await readProfile()).toBe(limit)
  expect(await fs.readdir(root)).toEqual(['USER_PROFILE.md'])
  await clearProfile()
  expect(await readProfile()).toBe('')
})
it('serializes updates, normalizes duplicate entries and forgets only matching lines', async () => {
  expect(
    await Promise.all([
      rememberPreference('role', 'Office'),
      rememberPreference('style', 'Prefer   lists'),
      rememberPreference('rules', 'Use USD'),
      rememberPreference('role', 'prefer lists')
    ])
  ).toEqual([true, true, true, false])
  expect(await readProfile()).toContain('## style\n- Prefer   lists')
  await expect(writeProfile('stale edit', '')).rejects.toThrow('Reload')
  expect(await forgetPreference('LISTS')).toBe(1)
  expect(await forgetPreference('lists')).toBe(0)
  expect(await readProfile()).toBe('## role\n- Office\n\n## rules\n- Use USD\n')
  await forgetPreference('USD')
  await forgetPreference('Office')
  expect(await readProfile()).toBe('')
})
it('blocks credentials, invalid sections and multiline or oversized entries', async () => {
  for (const value of ['sk-example', 'ghp_example', 'Bearer foo', 'password=demo']) {
    await expect(rememberPreference('style', value)).rejects.toThrow('credentials')
    await expect(writeProfile(value)).rejects.toThrow('credentials')
  }
  for (const value of ['', 'a\n## role', 'x'.repeat(201)])
    await expect(rememberPreference('style', value)).rejects.toThrow()
  await expect(rememberPreference('bogus', 'x')).rejects.toThrow()
  await expect(forgetPreference(' ')).rejects.toThrow()
  expect(await readProfile()).toBe('')
})
it('removes only matching clauses from compound preference lines while preserving sibling items', async () => {
  expect(await rememberPreference('style', '所有汇报默认结论先行、用中文分点输出')).toBe(true)
  expect(await forgetPreference('结论先行')).toBe(1)
  expect(await readProfile()).toBe('## style\n- 用中文分点输出\n')
  expect(await forgetPreference('中文分点')).toBe(1)
  expect(await readProfile()).toBe('')
})

it('lists the current profile from disk, including surviving compound preferences', async () => {
  const options = {
    workspace: root,
    enablePreferences: true,
    readNativeSkills: async () => [],
    approveOverwrite: async () => false
  }
  const list = () => callAssistantProductTool('list_preferences', {}, [root], options)
  await expect(list()).resolves.toEqual({ has_preferences: false, content: '', entries: [] })
  expect(await fs.readdir(root)).toEqual([])
  await rememberPreference('role', 'Finance')
  await rememberPreference('style', '结论先行、用中文分点输出')
  await rememberPreference('rules', 'Use USD')
  await expect(list()).resolves.toMatchObject({
    has_preferences: true,
    entries: [
      { section: 'role', text: 'Finance' },
      { section: 'style', text: '结论先行、用中文分点输出' },
      { section: 'rules', text: 'Use USD' }
    ]
  })
  await callAssistantProductTool('forget_preference', { keyword: '结论先行' }, [root], options)
  const before = await readProfile()
  await expect(list()).resolves.toMatchObject({
    content: before,
    entries: expect.arrayContaining([{ section: 'style', text: '用中文分点输出' }])
  })
  expect(await readProfile()).toBe(before)
  await expect(
    callAssistantProductTool('list_preferences', {}, [root], { ...options, enablePreferences: false })
  ).rejects.toThrow('interactive Build mode')
})

it('preserves trailing clauses and refuses ambiguous removals', async () => {
  await rememberPreference('style', '中文，默认用表格，单位为元')
  expect(await forgetPreference('文，默认用表')).toMatchObject({
    removed: 0,
    candidates: ['中文，默认用表格，单位为元']
  })
  expect(await forgetPreference('中文，默认用表格')).toBe(1)
  expect(await readProfile()).toBe('## style\n- 单位为元\n')
  await rememberPreference('rules', '单位为美元')
  expect(await forgetPreference('单位')).toMatchObject({ removed: 0 })
  expect(await readProfile()).toContain('单位为元')
})
