import { randomBytes, randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { safeStorage } from 'electron'

export type Cipher = Pick<
  typeof safeStorage,
  'isEncryptionAvailable' | 'encryptString' | 'decryptString' | 'getSelectedStorageBackend'
>
export function usable(cipher: Cipher) {
  try {
    return cipher.isEncryptionAvailable() && cipher.getSelectedStorageBackend?.() !== 'basic_text'
  } catch {
    return false
  }
}
export async function sealedWrite(file: string, value: string, cipher: Cipher, check: () => void) {
  if (!usable(cipher)) throw Error('Secure storage unavailable')
  const bytes = cipher.encryptString(value)
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID() + '.tmp'
  const handle = await fs.open(tmp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (cipher.decryptString(await fs.readFile(tmp)) !== value) throw Error('Credential verification failed')
    check()
    renameSync(tmp, file)
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {})
  }
}
export async function installationKey(dir?: string, cipher: Cipher = safeStorage) {
  if (!usable(cipher)) throw Error('Locked')
  const file = path.join(dir ?? (await import('@main/utils/file')).getConfigDir(), 'account-salt.v1')
  try {
    const hex = cipher.decryptString(await fs.readFile(file))
    if (!/^[a-f0-9]{64}$/.test(hex)) throw Error('Invalid installation identity')
    return Buffer.from(hex, 'hex')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    const key = randomBytes(32)
    await sealedWrite(file, key.toString('hex'), cipher, () => {})
    return key
  }
}
