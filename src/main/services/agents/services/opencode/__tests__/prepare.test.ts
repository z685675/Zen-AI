import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  directories: vi.fn(),
  read: vi.fn(),
  stat: vi.fn(),
  list: vi.fn(),
  profile: vi.fn(),
  process: vi.fn(),
  desktop: vi.fn()
}))
vi.mock('@main/services/ConfigManager', () => ({ configManager: { getDesktopControlEnabled: mocks.desktop } }))
vi.mock('node:fs/promises', () => ({ default: { readdir: mocks.directories, readFile: mocks.read, stat: mocks.stat } }))
vi.mock('@main/utils', () => ({
  getDataPath: () => '/global-skills',
  getResourcePath: () => '/bundled-resources',
  toAsarUnpackedPath: (value: string) => value
}))
vi.mock('@main/apiServer/config', () => ({
  config: { get: async () => ({ host: '127.0.0.1', port: 1, apiKey: 'placeholder' }) }
}))
vi.mock('@main/apiServer/utils', () => ({
  validateModelId: async () => ({
    modelId: 'chat',
    provider: { models: [], apiHost: 'http://localhost', type: 'openai', apiKey: 'local' }
  })
}))
vi.mock('../../../skills/SkillRepository', () => ({ SkillRepository: { getInstance: () => ({ list: mocks.list }) } }))
vi.mock('@main/services/memory/UserProfileMemory', () => ({ readProfile: mocks.profile }))
vi.mock('../process', () => ({ getOpenCodeProcess: mocks.process }))
vi.mock('@main/services/ModelCapacityService', () => ({ modelCapacityService: { getSnapshot: vi.fn() } }))

import { applyAutomationProfile } from '../../automation/profile'
import { prepareOpenCodeRuntime } from '../prepare'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.process.mockImplementation(async () => ({}))
  mocks.profile.mockResolvedValue('')
  mocks.directories.mockResolvedValue([])
  mocks.desktop.mockReturnValue(false)
  mocks.list.mockResolvedValue([
    { folderName: 'custom', isEnabled: true },
    { folderName: 'disabled', isEnabled: false }
  ])
  mocks.read.mockResolvedValue(JSON.stringify({ skills: ['xlsx', 'pptx', '../outside'] }))
  mocks.stat.mockResolvedValue({ isFile: () => true })
})
describe('continuation workspace skills', () => {
  it('injects the packaged desktop skill only in opted-in Build mode', async () => {
    const session = { id: 'new', model: 'p:chat', accessible_paths: ['/user-work'], configuration: {} } as any
    mocks.list.mockResolvedValue([{ folderName: 'desktop-control', isEnabled: true }])
    const desktopSkill = path.join('/bundled-resources', 'skills', 'desktop-control')
    const signal = new AbortController().signal
    await prepareOpenCodeRuntime(session, signal)
    const office = mocks.process.mock.lastCall?.[2].skills
    expect(office).toHaveLength(13)
    expect(office).toContain(path.join('/bundled-resources', 'office-skills', 'campaign-plan'))
    expect(office).not.toContain(desktopSkill)
    mocks.desktop.mockReturnValue(true)
    await prepareOpenCodeRuntime(session, signal)
    expect(mocks.process.mock.lastCall?.[2].skills).toEqual([desktopSkill, ...office])
    expect(mocks.process.mock.lastCall?.[3]).toContain(desktopSkill)
    await prepareOpenCodeRuntime({ ...session, configuration: { permission_mode: 'plan' } }, signal)
    expect(mocks.process.mock.lastCall?.[2].skills).toEqual([])
  })

  it('does not scan global or user workspace skills for trusted lightweight entries', async () => {
    const session = applyAutomationProfile(
      { id: 'wechat', model: 'p:chat', accessible_paths: ['/wechat-work'], configuration: {} } as any,
      { kind: 'wechat', workspace: '/wechat-work' }
    )
    await prepareOpenCodeRuntime(session, new AbortController().signal)
    expect(mocks.list).not.toHaveBeenCalled()
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.process.mock.calls[0][3]).toEqual(['/wechat-work'])
  })

  it('loads the packaged office pack without replacing same-name or disabled skills', async () => {
    mocks.list.mockResolvedValue([
      { folderName: 'zen-status-report', name: 'zen-status-report', isEnabled: true },
      { folderName: 'my-copy', name: 'zen-canvas-design', isEnabled: false }
    ])
    const session = { id: 'new', model: 'p:chat', accessible_paths: ['/user-work'], configuration: {} } as any
    await prepareOpenCodeRuntime(session, new AbortController().signal)
    const paths = mocks.process.mock.lastCall?.[2].skills as string[]
    const allowed = mocks.process.mock.lastCall?.[3]
    expect(paths).toHaveLength(13)
    expect(paths).toContain(path.join('/global-skills', 'zen-status-report'))
    expect(paths).not.toContain(path.join('/bundled-resources', 'office-skills', 'zen-status-report'))
    expect(paths).not.toContain(path.join('/bundled-resources', 'office-skills', 'canvas-design'))
    expect(allowed).toContain(path.join('/bundled-resources', 'office-skills', 'spatial-delivery'))
    expect(allowed).not.toContain(path.join('/bundled-resources', 'office-skills'))
  })
  it('forwards the operation ID before starting the native process', async () => {
    const signal = new AbortController().signal
    const onStarting = vi.fn()
    await prepareOpenCodeRuntime(
      { id: 'new', model: 'p:chat', accessible_paths: ['/user-work'], configuration: {} } as any,
      signal,
      { diagnosticId: 'startup-turn', onStarting }
    )
    expect(mocks.process.mock.calls[0].slice(4)).toEqual([signal, onStarting, 'startup-turn', undefined, [], undefined])
  })
  it('adds builtin packaged skills without provisioning or expanding to the old agent workspace', async () => {
    await prepareOpenCodeRuntime(
      {
        id: 'copy',
        model: 'p:chat',
        accessible_paths: ['/user-work'],
        configuration: { legacy_continuation: { state: 'ready' } }
      } as any,
      new AbortController().signal
    )
    const allowed = mocks.process.mock.calls[0][3]
    expect(allowed).toContain('/user-work')
    expect(allowed).toContain(path.join('/bundled-resources', 'skills', 'xlsx'))
    expect(allowed).toContain(path.join('/bundled-resources', 'skills', 'pptx'))
    expect(allowed).toContain(path.join('/global-skills', 'custom'))
    expect(allowed.some((entry: string) => entry.includes('outside') || entry.includes('disabled'))).toBe(false)
  })
  it('does not change normal new-session skill discovery', async () => {
    await prepareOpenCodeRuntime(
      { id: 'new', model: 'p:chat', accessible_paths: ['/user-work'], configuration: {} } as any,
      new AbortController().signal
    )
    expect(mocks.read).not.toHaveBeenCalled()
  })
  it('fails visibly when packaged skill files are missing instead of claiming they loaded', async () => {
    mocks.stat.mockResolvedValue(undefined)
    await expect(
      prepareOpenCodeRuntime(
        {
          id: 'copy',
          model: 'p:chat',
          accessible_paths: ['/user-work'],
          configuration: { legacy_continuation: {} }
        } as any,
        new AbortController().signal
      )
    ).rejects.toThrow('Bundled assistant skill')
    expect(mocks.process).not.toHaveBeenCalled()
  })
})

