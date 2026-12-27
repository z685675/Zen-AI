import { createHash } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { dialog, safeStorage } from 'electron'

import { assertCurrent, onScopeInvalidated, type ScopeLease } from '../../accountScope'
import { type Cipher, sealedWrite, usable } from '../../protectedStorage'
import {
  type IOAuthStorage,
  LegacyOAuthSchema,
  type OAuthScope,
  type OAuthStorageData,
  OAuthStorageSchema
} from './types'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const queues = new Map<string, Promise<void>>()
const memory = new Map<string, OAuthStorageData>()
const asked = new Set<string>()
onScopeInvalidated((change) => {
  if (change.reason !== 'root-revoked') memory.clear()
})
function serial<T>(key: string, op: () => Promise<T>) {
  const work = (queues.get(key) ?? Promise.resolve()).then(op)
  const end = work.then(
    () => {},
    () => {}
  )
  queues.set(key, end)
  void end.then(() => {
    if (queues.get(key) === end) queues.delete(key)
  })
  return work
}
export function canonicalUrl(raw: string) {
  const u = new URL(raw)
  if (u.username || u.password || u.hash || !['https:', 'http:'].includes(u.protocol))
    throw Error('Invalid OAuth endpoint')
  return u.href
}
async function bytes(file: string) {
  try {
    return await fs.readFile(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return undefined
  }
}
type Options = {
  dir: string
  lease: ScopeLease
  connectionId: string
  url: string
  cipher?: Cipher
  offerCleanup?: () => Promise<boolean>
}
export class EncryptedOAuthStorage implements IOAuthStorage {
  private readonly cipher: Cipher
  private readonly base: Omit<OAuthScope, 'issuer'>
  private readonly prefix: string
  private scope?: OAuthScope
  private pending: OAuthStorageData = { lastUpdated: 0 }
  private epoch = 0
  private static epochs = new Map<string, number>()
  private static bound = new Map<string, string>()
  private closed = false
  constructor(private opts: Options) {
    if (!opts.connectionId) throw Error('Missing connection identity')
    this.cipher = opts.cipher ?? safeStorage
    this.base = { ownerKey: opts.lease.ownerKey, connectionId: opts.connectionId, resource: canonicalUrl(opts.url) }
    this.prefix = path.join(opts.dir, hash(JSON.stringify(this.base)) + '-')
    this.epoch = EncryptedOAuthStorage.epochs.get(this.prefix) ?? 0
  }
  private check = () => {
    assertCurrent(this.opts.lease)
    if (this.closed || this.epoch !== (EncryptedOAuthStorage.epochs.get(this.prefix) ?? 0))
      throw Error('OAuth connection retired')
  }
  dispose() {
    this.closed = true
    this.pending = { lastUpdated: 0 }
  }
  private file(scope: OAuthScope) {
    return this.prefix + hash(scope.issuer) + '.sealed'
  }
  private async read(scope: OAuthScope): Promise<OAuthStorageData> {
    const file = this.file(scope)
    if (!usable(this.cipher)) return memory.get(file) ?? { lastUpdated: 0 }
    const raw = await bytes(file)
    if (!raw) return { lastUpdated: 0 }
    try {
      const data = JSON.parse(this.cipher.decryptString(raw))
      if (data.version !== 1 || JSON.stringify(data.scope) !== JSON.stringify(scope)) throw Error()
      return OAuthStorageSchema.parse(data.payload)
    } catch {
      throw Error('OAuth scope or ciphertext invalid')
    }
  }
  private async write(scope: OAuthScope, data: OAuthStorageData) {
    this.check()
    const file = this.file(scope)
    const payload = OAuthStorageSchema.parse({ ...data, lastUpdated: Date.now() })
    if (!usable(this.cipher)) {
      memory.set(file, payload)
      return
    }
    await sealedWrite(file, JSON.stringify({ version: 1, scope, payload }), this.cipher, this.check)
  }
  // A URL digest alone never establishes legacy ownership. Process orphaned old temp files too.
  async migrate(skipProven = false) {
    const file = path.join(this.opts.dir, createHash('md5').update(this.opts.url).digest('hex') + '_oauth.json')
    return serial(file, async () => {
      for (const legacy of [file, file + '.tmp']) {
        this.check()
        try {
          await fs.access(legacy)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw e
        }
        if (!usable(this.cipher)) {
          if (!asked.has(legacy)) {
            asked.add(legacy)
            const ok = this.opts.offerCleanup
              ? await this.opts.offerCleanup()
              : (
                  await dialog.showMessageBox({
                    type: 'warning',
                    message: '旧版 MCP 登录凭据暂时无法加密，已停止读取。是否删除旧凭据并重新登录？',
                    buttons: ['保留待处理', '删除旧凭据'],
                    defaultId: 0,
                    cancelId: 0
                  })
                ).response === 1
            this.check()
            if (ok) {
              unlinkSync(legacy)
              continue
            }
          }
          throw Error('Legacy MCP credential pending secure migration')
        }
        const raw = await fs.readFile(legacy, 'utf8')
        let old
        try {
          old = LegacyOAuthSchema.parse(JSON.parse(raw))
        } catch {
          throw Error('Legacy credential needs manual cleanup')
        }
        if (skipProven && old.scope) continue
        const payload = OAuthStorageSchema.parse(old)
        const scope = this.scope
        const trusted =
          scope &&
          old.scope &&
          Object.entries(scope).every(([key, value]) => old.scope?.[key as keyof OAuthScope] === value)
        const quarantine = async () =>
          sealedWrite(
            path.join(this.opts.dir, 'quarantine-' + hash(legacy + raw) + '.sealed'),
            JSON.stringify({ version: 1, scope: old.scope ?? null, payload }),
            this.cipher,
            this.check
          )
        if (scope && trusted && legacy === file) {
          await serial(this.prefix, async () => {
            if (await bytes(this.file(scope))) await quarantine()
            else await this.write(scope, payload)
          })
        } else await quarantine()
        this.check()
        unlinkSync(legacy)
      }
    })
  }
  async bindIssuer(value: string) {
    const issuer = canonicalUrl(value)
    await serial(this.prefix, async () => {
      this.check()
      if (this.scope && this.scope.issuer !== issuer) {
        this.dispose()
        throw Error('OAuth issuer changed; reauthorize')
      }
      const next = { ...this.base, issuer }
      const file = this.file(next)
      // A different issuer cannot resurrect tokens from an earlier registration.
      if (usable(this.cipher)) {
        const names = await fs.readdir(this.opts.dir).catch((e) => {
          if (e.code === 'ENOENT') return []
          throw e
        })
        const stale = names.filter(
          (name) =>
            name.startsWith(path.basename(this.prefix)) && name.endsWith('.sealed') && name !== path.basename(file)
        )
        this.check()
        for (const name of stale) unlinkSync(path.join(this.opts.dir, name))
      }
      for (const key of memory.keys()) if (key.startsWith(this.prefix) && key !== file) memory.delete(key)
      const previous = EncryptedOAuthStorage.bound.get(this.prefix)
      if (previous && previous !== file) EncryptedOAuthStorage.epochs.set(this.prefix, ++this.epoch)
      EncryptedOAuthStorage.bound.set(this.prefix, file)
      this.scope = next
      if (this.pending.clientInfo || this.pending.tokens) {
        if ((await this.read(next)).lastUpdated) throw Error('OAuth registration conflict')
        await this.write(next, this.pending)
        this.pending = { lastUpdated: 0 }
      }
    })
    await this.migrate()
    this.check()
  }
  private access(patch?: Partial<OAuthStorageData>) {
    return serial(this.prefix, async () => {
      this.check()
      const scope = this.scope
      const data = scope ? await this.read(scope) : this.pending
      this.check()
      if (patch) {
        if (scope) await this.write(scope, { ...data, ...patch })
        else this.pending = { ...data, ...patch }
      }
      this.check()
      return structuredClone(data)
    })
  }
  async getTokens() {
    return (await this.access()).tokens
  }
  async getClientInformation() {
    return (await this.access()).clientInfo
  }
  async saveTokens(tokens?: OAuthTokens) {
    await this.access({ tokens })
  }
  async saveClientInformation(clientInfo?: OAuthClientInformationMixed) {
    await this.access({ clientInfo })
  }
  async clear() {
    return serial(this.prefix, async () => {
      this.check()
      const names = await fs.readdir(this.opts.dir).catch((e) => {
        if (e.code === 'ENOENT') return []
        throw e
      })
      this.check()
      this.pending = { lastUpdated: 0 }
      EncryptedOAuthStorage.bound.delete(this.prefix)
      EncryptedOAuthStorage.epochs.set(this.prefix, ++this.epoch)
      for (const key of memory.keys()) if (key.startsWith(this.prefix)) memory.delete(key)
      for (const name of names)
        if (name.startsWith(path.basename(this.prefix)) && name.endsWith('.sealed'))
          unlinkSync(path.join(this.opts.dir, name))
    })
  }
}
