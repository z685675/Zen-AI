import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:os')
vi.unmock('node:path')

import { prepareOpenCodeOfflineConfig } from '../offline'

let temp: string
let bundle: string
let root: string
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-opencode-offline-test-'))
  bundle = path.join(temp, 'bundle')
  root = path.join(temp, 'private')
  await fs.mkdir(path.join(bundle, 'node_modules', '@opencode', 'plugin'), { recursive: true })
  await fs.writeFile(path.join(bundle, 'node_modules', '@opencode', 'plugin', 'package.json'), '{"version":"2.4.2"}')
  await fs.writeFile(path.join(bundle, 'package.json'), '{"dependencies":{"@opencode/plugin":"2.4.2"}}')
  await fs.writeFile(path.join(bundle, 'package-lock.json'), '{"lockfileVersion":3}')
  await fs.writeFile(path.join(bundle, 'server.mjs'), 'export default async () => ({})')
})
afterEach(async () => {
  if (!temp) return
  if (path.dirname(temp) !== os.tmpdir() || !path.basename(temp).startsWith('zen-opencode-offline-test-'))
    throw new Error('Unexpected fixture path')
  await fs.rm(temp, { recursive: true, force: true })
})
describe('OpenCode real offline dependency installation', () => {
  it('links real bundled dependencies and preserves idempotence', async () => {
    const pluginDirectory = await prepareOpenCodeOfflineConfig(root, bundle)
    expect(pluginDirectory).toBe(path.join(root, 'config', 'opencode', 'zen-runtime'))
    await expect(prepareOpenCodeOfflineConfig(root, bundle)).resolves.toBe(pluginDirectory)
    expect(await fs.readFile(path.join(pluginDirectory, 'server.mjs'), 'utf8')).toContain('export default')
    expect(await fs.realpath(path.join(root, 'config/opencode/zen-runtime/node_modules'))).toBe(
      await fs.realpath(path.join(bundle, 'node_modules'))
    )
    expect(await fs.readFile(path.join(root, 'config/opencode/zen-runtime/package-lock.json'), 'utf8')).toContain(
      'lockfileVersion'
    )
  })
  it('fails explicitly when the installer did not include the pinned dependency', async () => {
    await expect(prepareOpenCodeOfflineConfig(root, path.join(temp, 'missing'))).rejects.toThrow('runtime:opencode')
  })
  it('rejects a mismatched offline SDK version', async () => {
    await fs.writeFile(path.join(bundle, 'node_modules', '@opencode', 'plugin', 'package.json'), '{"version":"2.4.1"}')
    await expect(prepareOpenCodeOfflineConfig(root, bundle)).rejects.toThrow('wrong version')
  })
  it('never replaces an unexpected real dependency directory', async () => {
    const target = path.join(root, 'config/opencode/zen-runtime/node_modules')
    await fs.mkdir(target, { recursive: true })
    await fs.writeFile(path.join(target, 'keep.txt'), 'keep')
    await expect(prepareOpenCodeOfflineConfig(root, bundle)).rejects.toThrow('refusing to replace')
    expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('keep')
  })
})