it('respects disabled and mirrored skill IDs in existing workspaces without refreshing them', async () => {
  mocks.directories.mockResolvedValue(
    ['xlsx', 'pptx', 'custom'].map((name) => ({ name, isDirectory: () => true, isSymbolicLink: () => false }))
  )
  mocks.list.mockResolvedValue([{ folderName: 'other', name: 'pptx', isEnabled: false }])
  await prepareOpenCodeRuntime(
    { id: 'upgrade', model: 'p:chat', accessible_paths: ['/workspace'], configuration: {} } as any,
    new AbortController().signal
  )
  const paths = mocks.process.mock.lastCall?.[2].skills as string[]
  expect(paths.filter((p) => path.basename(p) === 'xlsx')).toEqual([
    path.join('/workspace', '.agents', 'skills', 'xlsx')
  ])
  expect(paths.some((p) => path.basename(p) === 'pptx')).toBe(false)
  expect(paths).toContain(path.join('/workspace', '.agents', 'skills', 'custom'))
  expect(mocks.read).not.toHaveBeenCalled()
})

it('keeps the preference snapshot on a recycled session and refreshes only for new sessions', async () => {
  const session = { id: 'profile-a', model: 'p:chat', accessible_paths: ['/user-work'], configuration: {} } as any
  const signal = new AbortController().signal
  mocks.profile.mockResolvedValueOnce('previous').mockResolvedValue('new')
  expect((await prepareOpenCodeRuntime(session, signal)).profileSnapshot).toBe('previous')
  expect((await prepareOpenCodeRuntime(session, signal)).profileSnapshot).toBe('previous')
  expect((await prepareOpenCodeRuntime({ ...session, id: 'profile-b' }, signal)).profileSnapshot).toBe('new')
  expect(mocks.profile).toHaveBeenCalledTimes(2)
})
