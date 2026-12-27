import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { captureScope, invalidateScope, type ScopeLease } from '../../../accountScope'
import { type Cipher, installationKey } from '../../../protectedStorage'
import { CallBackServer } from '../callback'
import { McpOAuthClientProvider } from '../provider'
import { EncryptedOAuthStorage } from '../storage'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:path')
vi.unmock('node:os')
const fake = { access_token: 'fake-access', token_type: 'Bearer' }
const url = 'https://mock.invalid/tenant/a'
const issuer = 'https://issuer.invalid/'
const cipher = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'keychain',
  encryptString: (s: string) => Buffer.from(s).reverse(),
  decryptString: (b: Buffer) => Buffer.from(b).reverse().toString()
} as Cipher
let dir: string, lease: ScopeLease, legacy: string
const store = (opts: Partial<ConstructorParameters<typeof EncryptedOAuthStorage>[0]> = {}) =>
  new EncryptedOAuthStorage({ dir, lease, cipher, connectionId: 'one', url, ...opts })
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'zen-oauth-'))
  lease = await captureScope({ credential: 'fake-user' })
  legacy = path.join(dir, createHash('md5').update(url).digest('hex') + '_oauth.json')
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})
it('serializes writes, survives generation changes, rejects scope swaps and issuer changes', async () => {
  const a = store()
  await a.bindIssuer(issuer)
  await Promise.all([a.saveTokens(fake), storeClient(a)])
  async function storeClient(s: EncryptedOAuthStorage) {
    await s.saveClientInformation({ client_id: 'client' })
  }
  const [name] = await fs.readdir(dir)
  const raw = await fs.readFile(path.join(dir, name))
  expect(raw.toString()).not.toContain(fake.access_token)
  invalidateScope({ reason: 'account-switch' })
  await expect(a.getTokens()).rejects.toThrow()
  const b = store({ lease: await captureScope({ credential: 'other' }) })
  await b.bindIssuer(issuer)
  expect(await b.getTokens()).toBeUndefined()
  lease = await captureScope({ credential: 'fake-user' })
  const again = store()
  expect(await again.getTokens()).toBeUndefined()
  await again.bindIssuer(issuer)
  expect(await again.getTokens()).toEqual(fake)
  expect(await again.getClientInformation()).toEqual({ client_id: 'client' })
  for (const opts of [{ connectionId: 'two' }, { url: url + '/other' }]) {
    const other = store(opts)
    await other.bindIssuer(issuer)
    expect(await other.getTokens()).toBeUndefined()
  }
  await b.saveTokens(fake)
  const swapped = (await fs.readdir(dir)).find((f) => f !== name)!
  await fs.writeFile(path.join(dir, swapped), raw)
  await expect(b.getTokens()).rejects.toThrow()
  await expect(again.bindIssuer('https://other.invalid')).rejects.toThrow()
})
it.each(['locked', 'basic_text'])('does not write plaintext or read old files on %s', async (mode) => {
  const offer = vi.fn(async () => false)
  const s = store({
    cipher: {
      ...cipher,
      isEncryptionAvailable: () => mode !== 'locked',
      getSelectedStorageBackend: () => 'basic_text'
    },
    offerCleanup: offer
  })
  await s.bindIssuer(issuer)
  await s.saveTokens(fake)
  expect(await s.getTokens()).toEqual(fake)
  expect(await fs.readdir(dir)).toEqual([])
  await fs.writeFile(legacy, 'invalid old data')
  await expect(s.migrate()).rejects.toThrow('pending')
  await expect(s.migrate()).rejects.toThrow('pending')
  expect(offer).toHaveBeenCalledOnce()
  expect(await fs.readFile(legacy, 'utf8')).toBe('invalid old data')
})
it.each([true, false])('migrates proven ownership and quarantines unproven data (%s)', async (known) => {
  const scope = known ? { ownerKey: lease.ownerKey, connectionId: 'one', resource: url, issuer } : undefined
  const data = JSON.stringify({ scope, tokens: fake, lastUpdated: 1, codeVerifier: 'never-persist' })
  await fs.writeFile(legacy, data)
  await fs.writeFile(legacy + '.tmp', data)
  const s = store()
  await s.bindIssuer(issuer)
  expect(await s.getTokens()).toEqual(known ? fake : undefined)
  for (const file of await fs.readdir(dir)) {
    expect(file.endsWith('.sealed')).toBe(true)
    expect(cipher.decryptString(await fs.readFile(path.join(dir, file)))).not.toContain('never-persist')
  }
})
it('retains plaintext on failed readback and emits no new plaintext', async () => {
  const data = JSON.stringify({ tokens: fake, lastUpdated: 1 })
  await fs.writeFile(legacy, data)
  await expect(store({ cipher: { ...cipher, decryptString: () => '' } }).bindIssuer(issuer)).rejects.toThrow()
  expect(await fs.readFile(legacy, 'utf8')).toBe(data)
  expect(await fs.readdir(dir)).toEqual([path.basename(legacy)])
})
it('binds exact loopback callbacks and consumes state, flow and PKCE once', async () => {
  const cb = new CallBackServer(lease)
  try {
    cb.saveVerifier('test-verifier')
    const root = 'http://127.0.0.1:' + (await cb.listen(0))
    const request = (state: string, route = cb.path) => fetch(root + route + '?code=fixture&state=' + state)
    const finish = vi.fn(async () => {
      expect(cb.takeVerifier()).toBe('test-verifier')
    })
    await expect(cb.exchange('other', finish)).rejects.toThrow()
    expect((await request(cb.state, '/oauth/callback/extra')).status).toBe(404)
    expect((await request('wrong')).status).toBe(400)
    expect(finish).not.toHaveBeenCalled()
    expect((await request(cb.state)).status).toBe(200)
    expect((await request(cb.state)).status).toBe(400)
    await cb.exchange(cb.flowId, finish)
    await expect(cb.exchange(cb.flowId, finish)).rejects.toThrow()
    expect(finish).toHaveBeenCalledOnce()
    expect(() => cb.takeVerifier()).toThrow()
  } finally {
    cb.close()
  }
})
it.each(['switch', 'timeout'])('cancels pending authorization without finishAuth on %s', async (kind) => {
  const cb = new CallBackServer(lease, '/oauth/callback', kind === 'timeout' ? 120 : 30000)
  cb.saveVerifier('test-only')
  await cb.listen(0)
  const finish = vi.fn(async () => {})
  const wait = cb.exchange(cb.flowId, finish)
  if (kind === 'switch') invalidateScope({ reason: 'logout' })
  await expect(wait).rejects.toThrow()
  expect(finish).not.toHaveBeenCalled()
  expect(() => cb.takeVerifier()).toThrow()
})
it('rejects unbound PKCE and discovery metadata with an unrelated issuer', async () => {
  const p = new McpOAuthClientProvider(store(), lease)
  expect(() => p.saveCodeVerifier('invalid')).toThrow()
  await expect(
    p.saveDiscoveryState({ authorizationServerUrl: issuer, authorizationServerMetadata: { issuer: url } } as never)
  ).rejects.toThrow()
  p.dispose()
})

it('uses the same sealed account salt on restart', async () => {
  const key = await installationKey(dir, cipher)
  expect(await installationKey(dir, cipher)).toEqual(key)
  expect((await fs.readFile(path.join(dir, 'account-salt.v1'))).toString()).not.toContain(key.toString('hex'))
})

it('retires a concurrent provider after another issuer takes over', async () => {
  const old = store()
  await old.bindIssuer(issuer)
  await old.saveTokens(fake)
  const next = store()
  await next.bindIssuer('https://new.invalid/tenant')
  expect(await next.getTokens()).toBeUndefined()
  await expect(old.saveTokens(fake)).rejects.toThrow()
})
