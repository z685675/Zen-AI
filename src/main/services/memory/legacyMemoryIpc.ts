import fs from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { legacyVectorMemoryEnabled } from '@shared/config/memory'
import { IpcChannel } from '@shared/IpcChannel'

const logger = loggerService.withContext('LegacyMemory')

// Migration 189 is filesystem-only. Never open the database, replace an existing
// destination or separate a database from its pending SQLite sidecars.
async function migrateMemoryDb(userData: string) {
  const source = path.join(userData, 'memories.db')
  const data = path.join(userData, 'Data')
  const directory = path.join(data, 'Memory')
  const target = path.join(directory, 'memories.db')
  try {
    if (!(await fs.lstat(source)).isFile()) return
    for (const folder of [data, directory]) {
      await fs.mkdir(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      if (!(await fs.lstat(folder)).isDirectory()) return
    }
    for (const file of [source, target]) {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try {
          await fs.lstat(file + suffix)
          return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    // link fails atomically on EEXIST. Unsupported filesystems keep the original.
    await fs.link(source, target)
    await fs.unlink(source)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('Skipped legacy memory database migration')
  }
}

export async function registerLegacyMemoryIpc(ipcMain: Pick<Electron.IpcMain, 'handle'>, userData: string) {
  ipcMain.handle(IpcChannel.Memory_MigrateMemoryDb, () => migrateMemoryDb(userData))
  if (!legacyVectorMemoryEnabled) {
    for (const channel of [IpcChannel.Memory_List, IpcChannel.Memory_Search, IpcChannel.Memory_Add]) {
      ipcMain.handle(channel, () => ({ memories: [], count: 0 }))
    }
    ipcMain.handle(IpcChannel.Memory_Get, () => [])
    ipcMain.handle(IpcChannel.Memory_GetUsersList, () => [])
    for (const channel of [
      IpcChannel.Memory_Delete,
      IpcChannel.Memory_Update,
      IpcChannel.Memory_SetConfig,
      IpcChannel.Memory_DeleteUser,
      IpcChannel.Memory_DeleteAllMemoriesForUser
    ])
      ipcMain.handle(channel, () => undefined)
    return
  }

  const memoryService = (await import('./MemoryService')).default.getInstance()
  ipcMain.handle(IpcChannel.Memory_Add, (_, messages, config) => memoryService.add(messages, config))
  ipcMain.handle(IpcChannel.Memory_Search, (_, query, config) => memoryService.search(query, config))
  ipcMain.handle(IpcChannel.Memory_List, (_, config) => memoryService.list(config))
  ipcMain.handle(IpcChannel.Memory_Delete, (_, id) => memoryService.delete(id))
  ipcMain.handle(IpcChannel.Memory_Update, (_, id, memory, metadata) => memoryService.update(id, memory, metadata))
  ipcMain.handle(IpcChannel.Memory_Get, (_, memoryId) => memoryService.get(memoryId))
  ipcMain.handle(IpcChannel.Memory_SetConfig, (_, config) => memoryService.setConfig(config))
  ipcMain.handle(IpcChannel.Memory_DeleteUser, (_, userId) => memoryService.deleteUser(userId))
  ipcMain.handle(IpcChannel.Memory_DeleteAllMemoriesForUser, (_, userId) =>
    memoryService.deleteAllMemoriesForUser(userId)
  )
  ipcMain.handle(IpcChannel.Memory_GetUsersList, () => memoryService.getUsersList())
}
