import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { IpcChannel } from '@shared/IpcChannel'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { registerLegacyMemoryIpc } from '../legacyMemoryIpc'

vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
const load = vi.hoisted(() => vi.fn())
vi.mock('../MemoryService', () => {
  load()
  throw new Error('Legacy memory must not load')
})

let root: string
const handlers = new Map<string, (...args: unknown[]) => unknown>()
const invoke = (channel: IpcChannel) => handlers.get(channel)!({})
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-migration189-'))
  handlers.clear()
  await registerLegacyMemoryIpc(
    {
      handle: (name, handler) => {
        handlers.set(name, handler as (...args: unknown[]) => unknown)
      }
    },
    root
  )
})
afterEach(async () => {
  expect(load).not.toHaveBeenCalled()
  if (root && path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('zen-migration189-'))
    await fs.rm(root, { recursive: true, force: true })
})

it('disables all vector handlers without creating a database or taking over profile IPC', async () => {
  expect(handlers.size).toBe(11)
  expect(handlers.has(IpcChannel.Memory_GetUserProfile)).toBe(false)
  for (const channel of handlers.keys()) await invoke(channel as IpcChannel)
  expect(await invoke(IpcChannel.Memory_Search)).toEqual({ memories: [], count: 0 })
  expect(await invoke(IpcChannel.Memory_GetUsersList)).toEqual([])
  expect(await fs.readdir(root)).toEqual([])
})

it('migrates the old file once, never replaces a newer database and tolerates missing files', async () => {
  const source = path.join(root, 'memories.db')
  const destination = path.join(root, 'Data', 'Memory', 'memories.db')
  await fs.writeFile(source, 'original')
  await invoke(IpcChannel.Memory_MigrateMemoryDb)
  await invoke(IpcChannel.Memory_MigrateMemoryDb)
  expect(await fs.readFile(destination, 'utf8')).toBe('original')
  await fs.writeFile(source, 'older restored data')
  await invoke(IpcChannel.Memory_MigrateMemoryDb)
  expect(await fs.readFile(destination, 'utf8')).toBe('original')
  expect(await fs.readFile(source, 'utf8')).toBe('older restored data')
})

it('leaves files in place on pending SQLite writes or a blocked destination', async () => {
  const source = path.join(root, 'memories.db')
  await fs.writeFile(source, 'keep')
  await fs.writeFile(source + '-wal', 'pending')
  await invoke(IpcChannel.Memory_MigrateMemoryDb)
  expect(await fs.readFile(source, 'utf8')).toBe('keep')
  await fs.unlink(source + '-wal')
  await fs.writeFile(path.join(root, 'Data', 'Memory', 'memories.db-journal'), 'pending')
  await invoke(IpcChannel.Memory_MigrateMemoryDb)
  expect(await fs.readFile(source, 'utf8')).toBe('keep')
})
