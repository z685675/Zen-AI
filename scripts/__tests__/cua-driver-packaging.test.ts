import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { Arch } = require('electron-builder')
const {
  copyCuaDriverRuntime,
  cuaDriverCacheDirectory,
  TARGETS,
  verifyCuaDriverFiles
} = require('../cua-driver-packaging')
let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-cua-test-'))
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function context(platform: string, arch: number) {
  return {
    arch,
    appOutDir: path.join(root, 'out'),
    packager: { platform: { name: platform }, getResourcesDir: (out: string) => path.join(out, 'resources') }
  }
}

function pe(machine: number) {
  const header = Buffer.alloc(70)
  header.write('MZ')
  header.writeUInt32LE(64, 60)
  header.writeUInt32LE(0x4550, 64)
  header.writeUInt16LE(machine, 68)
  return header
}

describe('Cua Driver packaging', () => {
  it('pins both macOS targets and both Windows x64 executables', () => {
    expect(TARGETS['darwin-x64']).toBe(TARGETS['darwin-arm64'])
    expect(TARGETS['darwin-x64'].files).toEqual({ 'cua-driver': expect.stringMatching(/^[a-f\d]{64}$/) })
    expect(TARGETS['win32-x64'].files).toEqual({
      'cua-driver.exe': expect.stringMatching(/^[a-f\d]{64}$/),
      'cua-driver-uia.exe': expect.stringMatching(/^[a-f\d]{64}$/)
    })
  })

  it('skips missing offline caches but requires them for an official supported release', () => {
    vi.stubEnv('ZEN_REQUIRE_CUA_DRIVER', '')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(copyCuaDriverRuntime(context('windows', Arch.x64), root)).toBeUndefined()
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('download-cua-driver-binaries.js win32 x64'))
    vi.stubEnv('ZEN_REQUIRE_CUA_DRIVER', '1')
    expect(() => copyCuaDriverRuntime(context('windows', Arch.x64), root)).toThrow('cache missing')
    expect(copyCuaDriverRuntime(context('windows', Arch.arm64), root)).toBeUndefined()
  })

  it('rejects a wrong peer architecture, checksum or an extra bundled extension', () => {
    const target = TARGETS['win32-x64']
    const cache = cuaDriverCacheDirectory(target, root)
    fs.mkdirSync(cache, { recursive: true })
    fs.writeFileSync(path.join(cache, 'cua-driver.exe'), pe(0x8664))
    fs.writeFileSync(path.join(cache, 'cua-driver-uia.exe'), pe(0xaa64))
    expect(() => verifyCuaDriverFiles(cache, target, false)).toThrow('does not match windows/x64')
    fs.writeFileSync(path.join(cache, 'cua-driver-uia.exe'), pe(0x8664))
    expect(() => copyCuaDriverRuntime(context('windows', Arch.x64), root)).toThrow('SHA256 mismatch')
    fs.mkdirSync(path.join(cache, 'cua-perception'))
    expect(() => verifyCuaDriverFiles(cache, target, false)).toThrow('Unexpected Cua Driver files')
  })
})
